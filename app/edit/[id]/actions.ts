"use server";

import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { loadPricingSettings } from "@/lib/pricing/settings";
import { parseProductCostFields, pricingVersionFor } from "@/lib/pricing/product-cost";
import { saveProductPricingColumns } from "@/lib/pricing/product-cost-store";
import { toStoragePath } from "@/lib/storage";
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
  const { error } = await supabaseAdmin.from("products").delete().eq("id", id);
  if (error) return { error: error.message };
  return { success: true };
}

/** Apply options from a JSON string — shared by admin update and approve-edit flow. */
async function applyOptions(productId: string, optionsJson: string, productStatus: string) {
  const parsedOptions = JSON.parse(optionsJson) as OptionInput[];
  const isSingleNoLabel = parsedOptions.length === 1 && !parsedOptions[0].label;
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
  }));

  const { data: inserted, error: insertError } = await supabaseAdmin
    .from("product_options")
    .insert(optionsToInsert)
    .select("id");
  if (insertError) throw new Error(insertError.message);

  const allSold = optionsToInsert.length > 0 && optionsToInsert.every((o) => o.status === "sold");
  if (allSold && productStatus !== "sold") {
    await supabaseAdmin.from("products").update({ status: "sold" }).eq("id", productId);
  }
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
      quick_ship: formData.get("quick_ship") === "true",
      is_clearance: formData.get("is_clearance") === "true",
      status: productStatus,
      images: imageUrls,
      videos: videoUrls,
      // published_at is set only on first publish; handled below via a separate conditional update
    })
    .eq("id", id);

  if (error) return { error: error.message };
  await finalizeUploads();

  // Pricing version follows the saved price: reclassified only when the price
  // or cost actually changed, so opening and saving a legacy product never
  // relabels it. Cost columns are written only for a changed cost.
  const priceChanged = Number(before?.price_display_usd ?? NaN) !== Number(newDisplayPrice ?? NaN) && !(before?.price_display_usd == null && newDisplayPrice == null);
  if (cost?.ok || priceChanged) {
    const costForVersion = cost ?? (before?.imported_currency
      ? parseProductCostFields((k) => {
          const map: Record<string, unknown> = {
            imported_currency: before.imported_currency,
            imported_amount: before.imported_amount,
            exchange_rate_vnd_per_usd: before.exchange_rate_vnd_per_usd,
            exchange_rate_cny_per_usd: before.exchange_rate_cny_per_usd,
          };
          return map[k] != null ? String(map[k]) : null;
        }, pricingSettings.rates)
      : ({ ok: true, present: false } as const));
    const clearedCost = cost?.ok && !cost.present
      ? { imported_amount: null, imported_currency: null, acquisition_cost_usd: null } as Record<string, null>
      : {};
    await saveProductPricingColumns(id, {
      ...(cost?.ok && cost.present ? cost.columns : {}),
      ...clearedCost,
      ...pricingVersionFor(newDisplayPrice, costForVersion, pricingSettings.buffers),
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
