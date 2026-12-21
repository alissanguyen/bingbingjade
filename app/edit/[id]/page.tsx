export const dynamic = "force-dynamic";

import { notFound } from "next/navigation";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveImageUrls, resolveVideoUrls, isStoragePath } from "@/lib/storage";
import { EditForm } from "./EditForm";
import { getSessionUser, isApproved } from "@/lib/approved-auth";
import { generateSku } from "@/lib/slug";
import { loadPricingSettings } from "@/lib/pricing/settings";
import { isStandingSale } from "@/lib/order-review";
import type { OptionStatus } from "@/types/product";

interface InitialOptionRaw {
  id: string;
  label: string | null;
  size: number | null;
  price_usd: number | null;
  sale_price_usd: number | null;
  status: OptionStatus;
  image_index: number | null;
}

type InitialOption = InitialOptionRaw;

export default async function EditProductPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const [{ data: product }, { data: vendors }, optionsResult, session] = await Promise.all([
    supabaseAdmin.from("products").select("*").eq("id", id).single(),
    supabaseAdmin.from("vendors").select("*").order("name"),
    supabaseAdmin
      .from("product_options")
      .select("id, label, size, price_usd, sale_price_usd, status, image_index")
      .eq("product_id", id)
      .order("sort_order"),
    getSessionUser(),
  ]);
  const optionsData = (optionsResult.data ?? []) as InitialOptionRaw[];

  if (!product) notFound();

  // Self-heal any product still missing a SKU (mainly former Catalog
  // Contributor listings from before SKU generation was wired up for that
  // flow) the moment it's opened here — the regular /edit/[id] page, not
  // the listing-approvals review page, is the one admin actually uses
  // day-to-day for an already-published/approved product.
  if (!product.sku) {
    product.sku = generateSku();
    await supabaseAdmin.from("products").update({ sku: product.sku }).eq("id", id);
  }

  const imagePaths: string[] = product.images ?? [];
  const videoPaths: string[] = product.videos ?? [];

  const [resolvedImages, resolvedVideos] = await Promise.all([
    imagePaths.some(isStoragePath) ? resolveImageUrls(imagePaths) : Promise.resolve(imagePaths),
    videoPaths.some(isStoragePath) ? resolveVideoUrls(videoPaths) : Promise.resolve(videoPaths),
  ]);

  const initialOptions: InitialOption[] = optionsData;

  const approvedUser = isApproved(session);
  const [pricingSettings, { data: saleLines }] = approvedUser
    ? [undefined, { data: [] }]
    : await Promise.all([
        loadPricingSettings(),
        supabaseAdmin.from("order_items").select("orders(status, order_status, capture_status)").eq("product_id", id),
      ]);
  // Only orders that still stand count as a sale: a cancelled or refunded
  // order returned the piece to stock.
  type SaleOrder = { status: string | null; order_status: string | null; capture_status: string | null };
  const hasStandingSale = (saleLines ?? []).some((line) => {
    const o = (line as { orders: SaleOrder | SaleOrder[] | null }).orders;
    const order = Array.isArray(o) ? o[0] : o;
    return !!order && isStandingSale(order);
  });

  const productWithUrls = {
    ...product,
    images: resolvedImages,
    videos: resolvedVideos,
    // Strip cost/supplier fields from approved user sessions — never serialized to client props
    ...(approvedUser ? {
      imported_price_vnd: 0, vendor_id: "",
      imported_amount: null, imported_currency: null, exchange_rate_vnd_per_usd: null, exchange_rate_cny_per_usd: null,
      acquisition_cost_usd: null, pricing_model_version: null, pricing_markup_multiplier: null, pricing_buffer_pct: null,
      base_price_usd: null, base_price_source: null, sale_base_price_usd: null, sale_base_price_source: null,
      pricing_buffer_breakdown: null, pricing_rounding_adjustment_usd: null,
    } : {}),
  };

  return (
    <div className="mx-auto max-w-2xl px-6 py-16">
      <div className="mb-8">
        <p className="text-sm text-gray-400 dark:text-gray-500 mb-1">Editing</p>
        <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-gray-100">{product.name}</h1>
      </div>
      <EditForm
        product={productWithUrls}
        vendors={approvedUser ? [] : (vendors ?? [])}
        initialOptions={initialOptions}
        mode={approvedUser ? "partner" : "admin"}
        hasPendingApproval={product.pending_approval ?? false}
        sku={product.sku ?? null}
        pricingSettings={pricingSettings}
        hasSales={hasStandingSale || product.status === "sold"}
      />
    </div>
  );
}
