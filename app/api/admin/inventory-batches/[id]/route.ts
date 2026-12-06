import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { isCurrency, validateExchangeRate } from "@/lib/inventory-investments/money";
import { auditInventory, productHasOrders } from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  const [{ data: batch, error }, { data: items }] = await Promise.all([
    supabaseAdmin
      .from("inventory_batches")
      .select("*")
      .eq("id", id)
      .single(),
    supabaseAdmin
      .from("inventory_batch_items")
      .select("id, product_id, assigned_inventory_cost_usd, item_expense_usd, allocation_method, notes, created_at, products(id, name, images)")
      .eq("batch_id", id)
      .order("created_at"),
  ]);

  if (error || !batch) return NextResponse.json({ error: "Not found." }, { status: 404 });
  return NextResponse.json({ batch, items: items ?? [] });
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const allowed = [
    "name", "batch_code", "vendor", "purchase_date", "received_date", "status",
    "goods_cost_usd", "freight_cost_usd", "insurance_cost_usd", "duties_cost_usd",
    "certification_cost_usd", "misc_cost_usd", "notes",
    "partner_payment_usd", "payment_to_partner_usd", "item_count",
    // migration_134 — Inventory Investments
    "sourcing_trip_id", "description", "country", "purchase_date_end",
    "default_currency", "default_exchange_rate", "shared_expense_allocation_method",
  ];

  const { data: before } = await supabaseAdmin.from("inventory_batches").select("*").eq("id", id).maybeSingle();
  if (!before) return NextResponse.json({ error: "Not found." }, { status: 404 });

  if ("default_currency" in body && body.default_currency && !isCurrency(body.default_currency)) {
    return NextResponse.json({ error: "Unsupported currency." }, { status: 400 });
  }
  if ("default_exchange_rate" in body && body.default_exchange_rate != null && body.default_exchange_rate !== "") {
    const err = validateExchangeRate(body.default_exchange_rate);
    if (err) return NextResponse.json({ error: err }, { status: 400 });
  }
  if ("shared_expense_allocation_method" in body && !["equal", "proportional", "manual"].includes(String(body.shared_expense_allocation_method))) {
    return NextResponse.json({ error: "Invalid allocation method." }, { status: 400 });
  }
  // Self-sourced goods cost is derived from item costs (kept in sync server-side).
  if (before.sourcing_type === "self_sourced_batch") delete body.goods_cost_usd;

  const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
  for (const key of allowed) {
    if (key in body) {
      const val = body[key];
      if (key === "item_count") {
        const n = val != null ? parseInt(String(val), 10) : NaN;
        update[key] = isNaN(n) || n <= 0 ? null : n;
      } else {
        update[key] = typeof val === "string" ? (val.trim() || null) : val;
      }
    }
  }
  if ("archived" in body) update.archived_at = body.archived ? new Date().toISOString() : null;

  const { data, error } = await supabaseAdmin
    .from("inventory_batches")
    .update(update)
    .eq("id", id)
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const changedKeys = Object.keys(update).filter((k) => k !== "updated_at");
  await auditInventory(
    "archived_at" in update ? (update.archived_at ? "inventory_batch.archived" : "inventory_batch.restored") : "inventory_batch.updated",
    "inventory_batch", id,
    Object.fromEntries(changedKeys.map((k) => [k, (before as Record<string, unknown>)[k]])),
    Object.fromEntries(changedKeys.map((k) => [k, update[k]])),
    { reason: typeof body.reason === "string" ? body.reason.slice(0, 500) : null }
  );
  return NextResponse.json({ batch: data });
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  // Deleting a batch cascades to its units. Refuse when any unit's product
  // has order history — those costs back historical financial reporting,
  // so the batch must be archived instead.
  const { data: units } = await supabaseAdmin.from("inventory_batch_items").select("product_id").eq("batch_id", id);
  for (const u of units ?? []) {
    if (await productHasOrders(u.product_id)) {
      return NextResponse.json(
        { error: "This batch has products with order history. Archive it instead of deleting so past financials stay intact." },
        { status: 409 }
      );
    }
  }
  const { data: before } = await supabaseAdmin.from("inventory_batches").select("*").eq("id", id).maybeSingle();
  const { error } = await supabaseAdmin.from("inventory_batches").delete().eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("inventory_batch.deleted", "inventory_batch", id, { batch: before, units }, null);
  return NextResponse.json({ ok: true });
}
