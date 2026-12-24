/**
 * Customer account read models — SERVER-ONLY.
 *
 * Every query here:
 *   1. is scoped to the signed-in customer's id server-side (never an id from
 *      the browser) — ownership = orders.customer_id OR
 *      orders.placed_by_customer_id equals that id;
 *   2. names its columns explicitly (the *_SELECT constants below are pinned
 *      by __tests__/customer-platform/engagement-and-privacy.test.ts so nobody
 *      widens them to "*" or adds cost/admin columns);
 *   3. reads stored transaction values only — never a current product price.
 *
 * Deliberately never selected: orders.cogs_cents / notes / review_flags /
 * created_by / inventory_expense_*, order_items.unit_cost_cents / cost_basis /
 * pricing_base_price_usd, products.imported_price_vnd / acquisition_cost_usd /
 * price columns / vendor_id / sourcing_notes, store_credits.internal_note /
 * issued_by, coupon_campaigns.notes / created_by, customer_addresses.tax_id_*.
 */

import { supabaseAdmin } from "../supabase-admin";
import { productGalleryUrl, productThumbUrl, supabaseImageUrl } from "../storage";
import { couponDiscountLabel, getRedemptionCounts } from "../coupon-lifecycle";
import { getStoreCreditDisplayConditions, type StoreCreditRow } from "../store-credit";
import { collectionOwnership, type OrderStatusInput, type Ownership } from "./order-view";
import { normalizeEmail } from "./validation";
import {
  couponRemainingUses,
  couponWalletStatus,
  storeCreditWalletStatus,
  welcomeCouponWalletStatus,
  type WalletStatus,
} from "./rewards-view";

export const CUSTOMER_ORDER_LIST_SELECT =
  "id, order_number, created_at, order_status, status, capture_status, cancellation_reason, amount_total, currency, order_items(id, product_name, option_label, quantity, product_snapshot)";

export const CUSTOMER_ORDER_DETAIL_SELECT =
  "id, order_number, created_at, order_status, status, capture_status, cancellation_reason, order_type, amount_total, currency, discount_amount_cents, discount_source, store_credit_used_cents, sourcing_credit_applied, reservation_deposit_credit_cents, fee_breakdown, authorized_amount, captured_amount, stripe_amount_cents, estimated_delivery_date, shipping_address_id, shipping_address_json, customer_email, order_items(id, product_id, product_name, option_label, price_usd, quantity, product_snapshot, product_snapshot_source)";

export const CUSTOMER_COLLECTION_ORDER_SELECT =
  "id, order_number, created_at, order_status, status, capture_status, order_items(id, product_id, product_name, option_label, price_usd, quantity, product_snapshot, product_snapshot_source)";

export const CUSTOMER_PRODUCT_SELECT =
  "id, name, category, images, color, tier, size, size_detailed, size_mm, wrist_size, is_oval, origin, description, blemishes, slug, public_id, is_published";

export const CUSTOMER_SHIPMENT_SELECT =
  "status, carrier, tracking_number, tracking_url, shipped_at, delivered_at, estimated_delivery_start, estimated_delivery_end";

export const CUSTOMER_ADDRESS_SNAPSHOT_SELECT =
  "recipient_name, address_line1, address_line2, city, state_or_region, postal_code, country";

export const CUSTOMER_STORE_CREDIT_SELECT =
  "id, code, customer_email, customer_id, currency, original_amount_cents, remaining_amount_cents, status, reason, customer_message, issued_at, starts_at, expires_at, minimum_merchandise_subtotal_cents, maximum_line_items, eligible_fulfillment_types, eligible_product_ids, eligible_collection_ids, excluded_product_ids, exclude_sale_items, exclude_clearance_items, allow_with_discount_codes, allow_with_other_store_credits, usage_mode, maximum_credit_per_order_cents, maximum_credit_percentage";

export const CUSTOMER_COUPON_SELECT =
  "id, code, name, customer_email, discount_type, discount_value, active, starts_at, ends_at, max_total_redemptions, max_redemptions_per_customer, minimum_order_amount, new_customers_only, coupon_purpose, created_at";

const ownedBy = (customerId: string) => `customer_id.eq.${customerId},placed_by_customer_id.eq.${customerId}`;

type Snapshot = {
  name?: string;
  category?: string;
  images?: string[];
  color?: string[];
  tier?: string[] | string;
  size?: string | number;
  size_detailed?: unknown;
  is_oval?: boolean;
  wrist_size?: string | null;
  origin?: string;
  description?: string;
  blemishes?: string;
  slug?: string;
  public_id?: string;
  option?: { label?: string; images?: string[] };
};

