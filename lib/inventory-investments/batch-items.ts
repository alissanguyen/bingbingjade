/**
 * Supplier-batch line items as the batch detail page renders them.
 * Server-only (resolves product image URLs).
 */
import { resolveFirstImageUrl } from "@/lib/storage";

/** Allocation columns from migration_136, loaded separately so pages work before it's applied. */
export const BATCH_ITEM_ALLOCATION_SELECT = "id, allocation_reference_price_usd, original_reference_price_usd, allocation_reference_source, allocation_locked, is_placeholder";

export const BATCH_ITEM_SELECT =
  "id, product_id, assigned_inventory_cost_usd, item_expense_usd, allocation_method, notes, certificate_id, item_name, planned_retail_price_usd, inventory_code, created_at, " +
  "products(id, name, public_id, sku, slug, images, price_display_usd, sale_price_usd, is_published, published_at, status)";

export interface BatchItemRow {
  id: string;
  product_id: string | null;
  assigned_inventory_cost_usd: number;
  item_expense_usd: number;
  allocation_method: string;
  notes: string | null;
  certificate_id: string | null;
  item_name: string | null;
  planned_retail_price_usd: number | null;
  inventory_code: string | null;
  created_at: string;
  allocation_reference_price_usd?: number | null;
  original_reference_price_usd?: number | null;
  allocation_reference_source?: string | null;
  allocation_locked?: boolean;
  is_placeholder?: boolean;
  products?: unknown;
}

/** Shape a row the way the batch detail page renders it. */
export async function shapeBatchItem<T extends BatchItemRow>(row: T) {
  const product = (Array.isArray(row.products) ? row.products[0] : row.products) as Record<string, unknown> | null;
  return {
    ...row,
    productName: (product?.name as string) ?? null,
    productPublicId: (product?.public_id as string) ?? null,
    productSku: (product?.sku as string) ?? null,
    productSlug: (product?.slug as string) ?? null,
    productImageUrl: product?.images ? await resolveFirstImageUrl(product.images as string[]) : null,
    listPriceUsd: product?.price_display_usd != null ? Number(product.price_display_usd) : null,
    salePriceUsd: product?.sale_price_usd != null ? Number(product.sale_price_usd) : null,
    isPublished: !!product && (!!product.published_at || product.is_published === true),
    isSold: product?.status === "sold",
  };
}

