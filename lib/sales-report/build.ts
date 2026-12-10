/**
 * Sales & Tax Report — transaction normalization engine (pure, no I/O).
 *
 * Turns the raw records the business already keeps (orders, order_items,
 * the order_payments ledger, claim refunds, store-credit ledger, and the
 * Stripe balance-transaction / checkout-breakdown caches from
 * migration_133) into ONE ROW PER FINANCIAL EVENT:
 *
 *   sale · deposit · additional payment · refund · store-credit refund ·
 *   chargeback · dispute reversal · failed-refund reversal · account fee
 *
 * Ground rules (see the spec in docs/sales-tax-report.md):
 *   - Financial transaction history is the source of truth, not order status.
 *   - Each event is dated by when the money actually moved. A June sale
 *     refunded in July is +Q2 / −Q3, never rewritten.
 *   - Stripe events come from Stripe's balance transactions when synced
 *     (actual fee, actual net). The order_payments ledger is the fallback
 *     and the source for Zelle / wire / cash / PayPal.
 *   - Every source is de-duplicated by its provider id (PaymentIntent,
 *     refund id) so one movement of money is one row.
 *   - Missing data stays null and is flagged. Nothing is estimated: no
 *     percentage-based fees, no recomputed tax.
 *   - Integer cents throughout.
 */

import type {
  Cents,
  Destination,
  PaymentMethodKey,
  ReportRow,
  ReportWarning,
  TaxableFlag,
  TxnType,
} from "./types";
import { PAYMENT_METHOD_LABEL } from "./types";

// ── Raw input shapes (exactly the columns load.ts selects) ──────────────────

export interface RawOrder {
  id: string;
  order_number: string | null;
  created_at: string;
  status: string | null; // paid | unpaid | refunded
  order_status: string | null;
  cancellation_reason: string | null;
  source: string | null;
  currency: string | null;
  amount_total: number | null;
  discount_amount_cents: number | null;
  subtotal_before_discount_cents: number | null;
  fee_breakdown: Record<string, unknown> | null;
  store_credit_used_cents: number | null;
  sourcing_credit_applied: number | null;
  reservation_deposit_credit_cents: number | null;
  stripe_session_id: string | null;
  stripe_payment_intent_id: string | null;
  capture_status: string | null;
  captured_at: string | null;
  shipping_address_id: string | null;
  shipping_address_json: Record<string, unknown> | null;
}

export interface RawOrderItem {
  order_id: string;
  product_name: string | null;
  option_label: string | null;
  price_usd: number | string | null;
  quantity: number | null;
  line_total: number | string | null;
  sku: string | null;
}

export interface RawAddress {
  id: string;
  city: string | null;
  state_or_region: string | null;
  postal_code: string | null;
  country: string | null;
}

export interface RawLedgerPayment {
  id: string;
  order_id: string | null;
  bbj_order_code: string | null;
  payment_provider: string;
  payment_type: string;
  provider_transaction_id: string | null;
  amount_paid_usd: number | string;
  payment_fee_usd: number | string | null;
  currency: string | null;
  payment_date: string;
  payment_status: string;
  notes: string | null;
}

export interface RawClaimRefund {
  id: string;
  claim_id: string;
  order_id: string;
  method: string;
  stripe_refund_id: string | null;
  amount_usd: number | string;
  status: string;
  transaction_fee_retained_usd: number | string | null;
  reference_number: string | null;
  initiated_at: string;
}

export interface RawClaim {
  id: string;
  claim_number: string | null;
  order_id: string;
  claim_type: string | null;
}

export interface RawClaimFinancialEvent {
  id: string;
  claim_id: string;
  order_id: string;
  event_type: string;
  amount_usd: number | string;
  waived: boolean | null;
  created_at: string;
}

export interface RawStoreCredit {
  id: string;
  source_order_id: string | null;
  reason: string;
  original_amount_cents: number;
  issued_at: string;
}

export interface RawStoreCreditTxn {
  id: string;
  store_credit_id: string;
  order_id: string | null;
  transaction_type: string;
  amount_cents: number;
  reason: string | null;
  created_at: string;
}

export interface RawStripeTxn {
  id: string;
  type: string;
  reporting_category: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  currency: string;
  source_currency: string | null;
  source_amount_cents: number | null;
  created_at_stripe: string;
  source_id: string | null;
  charge_id: string | null;
  payment_intent_id: string | null;
  refund_id: string | null;
  dispute_id: string | null;
  payment_method_type: string | null;
  card_country: string | null;
  reason: string | null;
  dispute_status: string | null;
  livemode: boolean | null;
  description: string | null;
}

export interface RawCheckoutBreakdown {
  session_id: string;
  payment_intent_id: string | null;
  livemode: boolean | null;
  product_cents: number;
  shipping_cents: number;
  insurance_cents: number;
  customer_fee_cents: number;
  tax_cents: number;
  promo_discount_cents: number;
  store_credit_cents: number;
  sourcing_credit_cents: number;
  reservation_deposit_cents: number;
  amount_total_cents: number | null;
  ship_country: string | null;
  ship_state: string | null;
  ship_city: string | null;
  ship_postal: string | null;
  tax_detail_status: string | null;
  tax_taxable_amount_cents: number | null;
  tax_jurisdictions: Array<{ name: string; level: string | null; rate: string | null; amount_cents: number }> | null;
}

export interface RawLinkedPaymentIntent {
  payment_intent_id: string;
  kind: "sourcing_deposit" | "reservation_deposit" | "service_request";
  reference: string | null;
}

export interface RawData {
  orders: RawOrder[];
  items: RawOrderItem[];
  addresses: RawAddress[];
  payments: RawLedgerPayment[];
  claims: RawClaim[];
  claimRefunds: RawClaimRefund[];
  claimEvents: RawClaimFinancialEvent[];
  returnOrderIds: string[];
  storeCredits: RawStoreCredit[];
  storeCreditTxns: RawStoreCreditTxn[];
  stripeTxns: RawStripeTxn[];
  checkoutBreakdowns: RawCheckoutBreakdown[];
  linkedPaymentIntents: RawLinkedPaymentIntent[];
  /** False when migration_133 tables are not present yet. */
  stripeCacheAvailable: boolean;
  lastStripeSyncAt: string | null;
}

export interface BuildResult {
  rows: ReportRow[];
  warnings: ReportWarning[];
}

// ── Small helpers ───────────────────────────────────────────────────────────

/** Dollars (numeric/string from Postgres) → integer cents, null-preserving. */
export function toCents(v: number | string | null | undefined): Cents | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

function sumNullable(...vals: Array<Cents | null>): Cents | null {
  let total = 0;
  for (const v of vals) {
    if (v === null) return null;
    total += v;
  }
  return total;
}

const REFUND_LIKE_CREDIT_REASONS = new Set([
  "canceled_order",
  "damaged_lost_package",
  "return",
  "claim_resolution",
  "exchange_credit",
]);

const NOT_CAPTURED = new Set([
  "authorization_pending",
  "authorized",
  "authorization_canceled",
  "authorization_expired",
  "capture_failed",
  "payment_failed",
]);

const LIVE_LEDGER_STATUSES = new Set(["paid", "partially_refunded", "refunded"]);

const STRIPE_PM_LABEL: Record<string, string> = {
  card: "Card",
  klarna: "Klarna",
  afterpay_clearpay: "Afterpay",
  affirm: "Affirm",
  link: "Link",
  cashapp: "Cash App Pay",
  amazon_pay: "Amazon Pay",
  us_bank_account: "ACH",
  paypal: "PayPal",
};

function providerKey(provider: string | null | undefined): PaymentMethodKey {
  switch ((provider ?? "").toLowerCase()) {
    case "stripe": return "stripe";
    case "zelle": return "zelle";
    case "paypal": return "paypal";
    case "bank_transfer":
    case "wire": return "bank_transfer";
    case "cash": return "cash";
    case "other":
    case "whatsapp":
    case "custom":
    case "admin":
    case "livestream": return "other";
    default: return "unknown";
  }
}

function stripeMethodLabel(pmType: string | null): string {
  if (!pmType) return "Stripe";
  return `Stripe – ${STRIPE_PM_LABEL[pmType] ?? pmType}`;
}

