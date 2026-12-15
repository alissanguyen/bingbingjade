import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireAdminSession } from "@/lib/approved-auth";
import { creditHistory, customerReferrals } from "@/lib/referral-admin";

const isAdmin = requireAdminSession;

const VALID_STATUSES = ["good_standing", "frequent_client", "high_risk"];

// GET /api/admin/customers/[id] — fetch full customer with linked orders
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  const { data, error } = await supabaseAdmin
    .from("customers")
    .select("id, customer_name, customer_email, customer_phone, number_of_orders, status, notes, created_at, updated_at, referral_code, store_credit_balance, first_delivered_order_at")
    .eq("id", id)
    .single();

  if (error || !data) {
    return NextResponse.json({ error: error?.message ?? "Not found" }, { status: 404 });
  }

  // Fetch all related data separately to avoid FK relationship dependencies
  const [{ data: orders }, { data: emails }, { data: phones }, { data: addresses }, { data: referrals }] = await Promise.all([
    supabaseAdmin
      .from("orders")
      .select("id, order_number, order_status, amount_total, currency, created_at")
      .eq("customer_id", id)
      .order("created_at", { ascending: false }),
    supabaseAdmin
      .from("customer_emails")
      .select("id, email, label, created_at")
      .eq("customer_id", id)
      .order("created_at"),
    supabaseAdmin
      .from("customer_phones")
      .select("id, phone, label, created_at")
      .eq("customer_id", id)
      .order("created_at"),
    supabaseAdmin
      .from("customer_addresses")
      .select("id, recipient_name, address_line1, address_line2, city, state_or_region, postal_code, country, is_default, created_at")
      .eq("customer_id", id)
      .order("created_at"),
    supabaseAdmin
      .from("referrals")
      .select("id, status")
      .eq("referrer_customer_id", id),
  ]);

  const referralList = referrals ?? [];
  const referralStats = {
    pending: referralList.filter((r) => r.status === "pending").length,
    qualified: referralList.filter((r) => r.status === "qualified").length,
    rewarded: referralList.filter((r) => r.status === "rewarded").length,
  };

  // Who they referred (and on which order), who referred them, and the
  // history behind their balance. A failure here leaves the rest of the page.
  const rewards = await Promise.all([
    customerReferrals(id, [data.customer_email, ...(emails ?? []).map((e) => e.email)], (orders ?? []).map((o) => o.id)),
    creditHistory(id),
  ]).then(([refs, history]) => ({ referrals_made: refs.made, referred_by: refs.referredBy, credit_history: history }))
    .catch((e) => {
      console.error("[admin/customers] referral details:", e instanceof Error ? e.message : e);
      return { referrals_made: null, referred_by: null, credit_history: null };
    });

  return NextResponse.json({
    customer: {
      ...data,
      orders: orders ?? [],
      customer_emails: emails ?? [],
      customer_phones: phones ?? [],
      customer_addresses: addresses ?? [],
      referral_stats: referralStats,
      ...rewards,
    },
  });
}

// PATCH /api/admin/customers/[id] — update any customer fields
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const body = await req.json().catch(() => ({})) as {
    status?: string;
    notes?: string;
    customer_name?: string;
    customer_email?: string;
    customer_phone?: string;
    primaryAddressId?: string;
  };

  // Handle primary address change separately (no customers row update needed)
  if (body.primaryAddressId !== undefined) {
    await supabaseAdmin
      .from("customer_addresses")
      .update({ is_default: false })
      .eq("customer_id", id);
    await supabaseAdmin
      .from("customer_addresses")
      .update({ is_default: true })
      .eq("id", body.primaryAddressId)
      .eq("customer_id", id);
    return NextResponse.json({ ok: true });
  }

  const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };

  if (body.status !== undefined) {
    if (!VALID_STATUSES.includes(body.status)) {
      return NextResponse.json({ error: "Invalid status." }, { status: 400 });
    }
    updates.status = body.status;
  }
  if (body.notes !== undefined) updates.notes = body.notes?.trim() || null;
  if (body.customer_name !== undefined) updates.customer_name = body.customer_name.trim();
  if (body.customer_email !== undefined) {
    const nextEmail = body.customer_email.trim().toLowerCase();
    // An activated customer account signs in with this email; editing it here
    // would silently desync it from the sign-in identity. Those changes go
    // through Customer Accounts → email change (audited, sessions revoked).
    const { data: current } = await supabaseAdmin
      .from("customers")
      .select("customer_email, auth_user_id")
      .eq("id", id)
      .maybeSingle();
    if (current?.auth_user_id && current.customer_email.trim().toLowerCase() !== nextEmail) {
      return NextResponse.json(
        { error: "This customer has an activated account. Change their email from Customer Accounts so their sign-in stays in sync." },
        { status: 409 },
      );
    }
    updates.customer_email = nextEmail;
  }
  if (body.customer_phone !== undefined) updates.customer_phone = body.customer_phone?.trim() || null;

  const { data, error } = await supabaseAdmin
    .from("customers")
    .update(updates)
    .eq("id", id)
    .select("id, customer_name, customer_email, customer_phone, status, notes, updated_at")
    .single();

  if (error) {
    const msg = error.code === "23505" ? "A customer with this email already exists." : error.message;
    return NextResponse.json({ error: msg }, { status: 400 });
  }

  return NextResponse.json({ customer: data });
}
