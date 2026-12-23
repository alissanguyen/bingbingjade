/**
 * Engagement aggregation runner — SERVER-ONLY.
 *
 * public.refresh_product_engagement_stats() (migration_151) recomputes every
 * product's aggregates in one SQL statement set. It runs:
 *   - daily from /api/cron/engagement-aggregate (Vercel Cron backstop), and
 *   - lazily: any public engagement read that finds the last successful run
 *     older than refresh_interval_minutes schedules one in the background
 *     (after the response). A DB advisory lock makes concurrent calls no-ops,
 *     and an in-process guard avoids even asking more than once a minute.
 * Failures never reach shoppers; they are recorded for the admin health view.
 *
 * Scope (lib/engagement/scope.ts): a restricted test deployment runs ONLY
 * refresh_product_engagement_stats_test (test activity → …_test tables,
 * migration_153) and never the public aggregation.
 */
import { supabaseAdmin } from "../supabase-admin";
import { aggregationConfig, engagementConfig } from "./config";
import { engagementTables } from "./scope";

export type AggregationTrigger = "cron" | "lazy" | "admin" | "manual";

export async function runAggregation(trigger: AggregationTrigger): Promise<{ ok: boolean; skipped?: boolean; products?: number; pairs?: number; error?: string }> {
  const startedAt = new Date().toISOString();
  const t = engagementTables();
  const { data, error } = await supabaseAdmin.rpc(t.refresh, { p_trigger: trigger, p_config: aggregationConfig() });
  if (error) {
    // The function's own run row rolled back with it — record the failure.
    await supabaseAdmin.from(t.runs).insert({
      trigger, status: "failed", started_at: startedAt, finished_at: new Date().toISOString(), error_code: String(error.code ?? "unknown").slice(0, 80),
    }).then(() => undefined, () => undefined);
    console.error("[engagement] aggregation failed", { trigger, code: error.code });
    return { ok: false, error: error.code ?? "unknown" };
  }
  const r = (data ?? {}) as { skipped?: boolean; products?: number; pairs?: number };
  return { ok: true, skipped: !!r.skipped, products: r.products, pairs: r.pairs };
}

let lastSuccessCache: { at: number | null; checkedMs: number } | null = null;

/** finished_at of the newest successful run (cached 60 s per instance). */
export async function lastSuccessfulRunMs(): Promise<number | null> {
  const now = Date.now();
  if (lastSuccessCache && now - lastSuccessCache.checkedMs < 60_000) return lastSuccessCache.at;
  const { data } = await supabaseAdmin
    .from(engagementTables().runs)
    .select("finished_at")
    .eq("status", "ok")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const at = data?.finished_at ? Date.parse(data.finished_at as string) : null;
  lastSuccessCache = { at, checkedMs: now };
  return at;
}

let lazyInFlight = false;
let lastLazyAttemptMs = 0;

/**
 * Kick off a refresh if the aggregates are older than the refresh interval.
 * Call inside next/server `after()` so it never delays a response.
 */
export async function refreshIfStale(): Promise<void> {
  const cfg = engagementConfig();
  const now = Date.now();
  if (lazyInFlight || now - lastLazyAttemptMs < 60_000) return;
  const last = await lastSuccessfulRunMs();
  if (last != null && now - last < cfg.refresh_interval_minutes * 60_000) return;
  // The per-instance cache may be up to 60 s old: re-read before running so
  // another instance's just-finished run isn't immediately repeated. (True
  // concurrency is handled by the advisory lock inside the function.)
  lastSuccessCache = null;
  const latest = await lastSuccessfulRunMs();
  if (latest != null && Date.now() - latest < cfg.refresh_interval_minutes * 60_000) return;
  lazyInFlight = true;
  lastLazyAttemptMs = now;
  try {
    const r = await runAggregation("lazy");
    if (r.ok && !r.skipped) lastSuccessCache = { at: Date.now(), checkedMs: Date.now() };
  } finally {
    lazyInFlight = false;
  }
}

/** True when the newest successful aggregation is recent enough to show publicly. */
export function isFresh(lastRunMs: number | null, nowMs = Date.now(), cfg = engagementConfig()): boolean {
  return lastRunMs != null && nowMs - lastRunMs <= cfg.stats_fresh_minutes * 60_000;
}
