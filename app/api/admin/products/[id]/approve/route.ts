import { fulfillmentColumns } from "@/lib/listings/types";
import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { loadPricingSettings } from "@/lib/pricing/settings";
import { optionBaseColumns, resolveBasePrices, savedBasePricesFrom } from "@/lib/pricing/base-price";
import { insertOptionsWithBase, loadSavedOptionBases, saveProductPricingColumns } from "@/lib/pricing/product-cost-store";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  let body: { action?: "approve" | "dismiss"; rejection_note?: string };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  if (body.action !== "approve" && body.action !== "dismiss") {
    return NextResponse.json({ error: "action must be 'approve' or 'dismiss'." }, { status: 400 });
  }

  const { data: product } = await supabaseAdmin
    .from("products")
    .select("pending_approval, pending_data, slug")
    .eq("id", id)
    .single();

  if (!product) return NextResponse.json({ error: "Product not found." }, { status: 404 });
  if (!product.pending_approval) {
    return NextResponse.json({ error: "Product has no pending action." }, { status: 400 });
  }

  const isEdit = product.pending_data !== null;

  if (body.action === "approve") {
    if (isEdit) {
      // Apply proposed changes to live columns; exclude is_published so the
      // product's current published state is preserved (live products stay live)
      const { options_json, is_published: _ip, ...fields } = product.pending_data as Record<string, unknown>;
      const [{ data: before }, { buffers }, previousOptionBases] = await Promise.all([
        supabaseAdmin.from("products").select("*").eq("id", id).maybeSingle(),
        loadPricingSettings(),
        loadSavedOptionBases(id),
      ]);
      const { error } = await supabaseAdmin
        .from("products")
        .update({ ...fields, ...(typeof fields.quick_ship === "boolean" ? fulfillmentColumns(fields.quick_ship) : {}), pending_approval: false, pending_data: null })
        .eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });

      // Base selling price follows the approved price (unchanged price → unchanged base).
      const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
      const base = resolveBasePrices({
        price: "price_display_usd" in fields ? num(fields.price_display_usd) : num(before?.price_display_usd),
        salePrice: "sale_price_usd" in fields ? num(fields.sale_price_usd) : num(before?.sale_price_usd),
        previous: savedBasePricesFrom(before),
        buffers,
      });
      await saveProductPricingColumns(id, base.columns);

      // Bust the product detail page so approved changes appear immediately
      if (product.slug) revalidatePath(`/products/${product.slug}`);

      // Replace options if included in pending_data
      if (options_json && typeof options_json === "string") {
        try {
          const opts = JSON.parse(options_json) as Array<{
            label: string; size: string; price: string; status: string; image_index?: number | null;
          }>;
          await supabaseAdmin.from("product_options").delete().eq("product_id", id);
          if (opts.length > 0) {
            await insertOptionsWithBase(
              opts.map((o, i) => ({
                product_id: id,
                label: o.label || null,
                size: o.size ? Number(o.size) : null,
                price_usd: o.price ? Number(o.price) : null,
                image_index: o.image_index ?? null,
                status: o.status || "available",
                sort_order: i,
              })).map((row) => ({ ...row, ...optionBaseColumns(row, previousOptionBases, buffers) }))
            );
          }
        } catch { /* non-fatal — options stay as-is */ }
      }
    } else {
      // New listing submitted by an approved user — approve and publish it
      const { error } = await supabaseAdmin
        .from("products")
        .update({ pending_approval: false, is_published: true })
        .eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      // New product is now live — bust products listing cache
      revalidatePath("/products");
    }
  } else {
    // dismiss — mark as rejected so the partner can see it in their profile
    const rejectedAt = new Date().toISOString();
    const rejectionNote = body.rejection_note?.trim() || null;

    if (isEdit) {
      // Discard proposed changes — live data already untouched
      const { error } = await supabaseAdmin
        .from("products")
        .update({ pending_approval: false, pending_data: null, rejected_at: rejectedAt, rejection_note: rejectionNote })
        .eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    } else {
      // New listing — keep the record but mark as rejected (partner can see it)
      const { error } = await supabaseAdmin
        .from("products")
        .update({ pending_approval: false, rejected_at: rejectedAt, rejection_note: rejectionNote })
        .eq("id", id);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    }
  }

  return NextResponse.json({ ok: true });
}
