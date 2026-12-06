/**
 * Inventory Investments — server-side write helpers (validation, link
 * integrity, derived-value sync, audit). Admin-only: callers must check
 * isAdmin() before calling anything here.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { logAudit } from "@/lib/audit";
import { goodsCost, isCurrency, toCents, validateAmount, validateExchangeRate, type PurchaseCurrency } from "./money";

export const ITEM_CATEGORIES = ["bracelet", "bangle", "ring", "pendant", "necklace", "set", "earring", "raw_material", "beads", "carving", "other"] as const;
export const DISPOSITIONS = ["damaged", "lost", "written_off", "returned_to_supplier"] as const;
export const EXPENSE_TYPES = ["certification", "polishing", "restringing", "setting", "restoration", "shipping", "duties", "photography", "marketing", "other"] as const;
export const EXPENSE_CLASSIFICATIONS = ["capitalized", "selling", "operating"] as const;
export const TRIP_EXPENSE_TYPES = [
  "flights", "accommodation", "local_transport", "rail", "meals", "market_transport", "translator",
  "sourcing_assistant", "certification", "international_shipping", "customs_duties", "other",
] as const;
/** Trip expense types that are usually capitalizable — warn so they aren't also entered as landed cost. */
export const CAPITALIZABLE_TRIP_EXPENSE_TYPES: ReadonlySet<string> = new Set(["certification", "international_shipping", "customs_duties"]);

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export function auditInventory(action: string, entityType: string, entityId: string, previousValue?: unknown, newValue?: unknown, metadata?: unknown) {
  return logAudit({ actorUserId: "admin", action, entityType, entityId, previousValue, newValue, metadata });
}

function str(v: unknown): string | null {
  if (typeof v !== "string") return v === null || v === undefined ? null : String(v);
  const t = v.trim();
  return t === "" ? null : t;
}

function date(v: unknown, label: string, errors: string[]): string | null {
  const s = str(v);
  if (s === null) return null;
  if (!YMD.test(s) || Number.isNaN(Date.parse(s))) { errors.push(`${label} must be a date (YYYY-MM-DD).`); return null; }
  return s;
}

function money(v: unknown, label: string, errors: string[]): number | null {
  const s = str(v);
  if (s === null) return null;
  const err = validateAmount(s, label);
  if (err) { errors.push(err); return null; }
  return (toCents(s) as number) / 100;
}

/** Fields an admin may set on an investment unit (create or update). */
export const ITEM_FIELDS = [
  "item_name", "category", "sourcing_trip_id", "purchase_date", "received_date", "country", "vendor",
  "purchase_currency", "purchase_price_original", "exchange_rate", "actual_usd_cost", "manual_shared_allocation_usd",
  "planned_retail_price_usd", "target_margin_pct", "certificate_id", "notes", "product_id", "batch_id",
  "disposition", "disposition_date", "disposition_recovery_usd", "disposition_notes", "item_expense_usd",
] as const;

/**
 * Validate a create/update payload. On create, a self-sourced unit needs a
 * name, purchase price, currency and rate; the rate defaults are applied by
 * the caller before this runs so the stored rate is always explicit.
 */
export function validateItemPayload(body: Record<string, unknown>, mode: "create" | "update"): { data: Record<string, unknown>; errors: string[] } {
  const errors: string[] = [];
  const data: Record<string, unknown> = {};
  const has = (k: string) => k in body;

  for (const k of ["item_name", "country", "vendor", "certificate_id", "notes", "disposition_notes"]) {
    if (has(k)) data[k] = str(body[k]);
  }
  if (has("category")) {
    const cat = str(body.category);
    if (cat !== null && !(ITEM_CATEGORIES as readonly string[]).includes(cat)) errors.push(`Unknown category "${cat}".`);
    data.category = cat;
  }
  for (const k of ["sourcing_trip_id", "product_id", "batch_id"]) if (has(k)) data[k] = str(body[k]);
  for (const [k, label] of [["purchase_date", "Purchase date"], ["received_date", "Received date"], ["disposition_date", "Disposition date"]] as const) {
    if (has(k)) data[k] = date(body[k], label, errors);
  }
  for (const [k, label] of [
    ["actual_usd_cost", "Actual USD cost"], ["manual_shared_allocation_usd", "Manual shared allocation"],
    ["planned_retail_price_usd", "Planned retail price"], ["item_expense_usd", "Item selling expense"],
  ] as const) {
    if (has(k)) data[k] = money(body[k], label, errors);
  }
  if (has("disposition_recovery_usd")) data.disposition_recovery_usd = money(body.disposition_recovery_usd, "Disposition recovery", errors) ?? 0;
  if (has("item_expense_usd") && data.item_expense_usd === null) data.item_expense_usd = 0;
  if (has("target_margin_pct")) {
    const s = str(body.target_margin_pct);
    const n = s === null ? null : Number(s);
    if (n !== null && (!Number.isFinite(n) || n < 0 || n >= 100)) errors.push("Target margin must be between 0 and 99.99%.");
    data.target_margin_pct = n;
  }
  if (has("disposition")) {
    const d = str(body.disposition);
    if (d !== null && !(DISPOSITIONS as readonly string[]).includes(d)) errors.push(`Unknown disposition "${d}".`);
    data.disposition = d;
  }

  // Purchase price / currency / rate travel together.
  if (has("purchase_price_original") || has("purchase_currency") || has("exchange_rate")) {
    const cur = str(body.purchase_currency);
    if (cur !== null && !isCurrency(cur)) errors.push(`Unsupported currency "${cur}".`);
    const price = money(body.purchase_price_original, "Purchase price", errors);
    let rate: number | null = null;
    const rateRaw = str(body.exchange_rate);
    if (cur === "USD") rate = 1;
    else if (rateRaw !== null) {
      const err = validateExchangeRate(rateRaw, isCurrency(cur) ? cur : undefined);
      if (err) errors.push(err); else rate = Number(rateRaw);
    }
    if (price !== null && (cur === null || rate === null)) errors.push("A purchase price needs a currency and an exchange rate.");
    if (has("purchase_price_original")) data.purchase_price_original = price;
    if (has("purchase_currency")) data.purchase_currency = cur;
    if (has("exchange_rate") || cur === "USD") data.exchange_rate = rate;
  }

  if (mode === "create") {
    if (!data.item_name) errors.push("Item name is required.");
    if (data.purchase_price_original === null || data.purchase_price_original === undefined) errors.push("Purchase price is required.");
    if (!data.purchase_currency) errors.push("Currency is required.");
    if (!data.batch_id && !data.purchase_date) errors.push("Purchase date is required for individual items.");
  }
  return { data, errors };
}

