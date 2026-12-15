import { NextResponse } from "next/server";
import { requireAdminSession } from "@/lib/approved-auth";
import { customersWithBalance, listReferrals } from "@/lib/referral-admin";

export const dynamic = "force-dynamic";

// GET /api/admin/referrals — every referral (who referred whom, on which
// order, the reward paid) and every customer holding a credit balance.
// Admin only, read-only.
export async function GET() {
  if (!(await requireAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const [referrals, balances] = await Promise.all([listReferrals(), customersWithBalance()]);
    return NextResponse.json({ referrals, balances });
  } catch (e) {
    console.error("[admin/referrals]", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "Couldn't load referral rewards." }, { status: 500 });
  }
}
