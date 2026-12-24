"use server";

import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { loadPricingSettings } from "@/lib/pricing/settings";
import { formulaMatchFor, parseProductCostFields, pricingVersionFor, type ParsedProductCost } from "@/lib/pricing/product-cost";
import { insertOptionsWithBase, loadSavedOptionBases, saveProductPricingColumns } from "@/lib/pricing/product-cost-store";
import { optionBaseColumns, parseExplicitBase, resolveBasePrices, savedBasePricesFrom } from "@/lib/pricing/base-price";
import type { PricingBuffers } from "@/lib/pricing/engine";
import { toStoragePath } from "@/lib/storage";
import { fulfillmentColumns } from "@/lib/listings/types";
import { publishErrorMessage } from "@/lib/listings/visibility";
import { getSessionUser, isAdmin, isApproved } from "@/lib/approved-auth";
import type { ProductCategory } from "@/types/product";
import {
  finalizeSession,
  recordSessionOriginals,
  uploaderIdentity,
  verifySessionImages,
} from "@/lib/product-images/server";

interface OptionInput {
  label: string;
  size: string;
  price: string;
  salePrice?: string;
  status: string;
  image_index?: number | null;
}

export async function deleteProduct(id: string): Promise<{ error?: string; success?: boolean }> {
  if (!isAdmin(await getSessionUser())) return { error: "Unauthorized" };
  const { error } = await supabaseAdmin.from("products").delete().eq("id", id);
  if (error) return { error: error.message };
  return { success: true };
}

/** Apply options from a JSON string — shared by admin update and approve-edit flow. */
async function applyOptions(productId: string, optionsJson: string, productStatus: string) {
  const parsedOptions = JSON.parse(optionsJson) as OptionInput[];
  const isSingleNoLabel = parsedOptions.length === 1 && !parsedOptions[0].label;
  // Options are replaced wholesale; read their base selling prices first so an
  // unchanged option keeps its (possibly migrated) base metadata.
  const [previousBases, { buffers }] = await Promise.all([loadSavedOptionBases(productId), loadPricingSettings()]);
  await supabaseAdmin.from("product_options").delete().eq("product_id", productId);
  const optionsToInsert = parsedOptions.map((o, i) => ({
    product_id: productId,
    label: o.label || null,
    size: o.size ? Number(o.size) : null,
    price_usd: o.price ? Number(o.price) : null,
    sale_price_usd: o.salePrice ? Number(o.salePrice) : null,
    image_index: o.image_index ?? null,
    status: isSingleNoLabel
      ? (productStatus === "sold" ? "sold" : "available")
      : (o.status || "available"),
    sort_order: i,
  })).map((row) => ({ ...row, ...optionBaseColumns(row, previousBases, buffers) }));

  const { data: inserted, error: insertError } = await insertOptionsWithBase(optionsToInsert);
  if (insertError) throw new Error(insertError.message);

  const allSold = optionsToInsert.length > 0 && optionsToInsert.every((o) => o.status === "sold");
  if (allSold && productStatus !== "sold") {
    await supabaseAdmin.from("products").update({ status: "sold" }).eq("id", productId);
  }
}

/**
 * Keep the product's base selling prices in step with a saved regular / sale
 * price. Unchanged prices keep their stored base (legacy, migrated or
 * formula); changed ones get a formula, explicit or derived base.
 */
async function syncBasePrices(
  id: string,
  before: Record<string, unknown> | null,
  formData: FormData,
  buffers: PricingBuffers,
  cost: ParsedProductCost | null,
  allowExplicit: boolean
): Promise<{ error?: string; columns: Record<string, unknown> }> {
  const price = formData.get("price_display_usd") ? Number(formData.get("price_display_usd")) : null;
  const salePrice = formData.get("sale_price_usd") ? Number(formData.get("sale_price_usd")) : null;
  const r = resolveBasePrices({
    price,
    salePrice,
    previous: savedBasePricesFrom(before),
    explicitBase: allowExplicit ? parseExplicitBase(formData.get("base_price_explicit")) : null,
    explicitSaleBase: allowExplicit ? parseExplicitBase(formData.get("sale_base_price_explicit")) : null,
    formula: cost ? formulaMatchFor(price, cost, buffers) : null,
    buffers,
  });
  if (r.errors.length) return { error: r.errors.join(" "), columns: {} };
  return { columns: r.columns as Record<string, unknown> };
}

