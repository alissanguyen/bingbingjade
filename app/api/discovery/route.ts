import { NextRequest, NextResponse, after } from "next/server";
import { customerAccountsEnabled, phase2Enabled } from "@/lib/customer-platform/flags";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { clientIp, consumeRate, hashIdentifier } from "@/lib/customer-platform/rate-limit";
import { getCustomerSession } from "@/lib/customer-platform/session";
import { isUuid, listSavedProductIds } from "@/lib/customer-platform/saved";
import { getCustomerSettings, getJadePreferences } from "@/lib/customer-platform/customer-settings-server";
import { declaredBangleRange } from "@/lib/customer-platform/preferences";
import { fetchPublicRows, publicCardsForIds, type PublicCard } from "@/lib/catalog/public-cards";
import { engagementConfig } from "@/lib/engagement/config";
import { refreshIfStale } from "@/lib/engagement/aggregate";
import {
  getCurated, getCustomerRecentIds, getRanked, getShoppersAlsoViewed, getSimilarProducts, getSizeSection,
  type AnchorProduct,
} from "@/lib/discovery/server";

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "private, no-store" };

export type DiscoverySection = {
  key: "recent" | "size" | "affinity" | "trending" | "popular" | "curated" | "new_arrivals";
  title: string;
  subtitle?: string;
  href?: string;
  cards: (PublicCard & { reasons?: string[] })[];
};

/**
 * Lazily-loaded discovery rows for the product page and homepage. Private
 * (may contain signed-in recommendations), never cached by the browser or
 * CDN. Every section is optional: a disabled feature, missing data or an
 * error simply omits it.
 */
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ sections: [] }, { status: 403, headers: NO_STORE });
  if (Number(req.headers.get("content-length") ?? "0") > 4096) return NextResponse.json({ sections: [] }, { status: 413, headers: NO_STORE });
  const allowed = await consumeRate({ bucket: "p2_discovery_ip_1h", windowSeconds: 3600, max: 300 }, hashIdentifier("p2_ip", clientIp(req.headers)));
  if (allowed === false) return NextResponse.json({ sections: [] }, { status: 429, headers: NO_STORE });

  const body = (await req.json().catch(() => null)) as { context?: unknown; product_id?: unknown; recent_ids?: unknown } | null;
  const context = body?.context === "product" || body?.context === "home" ? body.context : null;
  if (!context) return NextResponse.json({ sections: [] }, { status: 400, headers: NO_STORE });
  const productId = isUuid(body?.product_id) ? body.product_id.toLowerCase() : null;
  const cfg = engagementConfig();

  after(() => refreshIfStale().catch(() => undefined));

  const sections: DiscoverySection[] = [];
  const shown = new Set<string>(productId ? [productId] : []);
  const take = (cards: PublicCard[]) => {
    const out = cards.filter((c) => !shown.has(c.id));
    out.forEach((c) => shown.add(c.id));
    return out;
  };

  try {
    const session = customerAccountsEnabled() ? await getCustomerSession() : null;
    const customerId = session?.customer.id ?? null;
    const settings = customerId ? await getCustomerSettings(customerId) : null;
    const allowBehavioral = !settings?.personalization_opt_out;
    const prefs = customerId && phase2Enabled("jade_preferences") ? await getJadePreferences(customerId) : null;

    // Recently viewed: signed-in → server history; guest → ids from this browser.
    let recentIds: string[] = [];
    if (phase2Enabled("recently_viewed")) {
      if (customerId) recentIds = allowBehavioral ? (await getCustomerRecentIds(customerId)).map((r) => r.id) : [];
      else if (Array.isArray(body?.recent_ids)) recentIds = body.recent_ids.filter(isUuid).map((s) => s.toLowerCase()).slice(0, cfg.recent_keep);
    }

    if (context === "product" && productId) {
      const [anchorRow] = await fetchPublicRows([productId]);
      const anchor: AnchorProduct | null = anchorRow && anchorRow.is_published ? (anchorRow as unknown as AnchorProduct) : null;
      // The server-rendered "You Might Also Like" row — exclude its pieces here.
      if (anchor) (await getSimilarProducts(anchor)).forEach((c) => shown.add(c.id));

      if (phase2Enabled("personalized") && anchor) {
        const range = declaredBangleRange(prefs);
        const size = await getSizeSection({
          anchor: anchor.category === "bangle" ? anchor : null,
          declared: range && anchor.category === "bangle" ? { range, shapes: prefs?.bangle_shapes ?? null } : null,
          exclude: shown,
        });
        if (size) {
          const cards = take(size.cards);
          if (cards.length >= 2) sections.push({
            key: "size", title: size.title, href: size.shopHref,
            subtitle: size.basis === "declared" ? "Based on the bangle size in your jade preferences" : "Bangles within 1 mm of this piece, same shape",
            cards,
          });
        }
      }
      if (phase2Enabled("affinity")) {
        const cards = take(await getShoppersAlsoViewed(productId, shown));
        if (cards.length >= cfg.affinity_min_display) sections.push({ key: "affinity", title: "Shoppers Also Viewed", cards });
      }
    }

    if (context === "home") {
      if (phase2Enabled("personalized") && customerId) {
        const savedIds = phase2Enabled("saved_pieces") ? await listSavedProductIds(customerId).catch(() => []) : [];
        const curated = await getCurated({ prefs, savedIds, recentIds, allowBehavioral });
        if (curated.mode === "personal") {
          const cards = curated.cards.filter((c) => !shown.has(c.id));
          cards.forEach((c) => shown.add(c.id));
          if (cards.length >= 2) sections.push({ key: "curated", title: "Curated for You", subtitle: "Chosen from your jade preferences and saved pieces", cards });
        } else {
          const cards = take(curated.cards);
          if (cards.length >= 2) sections.push({ key: "new_arrivals", title: "New Arrivals", subtitle: "Tell us what you love in My Jade Preferences for a personal selection", href: "/products", cards });
        }
      }
      if (phase2Enabled("trending")) {
        const cards = take(await getRanked("trending"));
        if (cards.length >= cfg.trending_min_products) sections.push({ key: "trending", title: "Trending Now", subtitle: "Pieces drawing the most new interest this week", cards });
      }
      if (phase2Enabled("popular")) {
        const cards = take(await getRanked("popular"));
        if (cards.length >= cfg.popular_min_products) sections.push({ key: "popular", title: "Popular Pieces", subtitle: "Most loved by shoppers over the past month", href: "/products?sort=popular", cards });
      }
    }

    if (recentIds.length > 0) {
      const ids = recentIds.filter((id) => id !== productId);
      // Public carousels show only pieces that can still be bought.
      const cards = (await publicCardsForIds(ids, { purchasableOnly: true })).slice(0, cfg.recent_display);
      if (cards.length > 0) sections.push({ key: "recent", title: "Recently Viewed", href: customerId ? "/account/recently-viewed" : undefined, cards });
    }
  } catch {
    /* discovery is optional */
  }
  return NextResponse.json({ sections }, { headers: NO_STORE });
}
