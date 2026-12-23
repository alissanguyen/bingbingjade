import { NextRequest, NextResponse } from "next/server";
import { requireAdminSession } from "@/lib/approved-auth";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { runAggregation } from "@/lib/engagement/aggregate";

export const dynamic = "force-dynamic";

/** Admin "Refresh now" on /admin/engagement. Read-only on business data. */
export async function POST(req: NextRequest) {
  if (!(await requireAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Invalid request." }, { status: 403 });
  const r = await runAggregation("admin");
  return NextResponse.json(r, { status: r.ok ? 200 : 500, headers: { "Cache-Control": "no-store" } });
}