function humanize(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function isTestOrder(o: RawOrder): boolean {
  return !!o.stripe_session_id && o.stripe_session_id.startsWith("cs_test_");
}

/** US state code or country for the "Location" column. */
export function locationLabel(d: Destination): string | null {
  const country = (d.country ?? "").trim().toUpperCase();
  if (!country) return null;
  if (country === "US" || country === "USA") return (d.state ?? "").trim().toUpperCase() || "US (state unknown)";
  return country;
}

function isWashington(d: Destination): boolean {
  const c = (d.country ?? "").toUpperCase();
  const s = (d.state ?? "").trim().toUpperCase();
  return (c === "US" || c === "USA") && (s === "WA" || s === "WASHINGTON");
}

// ── Order context (everything about an order that isn't a money movement) ──

interface OrderBreakdown {
  productSubtotal: Cents | null;
  discount: Cents | null;
  shipping: Cents | null;
  insurance: Cents | null;
  customerFee: Cents | null;
  tax: Cents | null;
  total: Cents | null;
  storeCredit: Cents;
  depositsApplied: Cents;
  source: "stripe_checkout" | "order_record";
  taxJurisdiction: string | null;
  taxRate: string | null;
  taxableAmount: Cents | null;
  flags: string[];
}

interface OrderContext {
  order: RawOrder;
  products: string;
  skus: string;
  quantity: number | null;
  destination: Destination;
  breakdown: OrderBreakdown;
  hasReturn: boolean;
  claimNumbers: string[];
}

function feeNum(fb: Record<string, unknown> | null, key: string): Cents | null {
  if (!fb || !(key in fb)) return null;
  return toCents(fb[key] as number | string | null);
}

function buildBreakdown(o: RawOrder, items: RawOrderItem[], cb: RawCheckoutBreakdown | undefined, dest: Destination): OrderBreakdown {
  const flags: string[] = [];
  const storeCredit = Math.max(0, o.store_credit_used_cents ?? 0);
  const depositsApplied = Math.max(0, o.sourcing_credit_applied ?? 0) + Math.max(0, o.reservation_deposit_credit_cents ?? 0);
  const total = o.amount_total ?? null;

  if (cb) {
    // Stripe line items are authoritative for what the customer was charged.
    // discount_amount_cents defaults to 0 on orders, so 0 means "not set" here:
    // fall back to the promo discount Stripe recorded.
    const discount = o.discount_amount_cents || cb.promo_discount_cents;
    let taxJurisdiction: string | null = null;
    let taxRate: string | null = null;
    if (cb.tax_jurisdictions && cb.tax_jurisdictions.length > 0) {
      taxJurisdiction = cb.tax_jurisdictions.map((j) => `${j.name}${j.level ? ` (${j.level.toLowerCase()})` : ""}`).join("; ");
      const rateSum = cb.tax_jurisdictions.reduce((s, j) => s + (j.rate ? Number(j.rate) : 0), 0);
      taxRate = rateSum > 0 ? `${Number(rateSum.toFixed(4))}%` : null;
    } else if (cb.tax_cents > 0 && cb.tax_detail_status === "expired") {
      flags.push("Tax jurisdiction detail expired at Stripe before it was synced");
    }
    return {
      productSubtotal: cb.product_cents,
      discount,
      shipping: cb.shipping_cents,
      insurance: cb.insurance_cents,
      customerFee: cb.customer_fee_cents,
      tax: cb.tax_cents,
      total,
      storeCredit,
      depositsApplied,
      source: "stripe_checkout",
      taxJurisdiction,
      taxRate,
      taxableAmount: cb.tax_cents > 0 ? cb.tax_taxable_amount_cents ?? null : 0,
      flags,
    };
  }

  // Order-record fallback (manual orders, or Stripe orders not yet synced).
  const fb = o.fee_breakdown;
  let productSubtotal: Cents | null = o.subtotal_before_discount_cents ?? null;
  if (productSubtotal === null && items.length > 0) {
    let s = 0;
    let ok = true;
    for (const it of items) {
      const lt = toCents(it.line_total) ?? (toCents(it.price_usd) !== null ? (toCents(it.price_usd) as number) * (it.quantity ?? 1) : null);
      if (lt === null) { ok = false; break; }
      s += lt;
    }
    productSubtotal = ok ? s : null;
  }
  // Manual orders (Zelle/PayPal/admin-created) record markdowns and discounts
  // in fee_breakdown.discount while discount_amount_cents keeps its default 0.
  // A positive discount_amount_cents wins; otherwise the fee_breakdown value.
  // The two are the same discount when both are set, so never add them.
  const discount =
    (o.discount_amount_cents && o.discount_amount_cents > 0 ? o.discount_amount_cents : null) ??
    feeNum(fb, "discount") ??
    o.discount_amount_cents ??
    (fb ? 0 : null);
  // A fee_breakdown object that exists but lacks a key means "none charged".
  // No fee_breakdown at all means "not recorded".
  const shipping = fb ? feeNum(fb, "shipping") ?? 0 : null;
  const insurance = fb ? feeNum(fb, "insurance") ?? 0 : null;
  const customerFee = fb ? (feeNum(fb, "paypal") ?? 0) + (feeNum(fb, "bnpl") ?? 0) : null;
  let tax: Cents | null = fb ? feeNum(fb, "tax") ?? 0 : null;

  if (!fb) flags.push("No fee breakdown recorded on order (shipping / fee / tax unknown)");
  if (tax === 0 && isWashington(dest) && o.source === "stripe" && o.stripe_session_id) {
    // WA Stripe checkout always adds a tax line; fee_breakdown.tax is known
    // to be dropped by the webhook since 2026-04-10. Don't report 0 — it's unknown.
    tax = null;
    flags.push("WA Stripe order: tax not in order record — run Stripe sync to read the actual tax line");
  }

  return {
    productSubtotal,
    discount,
    shipping,
    insurance,
    customerFee,
    tax,
    total,
    storeCredit,
    depositsApplied,
    source: "order_record",
    taxJurisdiction: null,
    taxRate: null,
    taxableAmount: tax === 0 ? 0 : null,
    flags,
  };
}

function resolveDestination(o: RawOrder, addrById: Map<string, RawAddress>, cb: RawCheckoutBreakdown | undefined): Destination {
  if (o.shipping_address_id) {
    const a = addrById.get(o.shipping_address_id);
    if (a) return { country: a.country, state: a.state_or_region, city: a.city, postal: a.postal_code };
  }
  const j = o.shipping_address_json;
  if (j && (j.country || j.state_or_region)) {
    return {
      country: (j.country as string) ?? null,
      state: (j.state_or_region as string) ?? null,
      city: (j.city as string) ?? null,
      postal: (j.postal_code as string) ?? null,
    };
  }
  if (cb && (cb.ship_country || cb.ship_state)) {
    return { country: cb.ship_country, state: cb.ship_state, city: cb.ship_city, postal: cb.ship_postal };
  }
  return { country: null, state: null, city: null, postal: null };
}

// ── Money events (pre-row) ──────────────────────────────────────────────────

interface MoneyEvent {
  eventId: string;
  orderId: string | null;
  kind: TxnType;
  date: string | null;
  transactionId: string | null;
  methodKey: PaymentMethodKey;
  methodLabel: string;
  /** Signed customer-facing amount: + payment received, − refund/credit given back. */
  amount: Cents;
  isCash: boolean;
  stripeFee: Cents | null;
  otherFee: Cents | null;
  feeReversal: Cents | null;
  disputeFee: Cents;
  stripeNet: Cents | null;
  reconciled: boolean;
  refundReason: string | null;
  refundMethod: string | null;
  retainedFee: Cents | null;
  isDepositLike: boolean;
  isPrimaryCandidate: boolean;
  flags: string[];
  note: string[];
  currencyMismatch: boolean;
}

function baseEvent(partial: Partial<MoneyEvent> & Pick<MoneyEvent, "eventId" | "kind" | "amount" | "methodKey">): MoneyEvent {
  return {
    orderId: null,
    date: null,
    transactionId: null,
    methodLabel: PAYMENT_METHOD_LABEL[partial.methodKey],
    isCash: true,
    stripeFee: null,
    otherFee: null,
    feeReversal: null,
    disputeFee: 0,
    stripeNet: null,
    reconciled: false,
    refundReason: null,
    refundMethod: null,
    retainedFee: null,
    isDepositLike: false,
    isPrimaryCandidate: false,
    flags: [],
    note: [],
    currencyMismatch: false,
    ...partial,
  };
}

/** Split a balance txn's fee into (expense, reversal) — positive fees are expenses, negative fees are reversals. */
function splitFee(fee: number): { expense: Cents; reversal: Cents } {
  return fee >= 0 ? { expense: fee, reversal: 0 } : { expense: 0, reversal: fee };
}

// ── Ledger ↔ Stripe matching ────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const MATCH_WINDOW_MS = 3 * DAY_MS;
const DEPOSIT_LOOKBACK_MS = 45 * DAY_MS;

interface StripeLinkResult {
  /** Ledger rows that are the same money as a synced Stripe charge — skipped. */
  skipLedger: Set<string>;
  /** Audit note for each Stripe PI linked or de-duplicated here. */
  piNote: Map<string, string>;
  /** PIs that are the order's main payment (single match for the whole order). */
  primaryPis: Set<string>;
  /** Earlier PIs of a two-charge match (deposit + balance). */
  depositPis: Set<string>;
}

/**
 * Some orders never recorded their Stripe PaymentIntent (admin-created
 * orders paid by payment link / Link / invoice), so their synced Stripe charge
 * shows up unlinked while the ledger (often an auto-backfilled row) carries
 * the same money again. Reconcile them so revenue is counted once:
 *
 *  1. A Stripe ledger row whose amount equals a synced charge already linked
 *     to the same order (±3 days) is a duplicate of that charge.
 *  2. Otherwise, link to an *unlinked* synced charge of exactly the same amount
 *     within ±3 days — only when the match is one-to-one.
 *  3. For a whole-order (backfilled) row, link two unlinked charges (deposit +
 *     balance, within 45 days before) that sum exactly to the order total —
 *     only when exactly one such pair exists.
 *
 * Exact-cent equality plus uniqueness keeps this conservative; every link is
 * flagged on the row so it can be checked.
 */
function matchLedgerToStripe(
  raw: RawData,
  ordersById: Map<string, RawOrder>,
  testOrderIds: Set<string>,
  piToOrder: Map<string, string>,
  linkedPi: Map<string, RawLinkedPaymentIntent>,
): StripeLinkResult {
  const out: StripeLinkResult = { skipLedger: new Set(), piNote: new Map(), primaryPis: new Set(), depositPis: new Set() };

  const charges = new Map<string, { pi: string; amount: Cents; at: number }>();
  for (const t of raw.stripeTxns) {
    if (t.livemode === false || t.reporting_category !== "charge" || !t.payment_intent_id) continue;
    const c = charges.get(t.payment_intent_id);
    if (c) c.amount += t.amount_cents;
    else charges.set(t.payment_intent_id, { pi: t.payment_intent_id, amount: t.amount_cents, at: Date.parse(t.created_at_stripe) });
  }
  if (charges.size === 0) return out;
  const isUnlinked = (pi: string) => !piToOrder.has(pi) && !linkedPi.has(pi);

  type Cand = { p: RawLedgerPayment; order: RawOrder; amount: Cents; at: number; wholeOrder: boolean };
  const cands: Cand[] = [];
  for (const p of raw.payments) {
    if (!p.order_id || testOrderIds.has(p.order_id) || providerKey(p.payment_provider) !== "stripe") continue;
    if (p.payment_type === "refund" || !LIVE_LEDGER_STATUSES.has(p.payment_status)) continue;
    const amount = toCents(p.amount_paid_usd) ?? 0;
    if (amount <= 0) continue;
    if (p.provider_transaction_id && charges.has(p.provider_transaction_id)) continue; // already reconciles by id
    const order = ordersById.get(p.order_id);
    if (!order) continue;
    if (order.stripe_payment_intent_id && charges.has(order.stripe_payment_intent_id) && p.payment_type === "order_backfill") continue;
    cands.push({ p, order, amount, at: Date.parse(p.payment_date), wholeOrder: p.payment_type === "order_backfill" });
  }

  // 1. Duplicates of a charge already linked to the same order.
  const remaining: Cand[] = [];
  for (const c of cands) {
    const near = (ch: { amount: Cents; at: number }) => ch.amount === c.amount && Math.abs(ch.at - c.at) <= MATCH_WINDOW_MS;
    const all = [...charges.values()];
    const dup = all.find((ch) => piToOrder.get(ch.pi) === c.order.id && near(ch));
    // A same-amount unlinked charge could be a genuine second payment: let step 2 take it.
    if (dup && !all.some((ch) => isUnlinked(ch.pi) && near(ch))) {
      out.skipLedger.add(c.p.id);
      out.piNote.set(dup.pi, "A manual Stripe ledger entry for the same amount was treated as a duplicate of this charge");
    } else remaining.push(c);
  }

  // 2. One-to-one exact-amount matches against unlinked charges.
  const single = new Map<Cand, string[]>();
  const claimedBy = new Map<string, number>();
  for (const c of remaining) {
    const pis = [...charges.values()]
      .filter((ch) => isUnlinked(ch.pi) && ch.amount === c.amount && Math.abs(ch.at - c.at) <= MATCH_WINDOW_MS)
      .map((ch) => ch.pi);
    single.set(c, pis);
    for (const pi of pis) claimedBy.set(pi, (claimedBy.get(pi) ?? 0) + 1);
  }
  const used = new Set<string>();
  const link = (c: Cand, pi: string, how: string) => {
    piToOrder.set(pi, c.order.id);
    used.add(pi);
    out.skipLedger.add(c.p.id);
    out.piNote.set(pi, `Linked to ${c.order.order_number ?? "order"} by ${how} — the order has no Stripe payment ID recorded`);
  };
  const unmatched: Cand[] = [];
  for (const c of remaining) {
    const pis = single.get(c) ?? [];
    if (pis.length === 1 && claimedBy.get(pis[0]) === 1) {
      link(c, pis[0], "exact amount and date");
      if (c.wholeOrder) out.primaryPis.add(pis[0]);
    } else if (pis.length === 0) unmatched.push(c);
  }

  // 3. Deposit + balance pairs for whole-order rows.
  for (const c of unmatched) {
    if (!c.wholeOrder) continue;
    const pool = [...charges.values()].filter((ch) =>
      isUnlinked(ch.pi) && !used.has(ch.pi) && ch.at >= c.at - DEPOSIT_LOOKBACK_MS && ch.at <= c.at + MATCH_WINDOW_MS);
    const pairs: [typeof pool[number], typeof pool[number]][] = [];
    for (let i = 0; i < pool.length; i++)
      for (let j = i + 1; j < pool.length; j++)
        if (pool[i].amount + pool[j].amount === c.amount) pairs.push([pool[i], pool[j]]);
    if (pairs.length !== 1) continue;
    const [a, b] = pairs[0].sort((x, y) => x.at - y.at);
    link(c, a.pi, "amount (deposit + balance = order total) and date");
    link(c, b.pi, "amount (deposit + balance = order total) and date");
    out.depositPis.add(a.pi);
    out.primaryPis.add(b.pi);
  }
  return out;
}

// ── Main entry point ────────────────────────────────────────────────────────

export function buildReport(raw: RawData): BuildResult {
  const warnings: ReportWarning[] = [];
  const warn = (w: ReportWarning) => warnings.push(w);

  // ── Indexes ───────────────────────────────────────────────────────────────
  const ordersById = new Map(raw.orders.map((o) => [o.id, o]));
  const testOrderIds = new Set(raw.orders.filter(isTestOrder).map((o) => o.id));
  const addrById = new Map(raw.addresses.map((a) => [a.id, a]));
  const itemsByOrder = new Map<string, RawOrderItem[]>();
  for (const it of raw.items) {
    const l = itemsByOrder.get(it.order_id);
    if (l) l.push(it); else itemsByOrder.set(it.order_id, [it]);
  }
  const cbBySession = new Map(raw.checkoutBreakdowns.map((c) => [c.session_id, c]));
  const cbByPi = new Map(raw.checkoutBreakdowns.filter((c) => c.payment_intent_id).map((c) => [c.payment_intent_id as string, c]));
  const claimsById = new Map(raw.claims.map((c) => [c.id, c]));
  const claimNumbersByOrder = new Map<string, string[]>();
  for (const c of raw.claims) {
    if (!c.claim_number) continue;
    const l = claimNumbersByOrder.get(c.order_id) ?? [];
    l.push(c.claim_number);
    claimNumbersByOrder.set(c.order_id, l);
  }
  const returnOrderIds = new Set(raw.returnOrderIds);
  const linkedPi = new Map(raw.linkedPaymentIntents.map((l) => [l.payment_intent_id, l]));

  // PaymentIntent → order: the order's own PI, plus any Stripe PI recorded
  // against the order in the ledger (reservation deposits, admin-created
  // Stripe payments).
  const piToOrder = new Map<string, string>();
  for (const o of raw.orders) if (o.stripe_payment_intent_id) piToOrder.set(o.stripe_payment_intent_id, o.id);
  for (const p of raw.payments) {
    if (p.order_id && p.payment_provider === "stripe" && p.provider_transaction_id?.startsWith("pi_") && !piToOrder.has(p.provider_transaction_id)) {
      piToOrder.set(p.provider_transaction_id, p.order_id);
    }
  }

  const stripeLink = matchLedgerToStripe(raw, ordersById, testOrderIds, piToOrder, linkedPi);

  // ── Order contexts ────────────────────────────────────────────────────────
  const ctxById = new Map<string, OrderContext>();
  function ctxFor(orderId: string): OrderContext | null {
    const cached = ctxById.get(orderId);
    if (cached) return cached;
    const o = ordersById.get(orderId);
    if (!o) return null;
    const items = itemsByOrder.get(orderId) ?? [];
    const cb = (o.stripe_session_id ? cbBySession.get(o.stripe_session_id) : undefined)
      ?? (o.stripe_payment_intent_id ? cbByPi.get(o.stripe_payment_intent_id) : undefined);
    const destination = resolveDestination(o, addrById, cb);
    const ctx: OrderContext = {
      order: o,
      products: items.map((i) => [i.product_name, i.option_label].filter(Boolean).join(" — ") + ((i.quantity ?? 1) > 1 ? ` ×${i.quantity}` : "")).join("; "),
      skus: items.map((i) => i.sku ?? "").filter(Boolean).join("; "),
      quantity: items.length ? items.reduce((s, i) => s + (i.quantity ?? 1), 0) : null,
      destination,
      breakdown: buildBreakdown(o, items, cb, destination),
      hasReturn: returnOrderIds.has(orderId),
      claimNumbers: claimNumbersByOrder.get(orderId) ?? [],
    };
    ctxById.set(orderId, ctx);
    return ctx;
  }

  const events: MoneyEvent[] = [];

  // ── 1. Stripe balance transactions (authoritative when synced) ───────────
  const syncedChargePis = new Set<string>();
  const syncedRefundIds = new Set<string>();
  const testPis = new Set<string>();
  let testStripeTxns = 0;

  for (const t of raw.stripeTxns) {
    // Internal moves between Stripe balance buckets (in/out pairs that net
    // to zero) — not revenue, refunds or fees.
    if (t.type.startsWith("balance_transfer_")) continue;
    if (t.livemode === false) {
      testStripeTxns++;
      if (t.payment_intent_id) testPis.add(t.payment_intent_id);
      continue;
    }
    const orderId = t.payment_intent_id ? piToOrder.get(t.payment_intent_id) ?? null : null;
    if (orderId && testOrderIds.has(orderId)) continue;
    const pmLabel = stripeMethodLabel(t.payment_method_type);
    const currencyMismatch = !!t.source_currency && t.source_currency.toLowerCase() !== t.currency.toLowerCase();
    const common = {
      orderId,
      date: t.created_at_stripe,
      methodKey: "stripe" as PaymentMethodKey,
      methodLabel: pmLabel,
      stripeNet: t.net_cents,
      reconciled: true,
      currencyMismatch,
    };

    switch (t.reporting_category) {
      case "charge": {
        if (t.payment_intent_id) syncedChargePis.add(t.payment_intent_id);
        const { expense, reversal } = splitFee(t.fee_cents);
        const linked = t.payment_intent_id ? linkedPi.get(t.payment_intent_id) : undefined;
        let kind: TxnType = "sale";
        let isDepositLike = !!t.payment_intent_id && stripeLink.depositPis.has(t.payment_intent_id);
        const note: string[] = [];
        const linkNote = t.payment_intent_id ? stripeLink.piNote.get(t.payment_intent_id) : undefined;
        if (!orderId) {
          if (linked?.kind === "service_request") { kind = "sale"; note.push(`Service request ${linked.reference ?? ""}`.trim()); }
          else if (linked) { kind = "deposit"; isDepositLike = true; note.push(`${humanize(linked.kind)} ${linked.reference ?? ""}`.trim()); }
          else kind = "unlinked_payment";
        }
        events.push(baseEvent({
          ...common,
          eventId: `stripe:${t.id}`,
          kind,
          transactionId: t.charge_id ?? t.source_id ?? t.id,
          amount: t.amount_cents,
          stripeFee: expense,
          feeReversal: reversal || 0,
          isDepositLike,
          isPrimaryCandidate: !!orderId && !!t.payment_intent_id &&
            (ordersById.get(orderId)?.stripe_payment_intent_id === t.payment_intent_id || stripeLink.primaryPis.has(t.payment_intent_id)),
          flags: kind === "unlinked_payment" ? ["Stripe charge not linked to any order"] : linkNote ? [linkNote] : [],
          note,
        }));
        break;
      }
      case "refund":
      case "refund_failure": {
        if (t.refund_id) syncedRefundIds.add(t.refund_id);
        const { expense, reversal } = splitFee(t.fee_cents);
        events.push(baseEvent({
          ...common,
          eventId: `stripe:${t.id}`,
          kind: t.reporting_category === "refund" ? "refund" : "refund_failure",
          transactionId: t.refund_id ?? t.source_id,
          amount: t.amount_cents,
          stripeFee: expense,
          feeReversal: reversal || 0,
          refundReason: t.reason ? humanize(t.reason) : null,
          refundMethod: "Original payment method",
          flags: orderId ? [] : ["Stripe refund not linked to any order"],
        }));
        break;
      }
      case "dispute":
      case "dispute_reversal": {
        events.push(baseEvent({
          ...common,
          eventId: `stripe:${t.id}`,
          kind: t.reporting_category === "dispute" ? "chargeback" : "dispute_reversal",
          transactionId: t.dispute_id ?? t.source_id,
          amount: t.amount_cents,
          stripeFee: 0,
          disputeFee: t.fee_cents,
          refundReason: t.reason ? humanize(t.reason) : null,
          note: t.dispute_status ? [`Dispute status: ${humanize(t.dispute_status)}`] : [],
          flags: orderId ? [] : ["Dispute not linked to any order"],
        }));
        break;
      }
      default: {
        // Account-level Stripe fees (Stripe Tax, Radar, etc.) and other
        // adjustments: not tied to an order, still real money out.
        events.push(baseEvent({
          ...common,
          orderId: null,
          eventId: `stripe:${t.id}`,
          kind: "account_fee",
          transactionId: t.source_id ?? t.id,
          amount: 0,
          isCash: true,
          stripeFee: null,
          otherFee: -(t.amount_cents) + t.fee_cents,
          note: [t.description ?? humanize(t.type)],
        }));
      }
    }
  }
  if (testStripeTxns > 0) {
    warn({ code: "stripe_test_excluded", severity: "info", message: `${testStripeTxns} Stripe test-mode transaction(s) excluded.`, count: testStripeTxns });
  }

  // ── 2. order_payments ledger (manual methods + unsynced Stripe) ───────────
  const ledgerRefundIds = new Set<string>();
  const ordersWithRealLedger = new Set<string>();
  for (const p of raw.payments) {
    if (p.order_id && p.payment_type !== "order_backfill") ordersWithRealLedger.add(p.order_id);
  }
  let unsyncedStripeLedger = 0;

  for (const p of raw.payments) {
    if (p.order_id && testOrderIds.has(p.order_id)) continue;
    if (stripeLink.skipLedger.has(p.id)) continue;
    const key = providerKey(p.payment_provider);
    const amount = toCents(p.amount_paid_usd) ?? 0;
    const txnId = p.provider_transaction_id;
    const order = p.order_id ? ordersById.get(p.order_id) : undefined;
    if (txnId && testPis.has(txnId)) continue;

    if (p.payment_type === "refund" || amount < 0) {
      if (txnId) ledgerRefundIds.add(txnId);
      if (key === "stripe" && txnId && syncedRefundIds.has(txnId)) continue;
      if (p.payment_status === "failed" || p.payment_status === "pending") continue;
      const fee = toCents(p.payment_fee_usd);
      events.push(baseEvent({
        eventId: `ledger:${p.id}`,
        orderId: p.order_id,
        kind: "refund",
        date: p.payment_date,
        transactionId: txnId,
        methodKey: key,
        amount: amount <= 0 ? amount : -amount,
        otherFee: key !== "stripe" ? fee : null,
        refundMethod: "Original payment method",
        refundReason: p.notes,
        flags: key === "stripe" && raw.stripeCacheAvailable ? ["Stripe refund not found in synced Stripe data"] : [],
      }));
      if (key === "stripe") unsyncedStripeLedger++;
      continue;
    }

    if (!LIVE_LEDGER_STATUSES.has(p.payment_status)) continue;
    if (key === "stripe" && txnId && syncedChargePis.has(txnId)) continue;

    if (p.payment_type === "order_backfill") {
      if (!order) continue;
      if (order.status === "unpaid") continue;
      if (order.capture_status && NOT_CAPTURED.has(order.capture_status)) continue;
      if (ordersWithRealLedger.has(order.id)) continue;
      if (order.stripe_payment_intent_id && syncedChargePis.has(order.stripe_payment_intent_id)) continue;
    }

    const isStripe = key === "stripe";
    if (isStripe) unsyncedStripeLedger++;
    const fee = toCents(p.payment_fee_usd);
    const flags: string[] = [];
    if (p.payment_type === "order_backfill") flags.push("Payment inferred from order total (auto-backfilled ledger row, not a verified payment record)");
    if (isStripe && raw.stripeCacheAvailable) flags.push("Stripe payment not found in synced Stripe data — fee not verified");
    if (isStripe && (fee === null || fee === 0)) flags.push("Stripe processing fee missing");

    events.push(baseEvent({
      eventId: `ledger:${p.id}`,
      orderId: p.order_id,
      kind: p.order_id ? "sale" : "unlinked_payment",
      date: p.payment_date,
      transactionId: txnId,
      methodKey: key,
      amount,
      stripeFee: isStripe ? (fee && fee > 0 ? fee : null) : null,
      otherFee: isStripe ? null : fee,
      isDepositLike: p.payment_type === "deposit",
      isPrimaryCandidate: !!order && !!txnId && txnId === order.stripe_payment_intent_id,
      flags,
    }));
  }

  // ── 3. Claims-workflow refunds not already seen via Stripe or the ledger ──
  const claimRetained = new Map<string, Cents>();
  for (const e of raw.claimEvents) {
    if (testOrderIds.has(e.order_id)) continue;
    if ((e.event_type === "restocking_fee" || e.event_type === "transaction_fee_retained") && !e.waived) {
      const c = Math.abs(toCents(e.amount_usd) ?? 0);
      claimRetained.set(e.order_id, (claimRetained.get(e.order_id) ?? 0) + c);
    }
  }
  const claimReasonByStripeRefund = new Map<string, string>();
  for (const r of raw.claimRefunds) {
    if (testOrderIds.has(r.order_id)) continue;
    if (r.status !== "succeeded") continue;
    const claim = claimsById.get(r.claim_id);
    const reason = claim ? `Claim ${claim.claim_number ?? ""} — ${humanize(claim.claim_type ?? "claim")}`.trim() : "Claim refund";
    if (r.stripe_refund_id) claimReasonByStripeRefund.set(r.stripe_refund_id, reason);
    if (r.stripe_refund_id && (syncedRefundIds.has(r.stripe_refund_id) || ledgerRefundIds.has(r.stripe_refund_id))) continue;
    const key = providerKey(r.method === "ach" || r.method === "wire" ? "bank_transfer" : r.method === "check" ? "other" : r.method);
    const amt = toCents(r.amount_usd) ?? 0;
    events.push(baseEvent({
      eventId: `claim_refund:${r.id}`,
      orderId: r.order_id,
      kind: "refund",
      date: r.initiated_at,
      transactionId: r.stripe_refund_id ?? r.reference_number,
      methodKey: key,
      amount: -Math.abs(amt),
      refundMethod: "Original payment method",
      refundReason: reason,
      flags: key === "stripe" && raw.stripeCacheAvailable ? ["Stripe refund not found in synced Stripe data"] : [],
    }));
  }
  // Attach claim context to synced Stripe refunds.
  for (const e of events) {
    if (e.kind === "refund" && e.transactionId && claimReasonByStripeRefund.has(e.transactionId)) {
      e.refundReason = claimReasonByStripeRefund.get(e.transactionId) ?? e.refundReason;
    }
  }

  // ── 4. Store-credit refunds (non-cash) ────────────────────────────────────
  for (const sc of raw.storeCredits) {
    if (!sc.source_order_id || !REFUND_LIKE_CREDIT_REASONS.has(sc.reason)) continue;
    if (testOrderIds.has(sc.source_order_id)) continue;
    events.push(baseEvent({
      eventId: `store_credit:${sc.id}`,
      orderId: sc.source_order_id,
      kind: "store_credit_refund",
      date: sc.issued_at,
      transactionId: sc.id,
      methodKey: "store_credit",
      amount: -Math.abs(sc.original_amount_cents),
      isCash: false,
      refundMethod: "Store credit",
      refundReason: humanize(sc.reason),
    }));
  }
  for (const tx of raw.storeCreditTxns) {
    if (tx.transaction_type !== "restored" || !tx.order_id) continue;
    if (testOrderIds.has(tx.order_id)) continue;
    events.push(baseEvent({
      eventId: `store_credit_txn:${tx.id}`,
      orderId: tx.order_id,
      kind: "store_credit_refund",
      date: tx.created_at,
      transactionId: tx.id,
      methodKey: "store_credit",
      amount: -Math.abs(tx.amount_cents),
      isCash: false,
      refundMethod: "Store credit (restored)",
      refundReason: tx.reason ?? "Store credit used on order restored",
    }));
  }

  // ── 5. Group per order, pick the primary sale payment, fill gaps ──────────
  const eventsByOrder = new Map<string, MoneyEvent[]>();
  const orphanEvents: MoneyEvent[] = [];
  for (const e of events) {
    if (!e.orderId || !ordersById.has(e.orderId)) { orphanEvents.push(e); continue; }
    const l = eventsByOrder.get(e.orderId);
    if (l) l.push(e); else eventsByOrder.set(e.orderId, [e]);
  }

  const inferredOrders: string[] = [];
  const undatedRefundOrders: string[] = [];
  const partlyKeptOrders: string[] = [];
  const cancelledNoRefund: string[] = [];

  for (const o of raw.orders) {
    if (testOrderIds.has(o.id)) continue;
    const list = eventsByOrder.get(o.id) ?? [];
    const payments = list.filter((e) => e.amount > 0 && (e.kind === "sale" || e.kind === "deposit"));
    const captured = !(o.capture_status && NOT_CAPTURED.has(o.capture_status));
    const orderIsPaid = o.status === "paid" || o.status === "refunded" || o.order_status === "order_refunded";

    if (payments.length === 0) {
      const ctx = ctxFor(o.id);
      const nonCash = (ctx?.breakdown.storeCredit ?? 0) + (ctx?.breakdown.depositsApplied ?? 0);
      const total = o.amount_total ?? 0;
      if (!captured || !orderIsPaid) {
        if (list.length === 0) continue; // unpaid / never captured → excluded
      } else if (nonCash > 0 && nonCash >= total - 1) {
        // Fully covered by store credit / prior deposits — a real sale with no new cash.
        const e = baseEvent({
          eventId: `order:${o.id}:noncash_sale`,
          orderId: o.id,
          kind: "sale",
          date: o.captured_at ?? o.created_at,
          methodKey: (o.store_credit_used_cents ?? 0) > 0 ? "store_credit" : providerKey(o.source),
          amount: 0,
          isCash: false,
          isPrimaryCandidate: true,
          note: ["Paid entirely with store credit / prior deposits — no new cash"],
        });
        list.push(e);
        payments.push(e);
      } else if (total > 0) {
        const key = providerKey(o.source);
        const e = baseEvent({
          eventId: `order:${o.id}:inferred_payment`,
          orderId: o.id,
          kind: "sale",
          date: o.captured_at ?? o.created_at,
          methodKey: key,
          amount: Math.max(0, total - nonCash),
          isPrimaryCandidate: true,
          stripeFee: null,
          flags: [
            "Payment inferred from order record — no payment ledger row or Stripe record found",
            ...(key === "stripe" ? ["Stripe processing fee missing"] : []),
          ],
        });
        list.push(e);
        payments.push(e);
        inferredOrders.push(o.order_number ?? o.id);
      }
      eventsByOrder.set(o.id, list);
    }

    // Primary sale = the order's own checkout PaymentIntent if present, else
    // the earliest non-deposit payment, else the earliest payment.
    const sorted = [...payments].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
    const primary =
      sorted.find((e) => e.isPrimaryCandidate) ??
      sorted.find((e) => !e.isDepositLike) ??
      sorted[0];
    for (const p of sorted) {
      if (p === primary) p.kind = "sale";
      else p.kind = p.isDepositLike ? "deposit" : "additional_payment";
    }

    // Refunded per order status, but no dated refund record anywhere. Cash
    // refunds are compared with cash collected; store credit issued beyond
    // what the customer paid in credit also counts as covering cash (claims
    // can resolve a cash sale with a store-credit refund).
    const cashIn = list.filter((e) => e.isCash && e.amount > 0 && (e.kind === "sale" || e.kind === "deposit" || e.kind === "additional_payment")).reduce((s, e) => s + e.amount, 0);
    const cashRefunded = list.filter((e) => e.kind === "refund").reduce((s, e) => s + -e.amount, 0);
    const creditRefunded = list.filter((e) => e.kind === "store_credit_refund").reduce((s, e) => s + -e.amount, 0);
    const creditIn = Math.max(0, o.store_credit_used_cents ?? 0);
    const refundsRecorded = cashRefunded + creditRefunded;
    const markedRefunded = o.status === "refunded" || o.order_status === "order_refunded";
    const missing = cashIn - cashRefunded - Math.max(0, creditRefunded - creditIn);
    if (markedRefunded && missing > 1 && payments.length > 0 && refundsRecorded > 0) {
      // A dated refund exists but returned less than was paid — the shop kept
      // part of it (typically the non-refundable transaction fee). Report the
      // refund as recorded; never invent a second, undated refund.
      const last = list.filter((e) => e.kind === "refund" || e.kind === "store_credit_refund")
        .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "")).at(-1);
      last?.flags.push(`Order marked refunded, but ${(missing / 100).toFixed(2)} of the payment was not refunded (kept — e.g. non-refundable fee). If it was returned some other way, record that refund.`);
      partlyKeptOrders.push(o.order_number ?? o.id);
    } else if (markedRefunded && missing > 1 && payments.length > 0) {
      const key = primary?.methodKey ?? providerKey(o.source);
      const stripeSynced = raw.stripeCacheAvailable && !!raw.lastStripeSyncAt;
      list.push(baseEvent({
        eventId: `order:${o.id}:undated_refund`,
        orderId: o.id,
        kind: "refund",
        date: null,
        methodKey: key,
        methodLabel: primary?.methodLabel ?? PAYMENT_METHOD_LABEL[key],
        amount: -missing,
        refundMethod: "Original payment method",
        flags: [
          key === "stripe" && !stripeSynced
            ? "Order marked refunded but no Stripe refund synced — run Stripe sync"
            : key === "stripe"
              ? "Order marked refunded but Stripe shows no refund — likely refunded outside Stripe via “mark as refunded”; date and amount inferred"
              : "Order marked refunded but no dated refund record exists (refund date and amount inferred from order status)",
        ],
      }));
      undatedRefundOrders.push(o.order_number ?? o.id);
    }
    if (o.order_status === "order_cancelled" && cashIn > 0 && refundsRecorded === 0) {
      cancelledNoRefund.push(o.order_number ?? o.id);
    }
  }

  // ── 6. Emit rows ──────────────────────────────────────────────────────────
  const rows: ReportRow[] = [];

  for (const [orderId, list] of eventsByOrder) {
    const ctx = ctxFor(orderId);
    if (!ctx) continue;
    const status = orderStatusLabel(ctx);
    const payStatus = paymentStatusLabel(ctx, list);
    const primaryPayment = list.find((e) => e.kind === "sale");
    const primaryMethod = primaryPayment ? { key: primaryPayment.methodKey, label: primaryPayment.methodLabel } : null;

    const refundLike = list
      .filter((e) => e.kind === "refund" || e.kind === "store_credit_refund")
      .sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"));
    const allocation = allocateRefunds(ctx.breakdown, refundLike, claimRetained.get(orderId) ?? null);

    for (const e of list) {
      rows.push(eventToRow(e, ctx, status, payStatus, primaryMethod, allocation.get(e.eventId) ?? null));
    }
  }
  for (const e of orphanEvents) rows.push(eventToRow(e, null, "—", "—", null, null));

  // ── 7. Completeness warnings ──────────────────────────────────────────────
  if (!raw.stripeCacheAvailable) {
    warn({
      code: "stripe_cache_missing",
      severity: "error",
      message:
        "Stripe reconciliation tables are not installed (run supabase/migration_133.sql, then Sync Stripe). Stripe rows below come from the order_payments ledger: full refunds, disputes and actual processing fees are incomplete.",
    });
  } else if (!raw.lastStripeSyncAt) {
    warn({ code: "stripe_never_synced", severity: "error", message: "Stripe data has never been synced for this report. Click “Sync Stripe”." });
  }
  if (raw.stripeCacheAvailable && unsyncedStripeLedger > 0) {
    warn({
      code: "stripe_unsynced",
      severity: "warning",
      message: `${unsyncedStripeLedger} Stripe payment/refund record(s) in the ledger were not found in synced Stripe data — sync may be incomplete.`,
      count: unsyncedStripeLedger,
    });
  }
  if (inferredOrders.length) {
    warn({
      code: "inferred_payments",
      severity: "warning",
      message: `${inferredOrders.length} paid order(s) have no payment record; the payment was inferred from the order total and date.`,
      count: inferredOrders.length,
      orderNumbers: inferredOrders.slice(0, 50),
    });
  }
  if (undatedRefundOrders.length) {
    warn({
      code: "undated_refunds",
      severity: "warning",
      message: `${undatedRefundOrders.length} order(s) are marked refunded with no dated refund record. They appear as undated refund rows and cannot be placed in a period.`,
      count: undatedRefundOrders.length,
      orderNumbers: undatedRefundOrders.slice(0, 50),
    });
  }
  if (partlyKeptOrders.length) {
    warn({
      code: "refund_partly_kept",
      severity: "info",
      message: `${partlyKeptOrders.length} order(s) marked refunded kept part of the payment (refund recorded is less than what was paid — usually the non-refundable fee). Shown as partial refunds.`,
      count: partlyKeptOrders.length,
      orderNumbers: partlyKeptOrders.slice(0, 50),
    });
  }
  if (cancelledNoRefund.length) {
    warn({
      code: "cancelled_no_refund",
      severity: "warning",
      message: `${cancelledNoRefund.length} cancelled order(s) collected payment but have no refund recorded. Confirm whether the money was returned or a cancellation fee was retained.`,
      count: cancelledNoRefund.length,
      orderNumbers: cancelledNoRefund.slice(0, 50),
    });
  }
  const testOrders = testOrderIds.size;
  if (testOrders) warn({ code: "test_orders_excluded", severity: "info", message: `${testOrders} test-mode order(s) excluded.`, count: testOrders });

  rows.sort((a, b) => (a.transactionDate ?? "9999").localeCompare(b.transactionDate ?? "9999") || (a.orderNumber ?? "").localeCompare(b.orderNumber ?? "") || a.eventId.localeCompare(b.eventId));

  return { rows, warnings };
}