function snapshotOf(raw: unknown): Snapshot | null {
  return raw && typeof raw === "object" ? (raw as Snapshot) : null;
}

function firstImage(s: Snapshot | null): string | null {
  const optionImg = s?.option?.images?.find((x) => typeof x === "string" && x);
  const img = optionImg ?? s?.images?.find((x) => typeof x === "string" && x);
  return img ?? null;
}

// ── Orders ───────────────────────────────────────────────────────────────────

export type OrderListItem = {
  id: string;
  orderNumber: string | null;
  createdAt: string;
  statusInput: OrderStatusInput;
  amountTotalCents: number;
  itemCount: number;
  items: { id: string; name: string; option: string | null; thumb: string | null }[];
};

export async function listCustomerOrders(customerId: string, page: number, pageSize = 10): Promise<{ orders: OrderListItem[]; total: number }> {
  const from = Math.max(0, page - 1) * pageSize;
  const { data, count, error } = await supabaseAdmin
    .from("orders")
    .select(CUSTOMER_ORDER_LIST_SELECT, { count: "exact" })
    .or(ownedBy(customerId))
    .order("created_at", { ascending: false })
    .range(from, from + pageSize - 1);
  if (error) throw new Error(`listCustomerOrders: ${error.message}`);

  const orders = (data ?? []).map((o) => {
    const items = (Array.isArray(o.order_items) ? o.order_items : []) as {
      id: string; product_name: string; option_label: string | null; quantity: number | null; product_snapshot: unknown;
    }[];
    return {
      id: o.id as string,
      orderNumber: (o.order_number as string | null) ?? null,
      createdAt: o.created_at as string,
      statusInput: {
        order_status: o.order_status as string | null,
        status: o.status as string | null,
        capture_status: o.capture_status as string | null,
        cancellation_reason: o.cancellation_reason as string | null,
      },
      amountTotalCents: (o.amount_total as number | null) ?? 0,
      itemCount: items.reduce((s, i) => s + Math.max(1, i.quantity ?? 1), 0),
      items: items.slice(0, 4).map((i) => {
        const img = firstImage(snapshotOf(i.product_snapshot));
        return { id: i.id, name: i.product_name, option: i.option_label, thumb: img ? productThumbUrl(img) : null };
      }),
    };
  });
  return { orders, total: count ?? orders.length };
}

export type ShippingSnapshot = {
  name: string | null; line1: string; line2: string | null; city: string | null; state: string | null; postal: string | null; country: string | null;
};

async function orderShippingSnapshot(order: { shipping_address_id: string | null; shipping_address_json: unknown }): Promise<ShippingSnapshot | null> {
  if (order.shipping_address_id) {
    const { data } = await supabaseAdmin
      .from("customer_addresses")
      .select(CUSTOMER_ADDRESS_SNAPSHOT_SELECT)
      .eq("id", order.shipping_address_id)
      .maybeSingle();
    if (data?.address_line1) {
      return {
        name: data.recipient_name ?? null, line1: data.address_line1, line2: data.address_line2 ?? null,
        city: data.city ?? null, state: data.state_or_region ?? null, postal: data.postal_code ?? null, country: data.country ?? null,
      };
    }
  }
  const j = order.shipping_address_json as Record<string, unknown> | null;
  if (j && typeof j.address_line1 === "string") {
    const s = (k: string) => (typeof j[k] === "string" ? (j[k] as string) : null);
    return { name: s("recipient_name"), line1: j.address_line1, line2: s("address_line2"), city: s("city"), state: s("state_or_region"), postal: s("postal_code"), country: s("country") };
  }
  return null;
}

/** Items of these orders that were physically returned (return inspected), and those with a return in progress. */
async function returnState(orderIds: string[]): Promise<{ returned: Set<string>; inProgress: Set<string> }> {
  const returned = new Set<string>();
  const inProgress = new Set<string>();
  if (orderIds.length === 0) return { returned, inProgress };
  const { data: rets } = await supabaseAdmin.from("returns").select("claim_id, status").in("order_id", orderIds);
  if (!rets || rets.length === 0) return { returned, inProgress };
  const claimIds = [...new Set(rets.map((r) => r.claim_id as string))];
  const { data: items } = await supabaseAdmin.from("claim_items").select("claim_id, order_item_id").in("claim_id", claimIds);
  const statusByClaim = new Map<string, string[]>();
  for (const r of rets) statusByClaim.set(r.claim_id, [...(statusByClaim.get(r.claim_id) ?? []), r.status]);
  for (const it of items ?? []) {
    const statuses = statusByClaim.get(it.claim_id) ?? [];
    if (statuses.includes("inspecting_complete")) returned.add(it.order_item_id);
    else if (statuses.length > 0) inProgress.add(it.order_item_id);
  }
  return { returned, inProgress };
}

