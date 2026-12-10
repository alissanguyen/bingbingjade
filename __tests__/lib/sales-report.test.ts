/**
 * Sales & Tax Report — normalization, accounting, filter, CSV and date tests.
 *
 * Each scenario builds raw records shaped exactly like the Supabase rows
 * load.ts selects, runs the pure engine, and checks the financial events
 * that come out. All money is integer cents.
 */

import { describe, it, expect } from "vitest";
import {
  buildReport,
  type RawData,
  type RawOrder,
  type RawStripeTxn,
  type RawCheckoutBreakdown,
  type RawLedgerPayment,
} from "@/lib/sales-report/build";
import { filterRows, summarize, geoBreakdown } from "@/lib/sales-report/summary";
import { itemizedCsv, summaryCsv, formatCents, sanitizeText, ITEMIZED_HEADER, taxReviewCsv } from "@/lib/sales-report/csv";
import {
  startOfDayPacificMs,
  endOfDayPacificMs,
  quarterRange,
  presetRange,
  periodLabel,
  pacificYmd,
} from "@/lib/sales-report/dates";
import { classifyLineItem, parseCheckoutSession, parseBalanceTransaction } from "@/lib/sales-report/stripe-parse";
import type { ReportRow } from "@/lib/sales-report/types";
import type Stripe from "stripe";

// ── Fixtures ────────────────────────────────────────────────────────────────

function emptyRaw(): RawData {
  return {
    orders: [], items: [], addresses: [], payments: [], claims: [], claimRefunds: [], claimEvents: [],
    returnOrderIds: [], storeCredits: [], storeCreditTxns: [], stripeTxns: [], checkoutBreakdowns: [],
    linkedPaymentIntents: [], stripeCacheAvailable: true, lastStripeSyncAt: "2026-12-01T00:00:00Z",
  };
}

let seq = 0;
function order(p: Partial<RawOrder> & { amount_total: number }): RawOrder {
  seq++;
  return {
    id: p.id ?? `ord-${seq}`,
    order_number: p.order_number ?? `BBJ-${1000 + seq}`,
    created_at: p.created_at ?? "2026-06-25T18:00:00Z",
    status: "paid",
    order_status: "delivered",
    cancellation_reason: null,
    source: "stripe",
    currency: "usd",
    discount_amount_cents: 0,
    subtotal_before_discount_cents: null,
    fee_breakdown: null,
    store_credit_used_cents: 0,
    sourcing_credit_applied: 0,
    reservation_deposit_credit_cents: 0,
    stripe_session_id: null,
    stripe_payment_intent_id: null,
    capture_status: null,
    captured_at: null,
    shipping_address_id: null,
    shipping_address_json: { country: "US", state_or_region: "WA", city: "Seattle", postal_code: "98101" },
    ...p,
  };
}

function charge(p: Partial<RawStripeTxn> & { id: string; payment_intent_id: string; amount_cents: number; fee_cents: number; created_at_stripe: string }): RawStripeTxn {
  return {
    type: "charge", reporting_category: "charge", net_cents: p.amount_cents - p.fee_cents, currency: "usd",
    source_currency: "usd", source_amount_cents: p.amount_cents, source_id: `ch_${p.id}`, charge_id: `ch_${p.id}`,
    refund_id: null, dispute_id: null, payment_method_type: "card", card_country: "US", reason: null,
    dispute_status: null, livemode: true, description: null,
    ...p,
  };
}

function refund(p: { id: string; payment_intent_id: string; amount_cents: number; created_at_stripe: string; fee_cents?: number; refund_id?: string }): RawStripeTxn {
  const fee = p.fee_cents ?? 0;
  return {
    id: p.id, type: "refund", reporting_category: "refund", amount_cents: p.amount_cents, fee_cents: fee,
    net_cents: p.amount_cents - fee, currency: "usd", source_currency: "usd", source_amount_cents: p.amount_cents,
    created_at_stripe: p.created_at_stripe, source_id: p.refund_id ?? `re_${p.id}`, charge_id: null,
    payment_intent_id: p.payment_intent_id, refund_id: p.refund_id ?? `re_${p.id}`, dispute_id: null,
    payment_method_type: null, card_country: null, reason: "requested_by_customer", dispute_status: null,
    livemode: null, description: null,
  };
}

function breakdown(p: Partial<RawCheckoutBreakdown> & { session_id: string; payment_intent_id: string }): RawCheckoutBreakdown {
  return {
    livemode: true, product_cents: 0, shipping_cents: 0, insurance_cents: 0, customer_fee_cents: 0, tax_cents: 0,
    promo_discount_cents: 0, store_credit_cents: 0, sourcing_credit_cents: 0, reservation_deposit_cents: 0,
    amount_total_cents: null, ship_country: "US", ship_state: "WA", ship_city: "Seattle", ship_postal: "98101",
    tax_detail_status: null, tax_taxable_amount_cents: null, tax_jurisdictions: null,
    ...p,
  };
}

function ledger(p: Partial<RawLedgerPayment> & { order_id: string | null; amount_paid_usd: number; payment_provider: string }): RawLedgerPayment {
  seq++;
  return {
    id: `pay-${seq}`, bbj_order_code: null, payment_type: "manual", provider_transaction_id: null,
    payment_fee_usd: 0, currency: "USD", payment_date: "2026-05-10T18:00:00Z", payment_status: "paid", notes: null,
    ...p,
  };
}

const rowsFor = (rows: ReportRow[], orderNumber: string) => rows.filter((r) => r.orderNumber === orderNumber);
const only = (rows: ReportRow[], type: ReportRow["type"]) => {
  const found = rows.filter((r) => r.type === type);
  expect(found).toHaveLength(1);
  return found[0];
};

/** The spec's worked example: $1,000 sale + $105.50 WA tax on 06/25, fully refunded 07/05. */
function specExample() {
  const raw = emptyRaw();
  const o = order({
    order_number: "BBJ-1001", amount_total: 110_550, stripe_session_id: "cs_live_1", stripe_payment_intent_id: "pi_1",
    created_at: "2026-06-25T17:00:00Z", status: "refunded", order_status: "order_refunded",
  });
  raw.orders.push(o);
  raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_1", payment_intent_id: "pi_1", product_cents: 100_000, tax_cents: 10_550 }));
  raw.stripeTxns.push(charge({ id: "t1", payment_intent_id: "pi_1", amount_cents: 110_550, fee_cents: 3_236, created_at_stripe: "2026-06-25T17:00:05Z" }));
  raw.stripeTxns.push(refund({ id: "t2", payment_intent_id: "pi_1", amount_cents: -110_550, created_at_stripe: "2026-07-05T20:00:00Z" }));
  return raw;
}