// ── Status labels ───────────────────────────────────────────────────────────

const ORDER_STATUS_LABEL: Record<string, string> = {
  order_created: "Processing — Order Created",
  order_confirmed: "Processing — Confirmed",
  awaiting_vendor_confirmation: "Processing — Awaiting Vendor",
  in_production: "Processing — In Production",
  polishing: "Processing — Polishing",
  quality_control: "Processing — Quality Control",
  certifying: "Processing — Certifying",
  inbound_shipping: "Processing — Inbound Shipping",
  outbound_shipping: "Shipped",
  delivered: "Completed",
  order_refunded: "Refunded",
};

function orderStatusLabel(ctx: OrderContext): string {
  const o = ctx.order;
  if (ctx.hasReturn && o.order_status !== "order_cancelled") return "Return for Refund";
  if (o.order_status === "order_cancelled") {
    if (o.cancellation_reason === "piece_unavailable") return "Cancelled — Piece Unavailable";
    if (o.cancellation_reason === "customer_cancelled") return "Cancelled — Customer Request";
    return "Cancelled";
  }
  return ORDER_STATUS_LABEL[o.order_status ?? ""] ?? humanize(o.order_status ?? "unknown");
}

function paymentStatusLabel(ctx: OrderContext, list: MoneyEvent[]): string {
  const cashIn = list.filter((e) => e.isCash && e.amount > 0 && e.kind !== "dispute_reversal" && e.kind !== "refund_failure").reduce((s, e) => s + e.amount, 0);
  const creditIn = ctx.breakdown.storeCredit;
  const cashRefund = list.filter((e) => e.kind === "refund").reduce((s, e) => s + -e.amount, 0)
    - list.filter((e) => e.kind === "refund_failure").reduce((s, e) => s + e.amount, 0);
  const creditRefund = list.filter((e) => e.kind === "store_credit_refund").reduce((s, e) => s + -e.amount, 0);
  const chargebacks = list.filter((e) => e.kind === "chargeback").length;
  const reversals = list.filter((e) => e.kind === "dispute_reversal").length;

  if (chargebacks > 0) return reversals >= chargebacks ? "Dispute Won" : "Chargeback";
  const refunded = cashRefund + creditRefund;
  if (refunded <= 0) {
    const hasSale = list.some((e) => e.kind === "sale");
    return hasSale ? "Paid" : list.some((e) => e.kind === "deposit") ? "Deposit Paid" : "Paid";
  }
  const where = creditRefund === 0 ? "Original Payment Method" : cashRefund <= 0 ? "Store Credit" : "Original Method + Store Credit";
  const full = refunded >= cashIn + creditIn - 1;
  return `${full ? "Full Refund" : "Partial Refund"} — ${where}`;
}

