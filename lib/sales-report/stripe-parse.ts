/**
 * Pure parsers that turn Stripe API objects into the two cache tables from
 * migration_133. No I/O here — the sync route fetches, these functions
 * shape, so the classification rules are unit-testable.
 */

import type Stripe from "stripe";
import { decodeDiscountMeta } from "@/lib/stripe-metadata";

export type LineKind = "product" | "shipping" | "insurance" | "customer_fee" | "tax";

/**
 * Classify a Checkout line item by its description. Mirrors the names the
 * checkout routes actually create (app/api/stripe/checkout, sourcing offer
 * pay, livestream checkout). Note the tax line is named "Washington State
 * Sales Tax" — the webhook / sync-stripe parsers only match "Sales Tax" or
 * "Tax" exactly, which is why fee_breakdown.tax can be missing on Stripe
 * orders since 2026-04-10. Here any description containing "sales tax" (or
 * exactly "Tax") counts.
 */
export function classifyLineItem(description: string | null | undefined): LineKind {
  const name = (description ?? "").trim();
  const lower = name.toLowerCase();
  if (lower.startsWith("shipping insurance")) return "insurance";
  if (lower.startsWith("shipping") || lower.startsWith("priority sourcing")) return "shipping";
  if (lower.includes("sales tax") || lower === "tax") return "tax";
  if (lower.startsWith("transaction fee") || lower.startsWith("installment fee")) return "customer_fee";
  return "product";
}

