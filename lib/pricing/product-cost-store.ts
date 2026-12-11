/**
 * Persist the migration_139 product cost / pricing-version columns.
 *
 * Written as a separate UPDATE after the product row itself is saved, so a
 * product save never fails in an environment where migration_139 hasn't been
 * applied yet: a missing-column error is logged and ignored (the legacy
 * imported_price_vnd column was already written with the main save).
 */

import "server-only";
import { supabaseAdmin } from "@/lib/supabase-admin";
import type { ProductCostColumns, PricingVersionColumns } from "./product-cost";

function isMissingColumn(err: { code?: string; message?: string } | null): boolean {
  return !!err && (err.code === "42703" || err.code === "PGRST204" || /column .* does not exist|Could not find the .* column/i.test(err.message ?? ""));
}

export async function saveProductPricingColumns(
  productId: string,
  fields: Partial<ProductCostColumns> & Partial<PricingVersionColumns>
): Promise<void> {
  if (Object.keys(fields).length === 0) return;
  const { error } = await supabaseAdmin.from("products").update(fields).eq("id", productId);
  if (error) {
    if (isMissingColumn(error)) {
      console.warn("[pricing] migration_139 product columns missing — cost/pricing version not stored for", productId);
    } else {
      console.error("[pricing] Failed to store product cost/pricing version for", productId, error.message);
    }
  }
}
