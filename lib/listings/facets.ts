/**
 * Storefront filter counts (how many pieces per status, origin, color…).
 * Counted in Postgres. The page used to download rows and count them, which
 * the API's 1,000-row cap silently turned into wrong numbers.
 */
import { unstable_cache } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { fetchAllRows } from "@/lib/supabase-fetch-all";

export interface StorefrontFacets {
  status: Record<string, number>;
  origin: Record<string, number>;
  color: Record<string, number>;
  shipping: Record<string, number>;
  clearance: number;
}

interface FacetRow { status: string; is_clearance: boolean; origin: string | null; color: string[] | null; quick_ship: boolean }

export function countFacets(rows: FacetRow[]): StorefrontFacets {
  const f: StorefrontFacets = { status: {}, origin: {}, color: {}, shipping: {}, clearance: 0 };
  const add = (m: Record<string, number>, k: string | null) => { if (k) m[k] = (m[k] ?? 0) + 1; };
  for (const p of rows) {
    add(f.status, p.status);
    add(f.origin, p.origin);
    add(f.shipping, p.quick_ship ? "ship_now" : "standard");
    for (const c of p.color ?? []) add(f.color, c);
    if (p.is_clearance) f.clearance++;
  }
  return f;
}

const cached = unstable_cache(
  async (categories: string[]): Promise<StorefrontFacets> => {
    const { data, error } = await supabaseAdmin.rpc("storefront_facet_counts", { p_categories: categories });
    if (!error) return data as StorefrontFacets;
    // migration_142 not applied yet: count every row, in pages.
    return countFacets(await fetchAllRows<FacetRow>((from, to) => {
      let q = supabaseAdmin.from("products").select("status, is_clearance, origin, color, quick_ship")
        .eq("is_published", true).neq("status", "archived");
      if (categories.length > 0) q = q.in("category", categories);
      return q.order("id").range(from, to);
    }));
  },
  ["storefront-facets-v1"],
  { revalidate: 120 }
);

/** Counts are decoration: if they can't be loaded the page still renders. */
export const getStorefrontFacets = (categories: string[]): Promise<StorefrontFacets> =>
  cached([...new Set(categories)].sort()).catch((e) => {
    console.error("[storefront-facets]", e);
    return countFacets([]);
  });
