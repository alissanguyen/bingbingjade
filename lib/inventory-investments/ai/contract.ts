/**
 * AI analyst output contract: JSON schemas sent as structured-output
 * formats, plus the validator every model response must pass before it is
 * stored or rendered.
 *
 * Trust model — the model's text is checked, not believed:
 *   • shape          must match the schema exactly, or the response is rejected
 *   • metric_ids     must be known metric ids present in the snapshot
 *   • entity_refs    must be entities present in the snapshot / tool results
 *   • figures        every $ amount and % in the text must match a number the
 *                    deterministic engine produced (within rounding), or the
 *                    sentence carrying it is removed and counted as rejected
 *   • links          never taken from the model; built here from a fixed
 *                    destination enum + validated entity ids
 */

import { isMetricId, type MetricId } from "../metric-definitions";
import type { SnapshotEntity } from "./snapshot";

// ── Destinations (validated routes only) ─────────────────────────────────

export const DESTINATIONS = [
  "entity", "overview", "analytics", "analytics_aging", "supplier_batches", "individual_items",
  "self_sourced_batches", "sourcing_trips", "defaults_settings", "sales_tax_reports",
] as const;
export type Destination = (typeof DESTINATIONS)[number];

const STATIC_ROUTES: Record<Exclude<Destination, "entity">, string> = {
  overview: "/inventory-investments",
  analytics: "/inventory-investments/analytics",
  analytics_aging: "/inventory-investments/analytics#aging",
  supplier_batches: "/inventory-batches",
  individual_items: "/inventory-investments/items",
  self_sourced_batches: "/inventory-investments/batches",
  sourcing_trips: "/inventory-investments/trips",
  defaults_settings: "/inventory-investments#settings",
  sales_tax_reports: "/sales-tax-reports",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Admin route for an entity. Self-sourced vs supplier batches resolve via the entity's own route key. */
export function entityHref(e: SnapshotEntity & { route?: "supplier" | "self_sourced" }): string | null {
  if (!UUID.test(e.id)) return null;
  if (e.type === "trip") return `/inventory-investments/trips/${e.id}`;
  if (e.type === "item") return `/inventory-investments/items/${e.id}`;
  return e.route === "self_sourced" ? `/inventory-investments/batches/${e.id}` : `/inventory-batches/${e.id}`;
}

export function destinationHref(d: Destination, firstEntity: (SnapshotEntity & { route?: "supplier" | "self_sourced" }) | null): string {
  if (d === "entity") return (firstEntity && entityHref(firstEntity)) ?? STATIC_ROUTES.overview;
  return STATIC_ROUTES[d];
}

// ── Schemas ──────────────────────────────────────────────────────────────

const stringArray = { type: "array", items: { type: "string" } } as const;
const insight = {
  type: "object",
  additionalProperties: false,
  required: ["text", "metric_ids", "entity_refs"],
  properties: { text: { type: "string" }, metric_ids: stringArray, entity_refs: stringArray },
} as const;

export const ANALYSIS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["headline", "summary", "positives", "concerns", "opportunities", "data_quality", "next_steps", "actions", "limitations"],
  properties: {
    headline: { type: "string" },
    summary: { type: "string" },
    positives: { type: "array", items: insight },
    concerns: { type: "array", items: insight },
    opportunities: { type: "array", items: insight },
    data_quality: { type: "array", items: insight },
    next_steps: { type: "array", items: insight },
    actions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "priority", "explanation", "benefit", "metric_ids", "entity_refs", "destination"],
        properties: {
          title: { type: "string" },
          priority: { type: "string", enum: ["high", "medium", "low"] },
          explanation: { type: "string" },
          benefit: { type: "string" },
          metric_ids: stringArray,
          entity_refs: stringArray,
          destination: { type: "string", enum: [...DESTINATIONS] },
        },
      },
    },
    limitations: stringArray,
  },
} as const;

export const ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "metric_ids", "entity_refs", "scope", "period", "limitations", "data_needed"],
  properties: {
    answer: { type: "string" },
    metric_ids: stringArray,
    entity_refs: stringArray,
    scope: { type: "string" },
    period: { type: "string" },
    limitations: stringArray,
    data_needed: stringArray,
  },
} as const;

// ── Validated output types ───────────────────────────────────────────────