export async function getCustomerOrder(customerId: string, orderNumber: string) {
  if (!/^[A-Za-z0-9-]{3,40}$/.test(orderNumber)) return null;
  const { data: order } = await supabaseAdmin
    .from("orders")
    .select(CUSTOMER_ORDER_DETAIL_SELECT)
    .eq("order_number", orderNumber)
    .or(ownedBy(customerId))
    .maybeSingle();
  if (!order) return null;

  const [shipping, shipmentsRes, refundsRes, rs] = await Promise.all([
    orderShippingSnapshot(order as { shipping_address_id: string | null; shipping_address_json: unknown }),
    supabaseAdmin.from("shipments").select(CUSTOMER_SHIPMENT_SELECT).eq("order_id", order.id).order("created_at", { ascending: true }),
    supabaseAdmin.from("claim_refunds").select("amount_usd, status").eq("order_id", order.id).eq("status", "succeeded"),
    returnState([order.id as string]),
  ]);

  const refundedCents = (refundsRes.data ?? []).reduce((s, r) => s + Math.round(Number(r.amount_usd) * 100), 0);
  const items = (Array.isArray(order.order_items) ? order.order_items : []) as {
    id: string; product_id: string | null; product_name: string; option_label: string | null;
    price_usd: number | string | null; quantity: number | null; product_snapshot: unknown;
  }[];

  return {
    order,
    shipping,
    shipments: shipmentsRes.data ?? [],
    refundedCents,
    items: items.map((i) => {
      const img = firstImage(snapshotOf(i.product_snapshot));
      return {
        id: i.id,
        name: i.product_name,
        option: i.option_label,
        priceUsd: i.price_usd,
        quantity: i.quantity ?? 1,
        thumb: img ? productThumbUrl(img) : null,
        returned: rs.returned.has(i.id),
        returnInProgress: rs.inProgress.has(i.id),
      };
    }),
  };
}

// ── Collection ───────────────────────────────────────────────────────────────

export type CollectionPiece = {
  orderItemId: string;
  orderNumber: string | null;
  acquiredAt: string;
  ownership: Ownership;
  delivered: boolean;
  returnInProgress: boolean;
  name: string;
  option: string | null;
  category: string | null;
  colors: string[];
  tier: string[];
  size: string | null;
  dimensions: string | null;      // recorded measurements, e.g. "58 × 12 × 8 mm (size × width × thickness)"
  wristSize: string | null;
  origin: string | null;
  description: string | null;
  blemishes: string | null;
  images: string[];               // storage paths / urls, unresolved
  publicSlug: string | null;      // only when the listing is still published
  dataSource: "purchase" | "current" | "backfill" | "none";
  priceUsd: number | string | null;
};

/** Same wording as the product page's "Dimensions" block. Pure, unit-tested. */
export function formatDimensions(sizeDetailed: unknown, isOval: unknown): string | null {
  if (!Array.isArray(sizeDetailed)) return null;
  const vals = sizeDetailed.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null));
  if (!vals.some((v) => v != null)) return null;
  const legend = isOval === true ? "long dia × short dia × width × thickness" : "size × width × thickness";
  return `${vals.map((v) => (v == null ? "—" : String(v))).join(" × ")} mm (${legend})`;
}

function asStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && x.length > 0);
  if (typeof v === "string" && v) return [v];
  return [];
}

/**
 * Builds every collection piece for the customer. A collection is bounded
 * by the customer's own purchases (dozens, not thousands), so one ordered
 * query plus one product lookup is enough.
 */
