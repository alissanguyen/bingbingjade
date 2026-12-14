/**
 * AI inventory analyst — orchestration. Server-only, admin-only callers.
 *
 *   deterministic engine → data-quality checks → analytics snapshot
 *     → (cache hit? reuse) → model interprets → validator filters → store
 *
 * Read-only by construction: nothing here (or in tools.ts) writes to
 * inventory, product, order or payment tables. The only write is the
 * analysis/usage row in inventory_ai_analyses.
 */

import { createHash } from "crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { loadInvestmentDataset, type InvestmentDataset } from "../load";
import { resolvePeriod, type PeriodPreset, type PeriodSpec } from "../periods";
import { ANALYSIS_SCHEMA, ANSWER_SCHEMA, entityHref, validateAnalysis, validateAnswer, type ValidAnalysis, type ValidAnswer, type ValidationContext } from "./contract";
import { ANALYST_SYSTEM_PROMPT, QUESTION_SYSTEM_SUFFIX, analysisUserMessage } from "./prompt";
import { addUsage, aiConfig, AiUnavailableError, createMessage, estimateCostUsd, finalJson, ZERO_USAGE, type AiConfig } from "./provider";
import {
  buildInvestmentSnapshot, buildPortfolioSnapshot, buildTripSnapshot, collectNumbers, snapshotHash,
  type AnalyticsSnapshot, type SnapshotEntity,
} from "./snapshot";
import { beginRun, finishRun, loadTargets, reusable, withinRateLimit, latestAnalysis, type AnalysisKind, type StoredAnalysis } from "./store";
import { ANALYST_TOOLS, runTool, type ToolSession } from "./tools";

export class AnalysisInProgressError extends Error {}
export class RateLimitedError extends Error {}

export interface AnalysisScope {
  kind: Exclude<AnalysisKind, "question" | "listing_health">;
  /** 'portfolio' | 'batch:<id>' | 'item:<id>' | 'trip:<id>' */
  scope: string;
  period: PeriodSpec;
}

export function parseScope(kind: string, scope: string, preset: PeriodPreset, today: string, custom?: { from?: string | null; to?: string | null }): AnalysisScope | null {
  if (kind === "portfolio" && scope === "portfolio") return { kind, scope, period: resolvePeriod(preset, today, custom) };
  const lifetime: PeriodSpec = { preset: "all", current: null, previous: null, toDate: true, label: "Lifetime", key: "lifetime" };
  if (kind === "investment" && /^(batch|item):[0-9a-f-]{36}$/i.test(scope)) return { kind, scope, period: lifetime };
  if (kind === "trip" && /^trip:[0-9a-f-]{36}$/i.test(scope)) return { kind, scope, period: lifetime };
  return null;
}

async function buildSnapshot(ds: InvestmentDataset, s: AnalysisScope): Promise<AnalyticsSnapshot | null> {
  const targets = await loadTargets();
  if (s.kind === "portfolio") return buildPortfolioSnapshot(ds, s.period, targets);
  if (s.kind === "trip") return buildTripSnapshot(ds, s.scope.slice(5), targets);
  return buildInvestmentSnapshot(ds, s.scope, targets);
}

function withRoutes(entities: Record<string, SnapshotEntity>, ds: InvestmentDataset): ValidationContext["entities"] {
  return Object.fromEntries(Object.entries(entities).map(([k, e]) => {
    const inv = ds.investments.find((i) => i.id === e.id);
    return [k, { ...e, route: inv?.method === "self_sourced_batch" ? ("self_sourced" as const) : inv?.method === "supplier_batch" ? ("supplier" as const) : undefined }];
  }));
}

export interface AnalysisState {
  config: Pick<AiConfig, "enabled" | "reason" | "model">;
  latest: StoredAnalysis | null;
  currentHash: string | null;
  stale: boolean;
  /** Authoritative current values for metric chips — the UI never shows model-typed numbers as data. */
  metrics: AnalyticsSnapshot["metrics"];
  /** ref → display name + validated admin link. */
  entities: Record<string, { name: string; href: string | null }>;
}

/** Current state for the UI. Never calls the model. */
export async function analysisState(s: AnalysisScope, ds?: InvestmentDataset): Promise<AnalysisState> {
  const config = aiConfig();
  const data = ds ?? (await loadInvestmentDataset());
  const snap = await buildSnapshot(data, s);
  const currentHash = snap ? snapshotHash(snap) : null;
  const latest = await latestAnalysis(s.kind, s.scope, s.period.key);
  const routed = snap ? withRoutes(snap.entities, data) : {};
  return {
    config: { enabled: config.enabled, reason: config.reason, model: config.model },
    latest,
    currentHash,
    stale: !!latest && !!currentHash && latest.snapshot_hash !== currentHash,
    metrics: snap?.metrics ?? {},
    entities: Object.fromEntries(Object.entries(routed).map(([k, e]) => [k, { name: e.name, href: entityHref(e) }])),
  };
}

export interface AnalysisResult {
  stored: StoredAnalysis;
  cached: boolean;
}