function intMeta(md: Record<string, string> | null | undefined, key: string): number {
  const v = md?.[key];
  if (!v) return 0;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export interface CheckoutBreakdownRow {
  session_id: string;
  payment_intent_id: string | null;
  livemode: boolean;
  payment_status: string | null;
  session_status: string | null;
  currency: string;
  created_at_stripe: string;
  product_cents: number;
  shipping_cents: number;
  insurance_cents: number;
  customer_fee_cents: number;
  customer_fee_kind: string | null;
  tax_cents: number;
  unclassified_cents: number;
  amount_subtotal_cents: number | null;
  amount_total_cents: number | null;
  coupon_total_cents: number;
  promo_discount_cents: number;
  store_credit_cents: number;
  sourcing_credit_cents: number;
  reservation_deposit_cents: number;
  line_items: Array<{ description: string; quantity: number | null; amount_subtotal: number; amount_total: number; kind: LineKind }>;
  ship_country: string | null;
  ship_state: string | null;
  ship_city: string | null;
  ship_postal: string | null;
  tax_calculation_id: string | null;
  tax_detail_status: string | null;
  tax_taxable_amount_cents: number | null;
  tax_jurisdictions: TaxJurisdictionDetail[] | null;
}

export interface TaxJurisdictionDetail {
  name: string;
  level: string | null;
  state: string | null;
  rate: string | null; // percentage, e.g. "6.5"
  amount_cents: number;
  taxable_amount_cents: number;
}

/**
 * Split a Checkout Session into revenue components. Line items are taken at
 * amount_subtotal (pre-coupon) because this integration funnels promo
 * discount + store credit + deposits + sourcing credit into ONE Stripe
 * coupon that Stripe then prorates across every line — per-line
 * amount_discount is meaningless here. The coupon is split back apart using
 * the session metadata the checkout route writes.
 */
export function parseCheckoutSession(cs: Stripe.Checkout.Session): CheckoutBreakdownRow {
  const md = (cs.metadata ?? {}) as Record<string, string>;
  const lineItems = (cs.line_items?.data ?? []) as Stripe.LineItem[];

  let product = 0, shipping = 0, insurance = 0, fee = 0, tax = 0;
  let feeKind: string | null = null;
  const lines: CheckoutBreakdownRow["line_items"] = [];

  for (const li of lineItems) {
    const description = (li.description ?? "").trim();
    const kind = classifyLineItem(description);
    const sub = li.amount_subtotal ?? 0;
    switch (kind) {
      case "product": product += sub; break;
      case "shipping": shipping += sub; break;
      case "insurance": insurance += sub; break;
      case "tax": tax += sub; break;
      case "customer_fee":
        fee += sub;
        feeKind = description.toLowerCase().startsWith("installment") ? "installment" : "transaction";
        break;
    }
    lines.push({ description, quantity: li.quantity ?? null, amount_subtotal: sub, amount_total: li.amount_total ?? 0, kind });
  }

  // Hosted checkout: shipping is a Checkout shipping option (shipping_cost),
  // not a line item.
  if (cs.shipping_cost) shipping += cs.shipping_cost.amount_subtotal ?? 0;

  // Stripe automatic tax (hosted checkout) is reported in total_details
  // rather than as a line item.
  const automaticTax = cs.total_details?.amount_tax ?? 0;
  tax += automaticTax;
  const automaticTaxDetail = automaticTax > 0 ? summarizeAutomaticTax(cs) : null;

  const couponTotal = cs.total_details?.amount_discount ?? 0;
  const promo = decodeDiscountMeta(md)?.amountCents ?? 0;
  const storeCredit = intMeta(md, "store_credit_applied_cents");
  const sourcing = intMeta(md, "sourcing_credit_applied_cents");
  const deposit = intMeta(md, "reservation_deposit_credit_cents");

  const shippingAddr = cs.collected_information?.shipping_details?.address ?? null;
  const pi = typeof cs.payment_intent === "string" ? cs.payment_intent : cs.payment_intent?.id ?? null;

  return {
    session_id: cs.id,
    payment_intent_id: pi,
    livemode: cs.livemode,
    payment_status: cs.payment_status ?? null,
    session_status: cs.status ?? null,
    currency: (cs.currency ?? "usd").toLowerCase(),
    created_at_stripe: new Date(cs.created * 1000).toISOString(),
    product_cents: product,
    shipping_cents: shipping,
    insurance_cents: insurance,
    customer_fee_cents: fee,
    customer_fee_kind: feeKind,
    tax_cents: tax,
    unclassified_cents: 0,
    amount_subtotal_cents: cs.amount_subtotal ?? null,
    amount_total_cents: cs.amount_total ?? null,
    coupon_total_cents: couponTotal,
    promo_discount_cents: promo,
    store_credit_cents: storeCredit,
    sourcing_credit_cents: sourcing,
    reservation_deposit_cents: deposit,
    line_items: lines,
    ship_country: md.ship_country ?? shippingAddr?.country ?? null,
    ship_state: md.ship_state ?? shippingAddr?.state ?? null,
    ship_city: md.ship_city ?? shippingAddr?.city ?? null,
    ship_postal: md.ship_postal ?? shippingAddr?.postal_code ?? null,
    tax_calculation_id: md.tax_calculation_id ?? null,
    tax_detail_status: automaticTaxDetail ? "captured" : md.tax_calculation_id ? null : automaticTax > 0 ? "unavailable" : "not_applicable",
    tax_taxable_amount_cents: automaticTaxDetail?.taxableAmountCents ?? null,
    tax_jurisdictions: automaticTaxDetail?.jurisdictions ?? null,
  };
}

/**
 * Jurisdiction detail for Stripe automatic tax, from
 * total_details.breakdown.taxes (requires the session to be fetched with
 * expand: ["total_details.breakdown"]). Null when the breakdown wasn't
 * expanded.
 */
export function summarizeAutomaticTax(cs: Stripe.Checkout.Session): { taxableAmountCents: number; jurisdictions: TaxJurisdictionDetail[] } | null {
  const taxes = cs.total_details?.breakdown?.taxes;
  if (!taxes || taxes.length === 0) return null;
  const byKey = new Map<string, TaxJurisdictionDetail>();
  let taxable = 0;
  for (const t of taxes) {
    const rate = t.rate;
    const name = rate?.display_name && rate?.jurisdiction ? `${rate.jurisdiction} ${rate.display_name}` : rate?.jurisdiction ?? rate?.display_name ?? "Sales tax";
    const level = (rate as { jurisdiction_level?: string | null } | undefined)?.jurisdiction_level ?? null;
    const pct = rate?.effective_percentage ?? rate?.percentage ?? null;
    const key = `${level}|${name}|${pct ?? ""}`;
    const existing = byKey.get(key);
    const taxableAmount = (t as { taxable_amount?: number | null }).taxable_amount ?? 0;
    if (existing) {
      existing.amount_cents += t.amount;
      existing.taxable_amount_cents += taxableAmount;
    } else {
      byKey.set(key, {
        name,
        level: level ? level.toUpperCase() : null,
        state: rate?.state ?? null,
        rate: pct != null ? String(pct) : null,
        amount_cents: t.amount,
        taxable_amount_cents: taxableAmount,
      });
    }
    taxable = Math.max(taxable, taxableAmount);
  }
  return { taxableAmountCents: taxable, jurisdictions: [...byKey.values()] };
}

/** Collapse a Stripe Tax calculation's per-line breakdowns into one row per jurisdiction. */
export function summarizeTaxLineItems(lineItems: Stripe.Tax.CalculationLineItem[]): {
  taxableAmountCents: number;
  jurisdictions: TaxJurisdictionDetail[];
} {
  const byKey = new Map<string, TaxJurisdictionDetail>();
  let taxable = 0;
  for (const li of lineItems) {
    for (const tb of li.tax_breakdown ?? []) {
      const j = tb.jurisdiction;
      const key = `${j.level}|${j.display_name}|${tb.tax_rate_details?.percentage_decimal ?? ""}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.amount_cents += tb.amount;
        existing.taxable_amount_cents += tb.taxable_amount;
      } else {
        byKey.set(key, {
          name: j.display_name,
          level: j.level ?? null,
          state: j.state ?? null,
          rate: tb.tax_rate_details?.percentage_decimal ?? null,
          amount_cents: tb.amount,
          taxable_amount_cents: tb.taxable_amount,
        });
      }
    }
    taxable += li.amount;
  }
  return { taxableAmountCents: taxable, jurisdictions: [...byKey.values()] };
}

export interface BalanceTxnRow {
  id: string;
  type: string;
  reporting_category: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  currency: string;
  exchange_rate: number | null;
  source_amount_cents: number | null;
  source_currency: string | null;
  fee_details: Array<{ type: string; amount: number; description: string | null }>;
  created_at_stripe: string;
  available_on: string | null;
  status: string | null;
  source_id: string | null;
  source_object: string | null;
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

function idOf(v: unknown): string | null {
  if (!v) return null;
  if (typeof v === "string") return v;
  if (typeof v === "object" && v && "id" in v) return String((v as { id: string }).id);
  return null;
}

/**
 * Shape one balance transaction (fetched with `expand: ['data.source']`).
 * Deliberately copies only accounting fields — never billing_details,
 * receipt_email, or any other customer PII from the expanded source.
 */
export function parseBalanceTransaction(bt: Stripe.BalanceTransaction): BalanceTxnRow {
  const src = (typeof bt.source === "object" ? bt.source : null) as
    | (Stripe.Charge & { object: "charge" })
    | (Stripe.Refund & { object: "refund" })
    | (Stripe.Dispute & { object: "dispute" })
    | { object: string; id: string; livemode?: boolean; currency?: string; amount?: number }
    | null;

  let chargeId: string | null = null;
  let piId: string | null = null;
  let refundId: string | null = null;
  let disputeId: string | null = null;
  let pmType: string | null = null;
  let cardCountry: string | null = null;
  let reason: string | null = null;
  let disputeStatus: string | null = null;
  let sourceAmount: number | null = null;
  let sourceCurrency: string | null = null;
  let livemode: boolean | null = null;

  if (src && src.object === "charge") {
    const ch = src as Stripe.Charge;
    chargeId = ch.id;
    piId = idOf(ch.payment_intent);
    pmType = ch.payment_method_details?.type ?? null;
    cardCountry = ch.payment_method_details?.card?.country ?? null;
    sourceAmount = ch.amount;
    sourceCurrency = ch.currency;
    livemode = ch.livemode;
  } else if (src && src.object === "refund") {
    const rf = src as Stripe.Refund;
    refundId = rf.id;
    chargeId = idOf(rf.charge);
    piId = idOf(rf.payment_intent);
    reason = rf.reason ?? (rf.metadata?.reason as string | undefined) ?? null;
    sourceAmount = -rf.amount;
    sourceCurrency = rf.currency;
  } else if (src && src.object === "dispute") {
    const dp = src as Stripe.Dispute;
    disputeId = dp.id;
    chargeId = idOf(dp.charge);
    piId = idOf(dp.payment_intent);
    reason = dp.reason ?? null;
    disputeStatus = dp.status ?? null;
    livemode = dp.livemode;
    sourceCurrency = dp.currency;
  } else if (src) {
    const lm = (src as { livemode?: unknown }).livemode;
    livemode = typeof lm === "boolean" ? lm : null;
  }

  // Some payment methods (and refunds of them) settle as `payment` /
  // `payment_refund` with py_/pyr_ source ids rather than ch_/re_.
  const sourceId = src?.id ?? idOf(bt.source);
  if (!refundId && sourceId && /^(re_|pyr_)/.test(sourceId)) refundId = sourceId;
  if (!chargeId && sourceId && /^(ch_|py_)/.test(sourceId)) chargeId = sourceId;
  if (!disputeId && sourceId && /^(dp_|du_)/.test(sourceId)) disputeId = sourceId;

  return {
    id: bt.id,
    type: bt.type,
    reporting_category: bt.reporting_category,
    amount_cents: bt.amount,
    fee_cents: bt.fee,
    net_cents: bt.net,
    currency: bt.currency,
    exchange_rate: bt.exchange_rate ?? null,
    source_amount_cents: sourceAmount,
    source_currency: sourceCurrency,
    fee_details: (bt.fee_details ?? []).map((f) => ({ type: f.type, amount: f.amount, description: f.description ?? null })),
    created_at_stripe: new Date(bt.created * 1000).toISOString(),
    available_on: bt.available_on ? new Date(bt.available_on * 1000).toISOString() : null,
    status: bt.status ?? null,
    source_id: sourceId,
    source_object: src?.object ?? null,
    charge_id: chargeId,
    payment_intent_id: piId,
    refund_id: refundId,
    dispute_id: disputeId,
    payment_method_type: pmType,
    card_country: cardCountry,
    reason,
    dispute_status: disputeStatus,
    livemode,
    description: bt.description ?? null,
  };
}

/** Balance-transaction categories that belong in a sales report (payouts, transfers, top-ups excluded). */
export const REPORTABLE_CATEGORIES = new Set([
  "charge",
  "refund",
  "refund_failure",
  "dispute",
  "dispute_reversal",
  "fee",
  "other_adjustment",
  "partial_capture_reversal",
]);
