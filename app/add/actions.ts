"use server";

import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { slugify, generatePublicId } from "@/lib/slug";
import { getSessionUser, isAdmin, isApproved, approvedCreatedBy, SessionUser } from "@/lib/approved-auth";
import type { ProductCategory } from "@/types/product";
import {
  finalizeSession,
  recordSessionOriginals,
  uploaderIdentity,
  verifySessionImages,
} from "@/lib/product-images/server";
import { loadPricingSettings } from "@/lib/pricing/settings";
import { formulaMatchFor, parseProductCostFields, pricingVersionFor } from "@/lib/pricing/product-cost";
import { insertOptionsWithBase, saveProductPricingColumns } from "@/lib/pricing/product-cost-store";
import { optionBaseColumns, parseExplicitBase, resolveBasePrices } from "@/lib/pricing/base-price";

interface OptionInput {
  label: string;
  size: string;
  price: string;
  salePrice?: string;
  comboOf?: number[];
  status: string;
  image_index?: number | null;
}

export async function createProduct(formData: FormData): Promise<{ error?: string; success?: boolean; pendingApproval?: boolean }> {
  const session = await getSessionUser();
  const adminUser = isAdmin(session);
  const approvedUser = isApproved(session);
  const approvedUserId = approvedUser
    ? (session as Extract<SessionUser, { type: "approved" }>).user.id
    : null;

  const imageUrls = formData.getAll("imageUrls") as string[];
  const videoUrls = formData.getAll("videoUrls") as string[];

  const vendor_id = formData.get("vendor_id") as string;
  if (!vendor_id) return { error: "Please select a vendor before saving." };

  // Background-uploaded images (lib/product-images): they're already processed
  // and in Storage, so saving only verifies them — every path must be the
  // latest finished upload of this caller's session. Older clients that don't
  // send a session keep the previous behavior.
  const uploadSessionId = (formData.get("upload_session_id") as string) || null;
  if (uploadSessionId) {
    if (!session) return { error: "Unauthorized" };
    const verified = await verifySessionImages(uploadSessionId, imageUrls, {
      requireAllFromSession: true,
      createdBy: uploaderIdentity(session).createdBy,
    });
    if (!verified.ok) return { error: verified.error };
  }
  const skuValue = (formData.get("sku") as string) || null;

  const name = formData.get("name") as string;
  const productStatus = (formData.get("status") as string) || "available";

  // Imported cost — recomputed and validated here with the shared engine;
  // the browser's preview is never trusted. Partners never record cost.
  // Buffers are needed for everyone (every product gets a base selling price).
  const allSettings = await loadPricingSettings();
  const pricingSettings = approvedUser ? null : allSettings;
  const cost = pricingSettings ? parseProductCostFields((k) => formData.get(k), pricingSettings.rates) : ({ ok: true, present: false } as const);
  if (!cost.ok) return { error: cost.error };
  const displayPrice = formData.get("price_display_usd") ? Number(formData.get("price_display_usd")) : null;
  const salePrice = formData.get("sale_price_usd") ? Number(formData.get("sale_price_usd")) : null;
  // Base selling price behind the Display / Sale Price: formula when the price
  // equals a fresh server suggestion, explicit when typed, otherwise derived.
  const basePrices = resolveBasePrices({
    price: displayPrice,
    salePrice,
    explicitBase: pricingSettings ? parseExplicitBase(formData.get("base_price_explicit")) : null,
    explicitSaleBase: pricingSettings ? parseExplicitBase(formData.get("sale_base_price_explicit")) : null,
    formula: formulaMatchFor(displayPrice, cost, allSettings.buffers),
    buffers: allSettings.buffers,
  });
  if (basePrices.errors.length) return { error: basePrices.errors.join(" ") };

  const { data, error } = await supabaseAdmin
    .from("products")
    .insert({
      name,
      slug: slugify(name),
      public_id: generatePublicId(),
      category: formData.get("category") as ProductCategory,
      origin: (formData.get("origin") as string) || "Myanmar",
      color: formData.getAll("color") as string[],
      tier: formData.getAll("tier") as string[],
      size: (formData.get("size") as string) || null,
      size_detailed: (() => {
        const keys = ["size_detailed_0", "size_detailed_1", "size_detailed_2", "size_detailed_3"];
        const vals = keys.map(k => {
          const v = formData.get(k); return v !== "" && v !== null ? Number(v) : null;
        });
        // Trim trailing nulls but keep all 4 for oval bangles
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
      imported_price_vnd: approvedUser ? 0 : (cost.present ? cost.importedPriceVnd : null),
      inventory_type: (!approvedUser && formData.get("inventory_type")) ? formData.get("inventory_type") as string : null,
      vendor_id,
      is_featured: formData.get("is_featured") === "true",
      // Admin: respect the published toggle. Approved user: always draft + pending approval.
      is_published: adminUser ? formData.get("is_published") === "true" : false,
      show_price: formData.get("show_price") === "true",
      pending_approval: approvedUser,
      created_by: approvedUser ? approvedCreatedBy(approvedUserId!) : "admin",
      quick_ship: formData.get("quick_ship") === "true",
      is_clearance: formData.get("is_clearance") === "true",
      status: productStatus,
      images: imageUrls,
      videos: videoUrls,
      sku: (formData.get("sku") as string) || null,
      // Track when first published for auto-archive
      published_at: adminUser && formData.get("is_published") === "true" ? new Date().toISOString() : null,
    })
    .select("id")
    .single();

  // Duplicate submit (double click, retry after a dropped response): the SKU
  // is unique per listing and the image paths are unique per upload, so an
  // existing product with this SKU *and* these exact images is this same
  // listing — finish the save idempotently instead of failing or duplicating.
  let productId = data?.id as string | undefined;
  let alreadyCreated = false;
  if (error) {
    if (error.code === "23505" && skuValue && uploadSessionId) {
      const { data: existing } = await supabaseAdmin
        .from("products")
        .select("id, images")
        .eq("sku", skuValue)
        .maybeSingle();
      if (existing && JSON.stringify(existing.images ?? []) === JSON.stringify(imageUrls)) {
        productId = existing.id;
        alreadyCreated = true;
      } else {
        return { error: "This SKU is already used by another product. Reload the page to start a new listing." };
      }
    } else {
      return { error: error.message };
    }
  }

  if (productId && !alreadyCreated) {
    await saveProductPricingColumns(productId, {
      ...(pricingSettings && cost.present ? cost.columns : {}),
      ...(pricingSettings ? pricingVersionFor(displayPrice, cost, pricingSettings.buffers) : {}),
      ...basePrices.columns,
    });
  }

  if (uploadSessionId && productId) {
    // Link uploads to the product, drop unused ones, and record every original for the SKU.
    const rows = await finalizeSession(uploadSessionId, productId, imageUrls);
    await recordSessionOriginals(rows, skuValue, vendor_id);
  }

  // Record SKU → vendor mapping in product_originals (non-fatal)
  const sku = (formData.get("sku") as string) || null;
  if (sku && vendor_id) {
    const { data: vendorRow } = await supabaseAdmin
      .from("vendors")
      .select("name")
      .eq("id", vendor_id)
      .single();
    await supabaseAdmin.from("product_originals").upsert({
      sku,
      vendor_id,
      vendor_name: vendorRow?.name ?? "",
    }, { onConflict: "sku" });
  }

  // Bust the products listing cache so a newly published product appears immediately
  if (adminUser && formData.get("is_published") === "true") {
    revalidatePath("/products");
  }

  // Insert product options
  const optionsJson = formData.get("options_json") as string | null;
  let optionsAlreadySaved = false;
  if (alreadyCreated && productId) {
    const { count } = await supabaseAdmin
      .from("product_options")
      .select("id", { count: "exact", head: true })
      .eq("product_id", productId);
    optionsAlreadySaved = (count ?? 0) > 0;
  }
  if (optionsJson && productId && !optionsAlreadySaved) {
    try {
      const parsedOptions = JSON.parse(optionsJson) as OptionInput[];
      const isSingleNoLabel = parsedOptions.length === 1 && !parsedOptions[0].label;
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
      })).map((row) => ({ ...row, ...optionBaseColumns(row, [], allSettings.buffers) }));
      const { data: inserted, error: insertError } = await insertOptionsWithBase(optionsToInsert);
      if (insertError) throw new Error(`Variants save failed: ${insertError.message}`);
      if (inserted) {
        for (let i = 0; i < parsedOptions.length; i++) {
          const indices = parsedOptions[i].comboOf;
          if (!indices?.length) continue;
          const resolvedIds = indices
            .filter((idx) => idx >= 0 && idx < inserted.length && idx !== i)
            .map((idx) => inserted[idx].id);
          if (resolvedIds.length > 0) {
            await supabaseAdmin.from("product_options").update({ combo_of: resolvedIds }).eq("id", inserted[i].id);
          }
        }
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : "Failed to save variants" };
    }
  }

  return { success: true, ...(approvedUser ? { pendingApproval: true } : {}) };
}
