import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { auditInventory, productLinkConflict } from "@/lib/inventory-investments/service";
import { BATCH_ITEM_ALLOCATION_SELECT, BATCH_ITEM_SELECT as SELECT, shapeBatchItem } from "@/lib/inventory-investments/batch-items";

export const dynamic = "force-dynamic";

const METHODS = ["manual", "proportional", "equal", "legacy"];

/**
 * PATCH /api/admin/inventory-batches/[id]/items/[itemId]
 *
 * Edits one inventory unit in place — the row (inventory id, purchase
 * history, audit trail) is never recreated. Product link / unlink / replace
 * goes through the same one-product-one-unit guard as everywhere else.
 * Only fields present in the body change; nothing else is reset (editing
 * the product never touches item expense or allocation method).
 * planned_retail_price_usd is internal — the public product price is never changed here.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; itemId: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: batchId, itemId } = await params;
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const nonNeg = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null; };
  const update: Record<string, unknown> = {};
  if ("assigned_inventory_cost_usd" in body) {
    const v = nonNeg(body.assigned_inventory_cost_usd);
    if (v === null) return NextResponse.json({ error: "Assigned cost must be zero or positive." }, { status: 400 });
    update.assigned_inventory_cost_usd = v;
  }
  if ("item_expense_usd" in body) {
    const v = nonNeg(body.item_expense_usd);
    if (v === null) return NextResponse.json({ error: "Item expense must be zero or positive." }, { status: 400 });
    update.item_expense_usd = v;
  }
  if ("planned_retail_price_usd" in body) {
    if (body.planned_retail_price_usd === null || body.planned_retail_price_usd === "") update.planned_retail_price_usd = null;
    else {
      const v = nonNeg(body.planned_retail_price_usd);
      if (v === null) return NextResponse.json({ error: "Planned retail must be zero or positive." }, { status: 400 });
      update.planned_retail_price_usd = v;
    }
  }
  if ("allocation_method" in body) {
    if (!METHODS.includes(String(body.allocation_method))) return NextResponse.json({ error: "Invalid allocation method." }, { status: 400 });
    update.allocation_method = body.allocation_method;
  }
  if ("allocation_reference_price_usd" in body) {
    if (body.allocation_reference_price_usd === null || body.allocation_reference_price_usd === "") update.allocation_reference_price_usd = null;
    else {
      const v = nonNeg(body.allocation_reference_price_usd);
      if (v === null || v === 0) return NextResponse.json({ error: "Allocation reference price must be a positive amount." }, { status: 400 });
      update.allocation_reference_price_usd = v;
    }
  }
  if ("allocation_locked" in body) update.allocation_locked = body.allocation_locked === true;
  if ("notes"     in body) update.notes     = (body.notes as string | undefined)?.trim() || null;
  if ("item_name" in body) update.item_name = (body.item_name as string | undefined)?.trim() || null;
  if ("certificate_id" in body) {
    const cert = (body.certificate_id as string | undefined)?.trim();
    if (!cert) return NextResponse.json({ error: "certificate_id cannot be empty." }, { status: 400 });
    update.certificate_id = cert;
  }
  if ("product_id" in body) {
    const pid = (body.product_id as string | null) || null;
    if (pid) {
      const conflict = await productLinkConflict([pid], itemId);
      if (conflict) return NextResponse.json({ error: conflict }, { status: 409 });
    }
    update.product_id = pid;
  }

  if (Object.keys(update).length === 0) return NextResponse.json({ error: "No fields to update." }, { status: 400 });

  // Cost-affecting edits are frozen once the batch allocation is finalized / locked.
  const COST_FIELDS = ["assigned_inventory_cost_usd", "allocation_method", "allocation_reference_price_usd", "allocation_locked"];
  if (COST_FIELDS.some((f) => f in update)) {
    const { data: b } = await supabaseAdmin.from("inventory_batches").select("allocation_status").eq("id", batchId).maybeSingle();
    if (b && (b.allocation_status === "finalized" || b.allocation_status === "locked")) {
      return NextResponse.json({ error: `This batch's cost allocation is ${b.allocation_status}. Reopen it (with a reason) before changing costs, methods or reference prices.` }, { status: 409 });
    }
  }

  const { data: before } = await supabaseAdmin
    .from("inventory_batch_items")
    .select("id, batch_id, product_id, assigned_inventory_cost_usd, item_expense_usd, allocation_method, notes, certificate_id, item_name, planned_retail_price_usd")
    .eq("id", itemId)
    .maybeSingle();
  if (!before || before.batch_id !== batchId) return NextResponse.json({ error: "Not found." }, { status: 404 });

  const { data, error } = await supabaseAdmin
    .from("inventory_batch_items")
    .update({ ...update, updated_at: new Date().toISOString() })
    .eq("id", itemId)
    .select(SELECT)
    .single();

  if (error) {
    if (error.code === "23505") return NextResponse.json({ error: "That product is already linked to another inventory record." }, { status: 409 });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  const action = "product_id" in update && update.product_id !== before.product_id
    ? (update.product_id ? (before.product_id ? "inventory_batch.item_product_replaced" : "inventory_batch.item_product_linked") : "inventory_batch.item_product_unlinked")
    : "inventory_batch.item_updated";
  await auditInventory(action, "inventory_item", itemId, before, update, { reason: typeof body.reason === "string" ? body.reason.slice(0, 500) : null });
  const { data: alloc } = await supabaseAdmin.from("inventory_batch_items").select(BATCH_ITEM_ALLOCATION_SELECT).eq("id", itemId).maybeSingle();
  return NextResponse.json({ item: { ...(await shapeBatchItem(data as unknown as import("@/lib/inventory-investments/batch-items").BatchItemRow)), ...((alloc as object | null) ?? {}) } });
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string; itemId: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { itemId } = await params;
  // Removing a unit from a supplier batch returns its assigned cost to the
  // batch's unallocated pool (the batch total is unchanged), so nothing is
  // lost — but the change is audited.
  const { data: before } = await supabaseAdmin.from("inventory_batch_items").select("*").eq("id", itemId).maybeSingle();
  const { error } = await supabaseAdmin.from("inventory_batch_items").delete().eq("id", itemId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("inventory_batch.item_removed", "inventory_item", itemId, before, null);
  return NextResponse.json({ ok: true });
}
