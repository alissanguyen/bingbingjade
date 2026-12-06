/**
 * POST   /api/admin/inventory-investments/items/[id]/expenses
 *   Add an item-level expense (certification, polishing, setting…) with an
 *   explicit accounting classification: capitalized (landed cost / COGS),
 *   selling, or operating. Foreign-currency amounts store the original,
 *   the rate and a USD snapshot.
 * DELETE /api/admin/inventory-investments/items/[id]/expenses?expenseId=…
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { loadSettings } from "@/lib/inventory-investments/load";
import { convertToUsdCents, isCurrency, validateAmount, validateExchangeRate } from "@/lib/inventory-investments/money";
import { auditInventory, EXPENSE_CLASSIFICATIONS, EXPENSE_TYPES } from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const expenseType = String(body.expense_type ?? "other");
  const classification = String(body.classification ?? "capitalized");
  const currency = String(body.currency ?? "USD");
  const amount = String(body.amount_original ?? "").trim();
  const errors: string[] = [];
  if (!(EXPENSE_TYPES as readonly string[]).includes(expenseType)) errors.push("Unknown expense type.");
  if (!(EXPENSE_CLASSIFICATIONS as readonly string[]).includes(classification)) errors.push("Unknown classification.");
  if (!isCurrency(currency)) errors.push("Unsupported currency.");
  const amountErr = amount === "" ? "Amount is required." : validateAmount(amount);
  if (amountErr) errors.push(amountErr);

  let rate = 1;
  if (isCurrency(currency) && currency !== "USD") {
    const settings = await loadSettings();
    const raw = body.exchange_rate ?? (currency === "CNY" ? settings.cnyPerUsd : settings.vndPerUsd);
    const rateErr = validateExchangeRate(raw, currency);
    if (rateErr) errors.push(rateErr); else rate = Number(raw);
  }
  const expenseDate = typeof body.expense_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.expense_date) ? body.expense_date : null;
  if (errors.length) return NextResponse.json({ error: errors.join(" ") }, { status: 400 });

  const { data: item } = await supabaseAdmin.from("inventory_batch_items").select("id").eq("id", id).maybeSingle();
  if (!item) return NextResponse.json({ error: "Not found." }, { status: 404 });

  const usdCents = convertToUsdCents(amount, currency as "CNY" | "VND" | "USD", rate);
  const insert = {
    item_id: id,
    expense_type: expenseType,
    classification,
    description: typeof body.description === "string" ? body.description.trim() || null : null,
    currency,
    amount_original: Number(amount.replace(/,/g, "")),
    exchange_rate: rate,
    amount_usd: usdCents / 100,
    expense_date: expenseDate,
  };
  const { data, error } = await supabaseAdmin.from("inventory_item_expenses").insert(insert).select("*").single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("inventory_item.expense_added", "inventory_item", id, null, data);
  return NextResponse.json({ expense: data }, { status: 201 });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const expenseId = req.nextUrl.searchParams.get("expenseId");
  if (!expenseId) return NextResponse.json({ error: "expenseId is required." }, { status: 400 });

  const { data: before } = await supabaseAdmin.from("inventory_item_expenses").select("*").eq("id", expenseId).eq("item_id", id).maybeSingle();
  if (!before) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const { error } = await supabaseAdmin.from("inventory_item_expenses").delete().eq("id", expenseId).eq("item_id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("inventory_item.expense_removed", "inventory_item", id, before, null);
  return NextResponse.json({ ok: true });
}