// ── Core accounting ─────────────────────────────────────────────────────────

describe("cross-quarter refunds (spec example)", () => {
  const { rows } = buildReport(specExample());
  const sale = only(rows, "sale");
  const ref = only(rows, "refund");

  it("records the sale positive on its own date with revenue and tax separated", () => {
    expect(pacificYmd(sale.transactionDate!)).toBe("2026-06-25");
    expect(sale.revenueExTax).toBe(100_000);
    expect(sale.salesTax).toBe(10_550);
    expect(sale.totalInclTax).toBe(110_550);
    expect(sale.paymentIn).toBe(110_550);
  });

  it("records the refund negative on the refund date without overwriting the sale", () => {
    expect(pacificYmd(ref.transactionDate!)).toBe("2026-07-05");
    expect(ref.revenueExTax).toBe(-100_000);
    expect(ref.salesTax).toBe(-10_550);
    expect(ref.refundedTax).toBe(-10_550);
    expect(ref.totalInclTax).toBe(-110_550);
    expect(ref.paymentOut).toBe(-110_550);
  });

  it("puts the sale in Q2 and the refund in Q3", () => {
    const q2 = filterRows(rows, quarterRange(2026, 2));
    const q3 = filterRows(rows, quarterRange(2026, 3));
    expect(q2.map((r) => r.type)).toEqual(["sale"]);
    expect(q3.map((r) => r.type)).toEqual(["refund"]);
    expect(summarize(q3).metrics.find((m) => m.key === "sales_tax_refunded")?.value).toBe(-10_550);
  });

  it("keeps the processing fee as an expense after the refund (Stripe retains it)", () => {
    expect(sale.netProcessingFee).toBe(3_236);
    expect(ref.netProcessingFee).toBe(0);
    const s = summarize(rows);
    expect(s.metrics.find((m) => m.key === "processing_fees")?.value).toBe(3_236);
    expect(s.metrics.find((m) => m.key === "net_funds")?.value).toBe(-3_236);
  });

  it("labels the payment status as a full refund to the original method", () => {
    expect(sale.paymentStatus).toBe("Full Refund — Original Payment Method");
    expect(sale.orderStatus).toBe("Refunded");
  });

  it("net cash matches Stripe's own net on every row", () => {
    for (const r of rows) expect(r.flags.some((f) => f.includes("does not match Stripe net"))).toBe(false);
  });
});

describe("partial refunds", () => {
  it("untaxed sale: partial refund reduces revenue, tax refunded is known to be $0", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-2001", amount_total: 50_000, stripe_session_id: "cs_live_2", stripe_payment_intent_id: "pi_2", shipping_address_json: { country: "US", state_or_region: "CA" } }));
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_2", payment_intent_id: "pi_2", product_cents: 48_000, shipping_cents: 2_000, ship_state: "CA" }));
    raw.stripeTxns.push(charge({ id: "c2", payment_intent_id: "pi_2", amount_cents: 50_000, fee_cents: 1_480, created_at_stripe: "2026-05-01T18:00:00Z" }));
    raw.stripeTxns.push(refund({ id: "r2", payment_intent_id: "pi_2", amount_cents: -10_000, created_at_stripe: "2026-05-20T18:00:00Z" }));
    const { rows } = buildReport(raw);
    const ref = only(rows, "refund");
    expect(ref.salesTax).toBe(0);
    expect(ref.otherRevenue).toBe(-10_000);
    expect(ref.revenueExTax).toBe(-10_000);
    expect(ref.refundedProduct).toBeNull(); // split not recorded — not guessed
    expect(ref.paymentStatus).toBe("Partial Refund — Original Payment Method");
    expect(summarize(rows).metrics.find((m) => m.key === "net_revenue_ex_tax")?.value).toBe(40_000);
  });

  it("taxed sale: refunded tax is unknown, left blank and flagged — never estimated", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-2002", amount_total: 110_550, stripe_session_id: "cs_live_3", stripe_payment_intent_id: "pi_3" }));
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_3", payment_intent_id: "pi_3", product_cents: 100_000, tax_cents: 10_550 }));
    raw.stripeTxns.push(charge({ id: "c3", payment_intent_id: "pi_3", amount_cents: 110_550, fee_cents: 3_236, created_at_stripe: "2026-05-01T18:00:00Z" }));
    raw.stripeTxns.push(refund({ id: "r3", payment_intent_id: "pi_3", amount_cents: -20_000, created_at_stripe: "2026-05-02T18:00:00Z" }));
    const { rows } = buildReport(raw);
    const ref = only(rows, "refund");
    expect(ref.salesTax).toBeNull();
    expect(ref.revenueExTax).toBeNull();
    expect(ref.totalRefund).toBe(-20_000);
    expect(ref.flags.join()).toMatch(/refunded sales tax not recorded/);
    const taxRefunded = summarize(rows).metrics.find((m) => m.key === "sales_tax_refunded")!;
    expect(taxRefunded.value).toBe(0);
    expect(taxRefunded.unknown).toBe(1);
  });

  it("multiple partial refunds that add up to the whole order are split exactly, to the cent", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-2003", amount_total: 33_333, stripe_session_id: "cs_live_4", stripe_payment_intent_id: "pi_4", fee_breakdown: null }));
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_4", payment_intent_id: "pi_4", product_cents: 29_000, shipping_cents: 1_500, customer_fee_cents: 1_000, tax_cents: 1_833 }));
    raw.stripeTxns.push(charge({ id: "c4", payment_intent_id: "pi_4", amount_cents: 33_333, fee_cents: 997, created_at_stripe: "2026-03-01T18:00:00Z" }));
    raw.stripeTxns.push(refund({ id: "r4a", payment_intent_id: "pi_4", amount_cents: -11_111, created_at_stripe: "2026-03-05T18:00:00Z" }));
    raw.stripeTxns.push(refund({ id: "r4b", payment_intent_id: "pi_4", amount_cents: -11_111, created_at_stripe: "2026-04-05T18:00:00Z" }));
    raw.stripeTxns.push(refund({ id: "r4c", payment_intent_id: "pi_4", amount_cents: -11_111, created_at_stripe: "2026-05-05T18:00:00Z" }));
    const { rows } = buildReport(raw);
    const refunds = rows.filter((r) => r.type === "refund");
    expect(refunds).toHaveLength(3);
    for (const r of refunds) {
      expect((r.productRevenue ?? 0) + (r.shipping ?? 0) + (r.insurance ?? 0) + (r.customerFeeRefunded ?? 0) + (r.salesTax ?? 0)).toBe(r.totalInclTax);
    }
    expect(refunds.reduce((s, r) => s + (r.salesTax ?? 0), 0)).toBe(-1_833);
    expect(refunds.reduce((s, r) => s + (r.customerFeeRefunded ?? 0), 0)).toBe(-1_000);
    expect(refunds.reduce((s, r) => s + (r.revenueExTax ?? 0), 0)).toBe(-31_500);
    expect(summarize(rows).metrics.find((m) => m.key === "net_revenue_ex_tax")?.value).toBe(0);
  });
});

