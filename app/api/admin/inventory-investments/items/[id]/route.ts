/**
 * PATCH  /api/admin/inventory-investments/items/[id]
 *   Update a self-sourced unit: purchase detail, rate / actual-USD
 *   corrections, product link / unlink, transfer between individual and
 *   self-sourced batches, disposition (write-off etc.), archive / restore.
 *   Optional `reason` is stored in the audit log with before/after values.
 *
 * DELETE /api/admin/inventory-investments/items/[id]
 *   Hard delete — only for records with no order history. Anything that
 *   has ever sold must be archived instead so historical reporting holds.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { ITEM_COLUMNS } from "@/lib/inventory-investments/load";
import {
  auditInventory, productHasOrders, productLinkConflict, syncSelfSourcedBatchGoods, validateItemPayload, withAssignedCost,
} from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const { data: before } = await supabaseAdmin.from("inventory_batch_items").select(ITEM_COLUMNS).eq("id", id).maybeSingle();
  if (!before) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const prev = before as unknown as Record<string, unknown>;

  const { data, errors } = validateItemPayload(body, "update");
  if (errors.length) return NextResponse.json({ error: errors.join(" ") }, { status: 400 });

  // Archive / restore
  if ("archived" in body) data.archived_at = body.archived ? new Date().toISOString() : null;

  // Supplier-batch units are managed on the supplier batch page; only
  // lifecycle fields may change here so their allocation isn't disturbed.
  const prevBatchId = prev.batch_id as string | null;
  let prevBatchType: string | null = null;
  if (prevBatchId) {
    const { data: pb } = await supabaseAdmin.from("inventory_batches").select("sourcing_type").eq("id", prevBatchId).maybeSingle();
    prevBatchType = pb?.sourcing_type ?? null;
  }
  if (prevBatchType === "supplier_batch") {
    const allowed = new Set(["disposition", "disposition_date", "disposition_recovery_usd", "disposition_notes", "category", "item_name", "planned_retail_price_usd", "target_margin_pct", "received_date", "archived_at"]);
    for (const k of Object.keys(data)) if (!allowed.has(k)) delete data[k];
  }

  // Transfer: only between individual (null) and self-sourced batches.
  if ("batch_id" in data && data.batch_id !== prevBatchId) {
    if (prevBatchType === "supplier_batch") return NextResponse.json({ error: "Supplier batch units can't be transferred." }, { status: 400 });
    if (data.batch_id) {
      const { data: target } = await supabaseAdmin.from("inventory_batches").select("sourcing_type, archived_at, purchase_date").eq("id", data.batch_id as string).maybeSingle();
      if (!target || target.sourcing_type !== "self_sourced_batch") return NextResponse.json({ error: "Items can only move into a self-sourced batch." }, { status: 400 });
      if (target.archived_at) return NextResponse.json({ error: "Target batch is archived." }, { status: 400 });
      // Keep the unit's ORIGINAL purchase date on the row so the transfer never rewrites history.
      if (!prev.purchase_date && !data.purchase_date && prevBatchId) {
        const { data: pb } = await supabaseAdmin.from("inventory_batches").select("purchase_date").eq("id", prevBatchId).maybeSingle();
        data.purchase_date = pb?.purchase_date ?? null;
      }
    } else if (!prev.purchase_date && prevBatchId) {
      const { data: pb } = await supabaseAdmin.from("inventory_batches").select("purchase_date").eq("id", prevBatchId).maybeSingle();
      data.purchase_date = pb?.purchase_date ?? null;
    }
    // A manual shared allocation belonged to the old batch's pool.
    data.manual_shared_allocation_usd = null;
  }

  // Product link change → duplicate-cost guard.
  if ("product_id" in data && data.product_id && data.product_id !== prev.product_id) {
    const conflict = await productLinkConflict([data.product_id as string], id);
    if (conflict) return NextResponse.json({ error: conflict }, { status: 409 });
  }
  // Restoring an archived unit must not collide with a newer link.
  if (data.archived_at === null && prev.archived_at && prev.product_id) {
    const conflict = await productLinkConflict([prev.product_id as string], id);
    if (conflict) return NextResponse.json({ error: conflict }, { status: 409 });
  }

  if (data.disposition === null) {
    data.disposition_date = null;
    data.disposition_recovery_usd = 0;
  } else if (data.disposition && !data.disposition_date && !prev.disposition_date) {
    data.disposition_date = new Date().toISOString().slice(0, 10);
  }

  if (Object.keys(data).length === 0) return NextResponse.json({ error: "No fields to update." }, { status: 400 });

  const update = prevBatchType === "supplier_batch"
    ? data
    : withAssignedCost({ ...prev, ...data });
  const changed = Object.fromEntries(Object.entries(update).filter(([k, v]) => k in data || (k === "assigned_inventory_cost_usd" && v !== prev[k]) || k === "allocation_method" && v !== prev[k]));
  changed.updated_at = new Date().toISOString();

  const { data: after, error } = await supabaseAdmin
    .from("inventory_batch_items")
    .update(changed)
    .eq("id", id)
    .select(ITEM_COLUMNS)
    .single();
  if (error) {
    const msg = error.code === "23505" ? "That product is already linked to another inventory record." : error.message;
    return NextResponse.json({ error: msg }, { status: error.code === "23505" ? 409 : 500 });
  }

  await syncSelfSourcedBatchGoods(prevBatchId);
  if ((after as unknown as Record<string, unknown>).batch_id !== prevBatchId) await syncSelfSourcedBatchGoods((after as unknown as Record<string, unknown>).batch_id as string | null);

  const action =
    "batch_id" in data && data.batch_id !== prevBatchId ? "inventory_item.transferred"
    : "product_id" in data && data.product_id !== prev.product_id ? (data.product_id ? "inventory_item.product_linked" : "inventory_item.product_unlinked")
    : "archived_at" in data ? (data.archived_at ? "inventory_item.archived" : "inventory_item.restored")
    : "disposition" in data && data.disposition !== prev.disposition ? "inventory_item.disposition_changed"
    : "inventory_item.updated";
  const previousValue = Object.fromEntries(Object.keys(changed).filter((k) => k !== "updated_at").map((k) => [k, prev[k]]));
  await auditInventory(action, "inventory_item", id, previousValue, changed, { reason: typeof body.reason === "string" ? body.reason.slice(0, 500) : null });

  return NextResponse.json({ item: after });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;

  const { data: row } = await supabaseAdmin.from("inventory_batch_items").select(ITEM_COLUMNS).eq("id", id).maybeSingle();
  if (!row) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const r = row as unknown as Record<string, unknown>;
  if (await productHasOrders(r.product_id as string | null)) {
    return NextResponse.json({ error: "This unit's product has order history — archive it instead of deleting so past financials stay intact." }, { status: 409 });
  }
  const { error } = await supabaseAdmin.from("inventory_batch_items").delete().eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await syncSelfSourcedBatchGoods(r.batch_id as string | null);
  await auditInventory("inventory_item.deleted", "inventory_item", id, r, null);
  return NextResponse.json({ ok: true });
}