// ── Refund component allocation ─────────────────────────────────────────────

interface RefundSplit {
  product: Cents | null;
  shipping: Cents | null;
  insurance: Cents | null;
  fee: Cents | null;
  other: Cents | null;
  tax: Cents | null;
  retained: Cents | null;
  flags: string[];
}

/**
 * Split refund rows into product / shipping / insurance / fee / tax.
 *
 *  - When the order's refunds add up to its whole value (cash + store
 *    credit), every component was returned: each component of the original
 *    sale is negated in full, divided across the refund rows in proportion
 *    to their amounts (rounding residue on the last row so totals are exact).
 *  - Otherwise (partial refund) the business never recorded which component
 *    was returned. If the sale had $0 tax, tax returned is known to be $0 and
 *    the whole refund is revenue (shown as "other / unallocated"). If the
 *    sale was taxed, the split is unknown: component and tax columns stay
 *    blank and the row is flagged for the accountant — it is not guessed.
 */
function allocateRefunds(b: OrderBreakdown, refunds: MoneyEvent[], retained: Cents | null): Map<string, RefundSplit> {
  const out = new Map<string, RefundSplit>();
  if (refunds.length === 0) return out;
  const total = b.total ?? 0;
  const refunded = refunds.reduce((s, e) => s + -e.amount, 0);
  const productRev = b.productSubtotal !== null && b.discount !== null ? b.productSubtotal - b.discount : null;
  const comps = [productRev, b.shipping, b.insurance, b.customerFee, b.tax];
  const allKnown = comps.every((c) => c !== null) && b.total !== null;
  const knownSum = allKnown ? (comps as number[]).reduce((s, c) => s + c, 0) : 0;
  const isFull = total > 0 && refunded >= total - 1;

  if (isFull && allKnown && Math.abs(knownSum - total) <= 1) {
    const remaining = [...(comps as number[])];
    refunds.forEach((e, idx) => {
      const amt = -e.amount;
      const last = idx === refunds.length - 1;
      const parts = (comps as number[]).map((c, i) => {
        if (last) return remaining[i];
        const v = Math.round((c * amt) / refunded);
        remaining[i] -= v;
        return v;
      });
      // Fix rounding so this row's parts sum exactly to its amount.
      const diff = amt - parts.reduce((s, v) => s + v, 0);
      parts[0] += diff;
      if (!last) remaining[0] -= diff;
      out.set(e.eventId, {
        product: -parts[0], shipping: -parts[1], insurance: -parts[2], fee: -parts[3], other: 0, tax: -parts[4],
        retained: null, flags: [],
      });
    });
    return out;
  }

  const lastId = refunds[refunds.length - 1].eventId;
  for (const e of refunds) {
    const amt = -e.amount;
    if (b.tax === 0) {
      out.set(e.eventId, {
        product: null, shipping: null, insurance: null, fee: null, other: -amt, tax: 0,
        retained: e.eventId === lastId ? retained : null,
        flags: ["Partial refund — product / shipping / fee split not recorded (shown as unallocated revenue)"],
      });
    } else {
      out.set(e.eventId, {
        product: null, shipping: null, insurance: null, fee: null, other: null, tax: null,
        retained: e.eventId === lastId ? retained : null,
        flags: [b.tax === null
          ? "Refund split unknown — original sales tax not recorded"
          : "Partial refund of a taxed sale — refunded sales tax not recorded (accountant review)"],
      });
    }
  }
  return out;
}