export async function getCustomerCollection(customerId: string): Promise<{ pieces: CollectionPiece[]; pendingCount: number }> {
  const { data: orders, error } = await supabaseAdmin
    .from("orders")
    .select(CUSTOMER_COLLECTION_ORDER_SELECT)
    .or(ownedBy(customerId))
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(`getCustomerCollection: ${error.message}`);

  const rs = await returnState((orders ?? []).map((o) => o.id as string));

  type Line = { id: string; product_id: string | null; product_name: string; option_label: string | null; price_usd: number | string | null; product_snapshot: unknown; product_snapshot_source: string | null };
  const candidates: { order: (typeof orders)[number]; line: Line; ownership: Ownership }[] = [];
  let pendingCount = 0;
  for (const o of orders ?? []) {
    const status: OrderStatusInput = { order_status: o.order_status, status: o.status, capture_status: o.capture_status };
    for (const line of (Array.isArray(o.order_items) ? o.order_items : []) as Line[]) {
      const ownership = collectionOwnership(status, rs.returned.has(line.id));
      if (ownership === "pending") pendingCount++;
      if (ownership === "owned") candidates.push({ order: o, line, ownership });
    }
  }

  // Live product data only where there is no purchase-time snapshot.
  const needLive = [...new Set(candidates.filter((c) => c.line.product_snapshot_source !== "purchase" && c.line.product_id).map((c) => c.line.product_id as string))];
  const live = new Map<string, Record<string, unknown>>();
  if (needLive.length > 0) {
    const { data: products } = await supabaseAdmin.from("products").select(CUSTOMER_PRODUCT_SELECT).in("id", needLive);
    for (const p of products ?? []) live.set(p.id as string, p as Record<string, unknown>);
  }
  // Public links only for listings that are still published.
  const linkIds = [...new Set(candidates.map((c) => c.line.product_id).filter((v): v is string => !!v && !live.has(v)))];
  const published = new Map<string, string | null>();
  if (linkIds.length > 0) {
    const { data: rows } = await supabaseAdmin.from("products").select("id, slug, is_published").in("id", linkIds);
    for (const r of rows ?? []) if (r.is_published) published.set(r.id as string, (r.slug as string | null) ?? null);
  }
  for (const [id, p] of live) if (p.is_published) published.set(id, (p.slug as string | null) ?? null);

  const pieces = candidates.map(({ order, line }): CollectionPiece => {
    const snap = snapshotOf(line.product_snapshot);
    const liveP = line.product_id ? live.get(line.product_id) : undefined;
    const usePurchase = line.product_snapshot_source === "purchase" && snap;
    const src: Snapshot | null = usePurchase ? snap : (liveP as Snapshot | undefined) ?? snap;
    const dataSource: CollectionPiece["dataSource"] = usePurchase ? "purchase" : liveP ? "current" : snap ? "backfill" : "none";
    const optionImages = asStringArray(snap?.option?.images);
    return {
      orderItemId: line.id,
      orderNumber: order.order_number,
      acquiredAt: order.created_at,
      ownership: "owned",
      delivered: order.order_status === "delivered",
      returnInProgress: rs.inProgress.has(line.id),
      name: line.product_name,
      option: line.option_label,
      category: (src?.category as string | undefined) ?? null,
      colors: asStringArray(src?.color),
      tier: asStringArray(src?.tier),
      size: src?.size != null && src.size !== "" ? String(src.size) : null,
      dimensions: formatDimensions(src?.size_detailed, src?.is_oval),
      wristSize: typeof src?.wrist_size === "string" && src.wrist_size.trim() ? src.wrist_size.trim() : null,
      origin: (src?.origin as string | undefined) ?? null,
      description: (src?.description as string | undefined) ?? null,
      blemishes: (src?.blemishes as string | undefined) ?? null,
      images: optionImages.length > 0 ? [...optionImages, ...asStringArray(src?.images)] : asStringArray(src?.images),
      publicSlug: line.product_id ? published.get(line.product_id) ?? null : null,
      dataSource,
      priceUsd: line.price_usd,
    };
  });

  return { pieces, pendingCount };
}

export async function getCollectionPiece(customerId: string, orderItemId: string): Promise<CollectionPiece | null> {
  if (!/^[0-9a-f-]{36}$/i.test(orderItemId)) return null;
  const { pieces } = await getCustomerCollection(customerId);
  return pieces.find((p) => p.orderItemId === orderItemId) ?? null;
}

export const collectionThumb = (path: string) => productThumbUrl(path);
export const collectionGallery = (path: string) => productGalleryUrl(path);
/** Uncropped cover, 800 px wide, so the collection gallery keeps each photo's own shape. */
export const collectionCover = (path: string) =>
  supabaseImageUrl(path, { width: 800, quality: 78, format: "webp", resize: "contain" });

// ── Rewards & offers ─────────────────────────────────────────────────────────