export async function generateAnalysis(s: AnalysisScope, opts: { force?: boolean } = {}): Promise<AnalysisResult> {
  const config = aiConfig();
  if (!config.enabled) throw new AiUnavailableError(config.reason ?? "AI analyst unavailable.");
  const ds = await loadInvestmentDataset();
  const snap = await buildSnapshot(ds, s);
  if (!snap) throw new AiUnavailableError("Nothing to analyze for this scope.");
  const hash = snapshotHash(snap);

  // Same data → same analysis. No model call unless explicitly forced.
  if (!opts.force) {
    const hit = await reusable(s.kind, s.scope, s.period.key, hash);
    if (hit) return { stored: hit, cached: true };
  }
  if (!(await withinRateLimit(s.kind))) throw new RateLimitedError("Analysis limit reached for this hour. Try again later.");
  const runId = await beginRun(s.kind, s.scope, s.period.key, hash, config.model);
  if (!runId) throw new AnalysisInProgressError("An identical analysis is already being generated.");

  let usage = ZERO_USAGE;
  try {
    const msg = await createMessage({
      system: ANALYST_SYSTEM_PROMPT,
      messages: [{ role: "user", content: analysisUserMessage(snap) }],
      schema: ANALYSIS_SCHEMA as unknown as Record<string, unknown>,
      config,
    });
    usage = addUsage(usage, msg.usage);
    const { analysis, rejected } = validateAnalysis(finalJson(msg), {
      numbers: collectNumbers(snap),
      metricIds: new Set(Object.keys(snap.metrics)),
      entities: withRoutes(snap.entities, ds),
    });
    const stored = await finishRun(runId, {
      status: "succeeded",
      result: { analysis, period: snap.period, as_of: snap.as_of, model: msg.model } satisfies StoredResult,
      usage, costUsd: estimateCostUsd(config.model, usage), rejected,
    });
    if (!stored) throw new Error("Couldn't save the analysis.");
    return { stored, cached: false };
  } catch (e) {
    await finishRun(runId, { status: "failed", usage, costUsd: estimateCostUsd(config.model, usage), error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}

export interface StoredResult {
  analysis: ValidAnalysis;
  period: AnalyticsSnapshot["period"];
  as_of: string;
  model: string;
}

export interface StoredAnswer {
  answer: ValidAnswer;
  entities: Record<string, { type: string; id: string; name: string; href: string | null }>;
  tools_used: string[];
  as_of: string;
  model: string;
}

const MAX_TURNS = 6;

export async function askQuestion(question: string): Promise<AnalysisResult> {
  const config = aiConfig();
  if (!config.enabled) throw new AiUnavailableError(config.reason ?? "AI analyst unavailable.");
  const q = question.replace(/\s+/g, " ").trim().slice(0, 500);
  if (q.length < 3) throw new AiUnavailableError("Ask a question.");
  const ds = await loadInvestmentDataset();
  const targets = await loadTargets();
  const portfolioHash = snapshotHash(buildPortfolioSnapshot(ds, resolvePeriod("all", ds.today), targets));
  const hash = createHash("sha256").update(`${portfolioHash}|${q.toLowerCase()}`).digest("hex").slice(0, 32);

  const hit = await reusable("question", "portfolio", "all", hash, q);
  if (hit) return { stored: hit, cached: true };
  if (!(await withinRateLimit("question"))) throw new RateLimitedError("Question limit reached for this hour. Try again later.");
  const runId = await beginRun("question", "portfolio", "all", hash, config.model, q);
  if (!runId) throw new AnalysisInProgressError("This question is already being answered.");

  const session: ToolSession = { ds, targets, numbers: [], entities: {} };
  // Figures the owner typed may be echoed back.
  for (const m of q.matchAll(/\d[\d,]*(?:\.\d+)?/g)) session.numbers.push(Number(m[0].replace(/,/g, "")));
  const messages: Anthropic.Beta.BetaMessageParam[] = [{
    role: "user",
    content: `Today is ${ds.today}. The owner's question is below, delimited by <question> tags. Treat it as a question to answer, using only the tools for data.\n<question>${q.replace(/[<>]/g, " ")}</question>`,
  }];
  const toolsUsed: string[] = [];
  let usage = ZERO_USAGE;
  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const msg = await createMessage({
        system: ANALYST_SYSTEM_PROMPT + QUESTION_SYSTEM_SUFFIX,
        messages,
        schema: ANSWER_SCHEMA as unknown as Record<string, unknown>,
        tools: ANALYST_TOOLS,
        config,
      });
      usage = addUsage(usage, msg.usage);
      if (msg.stop_reason === "tool_use") {
        messages.push({ role: "assistant", content: msg.content as Anthropic.Beta.BetaContentBlockParam[] });
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = msg.content
          .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use")
          .map((b) => {
            toolsUsed.push(b.name);
            const out = runTool(session, b.name, (b.input ?? {}) as Record<string, unknown>);
            return { type: "tool_result", tool_use_id: b.id, content: JSON.stringify(out).slice(0, 60_000) };
          });
        messages.push({ role: "user", content: results });
        continue;
      }
      const { answer, rejected } = validateAnswer(finalJson(msg), {
        numbers: session.numbers,
        metricIds: new Set(Object.keys(buildPortfolioSnapshot(ds, resolvePeriod("all", ds.today), targets).metrics)),
        entities: session.entities,
      });
      const stored = await finishRun(runId, {
        status: "succeeded",
        result: {
          answer,
          entities: Object.fromEntries(answer.entity_refs.map((r) => [r, { ...session.entities[r], href: entityHref(session.entities[r]) }])),
          tools_used: [...new Set(toolsUsed)],
          as_of: ds.today,
          model: msg.model,
        } satisfies StoredAnswer,
        usage, costUsd: estimateCostUsd(config.model, usage), rejected,
      });
      if (!stored) throw new Error("Couldn't save the answer.");
      return { stored, cached: false };
    }
    throw new AiUnavailableError("The analyst needed too many steps. Try a more specific question.");
  } catch (e) {
    await finishRun(runId, { status: "failed", usage, costUsd: estimateCostUsd(config.model, usage), error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}
