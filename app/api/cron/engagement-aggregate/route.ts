import { NextRequest, NextResponse } from "next/server";
import { runAggregation } from "@/lib/engagement/aggregate";

export const dynamic = "force-dynamic";

// GET /api/cron/engagement-aggregate
// Recomputes product_engagement_stats + product_affinity (migration_151).
// Idempotent; a concurrent run is skipped by an advisory lock. Storefront
// reads also refresh lazily when the last run is older than
// refresh_interval_minutes, so this daily cron is a backstop — schedule it
// more often (e.g. every 15 min) on a plan that allows sub-daily crons.
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const r = await runAggregation("cron");
  console.log("[cron/engagement-aggregate]", JSON.stringify(r));
  return NextResponse.json(r, { status: r.ok ? 200 : 500 });
}