export type RewardsSummary = {
  referralCode: string | null;
  legacyBalanceUsd: number;
  legacyHistory: { id: string; type: string; amountUsd: number; createdAt: string }[];
  referrals: { successful: number; pending: number };
  storeCredits: {
    id: string; code: string; reasonLabel: string; message: string | null;
    originalCents: number; remainingCents: number; status: WalletStatus;
    issuedAt: string; startsAt: string | null; expiresAt: string | null; conditions: string[];
    /** Set when the credit is tied to an email other than the account's current one (checkout still requires that email). */
    checkoutEmail: string | null;
  }[];
};

const LEDGER_LABEL: Record<string, string> = {
  referral_reward: "Referral reward",
  manual_credit: "Credit added",
  redemption: "Used at checkout",
  reversal: "Adjustment",
};

const STORE_CREDIT_REASON_LABEL: Record<string, string> = {
  goodwill_resolution: "Goodwill credit",
  canceled_order: "Cancelled order credit",
  damaged_lost_package: "Shipping issue credit",
  return: "Return credit",
  price_adjustment: "Price adjustment",
  loyalty_vip: "Loyalty credit",
  other: "Store credit",
};

export async function getCustomerRewards(customer: { id: string; email: string }): Promise<RewardsSummary> {
  // Two parameterized queries (never interpolate the email into a filter string).
  const currentEmail = normalizeEmail(customer.email);
  const [custRes, ledgerRes, referralsRes, linkedCredits, emailCredits] = await Promise.all([
    supabaseAdmin.from("customers").select("referral_code, store_credit_balance").eq("id", customer.id).maybeSingle(),
    supabaseAdmin.from("store_credit_ledger").select("id, type, amount, created_at").eq("customer_id", customer.id).order("created_at", { ascending: false }).limit(100),
    supabaseAdmin.from("referrals").select("status").eq("referrer_customer_id", customer.id),
    supabaseAdmin.from("store_credits").select(CUSTOMER_STORE_CREDIT_SELECT).eq("customer_id", customer.id).order("issued_at", { ascending: false }).limit(100),
    supabaseAdmin.from("store_credits").select(CUSTOMER_STORE_CREDIT_SELECT).is("customer_id", null).in("customer_email", emailVariants(customer.email)).order("issued_at", { ascending: false }).limit(100),
  ]);
  const creditsRes = { data: [...(linkedCredits.data ?? []), ...(emailCredits.data ?? [])] };

  const referrals = referralsRes.data ?? [];
  return {
    referralCode: custRes.data?.referral_code ?? null,
    legacyBalanceUsd: Number(custRes.data?.store_credit_balance ?? 0),
    legacyHistory: (ledgerRes.data ?? []).map((r) => ({
      id: r.id as string,
      type: LEDGER_LABEL[r.type as string] ?? "Credit activity",
      amountUsd: Number(r.amount),
      createdAt: r.created_at as string,
    })),
    referrals: {
      successful: referrals.filter((r) => r.status === "rewarded").length,
      pending: referrals.filter((r) => r.status === "qualified").length,
    },
    storeCredits: (creditsRes.data ?? []).map((sc) => {
      const row = { ...sc, internal_note: null, issued_by: "", custom_subject: null, claim_id: null, source_order_id: null, created_at: sc.issued_at, updated_at: sc.issued_at } as unknown as StoreCreditRow;
      return {
        id: sc.id as string,
        code: sc.code as string,
        reasonLabel: STORE_CREDIT_REASON_LABEL[sc.reason as string] ?? "Store credit",
        message: (sc.customer_message as string | null) ?? null,
        originalCents: sc.original_amount_cents as number,
        remainingCents: sc.remaining_amount_cents as number,
        status: storeCreditWalletStatus(sc as never),
        issuedAt: sc.issued_at as string,
        startsAt: (sc.starts_at as string | null) ?? null,
        expiresAt: (sc.expires_at as string | null) ?? null,
        conditions: getStoreCreditDisplayConditions(row),
        checkoutEmail: otherEmailThan(sc.customer_email as string | null, currentEmail),
      };
    }),
  };
}

export type CouponCard = {
  id: string; code: string; title: string; discountLabel: string; status: WalletStatus;
  minimumOrderUsd: number | null; newCustomersOnly: boolean;
  issuedAt: string; startsAt: string | null; expiresAt: string | null; remainingUses: number | null;
  /** Original recipient, when it is not the account's current email (issued before an approved email change). */
  issuedToEmail: string | null;
};

