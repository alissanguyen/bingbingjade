/**
 * Product discovery — SERVER-ONLY.
 *
 * Every section fetches a BOUNDED candidate set with indexed filters
 * (category, size_mm, price_display_usd, effective_date, status,
 * is_published), resolves cards with one options + one event-price query,
 * and ranks on the server. Nothing loads the whole catalog; nothing ranks in
 * the browser. Public sections are cached; personalised ones are not.
 *
 * Eligibility for every purchase-oriented section: published, status
 * available/on_sale, not currently on a reservation hold (isPubliclyPurchasable).
 */
import { unstable_cache } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  PUBLIC_PRODUCT_COLUMNS, isPubliclyPurchasable, publicCardsForIds, rowsToCards,
  type PublicCard, type PublicProductRow,
} from "@/lib/catalog/public-cards";
import { engagementConfig } from "@/lib/engagement/config";
import { lastSuccessfulRunMs } from "@/lib/engagement/aggregate";
import { engagementScope, engagementTables } from "@/lib/engagement/scope";
import {
  hasPersonalSignals, inDeclaredBangleRange, isSimilarBangleSize, personalScore, rankSimilar,
  type DeclaredSignals, type ObservedSignals, type PersonalReason, type Rankable,
} from "./scoring";
import { declaredBangleRange, type JadePreferences } from "@/lib/customer-platform/preferences";

const PURCHASABLE_STATUSES = ["available", "on_sale"];

export function toRankable(c: PublicCard, popularity = 0): Rankable {
  return {
    id: c.id, category: c.category, colors: c.colors, textures: c.textures, sizeMm: c.sizeMm, isOval: c.isOval,
    price: c.price, quickShip: c.quickShip, listedAt: c.listedAt, popularity,
  };
}

function baseQuery() {
  return supabaseAdmin
    .from("products")
    .select(PUBLIC_PRODUCT_COLUMNS)
    .eq("is_published", true)
    .in("status", PURCHASABLE_STATUSES);
}

async function rows(q: PromiseLike<{ data: unknown; error: { code?: string } | null }>): Promise<PublicProductRow[]> {
  const { data, error } = await q;
  if (error) {
    console.error("[discovery] candidate query failed", { code: error.code });
    return [];
  }
  return (data ?? []) as PublicProductRow[];
}

async function purchasableCards(list: PublicProductRow[]): Promise<PublicCard[]> {
  const nowMs = Date.now();
  const seen = new Set<string>();
  const unique = list.filter((r) => !seen.has(r.id) && seen.add(r.id) && isPubliclyPurchasable(r, nowMs));
  const cards = await rowsToCards(unique);
  return unique.map((r) => cards.get(r.id)!).filter(Boolean);
}

// ── You Might Also Like (improved existing section) ─────────────────────────

export type AnchorProduct = {
  id: string;
  category: string;
  size_mm?: number | string | null;
  is_oval?: boolean | null;
  price_display_usd: number | string | null;
  sale_price_usd: number | string | null;
  show_price: boolean | null;
  color: string[] | null;
  tier: string[] | null;
  quick_ship?: boolean | null;
};

function anchorRankable(a: AnchorProduct): Rankable {
  const p = a.show_price === false ? null : Number(a.sale_price_usd ?? a.price_display_usd ?? NaN);
  return {
    id: a.id, category: a.category, colors: a.color ?? [], textures: a.tier ?? [],
    sizeMm: a.size_mm == null || a.size_mm === "" ? null : Number(a.size_mm), isOval: !!a.is_oval,
    price: p != null && Number.isFinite(p) ? p : null, quickShip: !!a.quick_ship, listedAt: null,
  };
}