describe("de-duplication", () => {
  it("a Stripe payment in both the ledger and Stripe's balance transactions is one row", () => {
    const raw = specExample();
    raw.payments.push(ledger({ order_id: raw.orders[0].id, payment_provider: "stripe", payment_type: "checkout", provider_transaction_id: "pi_1", amount_paid_usd: 1105.5, payment_status: "refunded" }));
    const { rows } = buildReport(raw);
    expect(rows.filter((r) => r.paymentIn > 0)).toHaveLength(1);
    expect(rows.reduce((s, r) => s + r.paymentIn, 0)).toBe(110_550);
  });

  it("a partial refund in both the ledger (webhook row) and Stripe is one row", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-3001", amount_total: 20_000, stripe_payment_intent_id: "pi_9", shipping_address_json: { country: "US", state_or_region: "OR" } }));
    raw.stripeTxns.push(charge({ id: "c9", payment_intent_id: "pi_9", amount_cents: 20_000, fee_cents: 610, created_at_stripe: "2026-02-01T18:00:00Z" }));
    raw.stripeTxns.push(refund({ id: "r9", payment_intent_id: "pi_9", amount_cents: -5_000, created_at_stripe: "2026-02-03T18:00:00Z", refund_id: "re_dup" }));
    raw.payments.push(ledger({ order_id: raw.orders[0].id, payment_provider: "stripe", payment_type: "refund", provider_transaction_id: "re_dup", amount_paid_usd: -50 }));
    const { rows } = buildReport(raw);
    expect(rows.filter((r) => r.type === "refund")).toHaveLength(1);
  });

  it("a multi-item order is one sale row (products listed together), not one row per item", () => {
    const raw = specExample();
    const id = raw.orders[0].id;
    raw.items.push(
      { order_id: id, product_name: "Jadeite Bangle", option_label: null, price_usd: 600, quantity: 1, line_total: 600, sku: "12345678" },
      { order_id: id, product_name: "Jade Pendant", option_label: "18in", price_usd: 400, quantity: 1, line_total: 400, sku: "87654321" },
    );
    const sale = only(buildReport(raw).rows, "sale");
    expect(sale.products).toBe("Jadeite Bangle; Jade Pendant — 18in");
    expect(sale.skus).toBe("12345678; 87654321");
    expect(sale.quantity).toBe(2);
    expect(sale.revenueExTax).toBe(100_000);
  });
});

describe("orders with no Stripe payment ID recorded", () => {
  const backfill = (o: RawOrder) => ledger({
    order_id: o.id, amount_paid_usd: (o.amount_total ?? 0) / 100, payment_provider: "stripe",
    payment_type: "order_backfill", payment_date: o.created_at,
  });

  it("links the unlinked Stripe charge by exact amount + date and drops the backfilled ledger row", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-2001", amount_total: 61_583, created_at: "2026-03-31T00:00:00Z" });
    raw.orders.push(o);
    raw.payments.push(backfill(o));
    raw.stripeTxns.push(charge({ id: "m1", payment_intent_id: "pi_m1", amount_cents: 61_583, fee_cents: 1_816, created_at_stripe: "2026-03-31T00:47:00Z" }));
    const { rows, warnings } = buildReport(raw);
    expect(rows.filter((r) => r.type === "unlinked_payment")).toHaveLength(0);
    const sale = only(rowsFor(rows, "BBJ-2001"), "sale");
    expect(sale.paymentIn).toBe(61_583);
    expect(sale.stripeFee).toBe(1_816);
    expect(sale.flags.join(" ")).toMatch(/Linked to BBJ-2001 by exact amount/);
    expect(rows.reduce((s, r) => s + r.paymentIn, 0)).toBe(61_583); // counted once
    expect(warnings.find((w) => w.code === "stripe_unsynced")).toBeUndefined();
  });

  it("links a deposit + balance pair that sums exactly to the order total", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-2002", amount_total: 59_132, created_at: "2026-05-15T00:00:00Z" });
    raw.orders.push(o);
    raw.payments.push(backfill(o));
    raw.stripeTxns.push(charge({ id: "d1", payment_intent_id: "pi_d1", amount_cents: 10_000, fee_cents: 470, created_at_stripe: "2026-05-03T21:12:00Z" }));
    raw.stripeTxns.push(charge({ id: "d2", payment_intent_id: "pi_d2", amount_cents: 49_132, fee_cents: 2_192, created_at_stripe: "2026-05-15T12:49:00Z" }));
    const mine = rowsFor(buildReport(raw).rows, "BBJ-2002");
    expect(only(mine, "deposit").paymentIn).toBe(10_000);
    expect(only(mine, "sale").paymentIn).toBe(49_132);
    expect(mine.reduce((s, r) => s + r.paymentIn, 0)).toBe(59_132);
  });

  it("does not guess when two charges could match", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-2003", amount_total: 40_000, created_at: "2026-08-15T00:00:00Z" });
    raw.orders.push(o);
    raw.payments.push(backfill(o));
    raw.stripeTxns.push(charge({ id: "a1", payment_intent_id: "pi_a1", amount_cents: 40_000, fee_cents: 1_790, created_at_stripe: "2026-08-15T11:00:00Z" }));
    raw.stripeTxns.push(charge({ id: "a2", payment_intent_id: "pi_a2", amount_cents: 40_000, fee_cents: 1_790, created_at_stripe: "2026-08-16T11:00:00Z" }));
    const { rows } = buildReport(raw);
    expect(rows.filter((r) => r.type === "unlinked_payment")).toHaveLength(2);
    expect(only(rowsFor(rows, "BBJ-2003"), "sale").flags.join(" ")).toMatch(/not found in synced Stripe/);
  });

  it("treats a manual Stripe ledger row duplicating an already-synced charge as the same money", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-2004", amount_total: 79_819, stripe_payment_intent_id: "pi_af", status: "refunded", order_status: "order_cancelled" });
    raw.orders.push(o);
    raw.stripeTxns.push(charge({ id: "af", payment_intent_id: "pi_af", amount_cents: 79_819, fee_cents: 4_800, created_at_stripe: "2026-06-18T02:08:49Z" }));
    raw.stripeTxns.push(refund({ id: "afr", payment_intent_id: "pi_af", amount_cents: -79_819, created_at_stripe: "2026-06-18T03:16:57Z" }));
    raw.payments.push(ledger({ order_id: o.id, amount_paid_usd: 798.19, payment_provider: "stripe", payment_type: "balance_payment", payment_date: "2026-06-18T22:52:00Z" }));
    const { rows, warnings } = buildReport(raw);
    const mine = rowsFor(rows, "BBJ-2004");
    expect(mine.map((r) => r.type).sort()).toEqual(["refund", "sale"]);
    expect(mine.every((r) => r.transactionDate)).toBe(true);
    expect(warnings.find((w) => w.code === "undated_refunds")).toBeUndefined();
  });
});

