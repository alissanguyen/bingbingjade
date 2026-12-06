/**
 * Trip expenses live in business_expenses (the existing expense ledger) —
 * a trip only links to them, so nothing is entered twice and the Full
 * Accounting P&L keeps counting each expense exactly once.
 *
 * POST   { expense_date, amount_usd, trip_expense_type, vendor?, notes?, business_use_percent? }
 *        → creates a business expense linked to the trip
 * POST   { link_expense_id } → links an existing business expense
 * DELETE ?expenseId=… → unlinks (the expense itself is kept)
 *
 * business_use_percent keeps the personal share of mixed-purpose costs out
 * of trip metrics (deductible_amount_usd is what trips count).
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { validateAmount } from "@/lib/inventory-investments/money";
import { auditInventory, TRIP_EXPENSE_TYPES } from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

// Map trip expense types onto the existing business_expenses.category set.
const CATEGORY_FOR: Record<string, string> = {
  international_shipping: "shipping",
  translator: "professional_services",
  sourcing_assistant: "professional_services",
  certification: "professional_services",
};

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const { data: trip } = await supabaseAdmin.from("sourcing_trips").select("id").eq("id", id).maybeSingle();
  if (!trip) return NextResponse.json({ error: "Trip not found." }, { status: 404 });

  if (typeof body.link_expense_id === "string") {
    const { data: exp } = await supabaseAdmin.from("business_expenses").select("id, sourcing_trip_id").eq("id", body.link_expense_id).maybeSingle();
    if (!exp) return NextResponse.json({ error: "Expense not found." }, { status: 404 });
    if (exp.sourcing_trip_id && exp.sourcing_trip_id !== id) return NextResponse.json({ error: "That expense is already linked to another trip." }, { status: 409 });
    const type = TRIP_EXPENSE_TYPES.includes(body.trip_expense_type as never) ? body.trip_expense_type : "other";
    const { error } = await supabaseAdmin.from("business_expenses").update({ sourcing_trip_id: id, trip_expense_type: type, updated_at: new Date().toISOString() }).eq("id", exp.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    await auditInventory("sourcing_trip.expense_linked", "sourcing_trip", id, null, { expense_id: exp.id });
    return NextResponse.json({ ok: true });
  }

  const errors: string[] = [];
  const type = String(body.trip_expense_type ?? "");
  if (!(TRIP_EXPENSE_TYPES as readonly string[]).includes(type)) errors.push("Choose an expense type.");
  const amountErr = validateAmount(body.amount_usd, "Amount");
  if (amountErr || Number(body.amount_usd) <= 0) errors.push(amountErr ?? "Amount must be greater than zero.");
  const date = typeof body.expense_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.expense_date) ? body.expense_date : null;
  if (!date) errors.push("Expense date is required.");
  const pct = body.business_use_percent === undefined || body.business_use_percent === "" ? 100 : Number(body.business_use_percent);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) errors.push("Business use % must be 0–100.");
  if (errors.length) return NextResponse.json({ error: errors.join(" ") }, { status: 400 });

  const insert = {
    expense_date: date,
    vendor: typeof body.vendor === "string" ? body.vendor.trim() || null : null,
    category: CATEGORY_FOR[type] ?? "other",
    amount_usd: Math.round(Number(body.amount_usd) * 100) / 100,
    business_use_percent: pct,
    notes: typeof body.notes === "string" ? body.notes.trim() || null : null,
    sourcing_trip_id: id,
    trip_expense_type: type,
  };
  const { data, error } = await supabaseAdmin.from("business_expenses").insert(insert).select("*").single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("sourcing_trip.expense_added", "sourcing_trip", id, null, data);
  return NextResponse.json({ expense: data }, { status: 201 });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const expenseId = req.nextUrl.searchParams.get("expenseId");
  if (!expenseId) return NextResponse.json({ error: "expenseId is required." }, { status: 400 });
  const { error } = await supabaseAdmin
    .from("business_expenses")
    .update({ sourcing_trip_id: null, trip_expense_type: null, updated_at: new Date().toISOString() })
    .eq("id", expenseId)
    .eq("sourcing_trip_id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("sourcing_trip.expense_unlinked", "sourcing_trip", id, { expense_id: expenseId }, null);
  return NextResponse.json({ ok: true });
}