/** The account email as stored and normalised (historic rows may differ only in case/whitespace). */
function emailVariants(email: string): string[] {
  return [...new Set([normalizeEmail(email), email.trim()].filter(Boolean))];
}

/** The stored email when it differs from the account's current email, else null. */
export function otherEmailThan(stored: string | null | undefined, currentNormalized: string): string | null {
  if (!stored) return null;
  return normalizeEmail(stored) === currentNormalized ? null : stored.trim();
}

/**
 * A customer's personal coupons: those issued to the current sign-in email,
 * plus those linked to the permanent customer id (coupon_campaigns.customer_id,
 * migration_148), which is set only after an admin-approved email change for
 * coupons issued to the previous, verified address. Nothing here writes.
 */
export async function getCustomerCoupons(customer: { id: string; email: string }): Promise<{ coupons: CouponCard[]; welcome: { code: string; status: WalletStatus; expiresAt: string | null } | null }> {
  const currentEmail = normalizeEmail(customer.email);
  const [byEmailRes, byIdRes, subRes, custRes] = await Promise.all([
    supabaseAdmin.from("coupon_campaigns").select(CUSTOMER_COUPON_SELECT).in("customer_email", emailVariants(customer.email)).order("created_at", { ascending: false }).limit(50),
    supabaseAdmin.from("coupon_campaigns").select(CUSTOMER_COUPON_SELECT).eq("customer_id", customer.id).order("created_at", { ascending: false }).limit(50),
    supabaseAdmin.from("email_subscribers").select("welcome_coupon_code, welcome_coupon_expires_at, welcome_discount_redeemed_at").eq("email", currentEmail).maybeSingle(),
    supabaseAdmin.from("customers").select("paid_order_count").eq("id", customer.id).maybeSingle(),
  ]);
  // byIdRes errors only before migration_148 is applied (column missing) — then email matching alone applies.
  const merged = new Map<string, NonNullable<typeof byEmailRes.data>[number]>();
  for (const r of [...(byEmailRes.data ?? []), ...(byIdRes.error ? [] : byIdRes.data ?? [])]) merged.set(r.id, r);
  const rows = [...merged.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));

  const ids = rows.map((r) => r.id as string);
  const totals = await getRedemptionCounts(ids);
  // This customer's own uses: under the current email or the coupon's original (verified) recipient email.
  const ownEmails = [...new Set([currentEmail, ...rows.map((r) => normalizeEmail(r.customer_email ?? "")).filter(Boolean)])];
  const mine: Record<string, number> = {};
  if (ids.length > 0) {
    const { data: red } = await supabaseAdmin.from("coupon_redemptions").select("campaign_id").in("campaign_id", ids).in("customer_email", ownEmails).neq("status", "cancelled");
    for (const r of red ?? []) mine[r.campaign_id] = (mine[r.campaign_id] ?? 0) + 1;
  }

  const coupons = rows.map((c): CouponCard => {
    const redemptionCount = totals[c.id] ?? 0;
    return {
      id: c.id,
      code: c.code,
      title: c.coupon_purpose === "birthday" ? "Happy birthday ♡" : c.coupon_purpose === "giveaway" ? "A gift for you" : c.coupon_purpose === "retention" ? "We'd love to see you again" : c.coupon_purpose === "thank_you" ? "Thank you" : c.name,
      discountLabel: couponDiscountLabel(c),
      status: couponWalletStatus({ active: c.active, starts_at: c.starts_at, ends_at: c.ends_at, max_total_redemptions: c.max_total_redemptions, redemption_count: redemptionCount }),
      minimumOrderUsd: c.minimum_order_amount != null ? Number(c.minimum_order_amount) : null,
      newCustomersOnly: !!c.new_customers_only,
      issuedAt: c.created_at,
      startsAt: c.starts_at,
      expiresAt: c.ends_at,
      remainingUses: couponRemainingUses(c, mine[c.id] ?? 0, redemptionCount),
      issuedToEmail: otherEmailThan(c.customer_email, currentEmail),
    };
  });

  const sub = subRes.data;
  const welcome = sub?.welcome_coupon_code
    ? {
        code: String(sub.welcome_coupon_code).trim(),
        status: welcomeCouponWalletStatus(sub, custRes.data?.paid_order_count ?? 0),
        expiresAt: sub.welcome_coupon_expires_at ?? null,
      }
    : null;

  return { coupons, welcome };
}