async function similarUncached(anchorJson: string): Promise<PublicCard[]> {
  const anchor = JSON.parse(anchorJson) as AnchorProduct;
  const a = anchorRankable(anchor);
  const n = engagementConfig().section_length;
  const queries: PromiseLike<{ data: unknown; error: { code?: string } | null }>[] = [
    baseQuery().eq("category", anchor.category).neq("id", anchor.id).order("effective_date", { ascending: false }).limit(40),
  ];
  if (a.sizeMm != null && (anchor.category === "bangle" || anchor.category === "bracelet")) {
    const span = anchor.category === "bangle" ? 3 : Math.max(1, a.sizeMm * 0.2);
    queries.push(baseQuery().eq("category", anchor.category).neq("id", anchor.id).gte("size_mm", a.sizeMm - span).lte("size_mm", a.sizeMm + span).limit(40));
  }
  if (a.price != null) {
    queries.push(baseQuery().eq("category", anchor.category).neq("id", anchor.id).eq("show_price", true).gte("price_display_usd", a.price / 2).lte("price_display_usd", a.price * 2).limit(40));
  }
  let candidates = (await Promise.all(queries.map(rows))).flat();
  if (new Set(candidates.map((c) => c.id)).size < n) {
    candidates = candidates.concat(await rows(baseQuery().neq("id", anchor.id).order("effective_date", { ascending: false }).limit(24)));
  }
  const cards = await purchasableCards(candidates);
  const byId = new Map(cards.map((c) => [c.id, c]));
  return rankSimilar(a, cards.map((c) => toRankable(c)), n).map((r) => byId.get(r.id)!);
}

const similarCached = unstable_cache(similarUncached, ["discovery-similar-v1"], { revalidate: 300, tags: ["discovery"] });

/** "You Might Also Like": attribute-similar, purchasable pieces (public, cached 5 min). */
export async function getSimilarProducts(anchor: AnchorProduct): Promise<PublicCard[]> {
  const key: AnchorProduct = {
    id: anchor.id, category: anchor.category, size_mm: anchor.size_mm ?? null, is_oval: !!anchor.is_oval,
    price_display_usd: anchor.show_price === false ? null : anchor.price_display_usd,
    sale_price_usd: anchor.show_price === false ? null : anchor.sale_price_usd,
    show_price: anchor.show_price, color: anchor.color ?? [], tier: anchor.tier ?? [], quick_ship: !!anchor.quick_ship,
  };
  try {
    return await similarCached(JSON.stringify(key));
  } catch {
    return [];
  }
}

// ── More in Your Size / More in Similar Sizes ───────────────────────────────

export type SizeSection = { title: "More in Your Size" | "More in Similar Sizes"; basis: "declared" | "contextual"; cards: PublicCard[]; shopHref: string };

export async function getSizeSection(params: {
  anchor: AnchorProduct | null;
  declared: { range: [number, number]; shapes: string[] | null } | null;
  exclude: Set<string>;
}): Promise<SizeSection | null> {
  const n = engagementConfig().section_length;
  const a = params.anchor ? anchorRankable(params.anchor) : null;
  let lo: number, hi: number, basis: SizeSection["basis"];
  if (params.declared) {
    [lo, hi] = [params.declared.range[0] - 0.5, params.declared.range[1] + 0.5];
    basis = "declared";
  } else if (a && a.category === "bangle" && a.sizeMm != null) {
    [lo, hi] = [a.sizeMm - 1, a.sizeMm + 1];
    basis = "contextual";
  } else {
    return null; // no reliable size information → no section
  }
  const list = await rows(baseQuery().eq("category", "bangle").gte("size_mm", lo).lte("size_mm", hi).order("effective_date", { ascending: false }).limit(60));
  let cards = (await purchasableCards(list)).filter((c) => !params.exclude.has(c.id) && c.id !== a?.id);
  cards = cards.filter((c) =>
    basis === "declared"
      ? inDeclaredBangleRange(toRankable(c), params.declared!.range, params.declared!.shapes)
      : isSimilarBangleSize(a!, toRankable(c)),
  );
  if (a) {
    const byId = new Map(cards.map((c) => [c.id, c]));
    cards = rankSimilar(a, cards.map((c) => toRankable(c)), n).map((r) => byId.get(r.id)!);
  } else {
    cards = cards.slice(0, n);
  }
  if (cards.length < 2) return null;
  const q = new URLSearchParams({ category: "bangle", minSize: String(Math.floor(lo * 10) / 10), maxSize: String(Math.ceil(hi * 10) / 10) });
  return { title: basis === "declared" ? "More in Your Size" : "More in Similar Sizes", basis, cards, shopHref: `/products?${q}` };
}

