export const dynamic = "force-dynamic";

import { supabaseAdmin } from "@/lib/supabase-admin";
import { productSlug } from "@/lib/slug";
import { resolveFirstImageUrl } from "@/lib/storage";
import { NewDropsClient, type DropsProduct, type PickerSubscriber } from "./NewDropsClient";

export default async function NewDropsPage() {
  const [{ data: raw }, { data: subs }, { count }] = await Promise.all([
    supabaseAdmin
      .from("products")
      .select("id, name, category, slug, public_id, price_display_usd, sale_price_usd, status, images, created_at, renewed_at")
      .eq("is_published", true)
      .neq("status", "sold")
      // Same order as the products page: newest listing date first, where
      // Renew moves a piece to the front (effective_date = renewed_at ?? created_at).
      .order("effective_date", { ascending: false })
      .order("id")
      .limit(100),
    supabaseAdmin
      .from("email_subscribers")
      .select("id, email, subscribed_at")
      .is("unsubscribed_at", null)
      .order("subscribed_at", { ascending: false }),
    supabaseAdmin
      .from("email_subscribers")
      .select("id", { count: "exact", head: true })
      .is("unsubscribed_at", null),
  ]);

  const sorted = raw ?? [];

  const products: DropsProduct[] = await Promise.all(
    sorted.map(async (p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      slug: productSlug(p),
      price_display_usd: p.price_display_usd,
      sale_price_usd: p.sale_price_usd,
      status: p.status,
      imageUrl: await resolveFirstImageUrl(p.images ?? []),
      created_at: p.created_at,
    }))
  );

  return (
    <NewDropsClient
      products={products}
      subscribers={(subs ?? []) as PickerSubscriber[]}
      subscriberCount={count ?? 0}
    />
  );
}