describe("refunded orders that kept part of the payment", () => {
  it("shows the dated refund as a partial refund instead of inventing an undated remainder", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-2010", amount_total: 9_197, stripe_payment_intent_id: "pi_k", status: "refunded", order_status: "order_refunded" });
    raw.orders.push(o);
    raw.stripeTxns.push(charge({ id: "k", payment_intent_id: "pi_k", amount_cents: 9_197, fee_cents: 297, created_at_stripe: "2026-10-27T20:56:18Z" }));
    raw.stripeTxns.push(refund({ id: "kr", payment_intent_id: "pi_k", amount_cents: -8_900, created_at_stripe: "2026-10-31T07:58:40Z" }));
    const { rows, warnings } = buildReport(raw);
    const mine = rowsFor(rows, "BBJ-2010");
    const ref = only(mine, "refund");
    expect(ref.paymentOut).toBe(-8_900);
    expect(ref.transactionDate).toBeTruthy();
    expect(ref.paymentStatus).toMatch(/^Partial Refund/);
    expect(ref.flags.join(" ")).toMatch(/2\.97 of the payment was not refunded/);
    expect(warnings.find((w) => w.code === "undated_refunds")).toBeUndefined();
    expect(warnings.find((w) => w.code === "refund_partly_kept")?.orderNumbers).toEqual(["BBJ-2010"]);
  });
});

describe("Stripe balance transfers", () => {
  it("are not reported as fees or money movement", () => {
    const raw = emptyRaw();
    const base = { reporting_category: "other_adjustment", fee_cents: 0, created_at_stripe: "2026-09-10T02:06:00Z", payment_intent_id: "" };
    raw.stripeTxns.push(charge({ ...base, id: "bi", type: "balance_transfer_inbound", amount_cents: 341_378 }));
    raw.stripeTxns.push(charge({ ...base, id: "bo", type: "balance_transfer_outbound", amount_cents: -341_378 }));
    expect(buildReport(raw).rows).toHaveLength(0);
  });
});

describe("inclusion / exclusion rules", () => {
  it("excludes unpaid orders, uncaptured authorizations, failed payments and test orders", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-UNPAID", amount_total: 10_000, status: "unpaid", source: "zelle" }));
    raw.orders.push(order({ order_number: "BBJ-AUTH", amount_total: 10_000, status: "unpaid", capture_status: "authorized", stripe_payment_intent_id: "pi_auth" }));
    raw.orders.push(order({ order_number: "BBJ-VOID", amount_total: 10_000, status: "paid", capture_status: "authorization_canceled", order_status: "order_cancelled" }));
    raw.orders.push(order({ order_number: "BBJ-TEST", amount_total: 10_000, stripe_session_id: "cs_test_abc", stripe_payment_intent_id: "pi_test" }));
    const failed = order({ order_number: "BBJ-FAIL", amount_total: 10_000, status: "unpaid", source: "paypal" });
    raw.orders.push(failed);
    raw.payments.push(ledger({ order_id: failed.id, payment_provider: "paypal", amount_paid_usd: 100, payment_status: "failed" }));
    raw.payments.push(ledger({ order_id: raw.orders[3].id, payment_provider: "stripe", provider_transaction_id: "pi_test", amount_paid_usd: 100 }));
    const { rows, warnings } = buildReport(raw);
    expect(rows).toHaveLength(0);
    expect(warnings.some((w) => w.code === "test_orders_excluded")).toBe(true);
  });

  it("excludes Stripe test-mode balance transactions", () => {
    const raw = specExample();
    raw.stripeTxns.push(charge({ id: "tt", payment_intent_id: "pi_x", amount_cents: 999, fee_cents: 59, created_at_stripe: "2026-06-01T00:00:00Z", livemode: false }));
    expect(buildReport(raw).rows.some((r) => r.transactionId === "ch_tt")).toBe(false);
  });

  it("drops an auto-backfilled ledger row for an order that is still unpaid", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-BF", amount_total: 10_000, status: "unpaid", source: "zelle" });
    raw.orders.push(o);
    raw.payments.push(ledger({ order_id: o.id, payment_provider: "zelle", payment_type: "order_backfill", amount_paid_usd: 100 }));
    expect(buildReport(raw).rows).toHaveLength(0);
  });
});

