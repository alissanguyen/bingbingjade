/**
 * Post-authorization order review — blacklist matches and potential
 * first-order discount abuse, surfaced to the admin on the approval screen.
 *
 * Nothing here blocks a customer, cancels an order, removes a discount or
 * changes an amount. Checkout stays friction-free; once Stripe has collected
 * the customer's email and shipping address and authorized the payment, the
 * webhook stores the result on orders.review_flags, and the capture route
 * re-runs the blacklist check server-side before allowing approval.
 *
 * The existing customer_restrictions table (and its history) is reused
 * as-is — this module only reads it.
 *
 * Address matching is household-level, not building-level: apartment /
 * suite / unit numbers are part of the key, so "12 Main St Apt 3" and
 * "12 Main St Apt 4" never match, while "12 Main Street, #3" and
 * "12 main st apt 3" do. A shared address is a signal for the admin to look
 * at, never proof of abuse.
 */

import { supabaseAdmin } from "./supabase-admin";

// ── Address normalization ───────────────────────────────────────────────────

export interface AddressInput {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  postal?: string | null;
  country?: string | null;
}

const WORD_ABBREVIATIONS: Record<string, string> = {
  street: "st", str: "st", avenue: "ave", av: "ave", road: "rd", drive: "dr", boulevard: "blvd",
  lane: "ln", court: "ct", place: "pl", terrace: "ter", circle: "cir", highway: "hwy",
  parkway: "pkwy", square: "sq", trail: "trl", way: "way", north: "n", south: "s", east: "e",
  west: "w", northeast: "ne", northwest: "nw", southeast: "se", southwest: "sw",
};