export interface ValidInsight { text: string; metric_ids: MetricId[]; entity_refs: string[] }
export interface ValidAction {
  title: string; priority: "high" | "medium" | "low"; explanation: string; benefit: string;
  metric_ids: MetricId[]; entity_refs: string[]; destination: Destination; href: string;
}
export interface ValidAnalysis {
  headline: string;
  summary: string;
  positives: ValidInsight[];
  concerns: ValidInsight[];
  opportunities: ValidInsight[];
  data_quality: ValidInsight[];
  next_steps: ValidInsight[];
  actions: ValidAction[];
  limitations: string[];
}
export interface ValidAnswer {
  answer: string; metric_ids: MetricId[]; entity_refs: string[]; scope: string; period: string; limitations: string[]; data_needed: string[];
}

export class InvalidAiResponseError extends Error {}

// ── Figure verification ──────────────────────────────────────────────────

/** "$1,217.92", "$11.8k", "$2.3M", "174.8%". Returns the figures with their kind. */
export function extractFigures(text: string): { kind: "usd" | "pct"; value: number; raw: string }[] {
  const out: { kind: "usd" | "pct"; value: number; raw: string }[] = [];
  for (const m of text.matchAll(/-?\$\s?(\d[\d,]*(?:\.\d+)?)\s?([kKmM])?\b/g)) {
    const mult = m[2] ? (m[2].toLowerCase() === "k" ? 1_000 : 1_000_000) : 1;
    out.push({ kind: "usd", value: Number(m[1].replace(/,/g, "")) * mult, raw: m[0] });
  }
  for (const m of text.matchAll(/(-?\d[\d,]*(?:\.\d+)?)\s?%/g)) out.push({ kind: "pct", value: Number(m[1].replace(/,/g, "")), raw: m[0] });
  return out;
}

/**
 * A figure is supported when it matches a number the engine produced:
 * exactly, or rounded (≤2% relative / ≤$1 or ≤0.15 pct-points absolute).
 * "$174.80 per $100" style restatements of a percentage are supported via
 * the percentage. $100 itself (the "per $100" unit) is always allowed.
 */
export function isSupportedFigure(f: { kind: "usd" | "pct"; value: number }, numbers: number[]): boolean {
  const v = Math.abs(f.value);
  if (f.kind === "usd" && (v === 100 || v === 0)) return true;
  if (f.kind === "pct" && (v === 0 || v === 100)) return true;
  return numbers.some((n) => {
    const a = Math.abs(n);
    const tolAbs = f.kind === "usd" ? 1 : 0.15;
    return Math.abs(a - v) <= Math.max(tolAbs, a * 0.02);
  });
}

/** Keep only sentences whose $ / % figures are all supported. */
export function filterUnsupported(text: string, numbers: number[]): { text: string; rejected: number } {
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(•-])/);
  let rejected = 0;
  const kept = sentences.filter((s) => {
    const ok = extractFigures(s).every((f) => isSupportedFigure(f, numbers));
    if (!ok) rejected++;
    return ok;
  });
  return { text: kept.join(" ").trim(), rejected };
}

// ── Validation ───────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, field: string, max = 4000): string => {
  if (typeof v !== "string") throw new InvalidAiResponseError(`${field} must be a string`);
  return v.trim().slice(0, max);
};
const strArr = (v: unknown, field: string): string[] => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new InvalidAiResponseError(`${field} must be a string array`);
  return v as string[];
};

export interface ValidationContext {
  numbers: number[];
  metricIds: Set<string>;
  entities: Record<string, SnapshotEntity & { route?: "supplier" | "self_sourced" }>;
}