describe("Zelle and multiple payment methods", () => {
  function mixed() {
    const raw = specExample(); // Stripe card order
    const z = order({ order_number: "BBJ-4001", amount_total: 80_000, source: "zelle", shipping_address_json: { country: "CA", state_or_region: "BC", city: "Vancouver" }, fee_breakdown: { shipping: 50 } });
    raw.orders.push(z);
    raw.payments.push(ledger({ order_id: z.id, payment_provider: "zelle", amount_paid_usd: 800, payment_date: "2026-06-10T18:00:00Z" }));
    const k = order({ order_number: "BBJ-4002", amount_total: 50_000, stripe_session_id: "cs_live_k", stripe_payment_intent_id: "pi_k", shipping_address_json: { country: "US", state_or_region: "NY" } });
    raw.orders.push(k);
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_k", payment_intent_id: "pi_k", product_cents: 46_890, customer_fee_cents: 3_110, ship_state: "NY" }));
    raw.stripeTxns.push(charge({ id: "ck", payment_intent_id: "pi_k", amount_cents: 50_000, fee_cents: 3_030, created_at_stripe: "2026-06-11T18:00:00Z", payment_method_type: "klarna" }));
    return raw;
  }

  it("Zelle payments carry no processing fee and net equals the amount", () => {
    const sale = rowsFor(buildReport(mixed()).rows, "BBJ-4001")[0];
    expect(sale.paymentMethod).toBe("Zelle");
    expect(sale.netProcessingFee).toBe(0);
    expect(sale.netCash).toBe(80_000);
    expect(sale.shipping).toBe(5_000);
    expect(sale.location).toBe("CA");
  });

  it("Version 2 (exclude Zelle) removes only Zelle rows", () => {
    const { rows } = buildReport(mixed());
    const v2 = filterRows(rows, { excludePaymentMethods: ["zelle"] });
    expect(v2.some((r) => r.paymentMethodKey === "zelle")).toBe(false);
    expect(v2.length).toBe(rows.length - 1);
  });

  it("different processors keep their own actual fees (card vs. Klarna)", () => {
    const { rows } = buildReport(mixed());
    const klarna = rowsFor(rows, "BBJ-4002")[0];
    expect(klarna.paymentMethod).toBe("Stripe – Klarna");
    expect(klarna.stripeFee).toBe(3_030);
    expect(klarna.feeRecoveryDiff).toBe(80); // 31.10 charged − 30.30 actual
  });
});

describe("customer transaction fee vs. actual processing fee", () => {
  function feeCase(customerFee: number, actualFee: number) {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-F", amount_total: 10_000 + customerFee, stripe_session_id: "cs_live_f", stripe_payment_intent_id: "pi_f", shipping_address_json: { country: "US", state_or_region: "TX" } }));
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_f", payment_intent_id: "pi_f", product_cents: 10_000, customer_fee_cents: customerFee, ship_state: "TX" }));
    raw.stripeTxns.push(charge({ id: "cf", payment_intent_id: "pi_f", amount_cents: 10_000 + customerFee, fee_cents: actualFee, created_at_stripe: "2026-08-01T18:00:00Z" }));
    return buildReport(raw).rows[0];
  }

  it("fee exactly covers processing", () => expect(feeCase(330, 330).feeRecoveryDiff).toBe(0));
  it("fee exceeds processing", () => expect(feeCase(400, 330).feeRecoveryDiff).toBe(70));
  it("fee insufficient", () => expect(feeCase(300, 450).feeRecoveryDiff).toBe(-150));
  it("no fee charged", () => {
    const r = feeCase(0, 320);
    expect(r.customerFeeCharged).toBe(0);
    expect(r.feeRecoveryDiff).toBe(-320);
  });

  it("customer fee is separate revenue and is not double-counted in the order total", () => {
    const r = feeCase(330, 330);
    expect(r.netCustomerFee).toBe(330);
    expect(r.revenueExTax).toBe(10_330);
    expect(r.otherRevenue).toBe(0);
  });

  it("recovery % handles a zero denominator safely", () => {
    const raw = emptyRaw();
    const z = order({ order_number: "BBJ-Z", amount_total: 1000, source: "zelle", fee_breakdown: {} });
    raw.orders.push(z);
    raw.payments.push(ledger({ order_id: z.id, payment_provider: "zelle", amount_paid_usd: 10 }));
    const pct = summarize(buildReport(raw).rows).metrics.find((m) => m.key === "fee_recovery_pct");
    expect(pct?.value).toBeNull();
  });

  it("a full refund returns the customer fee while Stripe keeps its processing fee", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-FR", amount_total: 10_330, stripe_session_id: "cs_live_fr", stripe_payment_intent_id: "pi_fr", shipping_address_json: { country: "US", state_or_region: "TX" } }));
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_fr", payment_intent_id: "pi_fr", product_cents: 10_000, customer_fee_cents: 330, ship_state: "TX" }));
    raw.stripeTxns.push(charge({ id: "cfr", payment_intent_id: "pi_fr", amount_cents: 10_330, fee_cents: 330, created_at_stripe: "2026-08-01T18:00:00Z" }));
    raw.stripeTxns.push(refund({ id: "rfr", payment_intent_id: "pi_fr", amount_cents: -10_330, created_at_stripe: "2026-08-02T18:00:00Z" }));
    const s = summarize(buildReport(raw).rows);
    const get = (k: string) => s.metrics.find((m) => m.key === k)?.value;
    expect(get("customer_fees_refunded")).toBe(-330);
    expect(get("net_customer_fee_revenue")).toBe(0);
    expect(get("processing_fees")).toBe(330);
    expect(get("fee_recovery_difference")).toBe(-330);
  });
});

describe("chargebacks and disputes", () => {
  it("records the chargeback and its reversal as separate events with dispute fees", () => {
    const raw = specExample();
    raw.stripeTxns.splice(1, 1); // no refund in this scenario
    raw.orders[0].status = "paid";
    raw.orders[0].order_status = "delivered";
    raw.stripeTxns.push({ ...refund({ id: "d1", payment_intent_id: "pi_1", amount_cents: -110_550, created_at_stripe: "2026-08-01T18:00:00Z", fee_cents: 1_500 }), reporting_category: "dispute", type: "adjustment", refund_id: null, dispute_id: "dp_1" });
    raw.stripeTxns.push({ ...refund({ id: "d2", payment_intent_id: "pi_1", amount_cents: 110_550, created_at_stripe: "2026-09-15T18:00:00Z", fee_cents: -1_500 }), reporting_category: "dispute_reversal", type: "adjustment", refund_id: null, dispute_id: "dp_1" });
    const { rows } = buildReport(raw);
    const cb = only(rows, "chargeback");
    const rev = only(rows, "dispute_reversal");
    expect(cb.disputeAmount).toBe(-110_550);
    expect(cb.disputeFee).toBe(1_500);
    expect(cb.netCash).toBe(-112_050);
    expect(rev.disputeAmount).toBe(110_550);
    expect(rev.disputeFee).toBe(-1_500);
    expect(cb.paymentIn).toBe(0);
    expect(cb.revenueExTax).toBeNull(); // chargebacks are not booked as ordinary refunds
    expect(cb.paymentStatus).toBe("Dispute Won");
    const s = summarize(rows);
    expect(s.metrics.find((m) => m.key === "chargebacks")?.value).toBe(-110_550);
    expect(s.metrics.find((m) => m.key === "dispute_fees")?.value).toBe(0);
  });
});

