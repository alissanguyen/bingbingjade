/**
 * Persistence for the AI analyst (migration_135): cached analyses, the
 * usage/cost log, in-flight dedup, rate limits and optional targets.
 * Every function degrades gracefully when the migration isn't applied.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { EMPTY_TARGETS, type BusinessTargets } from "./snapshot";

export type AnalysisKind = "portfolio" | "investment" | "trip" | "question" | "listing_health";

export interface StoredAnalysis {
  id: string;
  kind: AnalysisKind;
  scope_key: string;
  period_key: string;
  snapshot_hash: string;
  status: "pending" | "succeeded" | "failed";
  question: string | null;
  result: unknown;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  estimated_cost_usd: number | null;
  rejected_claims: number;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

/** Hourly request caps (admin-only feature; protects against runaway cost). */
export const RATE_LIMITS = { analyses: 12, questions: 30 } as const;
const PENDING_TIMEOUT_MS = 5 * 60_000;

const TABLE = "inventory_ai_analyses";
const missingTable = (e: { code?: string } | null) => e?.code === "42P01" || e?.code === "PGRST205";

export class StoreUnavailableError extends Error {}

export async function latestAnalysis(kind: AnalysisKind, scope: string, period: string): Promise<StoredAnalysis | null> {
  const { data, error } = await supabaseAdmin
    .from(TABLE).select("*")
    .eq("kind", kind).eq("scope_key", scope).eq("period_key", period).eq("status", "succeeded")
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) { if (missingTable(error)) throw new StoreUnavailableError("Run supabase/migration_135.sql to enable the AI analyst."); throw new Error(error.message); }
  return (data as StoredAnalysis | null) ?? null;
}

/** A finished analysis for exactly this data (and question) — reused instead of a new model call. */
export async function reusable(kind: AnalysisKind, scope: string, period: string, hash: string, question?: string): Promise<StoredAnalysis | null> {
  let q = supabaseAdmin.from(TABLE).select("*")
    .eq("kind", kind).eq("scope_key", scope).eq("period_key", period).eq("snapshot_hash", hash).eq("status", "succeeded");
  if (question !== undefined) q = q.eq("question", question).gte("created_at", new Date(Date.now() - 24 * 3600_000).toISOString());
  const { data, error } = await q.order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) { if (missingTable(error)) throw new StoreUnavailableError("Run supabase/migration_135.sql to enable the AI analyst."); throw new Error(error.message); }
  return (data as StoredAnalysis | null) ?? null;
}

export async function withinRateLimit(kind: AnalysisKind): Promise<boolean> {
  const since = new Date(Date.now() - 3600_000).toISOString();
  let q = supabaseAdmin.from(TABLE).select("id", { count: "exact", head: true }).gte("created_at", since);
  q = kind === "question" ? q.eq("kind", "question") : q.neq("kind", "question");
  const { count, error } = await q;
  if (error) { if (missingTable(error)) throw new StoreUnavailableError("Run supabase/migration_135.sql to enable the AI analyst."); throw new Error(error.message); }
  return (count ?? 0) < (kind === "question" ? RATE_LIMITS.questions : RATE_LIMITS.analyses);
}

/**
 * Start a run. Returns null when an identical run is already in flight
 * (the partial unique index rejects a second pending row).
 */
export async function beginRun(kind: AnalysisKind, scope: string, period: string, hash: string, model: string, question?: string): Promise<string | null> {
  // Release runs that never finished (crashed function, timeout).
  await supabaseAdmin.from(TABLE)
    .update({ status: "failed", error: "Timed out", finished_at: new Date().toISOString() })
    .eq("status", "pending").lt("created_at", new Date(Date.now() - PENDING_TIMEOUT_MS).toISOString());
  const { data, error } = await supabaseAdmin.from(TABLE)
    .insert({ kind, scope_key: scope, period_key: period, snapshot_hash: hash, model, status: "pending", question: question ?? null })
    .select("id").single();
  if (error) {
    if (error.code === "23505") return null;
    if (missingTable(error)) throw new StoreUnavailableError("Run supabase/migration_135.sql to enable the AI analyst.");
    throw new Error(error.message);
  }
  return data.id as string;
}

export async function finishRun(id: string, patch: {
  status: "succeeded" | "failed";
  result?: unknown;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd?: number | null;
  rejected?: number;
  error?: string;
}): Promise<StoredAnalysis | null> {
  const { data } = await supabaseAdmin.from(TABLE).update({
    status: patch.status,
    result: patch.result ?? null,
    input_tokens: patch.usage?.input ?? null,
    output_tokens: patch.usage?.output ?? null,
    cache_read_tokens: patch.usage?.cacheRead ?? null,
    cache_write_tokens: patch.usage?.cacheWrite ?? null,
    estimated_cost_usd: patch.costUsd ?? null,
    rejected_claims: patch.rejected ?? 0,
    error: patch.error?.slice(0, 1000) ?? null,
    finished_at: new Date().toISOString(),
  }).eq("id", id).select("*").maybeSingle();
  return (data as StoredAnalysis | null) ?? null;
}

export interface UsageSummary { requests30d: number; costUsd30d: number; failed30d: number }

export async function usageSummary(): Promise<UsageSummary | null> {
  const { data, error } = await supabaseAdmin.from(TABLE).select("status, estimated_cost_usd")
    .gte("created_at", new Date(Date.now() - 30 * 86_400_000).toISOString()).limit(5000);
  if (error) return null;
  return {
    requests30d: (data ?? []).filter((r) => r.status !== "pending").length,
    costUsd30d: Math.round((data ?? []).reduce((s, r) => s + Number(r.estimated_cost_usd ?? 0), 0) * 100) / 100,
    failed30d: (data ?? []).filter((r) => r.status === "failed").length,
  };
}

// ── Targets ──────────────────────────────────────────────────────────────

export const TARGET_COLUMNS: Record<keyof BusinessTargets, string> = {
  breakeven_days: "target_breakeven_days",
  gross_margin_pct: "target_gross_margin_pct",
  contribution_margin_pct: "target_contribution_margin_pct",
  listing_prep_days: "target_listing_prep_days",
  sell_through_pct: "target_sell_through_pct",
  max_unsold_age_days: "target_max_unsold_age_days",
  inventory_budget_usd: "target_inventory_budget_usd",
};

export async function loadTargets(): Promise<BusinessTargets> {
  const { data, error } = await supabaseAdmin.from("accounting_settings").select(Object.values(TARGET_COLUMNS).join(", ")).limit(1).maybeSingle();
  if (error || !data) return { ...EMPTY_TARGETS };
  const row = data as unknown as Record<string, number | string | null>;
  return Object.fromEntries(
    (Object.keys(TARGET_COLUMNS) as (keyof BusinessTargets)[]).map((k) => [k, row[TARGET_COLUMNS[k]] === null || row[TARGET_COLUMNS[k]] === undefined ? null : Number(row[TARGET_COLUMNS[k]])])
  ) as unknown as BusinessTargets;
}
