import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { releaseSourcingDeposit, DepositHoldError } from "@/lib/sourcing-deposits";

export const dynamic = "force-dynamic";

// POST /api/admin/sourcing/[id]/deposit/release
// Body: { notifyCustomer?: boolean } (default true)
// "Decline request": cancel the deposit hold. Nothing is charged; the request
// is cancelled. Idempotent.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as { notifyCustomer?: boolean };
  try {
    const result = await releaseSourcingDeposit(id, { notifyCustomer: body.notifyCustomer !== false });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof DepositHoldError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error("[sourcing/deposit/release] failed:", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Release failed." }, { status: 500 });
  }
}
