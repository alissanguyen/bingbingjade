/**
 * Engagement event contract — pure, browser-safe, unit-tested.
 *
 * The browser may only submit the storefront event types below, with a fixed
 * metadata allowlist per type. Everything else is dropped. Purchases are NOT
 * an engagement event: they stay sourced from orders/payments.
 */

export const CLIENT_EVENT_TYPES = [
  "product_view",
  "cart_add",
  "cart_remove",
  "cart_clear",
  "checkout_start",
  "save_add",
  "save_remove",
  "recommendation_view",
  "recommendation_click",
] as const;
export type ClientEventType = (typeof CLIENT_EVENT_TYPES)[number];
export type ServerEventType = "account_activated";
export type EngagementEventType = ClientEventType | ServerEventType;

export const MAX_EVENTS_PER_REQUEST = 20;

/** Recommendation sections that may report impressions / clicks. */
export const RECOMMENDATION_SECTIONS = [
  "similar", "size", "affinity", "recent", "popular", "trending", "curated", "saved_similar",
] as const;
export type RecommendationSection = (typeof RECOMMENDATION_SECTIONS)[number];

/**
 * Deduplication windows (documented in the architecture doc). A repeat of
 * the same event by the same tab-session inside the window is stored once:
 * refreshing a product page 20 times within 30 minutes = 1 view.
 */
export const DEDUP_WINDOW_MS: Record<ClientEventType, number> = {
  product_view: 30 * 60 * 1000,
  cart_add: 5 * 60 * 1000,
  cart_remove: 5 * 60 * 1000,
  cart_clear: 5 * 60 * 1000,
  checkout_start: 10 * 60 * 1000,
  save_add: 5 * 60 * 1000,
  save_remove: 5 * 60 * 1000,
  recommendation_view: 30 * 60 * 1000,
  recommendation_click: 5 * 60 * 1000,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_RE = /^[A-Za-z0-9_-]{16,64}$/;

const NEEDS_PRODUCT: Record<ClientEventType, boolean> = {
  product_view: true,
  cart_add: true,
  cart_remove: true,
  cart_clear: false,
  checkout_start: false,
  save_add: true,
  save_remove: true,
  recommendation_view: true,
  recommendation_click: true,
};

export type ValidEvent = {
  eventType: ClientEventType;
  productId: string | null;
  metadata: Record<string, string | number>;
};

export function isValidSessionId(v: unknown): v is string {
  return typeof v === "string" && SESSION_RE.test(v);
}

function pickMetadata(type: ClientEventType, raw: unknown): Record<string, string | number> {
  const m = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Record<string, string | number> = {};
  if (type === "product_view" || type === "cart_add" || type === "cart_remove") {
    if (typeof m.option_id === "string" && UUID_RE.test(m.option_id)) out.option_id = m.option_id.toLowerCase();
  }
  if (type === "cart_add" || type === "cart_remove") {
    if (m.fulfillment === "available_now" || m.fulfillment === "sourced_for_you") out.fulfillment = m.fulfillment;
  }
  if (type === "checkout_start") {
    if (typeof m.item_count === "number" && Number.isInteger(m.item_count) && m.item_count >= 0 && m.item_count <= 50) {
      out.item_count = m.item_count;
    }
    if (m.flow === "legacy" || m.flow === "hosted") out.flow = m.flow;
  }
  if (type === "recommendation_view" || type === "recommendation_click" || type === "product_view") {
    if (typeof m.section === "string" && (RECOMMENDATION_SECTIONS as readonly string[]).includes(m.section)) out.section = m.section;
  }
  return out;
}

/** Validate a client batch. Unknown types, bad ids and extra fields are dropped. */
export function validateClientEvents(raw: unknown): ValidEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: ValidEvent[] = [];
  for (const item of raw.slice(0, MAX_EVENTS_PER_REQUEST)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const type = e.type;
    if (typeof type !== "string" || !(CLIENT_EVENT_TYPES as readonly string[]).includes(type)) continue;
    const eventType = type as ClientEventType;
    const needsProduct = NEEDS_PRODUCT[eventType];
    const productId = typeof e.product_id === "string" && UUID_RE.test(e.product_id) ? e.product_id.toLowerCase() : null;
    if (needsProduct && !productId) continue;
    const metadata = pickMetadata(eventType, e.metadata);
    if ((eventType === "recommendation_view" || eventType === "recommendation_click") && !metadata.section) continue;
    out.push({ eventType, productId: needsProduct ? productId : null, metadata });
  }
  return out;
}

/**
 * Dedup key. Keyed on the persistent visitor id when present (so a second tab
 * doesn't double-count), otherwise the tab session id.
 */
export function dedupKey(e: ValidEvent, identity: string, nowMs: number): string {
  const bucket = Math.floor(nowMs / DEDUP_WINDOW_MS[e.eventType]);
  const option = typeof e.metadata.option_id === "string" ? e.metadata.option_id : "-";
  const section = typeof e.metadata.section === "string" && e.eventType.startsWith("recommendation") ? `:${e.metadata.section}` : "";
  return `${e.eventType}:${identity}:${e.productId ?? "-"}:${option}${section}:${bucket}`;
}

const BOT_UA = /bot|crawl|spider|slurp|preview|headless|lighthouse|pingdom|monitor|curl|wget|python-requests|axios|node-fetch/i;

export function isLikelyBot(userAgent: string | null): boolean {
  if (!userAgent || userAgent.length < 10) return true;
  return BOT_UA.test(userAgent);
}

/** shopper key for cart_interest: signed-in customer wins over the browser id. */
export function shopperKey(customerId: string | null, visitorId: string | null): string | null {
  if (customerId && UUID_RE.test(customerId)) return `c:${customerId.toLowerCase()}`;
  if (visitorId && SESSION_RE.test(visitorId)) return `v:${visitorId}`;
  return null;
}