describe("store credit", () => {
  it("records a claims refund issued as store credit as a non-cash refund", () => {
    const raw = specExample();
    raw.stripeTxns.splice(1, 1);
    const id = raw.orders[0].id;
    raw.storeCredits.push({ id: "sc1", source_order_id: id, reason: "claim_resolution", original_amount_cents: 110_550, issued_at: "2026-07-10T18:00:00Z" });
    const { rows } = buildReport(raw);
    const r = only(rows, "store_credit_refund");
    expect(r.paymentOut).toBe(0);
    expect(r.netCash).toBe(0);
    expect(r.refundMethod).toBe("Store credit");
    expect(r.salesTax).toBe(-10_550);
    expect(r.paymentMethodKey).toBe("stripe"); // stays with the order's method for filtering
    expect(r.paymentStatus).toBe("Full Refund — Store Credit");
  });

  it("records store credit used on a sale and reconciles order total = cash + credit", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-SC", amount_total: 100_000, store_credit_used_cents: 70_000, stripe_session_id: "cs_live_sc", stripe_payment_intent_id: "pi_sc", shipping_address_json: { country: "US", state_or_region: "CA" } }));
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_sc", payment_intent_id: "pi_sc", product_cents: 100_000, store_credit_cents: 70_000, ship_state: "CA" }));
    raw.stripeTxns.push(charge({ id: "csc", payment_intent_id: "pi_sc", amount_cents: 30_000, fee_cents: 900, created_at_stripe: "2026-08-01T18:00:00Z" }));
    const sale = buildReport(raw).rows[0];
    expect(sale.storeCreditUsed).toBe(70_000);
    expect(sale.paymentIn).toBe(30_000);
    expect(sale.revenueExTax).toBe(100_000);
    expect(sale.note).toBe("");
  });
});

describe("restocking / cancellation fees", () => {
  it("shows the retained fee on the refund without adding it to revenue again", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-RS", amount_total: 100_000, source: "zelle", fee_breakdown: {}, shipping_address_json: { country: "US", state_or_region: "CA" } });
    raw.orders.push(o);
    raw.payments.push(ledger({ order_id: o.id, payment_provider: "zelle", amount_paid_usd: 1000, payment_date: "2026-04-01T18:00:00Z" }));
    raw.claims.push({ id: "cl1", claim_number: "CLM-1001", order_id: o.id, claim_type: "doesnt_fit" });
    raw.claimRefunds.push({ id: "cr1", claim_id: "cl1", order_id: o.id, method: "zelle", stripe_refund_id: null, amount_usd: 850, status: "succeeded", transaction_fee_retained_usd: null, reference_number: "Z123", initiated_at: "2026-04-20T18:00:00Z" });
    raw.claimEvents.push({ id: "ce1", claim_id: "cl1", order_id: o.id, event_type: "restocking_fee", amount_usd: 150, waived: false, created_at: "2026-04-20T18:00:00Z" });
    const { rows } = buildReport(raw);
    const ref = only(rows, "refund");
    expect(ref.retainedFee).toBe(15_000);
    expect(ref.paymentOut).toBe(-85_000);
    expect(ref.refundReason).toMatch(/CLM-1001/);
    const s = summarize(rows);
    expect(s.metrics.find((m) => m.key === "net_revenue_ex_tax")?.value).toBe(15_000);
    expect(s.metrics.find((m) => m.key === "retained_fees")?.value).toBe(15_000);
  });
});

describe("missing data is flagged, never fabricated", () => {
  it("a manual order marked refunded with no refund record becomes an undated refund + warning", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-MR", amount_total: 30_000, source: "zelle", status: "refunded", order_status: "order_refunded", fee_breakdown: {} });
    raw.orders.push(o);
    raw.payments.push(ledger({ order_id: o.id, payment_provider: "zelle", amount_paid_usd: 300, payment_status: "refunded" }));
    const { rows, warnings } = buildReport(raw);
    const ref = only(rows, "refund");
    expect(ref.transactionDate).toBeNull();
    expect(ref.totalRefund).toBe(-30_000);
    expect(warnings.find((w) => w.code === "undated_refunds")?.orderNumbers).toContain("BBJ-MR");
    // Undated rows can't be placed in a quarter.
    expect(filterRows(rows, quarterRange(2026, 2)).some((r) => r.type === "refund")).toBe(false);
  });

  it("warns when a cancelled order collected money but has no refund", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-CX", amount_total: 30_000, source: "zelle", order_status: "order_cancelled", cancellation_reason: "customer_cancelled", fee_breakdown: {} });
    raw.orders.push(o);
    raw.payments.push(ledger({ order_id: o.id, payment_provider: "zelle", amount_paid_usd: 300 }));
    const { rows, warnings } = buildReport(raw);
    expect(rows[0].orderStatus).toBe("Cancelled — Customer Request");
    expect(warnings.some((w) => w.code === "cancelled_no_refund")).toBe(true);
  });

  it("an unsynced WA Stripe order with no tax in fee_breakdown reports tax as unknown, not $0", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-WA", amount_total: 10_000, stripe_session_id: "cs_live_wa", stripe_payment_intent_id: "pi_wa", fee_breakdown: { shipping: 0, paypal: 3.3 } });
    raw.orders.push(o);
    raw.payments.push(ledger({ order_id: o.id, payment_provider: "stripe", payment_type: "checkout", provider_transaction_id: "pi_wa", amount_paid_usd: 100, payment_fee_usd: 3.2 }));
    const sale = buildReport(raw).rows[0];
    expect(sale.salesTax).toBeNull();
    expect(sale.taxable).toBe("Unknown");
    expect(sale.flags.join()).toMatch(/run Stripe sync/);
  });

  it("a paid order with no payment record is inferred and flagged", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-OLD", amount_total: 5_000, source: "cash", fee_breakdown: {} }));
    const { rows, warnings } = buildReport(raw);
    expect(rows[0].paymentIn).toBe(5_000);
    expect(rows[0].flags.join()).toMatch(/inferred/);
    expect(warnings.some((w) => w.code === "inferred_payments")).toBe(true);
  });

  it("warns when the Stripe cache tables are not installed yet", () => {
    const raw = emptyRaw();
    raw.stripeCacheAvailable = false;
    expect(buildReport(raw).warnings[0].code).toBe("stripe_cache_missing");
  });
});