export function validateAnalysis(raw: unknown, ctx: ValidationContext): { analysis: ValidAnalysis; rejected: number } {
  if (!isObj(raw)) throw new InvalidAiResponseError("response is not an object");
  let rejected = 0;
  const clean = (t: string) => { const r = filterUnsupported(t, ctx.numbers); rejected += r.rejected; return r.text; };
  const metrics = (v: unknown, f: string) => strArr(v, f).filter((m) => isMetricId(m) && ctx.metricIds.has(m)) as MetricId[];
  const refs = (v: unknown, f: string) => {
    const all = strArr(v, f);
    const ok = all.filter((r) => Object.prototype.hasOwnProperty.call(ctx.entities, r));
    rejected += all.length - ok.length;
    return [...new Set(ok)];
  };
  const insights = (v: unknown, f: string): ValidInsight[] => {
    if (!Array.isArray(v)) throw new InvalidAiResponseError(`${f} must be an array`);
    return v.slice(0, 8).flatMap((x, i) => {
      if (!isObj(x)) throw new InvalidAiResponseError(`${f}[${i}] must be an object`);
      const text = clean(str(x.text, `${f}[${i}].text`, 800));
      if (!text) return [];
      return [{ text, metric_ids: metrics(x.metric_ids, `${f}[${i}].metric_ids`), entity_refs: refs(x.entity_refs, `${f}[${i}].entity_refs`) }];
    });
  };
  if (!Array.isArray(raw.actions)) throw new InvalidAiResponseError("actions must be an array");
  const actions: ValidAction[] = raw.actions.slice(0, 10).flatMap((x, i) => {
    if (!isObj(x)) throw new InvalidAiResponseError(`actions[${i}] must be an object`);
    const priority = str(x.priority, `actions[${i}].priority`);
    if (!["high", "medium", "low"].includes(priority)) throw new InvalidAiResponseError(`actions[${i}].priority invalid`);
    const destination = str(x.destination, `actions[${i}].destination`) as Destination;
    if (!(DESTINATIONS as readonly string[]).includes(destination)) throw new InvalidAiResponseError(`actions[${i}].destination invalid`);
    const title = clean(str(x.title, `actions[${i}].title`, 200));
    const explanation = clean(str(x.explanation, `actions[${i}].explanation`, 800));
    if (!title || !explanation) return [];
    const entity_refs = refs(x.entity_refs, `actions[${i}].entity_refs`);
    const first = entity_refs.length ? ctx.entities[entity_refs[0]] : null;
    return [{
      title, priority: priority as ValidAction["priority"], explanation, benefit: clean(str(x.benefit, `actions[${i}].benefit`, 500)),
      metric_ids: metrics(x.metric_ids, `actions[${i}].metric_ids`), entity_refs,
      destination: destination === "entity" && !first ? "overview" : destination, href: destinationHref(destination, first),
    }];
  });
  const analysis: ValidAnalysis = {
    headline: clean(str(raw.headline, "headline", 300)),
    summary: clean(str(raw.summary, "summary", 3000)),
    positives: insights(raw.positives, "positives"),
    concerns: insights(raw.concerns, "concerns"),
    opportunities: insights(raw.opportunities, "opportunities"),
    data_quality: insights(raw.data_quality, "data_quality"),
    next_steps: insights(raw.next_steps, "next_steps"),
    actions,
    limitations: strArr(raw.limitations, "limitations").slice(0, 8).map((l) => clean(l.slice(0, 400))).filter(Boolean),
  };
  if (!analysis.summary) throw new InvalidAiResponseError("summary empty after verification");
  return { analysis, rejected };
}

export function validateAnswer(raw: unknown, ctx: ValidationContext): { answer: ValidAnswer; rejected: number } {
  if (!isObj(raw)) throw new InvalidAiResponseError("response is not an object");
  const { text, rejected: r1 } = filterUnsupported(str(raw.answer, "answer", 6000), ctx.numbers);
  const all = strArr(raw.entity_refs, "entity_refs");
  const entity_refs = [...new Set(all.filter((r) => Object.prototype.hasOwnProperty.call(ctx.entities, r)))];
  let rejected = r1 + (all.length - entity_refs.length);
  const lim = strArr(raw.limitations, "limitations").slice(0, 6).map((l) => { const f = filterUnsupported(l.slice(0, 400), ctx.numbers); rejected += f.rejected; return f.text; }).filter(Boolean);
  if (!text) throw new InvalidAiResponseError("answer empty after verification");
  return {
    answer: {
      answer: text,
      metric_ids: strArr(raw.metric_ids, "metric_ids").filter((m) => isMetricId(m) && ctx.metricIds.has(m)) as MetricId[],
      entity_refs,
      scope: str(raw.scope, "scope", 200),
      period: str(raw.period, "period", 200),
      limitations: lim,
      data_needed: strArr(raw.data_needed, "data_needed").slice(0, 6).map((d) => d.slice(0, 300)),
    },
    rejected,
  };
}