// ── Popular / Trending / Shoppers Also Viewed ───────────────────────────────
// Tables and cache keys follow the deployment's engagement scope: public
// deployments read only genuine aggregates, a test deployment only the test
// aggregates; the scope in every cache key keeps the two apart.
const SCOPE = engagementScope();

/** Rankings are hidden entirely if aggregation hasn't succeeded in 24 h. */
async function rankingsFresh(): Promise<boolean> {
  const last = await lastSuccessfulRunMs();
  return last != null && Date.now() - last < 24 * 3600_000;
}

async function rankedUncached(kind: "popular" | "trending"): Promise<PublicCard[]> {
  const col = kind === "popular" ? "popularity_score" : "trending_score";
  const flag = kind === "popular" ? "is_popular" : "is_trending";
  const { data, error } = await supabaseAdmin.from(engagementTables(SCOPE).stats).select(`product_id, ${col}`).eq(flag, true).order(col, { ascending: false }).limit(40);
  if (error || !data?.length) return [];
  const ids = data.map((r) => (r as { product_id: string }).product_id);
  return (await publicCardsForIds(ids, { purchasableOnly: true })).slice(0, engagementConfig().section_length);
}
const rankedCached = unstable_cache(rankedUncached, ["discovery-ranked-v1", SCOPE], { revalidate: 300, tags: ["discovery"] });

/** Genuine popular / trending pieces, or [] when data is insufficient or stale. */
export async function getRanked(kind: "popular" | "trending"): Promise<PublicCard[]> {
  try {
    if (!(await rankingsFresh())) return [];
    const cards = await rankedCached(kind);
    const cfg = engagementConfig();
    const min = kind === "popular" ? cfg.popular_min_products : cfg.trending_min_products;
    return cards.length >= min ? cards : [];
  } catch {
    return [];
  }
}

const trendingIdsCached = unstable_cache(
  async () => {
    const { data } = await supabaseAdmin.from(engagementTables(SCOPE).stats).select("product_id").eq("is_trending", true).limit(50);
    return (data ?? []).map((r) => r.product_id as string);
  },
  ["discovery-trending-ids-v1", SCOPE],
  { revalidate: 300, tags: ["discovery"] },
);

/** Ids that may carry a "Trending" badge (one cached query for a whole grid). */
export async function getTrendingIds(): Promise<Set<string>> {
  try {
    if (!(await rankingsFresh())) return new Set();
    const ids = await trendingIdsCached();
    return ids.length >= engagementConfig().trending_min_products ? new Set(ids) : new Set();
  } catch {
    return new Set();
  }
}

/** Whether the "Most Popular" shop sort has genuine data behind it. */
export async function popularSortAvailable(): Promise<boolean> {
  return (await getRanked("popular")).length > 0;
}

export async function getShoppersAlsoViewed(productId: string, exclude: Set<string>): Promise<PublicCard[]> {
  try {
    if (!(await rankingsFresh())) return [];
    const { data } = await supabaseAdmin.from(engagementTables(SCOPE).affinity).select("related_product_id").eq("product_id", productId).order("score", { ascending: false }).limit(16);
    const ids = (data ?? []).map((r) => r.related_product_id as string).filter((id) => !exclude.has(id));
    const cards = (await publicCardsForIds(ids, { purchasableOnly: true })).slice(0, engagementConfig().section_length);
    return cards.length >= engagementConfig().affinity_min_display ? cards : [];
  } catch {
    return [];
  }
}

// ── New arrivals (labelled fallback — never called "popular") ───────────────

const newArrivalsCached = unstable_cache(
  async (category: string | null) => {
    let q = baseQuery().order("effective_date", { ascending: false }).limit(24);
    if (category) q = q.eq("category", category);
    return (await purchasableCards(await rows(q))).slice(0, 12);
  },
  ["discovery-new-arrivals-v1"],
  { revalidate: 300, tags: ["discovery"] },
);

export async function getNewArrivals(category: string | null = null): Promise<PublicCard[]> {
  try {
    return (await newArrivalsCached(category)).slice(0, engagementConfig().section_length);
  } catch {
    return [];
  }
}

// ── Recently viewed (signed-in) ─────────────────────────────────────────────

