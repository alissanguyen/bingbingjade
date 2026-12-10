import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getCouponHistory, loadCouponWithUsage, setCouponExpiration } from "@/lib/coupon-lifecycle";
import { endOfBusinessDay } from "@/lib/coupon-status";

// GET /api/admin/coupons/[id] — the coupon (with live redemption count) + its email/expiration history
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const coupon = await loadCouponWithUsage(id);
  if (!coupon) return NextResponse.json({ error: "Coupon not found." }, { status: 404 });
  const history = await getCouponHistory(id);
  return NextResponse.json({ coupon, history });
}

// PATCH /api/admin/coupons/[id] — update a campaign (toggle active, edit fields)
//
// Expiration changes are routed through setCouponExpiration (audited, touches
// ends_at only). Send either:
//   ends_on: "YYYY-MM-DD" → valid through the end of that day, business timezone
//   ends_at: ISO timestamp | null → exact instant, or null to remove expiration
// Toggling `active` never touches ends_at (and vice versa).
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  let body: Partial<{
    active: boolean;
    name: string;
    ends_at: string | null;
    ends_on: string | null;
    expiration_reason: string;
    starts_at: string | null;
    notes: string | null;
    max_total_redemptions: number | null;
    minimum_order_amount: number | null;
    new_customers_only: boolean;
    max_redemptions_per_customer: number;
    discount_value: number | null;
    discount_type: "fixed" | "percent" | "tiered";
  }>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  // ── Expiration (audited path) ──
  let expirationTarget: string | null | undefined;
  if ("ends_on" in body) {
    if (body.ends_on === null || body.ends_on === "") {
      expirationTarget = null;
    } else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.ends_on))) {
        return NextResponse.json({ error: "ends_on must be YYYY-MM-DD." }, { status: 400 });
      }
      expirationTarget = endOfBusinessDay(String(body.ends_on));
    }
  } else if ("ends_at" in body) {
    expirationTarget = body.ends_at || null;
  }

  // ── Everything else (unchanged behavior; code stays immutable) ──
  const allowed = [
    "active", "name", "starts_at", "notes",
    "max_total_redemptions", "minimum_order_amount", "new_customers_only",
    "max_redemptions_per_customer", "discount_value", "discount_type",
  ];
  const updates: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in body) updates[key] = (body as Record<string, unknown>)[key];
  }

  if (Object.keys(updates).length === 0 && expirationTarget === undefined) {
    return NextResponse.json({ error: "No updatable fields provided." }, { status: 400 });
  }

  if (expirationTarget !== undefined) {
    const result = await setCouponExpiration(id, expirationTarget, {
      actor: "admin",
      reason: body.expiration_reason,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  }

  if (Object.keys(updates).length > 0) {
    const { error } = await supabaseAdmin
      .from("coupon_campaigns")
      .update(updates)
      .eq("id", id)
      .select("id")
      .single();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const coupon = await loadCouponWithUsage(id);
  if (!coupon) return NextResponse.json({ error: "Campaign not found." }, { status: 404 });
  return NextResponse.json(coupon);
}
