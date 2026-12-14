import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { productMicroUrl, resolveImageUrl } from "@/lib/storage";

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q")?.trim() ?? "";
  if (q.length < 2) return NextResponse.json({ results: [] });

  const { data } = await supabase
    .from("products")
    .select("id, name, slug, public_id, category, price_display_usd, sale_price_usd, show_price, status, images")
    .eq("is_published", true)
    .neq("status", "archived")
    .ilike("name", `%${q}%`)
    .order("effective_date", { ascending: false }) // COALESCE(renewed_at, created_at), same as the collection page
    .limit(6);

  const results = await Promise.all((data ?? []).map(async (p) => {
    const rawImage = Array.isArray(p.images) ? (p.images[0] ?? null) : null;
    const image = rawImage ? productMicroUrl(rawImage) : null;
    return {
      id: p.id,
      name: p.name,
      slug: `${p.slug}-${p.public_id}`,
      category: p.category,
      price: p.show_price ? (p.status === "on_sale" ? p.sale_price_usd : p.price_display_usd) : null,
      image,
      onSale: p.status === "on_sale",
      sold: p.status === "sold",
      // For the contact form's product picker.
      publicId: p.public_id,
      slugPrefix: p.slug,
      status: p.status,
      listPrice: p.show_price ? p.price_display_usd : null,
      salePrice: p.show_price ? p.sale_price_usd : null,
      fullImage: rawImage ? await resolveImageUrl(rawImage) : null,
    };
  }));

  return NextResponse.json({ results });
}
