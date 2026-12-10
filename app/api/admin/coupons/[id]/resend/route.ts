import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { parseCouponEmailType, sendCouponEmail } from "@/lib/coupon-lifecycle";

// POST /api/admin/coupons/[id]/resend — send a coupon email for a customer coupon
// Body: { type: "initial" | "reminder" | "expiring_soon" }  (legacy "reminder1"/"reminder2" accepted)
//
// Eligibility, the duplicate-send guard and delivery tracking live in
// sendCouponEmail. This route never changes the coupon's expiration, active
// flag or redemptions.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  let body: { type?: string } = {};
  try { body = await req.json(); } catch { /* empty body = initial */ }
  const type = parseCouponEmailType(body.type);
  if (!type) return NextResponse.json({ error: "Unknown email type." }, { status: 400 });

  const result = await sendCouponEmail(id, type, { actor: "admin", source: "admin" });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, eligibility: result.eligibility ?? null },
      { status: result.status }
    );
  }

  const c = result.coupon;
  return NextResponse.json({
    ok: true,
    type,
    sent_at: result.sentAt,
    // Email-tracking fields only — the client merges these into its row.
    email_sent_at: c.email_sent_at,
    last_email_sent_at: c.last_email_sent_at,
    last_email_type: c.last_email_type,
    reminder1_sent_at: c.reminder1_sent_at,
    reminder2_sent_at: c.reminder2_sent_at,
    reminder_email_count: c.reminder_email_count,
    expiring_soon_email_count: c.expiring_soon_email_count,
  });
}