// ── Row assembly ────────────────────────────────────────────────────────────

function emptyDestination(): Destination {
  return { country: null, state: null, city: null, postal: null };
}

function eventToRow(
  e: MoneyEvent,
  ctx: OrderContext | null,
  orderStatus: string,
  paymentStatus: string,
  primaryMethod: { key: PaymentMethodKey; label: string } | null,
  split: RefundSplit | null
): ReportRow {
  const o = ctx?.order ?? null;
  const b = ctx?.breakdown ?? null;
  const dest = ctx?.destination ?? emptyDestination();
  const flags = [...e.flags];
  const note = [...e.note];

  // Store-credit refunds move no money through a payment channel; report
  // them under the order's original method so a method filter keeps an
  // order's sale and its credit refund together.
  const methodKey: PaymentMethodKey = e.kind === "store_credit_refund" && primaryMethod ? primaryMethod.key : e.methodKey;
  const methodLabel = e.kind === "store_credit_refund" && primaryMethod ? primaryMethod.label : e.methodLabel;

  let productSubtotal: Cents | null = null;
  let discount: Cents | null = null;
  let productRevenue: Cents | null = null;
  let shipping: Cents | null = null;
  let insurance: Cents | null = null;
  let feeCharged: Cents | null = null;
  let feeRefunded: Cents | null = null;
  let netFee: Cents | null = null;
  let other: Cents | null = null;
  let revenueExTax: Cents | null = null;
  let salesTax: Cents | null = null;
  let totalInclTax: Cents | null = null;
  let taxable: TaxableFlag = "Unknown";
  let taxableAmount: Cents | null = null;
  let taxJurisdiction: string | null = null;
  let taxRate: string | null = null;
  let storeCreditUsed = 0;
  let depositsApplied = 0;
  let retainedFee: Cents | null = null;
  let refundedProduct: Cents | null = null;
  let refundedShipping: Cents | null = null;
  let refundedTax: Cents | null = null;
  let totalRefund: Cents | null = null;

  const wa = isWashington(dest);

  if (e.kind === "sale" && b) {
    productSubtotal = b.productSubtotal;
    discount = b.discount;
    productRevenue = productSubtotal !== null && discount !== null ? productSubtotal - discount : null;
    shipping = b.shipping;
    insurance = b.insurance;
    feeCharged = b.customerFee;
    netFee = b.customerFee;
    salesTax = b.tax;
    totalInclTax = b.total;
    storeCreditUsed = b.storeCredit;
    depositsApplied = b.depositsApplied;
    taxJurisdiction = b.taxJurisdiction;
    taxRate = b.taxRate;
    taxableAmount = b.taxableAmount;
    flags.push(...b.flags);

    const known = sumNullable(productRevenue, shipping, insurance, feeCharged);
    if (known !== null && salesTax !== null && totalInclTax !== null) {
      other = totalInclTax - known - salesTax;
      revenueExTax = known + other;
      if (Math.abs(other) > 1) flags.push(`Breakdown differs from order total by ${(other / 100).toFixed(2)} (shown as other / unallocated)`);
    } else if (salesTax !== null && totalInclTax !== null) {
      revenueExTax = totalInclTax - salesTax;
      flags.push("Revenue components incomplete — total revenue derived as order total minus tax");
    }

    if (salesTax === null) taxable = "Unknown";
    else if (salesTax > 0) taxable = "Yes";
    else taxable = "No";
    if (taxable === "No" && taxableAmount === null) taxableAmount = 0;

    // Sales-tax treatment review (spec §13). Historical tax is never
    // recalculated — these are flags for the accountant only.
    if (wa && salesTax !== null && salesTax > 0 && (feeCharged ?? 0) > 0) {
      flags.push(`Tax review: WA customer transaction fee ${((feeCharged ?? 0) / 100).toFixed(2)} is excluded from the taxable base by the checkout calculation`);
    }
    if (wa && salesTax !== null && salesTax > 0 && (discount ?? 0) > 0 && b.source === "stripe_checkout") {
      flags.push(`Tax review: WA order with a ${((discount ?? 0) / 100).toFixed(2)} discount — checkout computes tax on pre-discount item prices; verify the taxable base`);
    }
    if (wa && salesTax === 0) flags.push("Tax review: Washington destination with $0 sales tax recorded");

    // Tender reconciliation: order total = cash + store credit + deposits applied.
    if (totalInclTax !== null && e.isCash && e.amount > 0) {
      const expectedCash = totalInclTax - storeCreditUsed - depositsApplied;
      if (Math.abs(expectedCash - e.amount) > 1) {
        note.push(`Payment ${(e.amount / 100).toFixed(2)} vs. expected ${(expectedCash / 100).toFixed(2)} (order total − store credit − deposits)`);
      }
    }
  } else if ((e.kind === "refund" || e.kind === "store_credit_refund") && split) {
    productRevenue = split.product;
    shipping = split.shipping;
    insurance = split.insurance;
    feeRefunded = split.fee;
    netFee = split.fee;
    other = split.other;
    salesTax = split.tax;
    retainedFee = split.retained;
    flags.push(...split.flags);
    totalInclTax = e.amount;
    revenueExTax = salesTax !== null ? e.amount - salesTax : null;
    taxable = salesTax === null ? "Unknown" : salesTax < 0 ? "Yes" : "No";
    refundedProduct = productRevenue;
    refundedShipping = sumNullable(shipping, insurance);
    refundedTax = salesTax;
    totalRefund = e.amount;
    if (retainedFee) note.push(`Retained restocking / transaction fee ${(retainedFee / 100).toFixed(2)} (already part of original sale revenue — not added again)`);
  } else if (e.kind === "refund" || e.kind === "store_credit_refund") {
    totalRefund = e.amount;
    totalInclTax = e.amount;
  }

  if (e.kind === "refund_failure") {
    totalRefund = e.amount;
    note.push("A previously issued refund failed and the money returned to the business");
  }

  const isRefund = e.kind === "refund" || e.kind === "store_credit_refund" || e.kind === "refund_failure";
  const paymentIn = e.isCash && e.amount > 0 && e.kind !== "chargeback" && e.kind !== "dispute_reversal" ? e.amount : 0;
  const paymentOut = e.isCash && e.amount < 0 && isRefund ? e.amount : 0;
  const disputeAmount = e.kind === "chargeback" || e.kind === "dispute_reversal" ? e.amount : 0;
  const feeReversal = e.feeReversal ?? (e.stripeFee !== null ? 0 : null);
  // No fee recorded: zero for channels without a processor (Zelle, wire,
  // cash, store credit); unknown (null) for processors that charge fees.
  const feeless = !e.isCash || e.methodKey === "zelle" || e.methodKey === "bank_transfer" || e.methodKey === "cash";
  const netProcessingFee =
    e.stripeFee === null && e.otherFee === null && e.feeReversal === null
      ? (feeless ? 0 : null)
      : (e.stripeFee ?? 0) + (e.otherFee ?? 0) + (e.feeReversal ?? 0);

  const netCash = netProcessingFee === null ? null : paymentIn + paymentOut + disputeAmount - netProcessingFee - e.disputeFee;
  if (e.stripeNet !== null && netCash !== null && e.kind !== "account_fee" && netCash !== e.stripeNet) {
    flags.push(`Net ${(netCash / 100).toFixed(2)} does not match Stripe net ${(e.stripeNet / 100).toFixed(2)}`);
  }
  const accountFeeNet = e.kind === "account_fee" ? -(e.otherFee ?? 0) : null;

  const feeRecoveryDiff = netFee !== null && netProcessingFee !== null && (e.kind === "sale" || isRefund) ? netFee - netProcessingFee : null;
  const netProceedsExTax = revenueExTax !== null && netProcessingFee !== null ? revenueExTax - netProcessingFee : null;

  if (e.currencyMismatch) flags.push("Charged in a non-USD currency — amounts shown are USD settlement");
  if (ctx?.claimNumbers.length && (isRefund)) note.push(`Claims: ${ctx.claimNumbers.join(", ")}`);
  if (o?.order_status === "order_cancelled" && o.cancellation_reason) note.push(`Cancelled: ${humanize(o.cancellation_reason)}`);

  return {
    eventId: e.eventId,
    orderId: o?.id ?? null,
    orderNumber: o?.order_number ?? null,
    transactionId: e.transactionId,
    originalOrderDate: o?.created_at ?? null,
    transactionDate: e.date,
    type: e.kind,
    orderStatusKey: o?.order_status ?? null,
    orderStatus,
    paymentStatus,
    paymentMethodKey: methodKey,
    paymentMethod: methodLabel,
    refundMethod: !isRefund
      ? null
      : !e.isCash
        ? e.refundMethod
        : !primaryMethod || primaryMethod.key === e.methodKey
          ? "Original payment method"
          : `Cash refund via ${e.methodLabel}`,
    currency: (o?.currency ?? "usd").toUpperCase(),
    products: ctx?.products ?? "",
    skus: ctx?.skus ?? "",
    quantity: e.kind === "sale" ? ctx?.quantity ?? null : null,
    location: locationLabel(dest),
    destination: dest,
    productSubtotal,
    discount,
    productRevenue,
    shipping,
    insurance,
    customerFeeCharged: feeCharged,
    customerFeeRefunded: feeRefunded,
    netCustomerFee: netFee,
    otherRevenue: other,
    revenueExTax,
    taxable: e.kind === "sale" || e.kind === "refund" || e.kind === "store_credit_refund" ? taxable : "N/A",
    taxableAmount,
    salesTax,
    taxJurisdiction,
    taxRate,
    totalInclTax,
    storeCreditUsed,
    depositsApplied,
    paymentIn,
    paymentOut,
    stripeFee: e.stripeFee,
    otherProcessorFee: e.otherFee,
    feeReversal,
    netProcessingFee: e.kind === "account_fee" ? e.otherFee : netProcessingFee,
    feeRecoveryDiff,
    disputeAmount,
    disputeFee: e.disputeFee,
    retainedFee,
    netCash: e.kind === "account_fee" ? accountFeeNet : netCash,
    netProceedsExTax,
    refundId: isRefund ? e.transactionId : null,
    refundDate: isRefund ? e.date : null,
    refundReason: isRefund || e.kind === "chargeback" || e.kind === "dispute_reversal" ? e.refundReason : null,
    refundedProduct,
    refundedShipping,
    refundedTax,
    totalRefund,
    flags,
    note: note.join(" · "),
    stripeReconciled: e.reconciled,
  };
}
