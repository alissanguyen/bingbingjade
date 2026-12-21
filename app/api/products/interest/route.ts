import { NextRequest, NextResponse, after } from "next/server";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { clientIp, consumeRate, hashIdentifier } from "@/lib/customer-platform/rate-limit";
import { getCustomerSession } from "@/lib/customer-platform/session";
import { isUuid } from "@/lib/customer-platform/saved";
import { isValidSessionId, shopperKey } from "@/lib/engagement/events";
import { engagementConfig } from "@/lib/engagement/config";
import { isFresh, lastSuccessfulRunMs, refreshIfStale } from "@/lib/engagement/aggregate";
import { engagementScope, engagementTables } from "@/lib/engagement/scope";
import { selectIndicators, type Indicator } from "@/lib/engagement/social-proof";
import { isPubliclyPurchasable, type PublicProductRow } from "@/lib/catalog/public-cards";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "private, no-store" };
const EMPTY = () => NextResponse.json({ indicators: [] as Indicator[] }, { headers: NO_STORE });

/**
 * Product-page social proof. Returns ONLY display-ready messages that passed
 * their thresholds — never raw counts, ids, or anything about who. The
 * current shopper is excluded from each count.
 *
 * Freshness: active carts are counted live on every request (so removals,
 * cleared carts and purchases disappear immediately); views and saves come
 * from product_engagement_stats and are shown only while that is fresh.
 */
export async function POST(req: NextRequest) {
  if (!phase2Enabled("social_proof")) return EMPTY();
  if (!isSameOrigin(req)) return EMPTY();
  if (Number(req.headers.get("content-length") ?? "0") > 1024) return EMPTY();
  const body = (await req.json().catch(() => null)) as { product_id?: unknown; visitor_id?: unknown } | null;
  if (!isUuid(body?.product_id)) return EMPTY();
  const productId = body.product_id.toLowerCase();
  const allowed = await consumeRate({ bucket: "p2_interest_ip_1h", windowSeconds: 3600, max: 400 }, hashIdentifier("p2_ip", clientIp(req.headers)));
  if (allowed === false) return EMPTY();

  after(() => refreshIfStale().catch(() => undefined));

  try {
    const cfg = engagementConfig();
    const visitorId = isValidSessionId(body.visitor_id) ? body.visitor_id : null;
    const since = new Date(Date.now() - cfg.cart_active_hours * 3600_000).toISOString();
    const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString();
    // Public deployments count only genuine activity; a test deployment
    // (Preview) only test activity — never a mix (lib/engagement/scope.ts).
    const scope = engagementScope();
    const [lastRun, statsRes, productRes, cartRes, session] = await Promise.all([
      lastSuccessfulRunMs(),
      supabaseAdmin.from(engagementTables(scope).stats).select("views_24h, active_saves").eq("product_id", productId).maybeSingle(),
      supabaseAdmin.from("products").select("is_published, status, reserved_until").eq("id", productId).maybeSingle(),
      // Live, not aggregated: a removal, a cleared cart (incl. after purchase)
      // or an expired add is reflected on the very next request. Uses the
      // partial index cart_interest_product_active_idx; bounded.
      supabaseAdmin.from("cart_interest").select("shopper_key, customer_id")
        .eq("product_id", productId).eq("is_test", scope === "test").is("removed_at", null).gte("last_activity_at", since).limit(200),
      getCustomerSession(),
    ]);
    if (!productRes.data) return EMPTY();
    const eligible = isPubliclyPurchasable(productRes.data as Pick<PublicProductRow, "is_published" | "status" | "reserved_until">);
    if (!eligible) return EMPTY();

    const customerId = session?.customer.id ?? null;
    const selfKeys = new Set([shopperKey(customerId, null), shopperKey(null, visitorId)].filter((k): k is string => !!k));
    // One person = one cart, however many keys (signed-in + this browser) they used.
    const people = new Set<string>();
    let inCart = false;
    for (const row of (cartRes.data ?? []) as { shopper_key: string; customer_id: string | null }[]) {
      const isSelf = selfKeys.has(row.shopper_key) || (!!customerId && row.customer_id === customerId);
      if (isSelf) { inCart = true; people.add("self"); continue; }
      people.add(row.customer_id ? `c:${row.customer_id}` : row.shopper_key);
    }

    const [savedSelf, viewSelfV, viewSelfC] = await Promise.all([
      customerId
        ? supabaseAdmin.from("customer_saved_products").select("id").eq("customer_id", customerId).eq("product_id", productId).is("removed_at", null).limit(1)
        : Promise.resolve({ data: [] }),
      visitorId
        ? supabaseAdmin.from("engagement_events").select("id").eq("visitor_id", visitorId).eq("product_id", productId).eq("event_type", "product_view").gte("occurred_at", dayAgo).limit(1)
        : Promise.resolve({ data: [] }),
      customerId
        ? supabaseAdmin.from("engagement_events").select("id").eq("customer_id", customerId).eq("product_id", productId).eq("event_type", "product_view").gte("occurred_at", dayAgo).limit(1)
        : Promise.resolve({ data: [] }),
    ]);

    const stats = statsRes.data as { views_24h: number; active_saves: number } | null;
    const indicators = selectIndicators(
      { views_24h: stats?.views_24h ?? 0, active_carts: people.size, active_saves: stats?.active_saves ?? 0 },
      {
        inCart,
        saved: (savedSelf.data ?? []).length > 0,
        viewed: (viewSelfV.data ?? []).length > 0 || (viewSelfC.data ?? []).length > 0,
      },
      cfg,
      { fresh: !!stats && isFresh(lastRun), eligible, enabled: {}, liveCarts: !cartRes.error },
    );
    return NextResponse.json({ indicators }, { headers: NO_STORE });
  } catch {
    return EMPTY();
  }
}
