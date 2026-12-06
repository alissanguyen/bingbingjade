/**
 * GET /api/admin/inventory-investments/product-search?q=
 *
 * Product picker for linking an inventory unit. Searches name, SKU,
 * public id, and inventory certificate numbers; returns a thumbnail,
 * price, status, and whether the product already backs another
 * investment unit (so the UI can block a duplicate link up-front).
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveFirstImageUrl } from "@/lib/storage";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const q = (req.nextUrl.searchParams.get("q") ?? "").trim().replace(/[%,()]/g, " ").slice(0, 80);
  if (q.length < 2) return NextResponse.json({ products: [] });

  const [{ data: byText }, { data: byCert }] = await Promise.all([
    supabaseAdmin
      .from("products")
      .select("id, name, public_id, sku, images, status, price_display_usd, sale_price_usd, is_published")
      .or(`name.ilike.%${q}%,sku.ilike.%${q}%,public_id.ilike.%${q}%`)
      .order("created_at", { ascending: false })
      .limit(12),
    supabaseAdmin.from("inventory_batch_items").select("product_id").ilike("certificate_id", `%${q}%`).not("product_id", "is", null).limit(12),
  ]);

  const certIds = (byCert ?? []).map((r) => r.product_id as string).filter((id) => !(byText ?? []).some((p) => p.id === id));
  const { data: certProducts } = certIds.length
    ? await supabaseAdmin.from("products").select("id, name, public_id, sku, images, status, price_display_usd, sale_price_usd, is_published").in("id", certIds)
    : { data: [] as NonNullable<typeof byText> };

  const products = [...(byText ?? []), ...(certProducts ?? [])];
  const { data: links } = products.length
    ? await supabaseAdmin.from("inventory_batch_items").select("product_id, inventory_code").in("product_id", products.map((p) => p.id)).is("archived_at", null)
    : { data: [] as { product_id: string; inventory_code: string | null }[] };
  const linked = new Map((links ?? []).map((l) => [l.product_id, l.inventory_code]));

  const out = await Promise.all(products.map(async (p) => ({
    id: p.id,
    name: p.name,
    public_id: p.public_id,
    sku: p.sku,
    status: p.status,
    is_published: p.is_published,
    price_usd: p.status === "on_sale" && p.sale_price_usd ? Number(p.sale_price_usd) : p.price_display_usd != null ? Number(p.price_display_usd) : null,
    image_url: p.images ? await resolveFirstImageUrl(p.images as string[]) : null,
    linked_inventory_code: linked.get(p.id) ?? null,
  })));
  return NextResponse.json({ products: out });
}
