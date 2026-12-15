import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { engagementRetentionDays } from "@/lib/customer-platform/flags";

// GET /api/cron/customer-data-retention
// Daily housekeeping for customer-account infrastructure tables ONLY:
//   - engagement_events older than ENGAGEMENT_RETENTION_DAYS (default 90)
//   - auth rate-limit events older than 2 days (limits look back ≤ 1 hour)
//   - customer sessions that expired or were revoked more than 30 days ago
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

  console.log("[cron/customer-data-retention]", JSON.stringify(result));
  return NextResponse.json({ ok: true, ...result });
}
