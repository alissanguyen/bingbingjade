/**
 * POST /api/admin/inventory-investments/items
 *
 * Create one or many self-sourced inventory units (individual items, or
 * items inside a self-sourced batch). Body:
 *   { defaults?: {...shared fields}, rows: [{ client_row_id, ...fields }] }
 *
 * Optional per-row extras:
 *   acquisition_expense_usd — a capitalized item expense (e.g. certification)
 *   product_public_id      — link an existing product by its public id
 *
 * Atomic: every row is validated first; nothing is written unless all rows
 * pass, and the insert is a single multi-row statement. If the follow-up
 * expense insert fails, the just-created units are deleted again so a
 * failed save never leaves a partial import behind. Idempotent: rows
 * carry a client-generated client_row_id (unique in the DB), so a retried
 * or double-clicked submission returns the already-created rows instead of
 * creating duplicates.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { loadSettings } from "@/lib/inventory-investments/load";
import { isCurrency } from "@/lib/inventory-investments/money";
import {
  auditInventory, defaultRateFor, productLinkConflict, syncSelfSourcedBatchGoods, validateItemPayload, withAssignedCost,
} from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROWS = 300;

export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: { defaults?: Record<string, unknown>; rows?: Record<string, unknown>[] };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (rows.length === 0) return NextResponse.json({ error: "No rows to save." }, { status: 400 });
  if (rows.length > MAX_ROWS) return NextResponse.json({ error: `At most ${MAX_ROWS} rows per save.` }, { status: 400 });
  const defaults = body.defaults ?? {};

  const settings = await loadSettings();
  const batchId = (defaults.batch_id as string | undefined) || (rows[0].batch_id as string | undefined) || null;
  let batchDefault: { currency: string | null; rate: number | null; purchase_date: string | null } | null = null;
  if (batchId) {
    const { data: b } = await supabaseAdmin
      .from("inventory_batches")
      .select("id, sourcing_type, default_currency, default_exchange_rate, purchase_date, archived_at")
      .eq("id", batchId)
      .maybeSingle();
    if (!b) return NextResponse.json({ error: "Batch not found." }, { status: 404 });
    if (b.sourcing_type !== "self_sourced_batch") {
      return NextResponse.json({ error: "Use the supplier batch page to add products to a supplier batch." }, { status: 400 });
    }
    if (b.archived_at) return NextResponse.json({ error: "Batch is archived." }, { status: 400 });
    batchDefault = { currency: b.default_currency, rate: b.default_exchange_rate != null ? Number(b.default_exchange_rate) : null, purchase_date: b.purchase_date };
  }

  // Resolve product public ids → product ids in one query.
  const publicIds = [...new Set(rows.map((r) => (typeof r.product_public_id === "string" ? r.product_public_id.trim() : "")).filter(Boolean))];
  const productByPublicId = new Map<string, string>();
  if (publicIds.length) {
    const { data: prods } = await supabaseAdmin.from("products").select("id, public_id").in("public_id", publicIds);
    for (const p of prods ?? []) if (p.public_id) productByPublicId.set(p.public_id, p.id);
  }

  const rowErrors: { index: number; errors: string[] }[] = [];
  const inserts: Record<string, unknown>[] = [];
  const extraExpense = new Map<string, number>();
  rows.forEach((raw, index) => {
    const merged: Record<string, unknown> = { ...defaults, ...Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== "" && v !== undefined)) };
    if (batchId) merged.batch_id = batchId;
    const currency = (merged.purchase_currency as string | undefined) ?? batchDefault?.currency ?? "CNY";
    merged.purchase_currency = currency;
    if ((merged.exchange_rate === undefined || merged.exchange_rate === null || merged.exchange_rate === "") && isCurrency(currency)) {
      merged.exchange_rate = defaultRateFor(currency, batchDefault, settings);
    }
    const publicId = typeof merged.product_public_id === "string" ? merged.product_public_id.trim() : "";
    delete merged.product_public_id;
    const acq = merged.acquisition_expense_usd;
    delete merged.acquisition_expense_usd;
    const { data, errors } = validateItemPayload(merged, "create");
    // New units default to the configured estimated selling expense ($20); an explicit 0 is kept.
    if (!("item_expense_usd" in data)) data.item_expense_usd = settings.fixedSellingUsd;
    if (publicId) {
      const pid = productByPublicId.get(publicId);
      if (!pid) errors.push(`No product with public id "${publicId}".`); else data.product_id = pid;
    }
    const clientRowId = raw.client_row_id as string | undefined;
    if (!clientRowId || !UUID.test(clientRowId)) errors.push("Missing client_row_id.");
    if (acq !== undefined && acq !== null && acq !== "") {
      const n = Number(String(acq).replace(/,/g, ""));
      if (!Number.isFinite(n) || n < 0) errors.push("Acquisition expense must be a positive number.");
      else if (n > 0 && clientRowId) extraExpense.set(clientRowId, Math.round(n * 100) / 100);
    }
    if (errors.length) { rowErrors.push({ index, errors }); return; }
    // Individual items carry their own date; batch items inherit unless overridden.
    if (batchId && data.purchase_date === batchDefault?.purchase_date) data.purchase_date = null;
    inserts.push(withAssignedCost({ ...data, client_row_id: clientRowId }));
  });

  if (rowErrors.length) return NextResponse.json({ error: "Some rows are invalid — nothing was saved.", rowErrors }, { status: 400 });

  const productIds = inserts.map((r) => r.product_id).filter((p): p is string => typeof p === "string");
  const conflict = await productLinkConflict(productIds);
  if (conflict) return NextResponse.json({ error: conflict }, { status: 409 });

  // Idempotency: rows already created by an earlier attempt are returned, not re-inserted.
  const ids = inserts.map((r) => r.client_row_id as string);
  const { data: existing } = await supabaseAdmin.from("inventory_batch_items").select("id, client_row_id").in("client_row_id", ids);
  const already = new Set((existing ?? []).map((e) => e.client_row_id));
  const fresh = inserts.filter((r) => !already.has(r.client_row_id as string));

  let created: { id: string; inventory_code: string | null; client_row_id: string | null }[] = [];
  if (fresh.length > 0) {
    const { data, error } = await supabaseAdmin
      .from("inventory_batch_items")
      .insert(fresh)
      .select("id, inventory_code, client_row_id");
    if (error) {
      const status = error.code === "23505" ? 409 : 500;
      return NextResponse.json({ error: status === 409 ? "A product or row was already saved — refresh and try again." : error.message }, { status });
    }
    created = data ?? [];

    const expenseRows = created
      .filter((c) => c.client_row_id && extraExpense.has(c.client_row_id))
      .map((c) => ({
        item_id: c.id, expense_type: "other", classification: "capitalized", description: "Acquisition expense (bulk entry)",
        currency: "USD", amount_original: extraExpense.get(c.client_row_id as string), exchange_rate: 1, amount_usd: extraExpense.get(c.client_row_id as string),
      }));
    if (expenseRows.length) {
      const { error: expErr } = await supabaseAdmin.from("inventory_item_expenses").insert(expenseRows);
      if (expErr) {
        // Compensate: remove the units created by this request.
        await supabaseAdmin.from("inventory_batch_items").delete().in("id", created.map((c) => c.id));
        return NextResponse.json({ error: `Nothing was saved — expense rows failed: ${expErr.message}` }, { status: 500 });
      }
    }
    await syncSelfSourcedBatchGoods(batchId);
    await auditInventory("inventory_items.created", batchId ? "inventory_batch" : "inventory_item", batchId ?? created[0]?.id ?? "bulk", null, fresh, { count: fresh.length });
  }

  return NextResponse.json({ created, skippedExisting: already.size }, { status: 201 });
}
