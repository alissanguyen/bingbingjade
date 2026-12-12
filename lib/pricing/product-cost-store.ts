/**
 * Persist product cost / pricing-version (migration_139) and base selling
 * price (migration_140) columns.
 *
 * Written as a separate UPDATE after the product row itself is saved, so a
 * product save never fails in an environment where a migration hasn't been
 * applied yet: missing migration_140 columns are dropped and the rest is
 * retried; a missing migration_139 column is logged and ignored (the legacy
 * imported_price_vnd column was already written with the main save).
 */

import "server-only";
import { supabaseAdmin } from "@/lib/supabase-admin";
import type { ProductCostColumns, PricingVersionColumns } from "./product-cost";
import type { BasePriceColumns, SavedOptionBase } from "./base-price";

export const MIGRATION_140_PRODUCT_COLUMNS = [
  "base_price_usd", "base_price_source", "sale_base_price_usd", "sale_base_price_source",
  "pricing_buffer_breakdown", "pricing_rounding_adjustment_usd", "pricing_migrated_at", "pricing_migration_run_id",
] as const;

export function isMissingColumn(err: { code?: string; message?: string } | null): boolean {
  return !!err && (err.code === "42703" || err.code === "PGRST204" || /column .* does not exist|Could not find the .* column/i.test(err.message ?? ""));
}

function without<T extends Record<string, unknown>>(o: T, keys: readonly string[]): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k))) as Partial<T>;
}

export async function saveProductPricingColumns(
  productId: string,
  fields: Partial<ProductCostColumns> & Partial<PricingVersionColumns> & Partial<BasePriceColumns>
): Promise<void> {
  if (Object.keys(fields).length === 0) return;
  let { error } = await supabaseAdmin.from("products").update(fields).eq("id", productId);
  if (error && isMissingColumn(error)) {
    const rest = without(fields as Record<string, unknown>, MIGRATION_140_PRODUCT_COLUMNS);
    if (Object.keys(rest).length !== Object.keys(fields).length) {
      console.warn("[pricing] migration_140 columns missing — base selling price not stored for", productId);
      if (Object.keys(rest).length === 0) return;
      ({ error } = await supabaseAdmin.from("products").update(rest).eq("id", productId));
    }
  }
  if (error) {
    if (isMissingColumn(error)) {
      console.warn("[pricing] migration_139 product columns missing — cost/pricing version not stored for", productId);
    } else {
      console.error("[pricing] Failed to store product cost/pricing version for", productId, error.message);
    }
  }
}

/** Current options' base metadata, read BEFORE options are deleted and re-inserted. */
export async function loadSavedOptionBases(productId: string): Promise<SavedOptionBase[]> {
  const full = await supabaseAdmin
    .from("product_options")
    .select("label, size, price_usd, base_price_usd, base_price_source, sale_base_price_usd, pricing_migrated_at, pricing_migration_run_id")
    .eq("product_id", productId);
  if (full.error) return []; // migration_140 not applied: nothing to carry over
  return (full.data ?? []) as SavedOptionBase[];
}

/**
 * Insert option rows, with their base columns when migration_140 exists;
 * retries without them otherwise. Returns inserted ids (same order).
 */
export async function insertOptionsWithBase(
  rows: Record<string, unknown>[]
): Promise<{ data: { id: string }[] | null; error: { message: string } | null }> {
  if (rows.length === 0) return { data: [], error: null };
  const res = await supabaseAdmin.from("product_options").insert(rows).select("id");
  if (res.error && isMissingColumn(res.error)) {
    const keys = ["base_price_usd", "base_price_source", "sale_base_price_usd", "pricing_migrated_at", "pricing_migration_run_id"];
    return supabaseAdmin.from("product_options").insert(rows.map((r) => without(r, keys))).select("id");
  }
  return res;
}
