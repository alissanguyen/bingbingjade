import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { auditInventory, productLinkConflict } from "@/lib/inventory-investments/service";
import { loadSettings } from "@/lib/inventory-investments/load";
import { BATCH_ITEM_SELECT as ITEM_SELECT, shapeBatchItem } from "@/lib/inventory-investments/batch-items";

export const dynamic = "force-dynamic";

const METHODS = ["manual", "proportional", "equal", "legacy"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function money(v: unknown, fallback: number): number | null {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

/**
 * POST /api/admin/inventory-batches/[id]/items
 *
 * Single: { certificate_id, product_id?, item_name?, ... }  (existing shape)
 * Bulk:   { items: [{ client_row_id, certificate_id, item_name?, ... }] }
 *
 * Defaults for new units (never applied to existing rows):
 *   allocation_method → "proportional"
 *   item_expense_usd  → the configured default selling expense ($20),
 *                       an estimated shipping + packaging cost when sold.
 *                       An explicit 0 is kept as 0.
 * Bulk inserts are one statement (all-or-nothing) and idempotent per
 * client_row_id, so a retried submit can't duplicate units.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: batch_id } = await params;
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const { data: batch } = await supabaseAdmin.from("inventory_batches").select("id, sourcing_type").eq("id", batch_id).maybeSingle();
  if (!batch) return NextResponse.json({ error: "Batch not found." }, { status: 404 });
  if (batch.sourcing_type === "self_sourced_batch") {
    return NextResponse.json({ error: "Add items to a self-sourced batch from its Inventory Investments page." }, { status: 400 });
  }

  const settings = await loadSettings();
  const defaultExpense = settings.fixedSellingUsd;
  const bulk = Array.isArray(body.items);
  const raw = (bulk ? body.items : [body]) as Record<string, unknown>[];
  if (raw.length === 0) return NextResponse.json({ error: "No items." }, { status: 400 });
  if (raw.length > 200) return NextResponse.json({ error: "At most 200 items per save." }, { status: 400 });

  const rowErrors: { index: number; errors: string[] }[] = [];
  const inserts = raw.map((r, index) => {
    const errors: string[] = [];
    const certificate_id = (r.certificate_id as string | undefined)?.trim();
    if (!certificate_id) errors.push("certificate_id is required.");
    const method = (r.allocation_method as string | undefined) || "proportional";
    if (!METHODS.includes(method)) errors.push("Invalid allocation method.");
    const expense = money(r.item_expense_usd, defaultExpense);
    if (expense === null) errors.push("Item expense must be zero or positive.");
    const assigned = money(r.assigned_inventory_cost_usd, 0);
    if (assigned === null) errors.push("Assigned cost must be zero or positive.");
    const planned = money(r.planned_retail_price_usd, -1);
    if (planned === null) errors.push("Planned retail must be zero or positive.");
    if (bulk && !(typeof r.client_row_id === "string" && UUID.test(r.client_row_id))) errors.push("Missing client_row_id.");
    if (errors.length) rowErrors.push({ index, errors });
    return {
      batch_id,
      product_id: (r.product_id as string) || null,
      item_name: (r.item_name as string | undefined)?.trim() || null,
      assigned_inventory_cost_usd: assigned ?? 0,
      item_expense_usd: expense ?? 0,
      allocation_method: method,
      planned_retail_price_usd: planned !== null && planned >= 0 ? planned : null,
      notes: (r.notes as string | undefined)?.trim() || null,
      certificate_id,
      ...(bulk ? { client_row_id: r.client_row_id } : {}),
    };
  });
  if (rowErrors.length) {
    return NextResponse.json({ error: bulk ? "Some rows are invalid — nothing was saved." : rowErrors[0].errors.join(" "), rowErrors }, { status: 400 });
  }

  const productIds = inserts.map((r) => r.product_id).filter((p): p is string => !!p);
  const conflict = await productLinkConflict(productIds);
  if (conflict) return NextResponse.json({ error: conflict }, { status: 409 });

  let toInsert = inserts;
  let skipped = 0;
  if (bulk) {
    const { data: existing } = await supabaseAdmin.from("inventory_batch_items").select("client_row_id").in("client_row_id", inserts.map((r) => r.client_row_id as string));
    const seen = new Set((existing ?? []).map((e) => e.client_row_id));
    toInsert = inserts.filter((r) => !seen.has(r.client_row_id as string));
    skipped = inserts.length - toInsert.length;
  }

  let data: Record<string, unknown>[] = [];
  if (toInsert.length) {
    const res = await supabaseAdmin.from("inventory_batch_items").insert(toInsert).select(ITEM_SELECT);
    if (res.error) {
      // migration_134 unique index: one product → one active investment unit.
      if (res.error.code === "23505") {
        return NextResponse.json({ error: "That product is already linked to an inventory batch or self-sourced item. Remove it there first so its cost isn't counted twice." }, { status: 409 });
      }
      return NextResponse.json({ error: res.error.message }, { status: 500 });
    }
    data = (res.data ?? []) as unknown as Record<string, unknown>[];
    await auditInventory(bulk ? "inventory_batch.items_added" : "inventory_batch.item_added", "inventory_batch", batch_id, null, toInsert, { count: toInsert.length });
  }

  const shaped = await Promise.all((data as unknown as import("@/lib/inventory-investments/batch-items").BatchItemRow[]).map(shapeBatchItem));
  if (bulk) return NextResponse.json({ items: shaped, skippedExisting: skipped }, { status: 201 });
  return NextResponse.json({ item: shaped[0] }, { status: 201 });
}

/**
 * PATCH /api/admin/inventory-batches/[id]/items — bulk update
 * { item_ids: string[], item_expense_usd?, allocation_method? }
 * One statement, scoped to this batch. The UI confirms before overwriting
 * values that differ (customized values).
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id: batch_id } = await params;
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const ids = Array.isArray(body.item_ids) ? (body.item_ids as unknown[]).filter((x): x is string => typeof x === "string" && UUID.test(x)) : [];
  if (ids.length === 0) return NextResponse.json({ error: "Select at least one item." }, { status: 400 });

  const update: Record<string, unknown> = {};
  if ("item_expense_usd" in body) {
    const v = money(body.item_expense_usd, 0);
    if (v === null || body.item_expense_usd === "" || body.item_expense_usd === null) return NextResponse.json({ error: "Item expense must be zero or positive." }, { status: 400 });
    update.item_expense_usd = v;
  }
  if ("allocation_method" in body) {
    if (!METHODS.includes(String(body.allocation_method))) return NextResponse.json({ error: "Invalid allocation method." }, { status: 400 });
    update.allocation_method = body.allocation_method;
  }
  if ("allocation_reference_price_usd" in body) {
    const raw = body.allocation_reference_price_usd;
    if (raw === null || raw === "") update.allocation_reference_price_usd = null;
    else {
      const v = money(raw, 0);
      if (v === null || v <= 0) return NextResponse.json({ error: "Reference price must be a positive amount." }, { status: 400 });
      update.allocation_reference_price_usd = v;
    }
  }
  if ("allocation_locked" in body) update.allocation_locked = body.allocation_locked === true;
  if ("planned_retail_price_usd" in body) {
    const raw = body.planned_retail_price_usd;
    if (raw === null || raw === "") update.planned_retail_price_usd = null;
    else {
      const v = money(raw, 0);
      if (v === null || v <= 0) return NextResponse.json({ error: "Planned retail must be a positive amount." }, { status: 400 });
      update.planned_retail_price_usd = v;
    }
  }
  if (Object.keys(update).length === 0) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
  const batchId = batch_id;

  // Cost-affecting edits are frozen once the batch allocation is finalized / locked.
  const COST_FIELDS = ["assigned_inventory_cost_usd", "allocation_method", "allocation_reference_price_usd", "allocation_locked"];
  if (COST_FIELDS.some((f) => f in update)) {
    const { data: b } = await supabaseAdmin.from("inventory_batches").select("allocation_status").eq("id", batchId).maybeSingle();
    if (b && (b.allocation_status === "finalized" || b.allocation_status === "locked")) {
      return NextResponse.json({ error: `This batch's cost allocation is ${b.allocation_status}. Reopen it (with a reason) before changing costs, methods or reference prices.` }, { status: 409 });
    }
  }

  const { data: before } = await supabaseAdmin.from("inventory_batch_items").select("id, item_expense_usd, allocation_method").eq("batch_id", batch_id).in("id", ids);
  const { data, error } = await supabaseAdmin
    .from("inventory_batch_items")
    .update({ ...update, updated_at: new Date().toISOString() })
    .eq("batch_id", batch_id)
    .in("id", ids)
    .select("id, item_expense_usd, allocation_method, allocation_reference_price_usd, allocation_locked, planned_retail_price_usd");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("inventory_batch.items_bulk_updated", "inventory_batch", batch_id, before, update, { count: data?.length ?? 0 });
  return NextResponse.json({ items: data ?? [] });
}
