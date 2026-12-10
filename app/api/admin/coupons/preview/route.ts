import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { buildCustomerCouponHtml, buildCustomerCouponReminderHtml, customerCouponReminderSubject, customerCouponSubject } from "@/lib/discount-emails";
import {
  buildCouponEmail,
  defaultCustomerCouponExpiry,
  loadCouponWithUsage,
  parseCouponEmailType,
} from "@/lib/coupon-lifecycle";
import { getCouponEmailEligibility } from "@/lib/coupon-status";

// POST /api/admin/coupons/preview — return the HTML of a coupon email. Never sends, never writes.
//
// Existing coupon: { coupon_id, type: "initial" | "reminder" | "expiring_soon" }
//   Rendered from the persisted row by the same builder the sender uses, so the
//   expiration shown is the coupon's real ends_at. Also returns whether that
//   email could be sent right now (previews stay available even when not).
//
// Coupon not created yet (create forms): { purpose, discount_type, discount_value, coupon_code, reminder_number }
//   Shows the expiration that creating the coupon would store (none for giveaways).
export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: {
    coupon_id?: string;
    type?: string;
    purpose?: "thank_you" | "retention" | "giveaway";
    discount_type?: "fixed" | "percent";
    discount_value?: number | null;
    coupon_code?: string;
    reminder_number?: 1 | 2 | null;
  };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  if (body.coupon_id) {
    const type = parseCouponEmailType(body.type);
    if (!type) return NextResponse.json({ error: "Unknown email type." }, { status: 400 });
    const coupon = await loadCouponWithUsage(body.coupon_id);
    if (!coupon) return NextResponse.json({ error: "Coupon not found." }, { status: 404 });
    const email = buildCouponEmail(coupon, type);
    return NextResponse.json({ ...email, eligibility: getCouponEmailEligibility(coupon, type) });
  }

  // ── Draft preview (coupon doesn't exist yet) ──
  const purpose = body.purpose ?? "thank_you";
  const couponCode = (body.coupon_code?.trim().toUpperCase()) || "PREVIEW00";
  const discountLabel =
    body.discount_type === "percent"
      ? `${body.discount_value ?? 10}% off`
      : `$${body.discount_value ?? 15} off`;
  const expiresAtIso = purpose === "giveaway" ? null : defaultCustomerCouponExpiry();
  const expiresAt = expiresAtIso ? new Date(expiresAtIso) : null;

  if (body.reminder_number === 1 || body.reminder_number === 2) {
    return NextResponse.json({
      subject: customerCouponReminderSubject(body.reminder_number),
      html: buildCustomerCouponReminderHtml({ couponCode, discountLabel, expiresAt, reminderNumber: body.reminder_number }),
      expiresAt: expiresAtIso,
    });
  }
  return NextResponse.json({
    subject: customerCouponSubject(purpose, couponCode, discountLabel),
    html: buildCustomerCouponHtml({ couponCode, purpose, discountLabel, expiresAt }),
    expiresAt: expiresAtIso,
  });
}