// Unit designators (the token that follows is the unit number).
const UNIT_DESIGNATORS = new Set([
  "apt", "apartment", "unit", "ste", "suite", "rm", "room", "fl", "floor", "flat", "bldg", "building", "no", "number",
]);

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/#/g, " # ")
    .replace(/[.,;:'"()\/\\-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Split an address into its street part and its unit part. The unit comes
 * from line2 and/or a designator inside line1 ("Apt 3", "#3", "Suite 200").
 */
export function splitStreetAndUnit(line1: string | null | undefined, line2: string | null | undefined): { street: string; unit: string } {
  const street: string[] = [];
  const unit: string[] = [];

  const consume = (toks: string[], fromLine2: boolean) => {
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (t === "#" || UNIT_DESIGNATORS.has(t)) {
        if (i + 1 < toks.length) {
          unit.push(toks[i + 1]);
          i++;
        }
        continue;
      }
      if (fromLine2) unit.push(t);
      else street.push(WORD_ABBREVIATIONS[t] ?? t);
    }
  };

  consume(tokens(line1 ?? ""), false);
  consume(tokens(line2 ?? ""), true);
  return { street: street.join(" "), unit: unit.join(" ") };
}

export function normalizePostalCode(postal: string | null | undefined, country: string | null | undefined): string {
  const p = (postal ?? "").toLowerCase().replace(/\s+/g, "");
  // US ZIP+4 → ZIP5 so "98101-1234" and "98101" are the same household.
  if ((country ?? "").toUpperCase() === "US") return p.replace(/-.*$/, "").slice(0, 5);
  return p.replace(/-/g, "");
}

/**
 * Household key: street + unit + postal + country. City/state are left out
 * on purpose (spelling varies; the postal code already pins the area).
 * Returns null when there isn't enough to identify a household.
 */
export function householdKey(addr: AddressInput | null | undefined): string | null {
  if (!addr?.line1 || !addr.postal || !addr.country) return null;
  const { street, unit } = splitStreetAndUnit(addr.line1, addr.line2);
  if (!street) return null;
  return [street, unit, normalizePostalCode(addr.postal, addr.country), addr.country.trim().toUpperCase()].join("|");
}

export function normalizeEmailForReview(email: string | null | undefined): string | null {
  const e = (email ?? "").trim().toLowerCase();
  return e.includes("@") ? e : null;
}

function digits(phone: string | null | undefined): string | null {
  const d = (phone ?? "").replace(/\D/g, "");
  return d.length >= 7 ? d : null;
}

// ── Types ───────────────────────────────────────────────────────────────────

export type BlacklistMatchType = "email" | "address" | "both";

export interface BlacklistMatch {
  restrictionId: string;
  matchType: BlacklistMatchType;
  /** Every signal that matched: email, address, phone, customer_id. */
  signals: string[];
  reason: string | null;
  severity: string | null;
  blacklistedAt: string | null;
  email: string | null;
}

export interface PreviousOrderRef {
  id: string;
  orderNumber: string | null;
  createdAt: string;
  email: string | null;
  matchedOn: ("email" | "address")[];
  discountSource: string | null;
  usedFirstOrderDiscount: boolean;
  status: string | null;
}

export interface DiscountAbuseFlag {
  discountSource: string;
  discountAmountCents: number;
  previousOrders: PreviousOrderRef[];
  /** Other email addresses seen on matching orders (address matches). */
  otherEmails: string[];
  firstOrderDiscountPreviouslyRedeemed: boolean;
}

export interface OrderReviewFlags {
  version: 1;
  severity: "blacklist" | "discount_abuse" | "none";
  checkedAt: string;
  blacklist: BlacklistMatch[];
  discountAbuse: DiscountAbuseFlag | null;
}

// ── Pure matchers ───────────────────────────────────────────────────────────

export interface RestrictionRow {
  id: string;
  customer_id?: string | null;
  email?: string | null;
  normalized_email?: string | null;
  normalized_phone?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
  state?: string | null;
  postal_code?: string | null;
  country?: string | null;
  reason?: string | null;
  severity?: string | null;
  created_at?: string | null;
}

export interface ReviewSubject {
  email: string | null;
  phone?: string | null;
  customerId?: string | null;
  address: AddressInput | null;
}

/** Every active restriction this order matches (email and/or unit-aware address, plus phone / customer id). */
export function matchRestrictions(subject: ReviewSubject, restrictions: RestrictionRow[]): BlacklistMatch[] {
  const email = normalizeEmailForReview(subject.email);
  const phone = digits(subject.phone);
  const key = householdKey(subject.address);
  const out: BlacklistMatch[] = [];

  for (const r of restrictions) {
    const signals: string[] = [];
    const rEmail = normalizeEmailForReview(r.normalized_email ?? r.email);
    if (email && rEmail && email === rEmail) signals.push("email");

    const rKey = householdKey({
      line1: r.address_line1, line2: r.address_line2, city: r.city, state: r.state, postal: r.postal_code, country: r.country,
    });
    if (key && rKey && key === rKey) signals.push("address");

    const rPhone = digits(r.normalized_phone);
    if (phone && rPhone && phone === rPhone) signals.push("phone");
    if (subject.customerId && r.customer_id && subject.customerId === r.customer_id) signals.push("customer_id");

    if (signals.length === 0) continue;
    const hasEmail = signals.includes("email");
    const hasAddress = signals.includes("address");
    out.push({
      restrictionId: r.id,
      matchType: hasEmail && hasAddress ? "both" : hasAddress ? "address" : "email",
      signals,
      reason: r.reason ?? null,
      severity: r.severity ?? null,
      blacklistedAt: r.created_at ?? null,
      email: r.email ?? r.normalized_email ?? null,
    });
  }
  return out;
}

export interface HistoricalOrderRow {
  id: string;
  order_number: string | null;
  created_at: string;
  customer_email: string | null;
  discount_source: string | null;
  status: string | null;
  order_status: string | null;
  capture_status: string | null;
  address: AddressInput | null;
}

/** Statuses after which an earlier order counts as a real prior purchase. */
export function isCompletedOrder(o: Pick<HistoricalOrderRow, "status" | "order_status" | "capture_status">): boolean {
  if (o.order_status === "order_cancelled") return false;
  if (o.capture_status && ["authorization_canceled", "authorization_expired", "payment_failed", "capture_failed"].includes(o.capture_status)) return false;
  return o.status === "paid" || o.status === "refunded" || o.capture_status === "captured" || o.order_status === "order_refunded";
}

/**
 * An order whose sale still stands: completed, and not cancelled or refunded.
 * A cancelled or refunded order put the piece back in stock, so it does not
 * make the piece "sold" (e.g. the cost-change warning on the edit page).
 */
export function isStandingSale(o: Pick<HistoricalOrderRow, "status" | "order_status" | "capture_status">): boolean {
  if (!isCompletedOrder(o)) return false;
  return o.status !== "refunded" && o.order_status !== "order_refunded";
}

const FIRST_ORDER_SOURCES = new Set(["welcome", "referral"]);

export function matchPreviousOrders(subject: ReviewSubject, history: HistoricalOrderRow[], excludeOrderId?: string): PreviousOrderRef[] {
  const email = normalizeEmailForReview(subject.email);
  const key = householdKey(subject.address);
  const out: PreviousOrderRef[] = [];
  for (const o of history) {
    if (o.id === excludeOrderId) continue;
    if (!isCompletedOrder(o)) continue;
    const matchedOn: ("email" | "address")[] = [];
    if (email && normalizeEmailForReview(o.customer_email) === email) matchedOn.push("email");
    const oKey = householdKey(o.address);
    if (key && oKey && key === oKey) matchedOn.push("address");
    if (matchedOn.length === 0) continue;
    out.push({
      id: o.id,
      orderNumber: o.order_number,
      createdAt: o.created_at,
      email: o.customer_email,
      matchedOn,
      discountSource: o.discount_source,
      usedFirstOrderDiscount: !!o.discount_source && FIRST_ORDER_SOURCES.has(o.discount_source),
      status: o.order_status ?? o.status,
    });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function buildReviewFlags(params: {
  blacklist: BlacklistMatch[];
  discount: { source: string; amountCents: number; isFirstOrderDiscount: boolean } | null;
  previousOrders: PreviousOrderRef[];
  subjectEmail: string | null;
  now?: Date;
}): OrderReviewFlags {
  let discountAbuse: DiscountAbuseFlag | null = null;
  if (params.discount?.isFirstOrderDiscount && params.previousOrders.length > 0) {
    const subj = normalizeEmailForReview(params.subjectEmail);
    discountAbuse = {
      discountSource: params.discount.source,
      discountAmountCents: params.discount.amountCents,
      previousOrders: params.previousOrders.slice(0, 10),
      otherEmails: [...new Set(params.previousOrders.map((o) => normalizeEmailForReview(o.email)).filter((e): e is string => !!e && e !== subj))],
      firstOrderDiscountPreviouslyRedeemed: params.previousOrders.some((o) => o.usedFirstOrderDiscount),
    };
  }
  return {
    version: 1,
    severity: params.blacklist.length > 0 ? "blacklist" : discountAbuse ? "discount_abuse" : "none",
    checkedAt: (params.now ?? new Date()).toISOString(),
    blacklist: params.blacklist,
    discountAbuse,
  };
}

// ── I/O ─────────────────────────────────────────────────────────────────────

export async function loadActiveRestrictions(): Promise<RestrictionRow[]> {
  const { data } = await supabaseAdmin
    .from("customer_restrictions")
    .select("id, customer_id, email, normalized_email, normalized_phone, address_line1, address_line2, city, state, postal_code, country, reason, severity, created_at")
    .eq("status", "active");
  return (data ?? []) as RestrictionRow[];
}

/** Blacklist check only — re-run by the capture route so a stale page can't bypass it. */
export async function checkBlacklist(subject: ReviewSubject): Promise<BlacklistMatch[]> {
  return matchRestrictions(subject, await loadActiveRestrictions());
}

async function isFirstOrderDiscount(source: string | null | undefined, campaignId: string | null | undefined): Promise<boolean> {
  if (!source) return false;
  if (FIRST_ORDER_SOURCES.has(source)) return true;
  if (source === "campaign" && campaignId) {
    const { data } = await supabaseAdmin.from("coupon_campaigns").select("new_customers_only").eq("id", campaignId).maybeSingle();
    return !!data?.new_customers_only;
  }
  return false;
}

async function loadHistory(subject: ReviewSubject): Promise<HistoricalOrderRow[]> {
  const email = normalizeEmailForReview(subject.email);
  const cols = "id, order_number, created_at, customer_email, discount_source, status, order_status, capture_status, shipping_address_id";
  type Row = Omit<HistoricalOrderRow, "address"> & { shipping_address_id: string | null };
  const rows = new Map<string, Row>();

  if (email) {
    const { data } = await supabaseAdmin.from("orders").select(cols).eq("customer_email", email).limit(50);
    for (const r of (data ?? []) as Row[]) rows.set(r.id, r);
  }

  // Address candidates: same postal code + country, then compared by household key.
  let addrById = new Map<string, AddressInput>();
  const a = subject.address;
  if (a?.postal && a.country) {
    const { data: addrs } = await supabaseAdmin
      .from("customer_addresses")
      .select("id, address_line1, address_line2, city, state_or_region, postal_code, country")
      .eq("country", a.country)
      .ilike("postal_code", `${normalizePostalCode(a.postal, a.country)}%`)
      .limit(200);
    const key = householdKey(a);
    const matching = (addrs ?? []).filter((r) =>
      householdKey({ line1: r.address_line1, line2: r.address_line2, postal: r.postal_code, country: r.country }) === key
    );
    addrById = new Map(matching.map((r) => [r.id as string, {
      line1: r.address_line1, line2: r.address_line2, city: r.city, state: r.state_or_region, postal: r.postal_code, country: r.country,
    }]));
    if (addrById.size > 0) {
      const { data } = await supabaseAdmin.from("orders").select(cols).in("shipping_address_id", [...addrById.keys()]).limit(50);
      for (const r of (data ?? []) as Row[]) rows.set(r.id, r);
    }
  }

  // Addresses for email-matched orders (for display / household comparison).
  const missing = [...rows.values()].map((r) => r.shipping_address_id).filter((id): id is string => !!id && !addrById.has(id));
  if (missing.length > 0) {
    const { data } = await supabaseAdmin
      .from("customer_addresses")
      .select("id, address_line1, address_line2, city, state_or_region, postal_code, country")
      .in("id", missing);
    for (const r of data ?? []) {
      addrById.set(r.id as string, { line1: r.address_line1, line2: r.address_line2, city: r.city, state: r.state_or_region, postal: r.postal_code, country: r.country });
    }
  }

  return [...rows.values()].map((r) => ({ ...r, address: r.shipping_address_id ? addrById.get(r.shipping_address_id) ?? null : null }));
}

/**
 * Compute and store review flags for a freshly created order. Non-fatal by
 * design: a failure here must never lose an order, so callers catch and log.
 */
export async function reviewNewOrder(params: {
  orderId: string;
  subject: ReviewSubject;
  discount: { source: string; amountCents: number; campaignId?: string | null } | null;
}): Promise<OrderReviewFlags> {
  const [blacklist, firstOrder] = await Promise.all([
    checkBlacklist(params.subject),
    isFirstOrderDiscount(params.discount?.source, params.discount?.campaignId),
  ]);
  const previousOrders = firstOrder ? matchPreviousOrders(params.subject, await loadHistory(params.subject), params.orderId) : [];
  const flags = buildReviewFlags({
    blacklist,
    discount: params.discount ? { source: params.discount.source, amountCents: params.discount.amountCents, isFirstOrderDiscount: firstOrder } : null,
    previousOrders,
    subjectEmail: params.subject.email,
  });

  const { error } = await supabaseAdmin
    .from("orders")
    .update({ review_flags: flags, review_checked_at: flags.checkedAt })
    .eq("id", params.orderId);
  if (error) console.error("[order-review] Could not store review flags (apply migration_139?):", error.message);
  return flags;
}