/** Rate to pre-fill for a currency: explicit → batch default → global default. */
export function defaultRateFor(currency: PurchaseCurrency, batchDefault: { currency: string | null; rate: number | null } | null, settings: { cnyPerUsd: number; vndPerUsd: number }): number {
  if (currency === "USD") return 1;
  if (batchDefault?.currency === currency && batchDefault.rate) return batchDefault.rate;
  return currency === "CNY" ? settings.cnyPerUsd : settings.vndPerUsd;
}

/** Returns an error message when the product already backs another active investment unit. */
export async function productLinkConflict(productIds: string[], exceptItemId?: string): Promise<string | null> {
  if (productIds.length === 0) return null;
  let q = supabaseAdmin
    .from("inventory_batch_items")
    .select("id, product_id, inventory_code, batch_id")
    .in("product_id", productIds)
    .is("archived_at", null);
  if (exceptItemId) q = q.neq("id", exceptItemId);
  const { data } = await q;
  if (data && data.length > 0) {
    return `Product already linked to inventory record ${data.map((d) => d.inventory_code ?? d.id).join(", ")}. Unlink it there first so its cost isn't counted twice.`;
  }
  const dupes = productIds.filter((p, i) => productIds.indexOf(p) !== i);
  return dupes.length ? "The same product appears on more than one row." : null;
}

/** True when the product has any order line — used to block hard deletes. */
export async function productHasOrders(productId: string | null): Promise<boolean> {
  if (!productId) return false;
  const { count } = await supabaseAdmin.from("order_items").select("id", { count: "exact", head: true }).eq("product_id", productId);
  return (count ?? 0) > 0;
}

/**
 * Self-sourced batches: keep inventory_batches.goods_cost_usd equal to the
 * sum of their items' USD goods cost, so the generated total_batch_cost_usd
 * (used by the existing batch list and legacy summary) stays correct.
 * Called after every write that can change an item's cost or membership.
 */
export async function syncSelfSourcedBatchGoods(batchId: string | null | undefined): Promise<void> {
  if (!batchId) return;
  const { data: b } = await supabaseAdmin.from("inventory_batches").select("id, sourcing_type").eq("id", batchId).maybeSingle();
  if (!b || b.sourcing_type !== "self_sourced_batch") return;
  const { data: items } = await supabaseAdmin
    .from("inventory_batch_items")
    .select("purchase_price_original, purchase_currency, exchange_rate, actual_usd_cost, assigned_inventory_cost_usd")
    .eq("batch_id", batchId)
    .is("archived_at", null);
  const totalCents = (items ?? []).reduce((s, i) => s + goodsCost(i).cents, 0);
  await supabaseAdmin
    .from("inventory_batches")
    .update({ goods_cost_usd: totalCents / 100, updated_at: new Date().toISOString() })
    .eq("id", batchId);
}

/** Self-sourced rows mirror their goods cost into assigned_inventory_cost_usd for legacy readers. */
export function withAssignedCost(row: Record<string, unknown>): Record<string, unknown> {
  if (row.purchase_price_original === undefined && row.actual_usd_cost === undefined) return row;
  const g = goodsCost({
    purchase_price_original: (row.purchase_price_original as number | null) ?? null,
    purchase_currency: (row.purchase_currency as string | null) ?? null,
    exchange_rate: (row.exchange_rate as number | null) ?? null,
    actual_usd_cost: (row.actual_usd_cost as number | null) ?? null,
    assigned_inventory_cost_usd: null,
  });
  return g.basis === "none" ? row : { ...row, assigned_inventory_cost_usd: g.cents / 100, allocation_method: "manual" };
}