describe("sales tax", () => {
  it("flags WA sales where the customer transaction fee was left out of the taxable base", () => {
    const raw = emptyRaw();
    raw.orders.push(order({ order_number: "BBJ-TX", amount_total: 107_150 + 3_330, stripe_session_id: "cs_live_tx", stripe_payment_intent_id: "pi_tx" }));
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_live_tx", payment_intent_id: "pi_tx", product_cents: 100_000, shipping_cents: 0, tax_cents: 7_150 + 3_330 - 3_330, customer_fee_cents: 3_330 }));
    raw.stripeTxns.push(charge({ id: "ctx", payment_intent_id: "pi_tx", amount_cents: 110_480, fee_cents: 3_234, created_at_stripe: "2026-08-01T18:00:00Z" }));
    const { rows } = buildReport(raw);
    expect(rows[0].taxable).toBe("Yes");
    expect(rows[0].flags.some((f) => f.startsWith("Tax review:") && f.includes("transaction fee"))).toBe(true);
    expect(taxReviewCsv(rows)).toContain("BBJ-TX");
  });

  it("geographic breakdown separates WA taxable / nontaxable, other states and international", () => {
    const raw = specExample();
    raw.stripeTxns.splice(1, 1);
    const ca = order({ order_number: "BBJ-CA", amount_total: 20_000, source: "zelle", fee_breakdown: {}, shipping_address_json: { country: "US", state_or_region: "CA" } });
    const jp = order({ order_number: "BBJ-JP", amount_total: 30_000, source: "zelle", fee_breakdown: {}, shipping_address_json: { country: "JP", state_or_region: "Tokyo" } });
    const waNoTax = order({ order_number: "BBJ-WA0", amount_total: 9_000, source: "zelle", fee_breakdown: {} });
    raw.orders.push(ca, jp, waNoTax);
    for (const o of [ca, jp, waNoTax]) raw.payments.push(ledger({ order_id: o.id, payment_provider: "zelle", amount_paid_usd: (o.amount_total ?? 0) / 100 }));
    const geo = geoBreakdown(buildReport(raw).rows);
    expect(geo.washington.taxableSales).toBe(100_000);
    expect(geo.washington.nontaxableSales).toBe(9_000);
    expect(geo.washington.taxCollected).toBe(10_550);
    expect(geo.otherUs.revenueExTax).toBe(20_000);
    expect(geo.international.revenueExTax).toBe(30_000);
    expect(geo.byCountry.map((c) => c.key).sort()).toEqual(["JP", "US"]);
    expect(geo.byState.map((s) => s.key).sort()).toEqual(["CA", "WA"]);
  });
});

// ── Dates ───────────────────────────────────────────────────────────────────

describe("America/Los_Angeles date boundaries", () => {
  it("a sale at 11:30pm PT on June 30 belongs to Q2, not Q3", () => {
    const iso = "2026-07-01T06:30:00Z"; // 23:30 PDT June 30
    const q2 = quarterRange(2026, 2);
    expect(new Date(iso).getTime()).toBeLessThanOrEqual(endOfDayPacificMs(q2.to!));
    expect(pacificYmd(iso)).toBe("2026-06-30");
  });

  it("handles both DST offsets", () => {
    expect(new Date(startOfDayPacificMs("2026-01-15")).toISOString()).toBe("2026-01-15T08:00:00.000Z");
    expect(new Date(startOfDayPacificMs("2026-07-15")).toISOString()).toBe("2026-07-15T07:00:00.000Z");
    expect(new Date(startOfDayPacificMs("2026-03-08")).toISOString()).toBe("2026-03-08T08:00:00.000Z"); // DST starts 2am
    expect(new Date(startOfDayPacificMs("2026-11-01")).toISOString()).toBe("2026-11-01T07:00:00.000Z"); // DST ends 2am
  });

  it("builds presets from the Pacific date, not the UTC date", () => {
    const now = new Date("2026-10-01T03:00:00Z"); // still Sept 30 in Pacific
    expect(presetRange("this_quarter", now)).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(presetRange("last_quarter", now)).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(presetRange("last_month", new Date("2026-01-15T20:00:00Z"))).toEqual({ from: "2025-12-01", to: "2025-12-31" });
    expect(presetRange("previous_year", now)).toEqual({ from: "2025-01-01", to: "2025-12-31" });
  });

  it("produces descriptive period labels for filenames", () => {
    expect(periodLabel(quarterRange(2026, 3))).toBe("2026-Q3");
    expect(periodLabel({ from: "2026-07-01", to: "2026-07-31" })).toBe("2026-07");
    expect(periodLabel({ from: "2026-01-01", to: "2026-12-31" })).toBe("2026");
    expect(periodLabel({ from: "2026-01-15", to: "2026-03-31" })).toBe("2026-01-15_to_2026-03-31");
    expect(periodLabel({ from: null, to: null })).toBe("all-time");
  });
});

// ── CSV ─────────────────────────────────────────────────────────────────────