export async function getCustomerRecentIds(customerId: string): Promise<{ id: string; viewedAt: string }[]> {
  const cfg = engagementConfig();
  const since = new Date(Date.now() - cfg.recent_history_days * 86_400_000).toISOString();
  const { data } = await supabaseAdmin
    .from("customer_recent_views").select("product_id, last_viewed_at")
    .eq("customer_id", customerId).gte("last_viewed_at", since)
    .order("last_viewed_at", { ascending: false }).limit(cfg.recent_keep);
  return (data ?? []).map((r) => ({ id: r.product_id as string, viewedAt: r.last_viewed_at as string }));
}

// ── Curated for You ─────────────────────────────────────────────────────────

export type CuratedResult =
  | { mode: "personal"; cards: (PublicCard & { reasons: PersonalReason[] })[] }
  | { mode: "new_arrivals"; cards: PublicCard[] };

export async function getCurated(params: {
  prefs: JadePreferences | null;
  savedIds: string[];
  recentIds: string[];
  allowBehavioral: boolean;
}): Promise<CuratedResult> {
  const n = engagementConfig().section_length;
  const p = params.prefs;
  const declared: DeclaredSignals = {
    categories: p?.categories ?? null,
    colors: p?.colors ?? null,
    textures: p?.textures ?? null,
    bangleRange: declaredBangleRange(p),
    bangleShapes: p?.bangle_shapes ?? null,
    budgetMin: p?.budget_min_usd ?? null,
    budgetMax: p?.budget_max_usd ?? null,
    readyToShip: p?.fulfillment === "ready_to_ship",
  };
  const signalIds = [...params.savedIds.slice(0, 30), ...(params.allowBehavioral ? params.recentIds.slice(0, 20) : [])];
  const signalCards = signalIds.length ? await publicCardsForIds(signalIds) : [];
  const byId = new Map(signalCards.map((c) => [c.id, c]));
  const observed: ObservedSignals = {
    saved: params.savedIds.map((id) => byId.get(id)).filter((c): c is PublicCard => !!c).map((c) => ({ category: c.category, colors: c.colors, textures: c.textures })),
    recent: params.allowBehavioral
      ? params.recentIds.map((id) => byId.get(id)).filter((c): c is PublicCard => !!c).map((c) => ({ category: c.category, colors: c.colors }))
      : [],
  };
  if (!hasPersonalSignals(declared, observed)) return { mode: "new_arrivals", cards: await getNewArrivals() };

  const cats = new Set<string>([...(declared.categories ?? []), ...observed.saved.map((s) => s.category)]);
  const queries: PromiseLike<{ data: unknown; error: { code?: string } | null }>[] = [
    baseQuery().order("effective_date", { ascending: false }).limit(60),
  ];
  if (cats.size > 0) queries.push(baseQuery().in("category", [...cats]).order("effective_date", { ascending: false }).limit(120));
  if (declared.bangleRange) {
    queries.push(baseQuery().eq("category", "bangle").gte("size_mm", declared.bangleRange[0] - 0.5).lte("size_mm", declared.bangleRange[1] + 0.5).limit(80));
  }
  const candidates = await purchasableCards((await Promise.all(queries.map(rows))).flat());
  const exclude = new Set(params.savedIds);
  const { data: pop } = await supabaseAdmin.from(engagementTables(SCOPE).stats).select("product_id, popularity_score").in("product_id", candidates.map((c) => c.id).slice(0, 300));
  const popMap = new Map((pop ?? []).map((r) => [r.product_id as string, Number(r.popularity_score)]));

  const scored = candidates
    .filter((c) => !exclude.has(c.id))
    .map((c) => ({ c, r: personalScore(toRankable(c, popMap.get(c.id) ?? 0), declared, observed) }))
    .filter((x) => x.r.reasons.length > 0)
    .sort((x, y) => y.r.score - x.r.score || x.c.id.localeCompare(y.c.id))
    .slice(0, n);
  if (scored.length < 2) return { mode: "new_arrivals", cards: await getNewArrivals() };
  return { mode: "personal", cards: scored.map((x) => ({ ...x.c, reasons: x.r.reasons.slice(0, 2) })) };
}
