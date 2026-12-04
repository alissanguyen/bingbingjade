import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { runStripeSync } from "@/lib/sales-report/stripe-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// POST /api/admin/sales-report/sync  { mode?: "incremental" | "full" }
// Pulls Stripe balance transactions + checkout breakdowns into the
// migration_133 cache tables. Writes nothing else. Safe to re-run.
export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!session || !isAdmin(session)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { mode?: string };
  const mode = body.mode === "full" ? "full" : "incremental";

  try {
    const result = await runStripeSync({ mode, triggeredBy: "admin", timeBudgetMs: 240_000 });
    return NextResponse.json(result, { status: result.status === "failed" ? 500 : 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[sales-report/sync] failed:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