describe("CSV export", () => {
  it("formats cents exactly with no floating-point drift", () => {
    expect(formatCents(110_550)).toBe("1105.50");
    expect(formatCents(-10_550)).toBe("-105.50");
    expect(formatCents(5)).toBe("0.05");
    expect(formatCents(-5)).toBe("-0.05");
    expect(formatCents(0)).toBe("0.00");
    expect(formatCents(null)).toBe("");
  });

  it("neutralises spreadsheet formula injection in text cells", () => {
    expect(sanitizeText("=HYPERLINK(\"x\")")).toBe("'=HYPERLINK(\"x\")");
    expect(sanitizeText("+1")).toBe("'+1");
    expect(sanitizeText("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(sanitizeText("Jade Bangle")).toBe("Jade Bangle");
  });

  it("writes a BOM, CRLF lines, negative numbers as numbers, and blank cells for missing data", () => {
    const raw = specExample();
    raw.items.push({ order_id: raw.orders[0].id, product_name: "=cmd|' /C calc'!A0", option_label: null, price_usd: 1000, quantity: 1, line_total: 1000, sku: "1" });
    const csv = itemizedCsv(buildReport(raw).rows);
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv).toContain("\r\n");
    const lines = csv.slice(1).trim().split("\r\n");
    expect(lines).toHaveLength(3); // header + sale + refund
    expect(lines[0].split(",")).toHaveLength(ITEMIZED_HEADER.length);
    expect(csv).toContain("'=cmd");
    expect(lines[2]).toContain(",-1105.50,");
    expect(lines[2]).toContain(",-105.50,");
  });

  it("summary CSV totals equal a column sum of the itemized rows", () => {
    const { rows } = buildReport(specExample());
    const csv = summaryCsv(summarize(rows), { period: "2026", version: "All transactions", generatedAt: "x", warnings: [] });
    expect(csv).toContain("Total sales tax collected,105.50");
    expect(csv).toContain("Net sales tax collected,0.00");
  });
});

// ── Stripe parsing ──────────────────────────────────────────────────────────

describe("Stripe parsing", () => {
  it("recognises the real WA tax line name the webhook parser misses", () => {
    expect(classifyLineItem("Washington State Sales Tax")).toBe("tax");
    expect(classifyLineItem("Sales Tax")).toBe("tax");
    expect(classifyLineItem("Shipping Insurance (5%)")).toBe("insurance");
    expect(classifyLineItem("Shipping (International)")).toBe("shipping");
    expect(classifyLineItem("Transaction Fee")).toBe("customer_fee");
    expect(classifyLineItem("Installment Fee")).toBe("customer_fee");
    expect(classifyLineItem("Icy Jadeite Bangle 56mm")).toBe("product");
  });

  it("splits the combined Stripe coupon back into promo discount vs. store credit vs. deposits", () => {
    const cs = {
      id: "cs_live_x", object: "checkout.session", livemode: true, created: 1_780_000_000, currency: "usd", status: "complete",
      payment_status: "paid", payment_intent: "pi_x", amount_subtotal: 113_000, amount_total: 63_000,
      total_details: { amount_discount: 50_000, amount_shipping: 0, amount_tax: 0 },
      metadata: { disc: JSON.stringify({ source: "campaign", amountCents: 10_000, subtotalBeforeCents: 100_000 }), store_credit_applied_cents: "30000", reservation_deposit_credit_cents: "10000", ship_country: "US", ship_state: "WA", ship_city: "Seattle", ship_postal: "98101", ship_line1: "SECRET" },
      collected_information: null,
      line_items: { object: "list", has_more: false, url: "", data: [
        { description: "Bangle", amount_subtotal: 100_000, amount_total: 55_752, quantity: 1 },
        { description: "Shipping", amount_subtotal: 3_000, amount_total: 1_673, quantity: 1 },
        { description: "Washington State Sales Tax", amount_subtotal: 7_000, amount_total: 3_903, quantity: 1 },
        { description: "Transaction Fee", amount_subtotal: 3_000, amount_total: 1_672, quantity: 1 },
      ] },
    } as unknown as Stripe.Checkout.Session;
    const row = parseCheckoutSession(cs);
    expect(row.product_cents).toBe(100_000);
    expect(row.tax_cents).toBe(7_000);
    expect(row.customer_fee_cents).toBe(3_000);
    expect(row.promo_discount_cents).toBe(10_000);
    expect(row.store_credit_cents).toBe(30_000);
    expect(row.reservation_deposit_cents).toBe(10_000);
    expect(JSON.stringify(row)).not.toContain("SECRET"); // no street address stored
  });

  it("maps balance transactions without copying customer PII", () => {
    const bt = {
      id: "txn_1", object: "balance_transaction", type: "charge", reporting_category: "charge", amount: 10_000, fee: 320, net: 9_680,
      currency: "usd", exchange_rate: null, created: 1_780_000_000, available_on: 1_780_100_000, status: "available", description: null,
      fee_details: [{ type: "stripe_fee", amount: 320, description: "Stripe processing fees", currency: "usd", application: null }],
      source: { id: "ch_1", object: "charge", amount: 10_000, currency: "usd", livemode: true, payment_intent: "pi_1",
        payment_method_details: { type: "card", card: { country: "GB" } }, billing_details: { email: "private@example.com", name: "Private" } },
    } as unknown as Stripe.BalanceTransaction;
    const row = parseBalanceTransaction(bt);
    expect(row.payment_intent_id).toBe("pi_1");
    expect(row.card_country).toBe("GB");
    expect(row.fee_cents).toBe(320);
    expect(JSON.stringify(row)).not.toContain("private@example.com");
  });
});

describe("manual-order discounts recorded in fee_breakdown", () => {
  it("sale markdown on a Zelle order reduces product revenue (BBJ-1428 shape)", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-1428", source: "zelle", amount_total: 375000, discount_amount_cents: 0, fee_breakdown: { discount: 935 } });
    raw.orders.push(o);
    raw.items.push({ order_id: o.id, product_name: "Bangle", option_label: null, price_usd: 4685, quantity: 1, line_total: 4685, sku: null });
    raw.payments.push(ledger({ order_id: o.id, amount_paid_usd: 3750, payment_provider: "zelle" }));
    const sale = only(rowsFor(buildReport(raw).rows, "BBJ-1428"), "sale");
    expect(sale.productSubtotal).toBe(468500);
    expect(sale.discount).toBe(93500);
    expect(sale.productRevenue).toBe(375000);
    expect(sale.otherRevenue).toBe(0);
  });

  it("doesn't double count when both fields hold the same discount", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-1278", source: "zelle", amount_total: 8000, discount_amount_cents: 2000, fee_breakdown: { discount: 20 } });
    raw.orders.push(o);
    raw.items.push({ order_id: o.id, product_name: "Ring", option_label: null, price_usd: 100, quantity: 1, line_total: 100, sku: null });
    raw.payments.push(ledger({ order_id: o.id, amount_paid_usd: 80, payment_provider: "zelle" }));
    expect(only(rowsFor(buildReport(raw).rows, "BBJ-1278"), "sale").productRevenue).toBe(8000);
  });

  it("Stripe checkout: a 0 discount_amount_cents falls back to the Stripe promo discount", () => {
    const raw = emptyRaw();
    const o = order({ order_number: "BBJ-2000", amount_total: 9000, discount_amount_cents: 0, stripe_session_id: "cs_1", stripe_payment_intent_id: "pi_1" });
    raw.orders.push(o);
    raw.checkoutBreakdowns.push(breakdown({ session_id: "cs_1", payment_intent_id: "pi_1", product_cents: 10000, promo_discount_cents: 1000, amount_total_cents: 9000 }));
    raw.stripeTxns.push(charge({ id: "txn_1", payment_intent_id: "pi_1", amount_cents: 9000, fee_cents: 300, created_at_stripe: "2026-06-25T18:00:00Z" }));
    expect(only(rowsFor(buildReport(raw).rows, "BBJ-2000"), "sale").productRevenue).toBe(9000);
  });
});
