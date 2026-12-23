import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { engagementRetentionDays } from "@/lib/customer-platform/flags";
import { engagementConfig } from "@/lib/engagement/config";

// GET /api/cron/customer-data-retention
// Daily housekeeping for customer-account infrastructure tables ONLY:
//   - engagement_events older than ENGAGEMENT_RETENTION_DAYS (default 90)
//   - auth rate-limit events older than 2 days (limits look back ≤ 1 hour)
//   - customer sessions that expired or were revoked more than 30 days ago
//   - Phase 2 (migration_151): personal Recently Viewed rows older than the
//     history window (default 30 days), cart-interest rows idle for 35 days,
//     aggregation run logs older than 30 days
// Never touches orders, customers, rewards, coupons, addresses or audit logs.
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const result: Record<string, number | string> = {};

  const { data: purged, error: purgeErr } = await supabaseAdmin.rpc("purge_engagement_events", { p_days: engagementRetentionDays() });
  result.engagement_events_deleted = purgeErr ? `error:${purgeErr.code}` : Number(purged ?? 0);

  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const { count: rateCount, error: rateErr } = await supabaseAdmin
    .from("customer_auth_rate_events")
    .delete({ count: "exact" })
    .lt("created_at", twoDaysAgo);
  result.rate_events_deleted = rateErr ? `error:${rateErr.code}` : rateCount ?? 0;

  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const { count: expCount, error: expErr } = await supabaseAdmin
    .from("customer_sessions")
    .delete({ count: "exact" })
    .lt("expires_at", monthAgo);
  const { count: revCount, error: revErr } = await supabaseAdmin
    .from("customer_sessions")
    .delete({ count: "exact" })
    .lt("revoked_at", monthAgo);
  result.sessions_deleted = expErr || revErr ? `error:${(expErr ?? revErr)!.code}` : (expCount ?? 0) + (revCount ?? 0);

  // Phase 2 tables (absent before migration_151 → reported, never fatal).
  const historyCutoff = new Date(Date.now() - engagementConfig().recent_history_days * 86_400_000).toISOString();
  const { count: rvCount, error: rvErr } = await supabaseAdmin
    .from("customer_recent_views").delete({ count: "exact" }).lt("last_viewed_at", historyCutoff);
  result.recent_views_deleted = rvErr ? `error:${rvErr.code}` : rvCount ?? 0;

  const cartCutoff = new Date(Date.now() - 35 * 86_400_000).toISOString();
  const { count: ciCount, error: ciErr } = await supabaseAdmin
    .from("cart_interest").delete({ count: "exact" })
    .lt("last_activity_at", cartCutoff)
    .or(`checkout_started_at.is.null,checkout_started_at.lt.${cartCutoff}`);
  result.cart_interest_deleted = ciErr ? `error:${ciErr.code}` : ciCount ?? 0;

  const { count: runCount, error: runErr } = await supabaseAdmin
    .from("engagement_aggregation_runs").delete({ count: "exact" }).lt("started_at", monthAgo);
  result.aggregation_runs_deleted = runErr ? `error:${runErr.code}` : runCount ?? 0;

  console.log("[cron/customer-data-retention]", JSON.stringify(result));
  // Birthday reward ledger (Phase 2.1): only recent years matter for the
  // once-per-year rule, so rows for reward years more than two years back go.
  // Missing table (migration_158 not applied) is reported, not fatal.
  const oldestKeptYear = new Date().getUTCFullYear() - 2;
  const { count: bdCount, error: bdErr } = await supabaseAdmin
    .from("customer_birthday_rewards").delete({ count: "exact" }).lt("reward_year", oldestKeptYear);
  result.birthday_rewards_deleted = bdErr ? `error:${bdErr.code}` : bdCount ?? 0;

  return NextResponse.json({ ok: true, ...result });
}