export async function updateProduct(
  id: string,
  formData: FormData
): Promise<{ error?: string; success?: boolean; pendingApproval?: boolean }> {
  const session = await getSessionUser();
  const adminUser = isAdmin(session);
  const approvedUser = isApproved(session);

  const imageUrls = (formData.getAll("imageUrls") as string[]).map(toStoragePath);
  const videoUrls = (formData.getAll("videoUrls") as string[]).map(toStoragePath);
  const productStatus = (formData.get("status") as string) || "available";

  // Background-uploaded images: verify new ones are finished uploads from this
  // caller's session (unchanged published paths pass through untouched).
  const uploadSessionId = (formData.get("upload_session_id") as string) || null;
  if (uploadSessionId) {
    if (!session) return { error: "Unauthorized" };
    const verified = await verifySessionImages(uploadSessionId, imageUrls, {
      requireAllFromSession: false,
      createdBy: uploaderIdentity(session).createdBy,
    });
    if (!verified.ok) return { error: verified.error };
  }
  /** After a successful save: link this session's uploads and record originals for the SKU. */
  const finalizeUploads = async () => {
    if (!uploadSessionId) return;
    const rows = await finalizeSession(uploadSessionId, id, imageUrls);
    const { data: p } = await supabaseAdmin.from("products").select("sku, vendor_id").eq("id", id).maybeSingle();
    await recordSessionOriginals(rows, (p?.sku as string | null) ?? null, (p?.vendor_id as string | null) ?? null);
  };

  // ── Approved user path ──────────────────────────────────────────────────────
  if (approvedUser) {
    // Check if this is a new (unreviewed) product they created, or an existing one
    const { data: current } = await supabaseAdmin
      .from("products")
      .select("pending_approval, pending_data")
      .eq("id", id)
      .single();

    const isNewPending = current?.pending_approval === true && current?.pending_data === null;

    if (isNewPending) {
      // Their own new listing still pending — update live columns directly, keep flag set
      const { data: beforePending } = await supabaseAdmin.from("products").select("*").eq("id", id).maybeSingle();
      const { buffers: partnerBuffers } = await loadPricingSettings();
      const partnerBase = await syncBasePrices(id, beforePending, formData, partnerBuffers, null, false);
      const { error } = await supabaseAdmin
        .from("products")
        .update({
          name: formData.get("name") as string,
          category: formData.get("category") as ProductCategory,
          origin: (formData.get("origin") as string) || "Myanmar",
          color: formData.getAll("color") as string[],
          tier: formData.getAll("tier") as string[],
          size: (formData.get("size") as string) || null,
          size_detailed: (() => {
            const keys = ["size_detailed_0", "size_detailed_1", "size_detailed_2", "size_detailed_3"];
            const vals = keys.map(k => { const v = formData.get(k); return v !== "" && v !== null ? Number(v) : null; });
            while (vals.length > 3 && vals[vals.length - 1] === null) vals.pop();
            return vals.some(v => v !== null) ? vals : null;
          })(),
          is_oval: formData.get("is_oval") === "true",
          wrist_size: (formData.get("wrist_size") as string) || null,
          description: (formData.get("description") as string) || null,
          blemishes: (formData.get("blemishes") as string) || null,
          sourcing_notes: (formData.get("sourcing_notes") as string) || null,
          price_display_usd: formData.get("price_display_usd") ? Number(formData.get("price_display_usd")) : null,
          sale_price_usd: formData.get("sale_price_usd") ? Number(formData.get("sale_price_usd")) : null,
          show_price: formData.get("show_price") === "true",
          vendor_id: formData.get("vendor_id") as string,
          is_featured: formData.get("is_featured") === "true",
          is_published: false,
          quick_ship: formData.get("quick_ship") === "true",
          is_clearance: formData.get("is_clearance") === "true",
          status: productStatus,
          images: imageUrls,
          videos: videoUrls,
          pending_approval: true,
        })
        .eq("id", id);
      if (error) return { error: error.message };
      await saveProductPricingColumns(id, partnerBase.columns);
      const optionsJson = formData.get("options_json") as string | null;
      if (optionsJson) {
        try { await applyOptions(id, optionsJson, productStatus); } catch (err) {
          return { error: `Variants save failed: ${err instanceof Error ? err.message : String(err)}` };
        }
      }
    } else {
      // Editing an existing (live) product — store proposed changes in pending_data
      const pendingData = {
        name: formData.get("name"),
        category: formData.get("category"),
        origin: (formData.get("origin") as string) || "Myanmar",
        color: formData.getAll("color"),
        tier: formData.getAll("tier"),
        size: (formData.get("size") as string) || null,
        size_detailed: (() => {
          const keys = ["size_detailed_0", "size_detailed_1", "size_detailed_2", "size_detailed_3"];
          const vals = keys.map(k => { const v = formData.get(k); return v !== "" && v !== null ? Number(v) : null; });
          while (vals.length > 3 && vals[vals.length - 1] === null) vals.pop();
          return vals.some(v => v !== null) ? vals : null;
        })(),
        is_oval: formData.get("is_oval") === "true",
        wrist_size: (formData.get("wrist_size") as string) || null,
        description: (formData.get("description") as string) || null,
        blemishes: (formData.get("blemishes") as string) || null,
        sourcing_notes: (formData.get("sourcing_notes") as string) || null,
        price_display_usd: formData.get("price_display_usd") ? Number(formData.get("price_display_usd")) : null,
        sale_price_usd: formData.get("sale_price_usd") ? Number(formData.get("sale_price_usd")) : null,
        show_price: formData.get("show_price") === "true",
        vendor_id: formData.get("vendor_id"),
        is_featured: formData.get("is_featured") === "true",
        quick_ship: formData.get("quick_ship") === "true",
        is_clearance: formData.get("is_clearance") === "true",
        status: productStatus,
        images: imageUrls,
        videos: videoUrls,
        options_json: formData.get("options_json") ?? null,
      };
      const { error } = await supabaseAdmin
        .from("products")
        .update({ pending_approval: true, pending_data: pendingData })
        .eq("id", id);
      if (error) return { error: error.message };
    }

    await finalizeUploads();
    return { success: true, pendingApproval: true };
  }

  // ── Admin path — update live columns directly ───────────────────────────────
  // Cost: only when the form says it changed (cost_dirty). Recomputed here
  // with the shared engine. An untouched cost — including a legacy product's
  // VND cost with no recorded rate — is left exactly as it is.
  const pricingSettings = await loadPricingSettings();
  const costDirty = formData.get("cost_dirty") === "true";
  const cost = costDirty ? parseProductCostFields((k) => formData.get(k), pricingSettings.rates) : null;
  if (cost && !cost.ok) return { error: cost.error };
  const newDisplayPrice = formData.get("price_display_usd") ? Number(formData.get("price_display_usd")) : null;
  const { data: before } = await supabaseAdmin.from("products").select("*").eq("id", id).maybeSingle();
  const savedCost: ParsedProductCost | null = cost ?? (before?.imported_currency
    ? parseProductCostFields((k) => {
        const map: Record<string, unknown> = {
          imported_currency: before.imported_currency,
          imported_amount: before.imported_amount,
          exchange_rate_vnd_per_usd: before.exchange_rate_vnd_per_usd,
          exchange_rate_cny_per_usd: before.exchange_rate_cny_per_usd,
        };
        return map[k] != null ? String(map[k]) : null;
      }, pricingSettings.rates)
    : null);
  const baseSync = await syncBasePrices(id, before, formData, pricingSettings.buffers, savedCost, true);
  if (baseSync.error) return { error: baseSync.error };

  const { error } = await supabaseAdmin
    .from("products")
    .update({
      name: formData.get("name") as string,
      category: formData.get("category") as ProductCategory,
      origin: (formData.get("origin") as string) || "Myanmar",
      color: formData.getAll("color") as string[],
      tier: formData.getAll("tier") as string[],
      size: (formData.get("size") as string) || null,
      size_detailed: (() => {
        const keys = ["size_detailed_0", "size_detailed_1", "size_detailed_2", "size_detailed_3"];
        const vals = keys.map(k => { const v = formData.get(k); return v !== "" && v !== null ? Number(v) : null; });
        while (vals.length > 3 && vals[vals.length - 1] === null) vals.pop();
        return vals.some(v => v !== null) ? vals : null;
      })(),
      is_oval: formData.get("is_oval") === "true",
      wrist_size: (formData.get("wrist_size") as string) || null,
      description: (formData.get("description") as string) || null,
      blemishes: (formData.get("blemishes") as string) || null,
      sourcing_notes: (formData.get("sourcing_notes") as string) || null,
      price_display_usd: formData.get("price_display_usd") ? Number(formData.get("price_display_usd")) : null,
      sale_price_usd: formData.get("sale_price_usd") ? Number(formData.get("sale_price_usd")) : null,
      show_price: formData.get("show_price") === "true",
      ...(cost?.ok ? { imported_price_vnd: cost.present ? cost.importedPriceVnd : null } : {}),
      vendor_id: formData.get("vendor_id") as string,
      is_featured: formData.get("is_featured") === "true",
      // Admin: respect the published toggle. Non-admin path is handled above and never reaches here.
      is_published: adminUser ? formData.get("is_published") === "true" : false,
      ...fulfillmentColumns(formData.get("quick_ship") === "true"),
      is_clearance: formData.get("is_clearance") === "true",
      status: productStatus,
      images: imageUrls,
      videos: videoUrls,
      // published_at is set only on first publish; handled below via a separate conditional update
    })
    .eq("id", id);

  if (error) return { error: publishErrorMessage(error.message) };
  await finalizeUploads();

  // Pricing version follows the saved price: reclassified only when the price
  // or cost actually changed, so opening and saving a legacy product never
  // relabels it. Cost columns are written only for a changed cost.
  const priceChanged = Number(before?.price_display_usd ?? NaN) !== Number(newDisplayPrice ?? NaN) && !(before?.price_display_usd == null && newDisplayPrice == null);
  if (cost?.ok || priceChanged || Object.keys(baseSync.columns).length > 0) {
    const costForVersion = savedCost ?? ({ ok: true, present: false } as const);
    const clearedCost = cost?.ok && !cost.present
      ? { imported_amount: null, imported_currency: null, acquisition_cost_usd: null } as Record<string, null>
      : {};
    await saveProductPricingColumns(id, {
      ...(cost?.ok && cost.present ? cost.columns : {}),
      ...clearedCost,
      ...(cost?.ok || priceChanged ? pricingVersionFor(newDisplayPrice, costForVersion, pricingSettings.buffers) : {}),
      ...baseSync.columns,
    } as Parameters<typeof saveProductPricingColumns>[1]);
  }

  // Set published_at the first time a product is published (skip if already set)
  if (adminUser && formData.get("is_published") === "true") {
    await supabaseAdmin
      .from("products")
      .update({ published_at: new Date().toISOString() })
      .eq("id", id)
      .is("published_at", null);
  }

  const optionsJson = formData.get("options_json") as string | null;
  if (optionsJson) {
    try { await applyOptions(id, optionsJson, productStatus); } catch (err) {
      return { error: `Variants save failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // Bust caches so changes appear immediately everywhere the product is shown
  const { data: saved } = await supabaseAdmin.from("products").select("slug, public_id").eq("id", id).single();
  if (saved?.slug && saved?.public_id) revalidatePath(`/products/${saved.slug}-${saved.public_id}`);
  revalidatePath("/products");
  revalidatePath("/collections/[slug]", "page");
  revalidatePath("/");

  return { success: true };
}
