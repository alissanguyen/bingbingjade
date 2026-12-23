import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { captureSourcingDeposit, DepositHoldError } from "@/lib/sourcing-deposits";

export const dynamic = "force-dynamic";

// POST /api/admin/sourcing/[id]/deposit/capture
// "Take request on": capture the held deposit. Creates the sourcing credit and
// emails the customer that their request is confirmed. Idempotent.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  const { id } = await params;
  try {
    const result = await captureSourcingDeposit(id);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof DepositHoldError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error("[sourcing/deposit/capture] failed:", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Capture failed." }, { status: 500 });
  }
}
