/**
 * Monetary refunds vs store credit refunds vs partial refunds, across the
 * per-order model (lib/revenue), the Full Accounting aggregation
 * (lib/accounting/order-money) and the Sales & Tax report
 * (lib/sales-report/build). Amounts mirror real orders, as noted.
 */
import { describe, it, expect } from "vitest";
import {
  computeOrderRevenue,
  ledgerCash,
  ledgerRowCashCents,
  ledgerTotalsByOrder,
  storeCreditRefundCentsByOrder,
  type OrderPaymentLedgerRow,
} from "@/lib/revenue";
import { analyzeOrderMoney, salesEventTotals, storeCreditSummary, type MoneyOrder } from "@/lib/accounting/order-money";
import { buildReport, type RawData, type RawOrder } from "@/lib/sales-report/build";

const pay = (amount: number, status: OrderPaymentLedgerRow["payment_status"] = "paid", type: string | null = "checkout"): OrderPaymentLedgerRow =>
  ({ amount_paid_usd: amount, payment_status: status, payment_type: type });

// #BBJ-1320: $2,088.37 paid by card, cancelled, refunded as a $2,088.37 store
// credit (reason damaged_lost_package) on 2026-08-18, which was spent the same
// day on #BBJ-1361 ($2,299 order: $2,088.37 credit + $210.63 card).
const O1320 = { id: "o1320", amount: 208_837 };
const O1361 = { id: "o1361", amount: 229_900, credit: 208_837, cash: 21_063 };

describe("ledger rule (one rule for every reader)", () => {
  it("#BBJ-1347: a manual Zelle refund typed as a positive 'refunded' row is money out", () => {
    const rows = [pay(950, "paid", "manual"), pay(950, "refunded", "refund")];
    expect(ledgerCash(rows)).toEqual({ collectedCents: 95_000, refundedCents: 95_000, netCents: 0, hasRefund: true });
    expect(ledgerRowCashCents(rows[1], true)).toBe(-95_000);
    expect(ledgerRowCashCents(rows[0], true)).toBe(95_000);
  });

  it("a manual refund entered as a negative amount gives the same result", () => {
    expect(ledgerCash([pay(950, "paid", "manual"), pay(-950, "paid", "manual")]).netCents).toBe(0);
  });

  it("older full Stripe refund (original row only labelled 'refunded', no refund row) nets to zero", () => {
    expect(ledgerCash([pay(300, "refunded")])).toEqual({ collectedCents: 30_000, refundedCents: 30_000, netCents: 0, hasRefund: true });
    expect(ledgerRowCashCents(pay(300, "refunded"), false)).toBe(0);
  });

  it("the same full refund after a sync (labelled original + refund row) nets to zero exactly once", () => {
    const rows = [pay(300, "refunded"), pay(-300, "paid", "refund")];
    expect(ledgerCash(rows).netCents).toBe(0);
    expect(rows.reduce((s, r) => s + ledgerRowCashCents(r, true), 0)).toBe(0);
  });

  it("pending / failed rows never move money", () => {
    expect(ledgerCash([pay(100, "pending"), pay(-100, "failed", "refund")])).toEqual({ collectedCents: 0, refundedCents: 0, netCents: 0, hasRefund: false });
  });

  it("per-order totals: received before refunds, net after fees and refunds", () => {
    const t = ledgerTotalsByOrder([
      { order_id: "a", amount_paid_usd: 329.82, payment_status: "partially_refunded", payment_type: "checkout", payment_fee_usd: 9.86, net_received_usd: 319.96, payment_provider: "stripe" },
      { order_id: "a", amount_paid_usd: -297.5, payment_status: "paid", payment_type: "refund", payment_fee_usd: 0, net_received_usd: -297.5, payment_provider: "stripe" },
    ]).get("a")!;
    expect(t.collectedCents).toBe(32_982);
    expect(t.refundedCents).toBe(29_750);
    expect(t.feeCents).toBe(986);
    expect(t.netReceivedCents).toBe(2_246);
  });
});

describe("per-order breakdown: monetary vs store credit vs partial refunds", () => {
  it("#BBJ-1320: store credit refund → net sales $0, cash received stays $2,088.37, no flag", () => {
    const r = computeOrderRevenue(
      { amountTotalCents: O1320.amount, storeCreditUsedCents: 0, orderStatus: "order_cancelled" },
      [pay(2088.37)], [], { storeCreditRefundCents: 208_837 },
    );
    expect(r.storeCreditRefundCents).toBe(208_837);
    expect(r.monetaryRefundCents).toBe(0);
    expect(r.netSalesCents).toBe(0);
    expect(r.cashCollectedCents).toBe(208_837);
    expect(r.netCashCents).toBe(208_837);
    expect(r.reconciliation).toBeNull();
  });

  it("#BBJ-1320 without its store credit on record → flagged, never silently $0", () => {
    const r = computeOrderRevenue({ amountTotalCents: O1320.amount, storeCreditUsedCents: 0, orderStatus: "order_cancelled" }, [pay(2088.37)]);
    expect(r.netSalesCents).toBeNull();
    expect(r.reconciliation).toEqual({ code: "cancelled_payment_unexplained", cents: 208_837 });
  });

  it("#BBJ-1361: credit redeemed is a sale ($2,299) but only $210.63 is new cash", () => {
    const r = computeOrderRevenue({ amountTotalCents: O1361.amount, storeCreditUsedCents: O1361.credit, orderStatus: "delivered" }, [pay(210.63)]);
    expect(r.netSalesCents).toBe(229_900);
    expect(r.netCashCents).toBe(21_063);
    expect(r.netRevenueCents).toBe(21_063);
  });

  it("#BBJ-1310: partial Stripe refund, kept shipping + Stripe fee → $32.32 sales and cash", () => {
    const r = computeOrderRevenue({ amountTotalCents: 32_982, storeCreditUsedCents: 0, orderStatus: "order_cancelled" }, [pay(329.82, "partially_refunded"), pay(-297.5, "paid", "refund")]);
    expect(r.monetaryRefundCents).toBe(29_750);
    expect(r.netSalesCents).toBe(3_232);
    expect(r.netCashCents).toBe(3_232);
    expect(r.reconciliation).toBeNull();
  });

  it("#BBJ-1386: kept only the Stripe fee → $7.53", () => {
    const r = computeOrderRevenue({ amountTotalCents: 24_898, storeCreditUsedCents: 0, orderStatus: "order_cancelled" }, [pay(248.98, "partially_refunded"), pay(-241.45, "paid", "refund")]);
    expect(r.netSalesCents).toBe(753);
  });

  it("#BBJ-1347: cancelled Zelle order refunded by Zelle → $0 sales, $0 cash, no flag", () => {
    const r = computeOrderRevenue({ amountTotalCents: 95_000, storeCreditUsedCents: 0, orderStatus: "order_cancelled" }, [pay(950, "paid", "manual"), pay(950, "refunded", "refund")]);
    expect(r.netSalesCents).toBe(0);
    expect(r.netCashCents).toBe(0);
    expect(r.reconciliation).toBeNull();
  });

  it("mixed refund: $300 order, $100 back by card + $150 as store credit → $50 sales, $200 cash", () => {
    const r = computeOrderRevenue(
      { amountTotalCents: 30_000, storeCreditUsedCents: 0, orderStatus: "order_cancelled" },
      [pay(300, "partially_refunded"), pay(-100, "paid", "refund")], [], { storeCreditRefundCents: 15_000 },
    );
    expect(r.monetaryRefundCents).toBe(10_000);
    expect(r.storeCreditRefundCents).toBe(15_000);
    expect(r.netSalesCents).toBe(5_000);
    expect(r.netCashCents).toBe(20_000);
  });

  it("mixed refund on a live order (return of one item): sales drop by both, cash only by money", () => {
    const r = computeOrderRevenue(
      { amountTotalCents: 50_000, storeCreditUsedCents: 0, orderStatus: "delivered" },
      [pay(500)], [{ amount_usd: 100, status: "succeeded" }], { storeCreditRefundCents: 20_000 },
    );
    expect(r.netSalesCents).toBe(20_000);
    expect(r.netCashCents).toBe(40_000);
  });

  it("cancelled order paid only with store credit, credit restored → $0 sales, no flag", () => {
    const r = computeOrderRevenue({ amountTotalCents: 10_000, storeCreditUsedCents: 10_000, orderStatus: "order_cancelled" }, [], [], { storeCreditRefundCents: 10_000 });
    expect(r.netSalesCents).toBe(0);
    expect(r.reconciliation).toBeNull();
  });

  it("cancelled and never paid → $0, no flag", () => {
    const r = computeOrderRevenue({ amountTotalCents: 41_900, storeCreditUsedCents: 0, orderStatus: "order_cancelled" }, []);
    expect(r.netSalesCents).toBe(0);
    expect(r.reconciliation).toBeNull();
  });

  it("Stripe shows a refund the ledger doesn't have → amount from Stripe, flagged to sync, not unexplained", () => {
    const r = computeOrderRevenue(
      { amountTotalCents: 48_672, storeCreditUsedCents: 0, orderStatus: "order_refunded" },
      [pay(486.72)], [], { stripe: { chargedCents: 48_672, refundedCents: 40_000 } },
    );
    expect(r.reconciliation).toEqual({ code: "refund_sync_needed", cents: 40_000 });
    expect(r.netSalesCents).toBe(8_672);
  });

  it("#BBJ-1419: old 'refunded' label but Stripe refunded $189 of $194.96 → $5.96 kept, flagged to sync", () => {
    const r = computeOrderRevenue(
      { amountTotalCents: 19_496, storeCreditUsedCents: 0, orderStatus: "order_refunded" },
      [pay(194.96, "refunded")], [], { stripe: { chargedCents: 19_496, refundedCents: 18_900 } },
    );
    expect(r.monetaryRefundCents).toBe(18_900);
    expect(r.netSalesCents).toBe(596);
    expect(r.reconciliation).toEqual({ code: "refund_sync_needed", cents: 596 });
  });

  it("#BBJ-1258-style: no ledger rows, Stripe charged and fully refunded → explained, no flag", () => {
    const r = computeOrderRevenue(
      { amountTotalCents: 24_954, storeCreditUsedCents: 0, orderStatus: "order_cancelled" },
      [], [], { stripe: { chargedCents: 24_954, refundedCents: 24_954 } },
    );
    expect(r.netSalesCents).toBe(0);
    expect(r.reconciliation).toBeNull();
  });

  it("no ledger rows, Stripe charged, nothing refunded → needs reconciliation", () => {
    const r = computeOrderRevenue(
      { amountTotalCents: 24_954, storeCreditUsedCents: 0, orderStatus: "order_cancelled" },
      [], [], { stripe: { chargedCents: 24_954, refundedCents: 0 } },
    );
    expect(r.reconciliation).toEqual({ code: "cancelled_payment_unexplained", cents: 24_954 });
  });

  it("ledger and Stripe agree (refund synced) → no flag", () => {
    const r = computeOrderRevenue(
      { amountTotalCents: 32_982, storeCreditUsedCents: 0, orderStatus: "order_cancelled" },
      [pay(329.82, "partially_refunded"), pay(-297.5, "paid", "refund")], [], { stripe: { chargedCents: 32_982, refundedCents: 29_750 } },
    );
    expect(r.reconciliation).toBeNull();
    expect(r.netSalesCents).toBe(3_232);
  });

  it("store credit refunds are taken only from refund-like reasons and restored transactions", () => {
    const m = storeCreditRefundCentsByOrder(
      [
        { source_order_id: "a", reason: "damaged_lost_package", original_amount_cents: 1_000 },
        { source_order_id: "a", reason: "goodwill_resolution", original_amount_cents: 5_000 },
        { source_order_id: "b", reason: "loyalty_vip", original_amount_cents: 2_000 },
      ],
      [{ order_id: "c", transaction_type: "restored", amount_cents: 700 }, { order_id: "c", transaction_type: "redeemed", amount_cents: -700 }],
    );
    expect(m.get("a")).toBe(1_000);
    expect(m.has("b")).toBe(false);
    expect(m.get("c")).toBe(700);
  });
});

// ── Full Accounting aggregation ─────────────────────────────────────────────

function moneyOrder(p: Partial<MoneyOrder> & { id: string; amount_total: number }): MoneyOrder {
  return { order_number: p.id.toUpperCase(), order_status: "delivered", status: "paid", store_credit_used_cents: 0, created_at: "2026-08-10T18:00:00Z", stripe_payment_intent_id: null, ...p };
}

function scenario1320() {
  return analyzeOrderMoney({
    orders: [
      moneyOrder({ id: O1320.id, amount_total: O1320.amount, order_status: "order_cancelled", created_at: "2026-08-01T18:00:00Z" }),
      moneyOrder({ id: O1361.id, amount_total: O1361.amount, store_credit_used_cents: O1361.credit, created_at: "2026-08-18T19:00:00Z" }),
    ],
    payments: [
      { order_id: O1320.id, amount_paid_usd: 2088.37, payment_status: "paid", payment_type: "checkout", payment_date: "2026-08-01T18:00:00Z" },
      { order_id: O1361.id, amount_paid_usd: 210.63, payment_status: "paid", payment_type: "checkout", payment_date: "2026-08-18T19:00:00Z" },
    ],
    claimRefunds: [],
    storeCredits: [{ id: "sc1320", source_order_id: O1320.id, reason: "damaged_lost_package", original_amount_cents: 208_837, remaining_amount_cents: 0, status: "fully_used", issued_at: "2026-08-18T18:00:00Z" }],
    creditTxns: [
      { store_credit_id: "sc1320", order_id: null, transaction_type: "issued", amount_cents: 208_837, created_at: "2026-08-18T18:00:00Z" },
      { store_credit_id: "sc1320", order_id: O1361.id, transaction_type: "redeemed", amount_cents: -208_837, created_at: "2026-08-18T19:00:00Z" },
    ],
    stripeTxns: null,
  });
}

describe("Full Accounting: #BBJ-1320 → #BBJ-1361", () => {
  it("sales are counted once: $2,299 total, not $210.63 (no double reduction)", () => {
    const m = scenario1320();
    const c = m.cancelled.find((x) => x.orderId === O1320.id)!;
    // Full Accounting: live orders' gross + paid cancelled order at its order
    // date − refund-like credit at issue date − money refunds at refund date
    const ev = salesEventTotals(m.salesEvents, null, null);
    const sales = O1361.amount + ev.cancelledSaleCents - 208_837 - ev.moneyRefundCents - ev.creditRestoredCents;
    expect(c.keptCents).toBe(0);
    expect(c.paidInCents).toBe(208_837);
    expect(c.creditIssuedCents).toBe(208_837);
    expect(sales).toBe(229_900);
  });

  it("cash is counted once: $2,088.37 + $210.63 = $2,299, store credit is not cash", () => {
    const m = scenario1320();
    const cash = [...m.byOrder.values()].reduce((s, r) => s + r.netCashCents, 0);
    expect(cash).toBe(229_900);
  });

  it("store credit liability: issued $2,088.37 as a refund, redeemed $2,088.37, $0 outstanding", () => {
    const m = scenario1320();
    const s = storeCreditSummary(m.storeCreditActivity, "2026-08-01", "2026-08-31T23:59:59Z");
    expect(s.issuedRefundCents).toBe(208_837);
    expect(s.issuedPromotionalCents).toBe(0);
    expect(s.redeemedCents).toBe(208_837);
    expect(m.storeCreditOutstandingCents).toBe(0);
    expect(m.needsReconciliation).toEqual([]);
  });

  it("flags a cancelled paid order only when nothing explains it", () => {
    const m = analyzeOrderMoney({
      orders: [moneyOrder({ id: "x", amount_total: 10_000, order_status: "order_cancelled" })],
      payments: [{ order_id: "x", amount_paid_usd: 100, payment_status: "paid", payment_type: "checkout", payment_date: "2026-08-10T18:00:00Z" }],
      claimRefunds: [], storeCredits: [], creditTxns: [], stripeTxns: null,
    });
    expect(m.needsReconciliation.map((n) => n.reconciliation.code)).toEqual(["cancelled_payment_unexplained"]);
  });

  // 4f578e77: $150 loyalty credit, +$100 manual goodwill adjustment → $250 remaining.
  const vip = { id: "vip", source_order_id: "o-vip", reason: "loyalty_vip", original_amount_cents: 15_000, remaining_amount_cents: 25_000, status: "active", issued_at: "2026-09-01T22:06:28Z" };
  const vipTxns = [
    { store_credit_id: "vip", order_id: null, transaction_type: "issued", amount_cents: 15_000, created_at: "2026-09-01T22:06:28Z" },
    { store_credit_id: "vip", order_id: null, transaction_type: "adjusted", amount_cents: 10_000, created_at: "2026-09-13T05:11:07Z" },
  ];

  it("4f578e77: a manual top-up explains a balance above the original — not an anomaly", () => {
    const m = analyzeOrderMoney({ orders: [], payments: [], claimRefunds: [], creditTxns: vipTxns, stripeTxns: null, storeCredits: [vip] });
    expect(m.storeCreditAnomalies).toEqual([]);
    expect(m.storeCreditOutstandingCents).toBe(25_000);
  });

  it("manual adjustments count as promotional credit issued, in the month they were made", () => {
    const m = analyzeOrderMoney({ orders: [], payments: [], claimRefunds: [], creditTxns: vipTxns, stripeTxns: null, storeCredits: [vip] });
    expect(storeCreditSummary(m.storeCreditActivity, "2026-09-01", "2026-09-30T23:59:59Z").issuedPromotionalCents).toBe(25_000);
    expect(storeCreditSummary(m.storeCreditActivity, "2026-09-01", "2026-09-10T23:59:59Z").issuedPromotionalCents).toBe(15_000);
    expect(storeCreditSummary(m.storeCreditActivity, "2026-09-11", "2026-09-30T23:59:59Z").issuedPromotionalCents).toBe(10_000);
  });

  it("flags a balance its history doesn't explain", () => {
    const m = analyzeOrderMoney({ orders: [], payments: [], claimRefunds: [], creditTxns: [vipTxns[0]], stripeTxns: null, storeCredits: [vip] });
    expect(m.storeCreditAnomalies).toEqual([{ storeCreditId: "vip", originalCents: 15_000, remainingCents: 25_000, expectedCents: 15_000 }]);
  });

  it("loyalty credit with a source order never reduces that order's sales", () => {
    const m = analyzeOrderMoney({
      orders: [moneyOrder({ id: "o-vip", amount_total: 40_000 })],
      payments: [{ order_id: "o-vip", amount_paid_usd: 400, payment_status: "paid", payment_type: "checkout", payment_date: "2026-08-20T00:00:00Z" }],
      claimRefunds: [], creditTxns: vipTxns, stripeTxns: null, storeCredits: [vip],
    });
    expect(m.byOrder.get("o-vip")!.storeCreditRefundCents).toBe(0);
    expect(m.byOrder.get("o-vip")!.netSalesCents).toBe(40_000);
  });

  it("monetary refunds on live orders are listed by refund date (Zelle positive row included)", () => {
    const m = analyzeOrderMoney({
      orders: [moneyOrder({ id: "z", amount_total: 50_000 })],
      payments: [
        { order_id: "z", amount_paid_usd: 500, payment_status: "paid", payment_type: "manual", payment_date: "2026-08-10T18:00:00Z" },
        { order_id: "z", amount_paid_usd: 60, payment_status: "refunded", payment_type: "refund", payment_date: "2026-09-02T18:00:00Z" },
      ],
      claimRefunds: [], storeCredits: [], creditTxns: [], stripeTxns: null,
    });
    expect(m.salesEvents).toEqual([{ orderId: "z", date: "2026-09-02T18:00:00Z", cents: 6_000, kind: "money_refund" }]);
  });

  // Period attribution: a cancellation refunded in a later year must not
  // rewrite the year the sale was made.
  it("a cancelled order refunded in a later year: sale stays in the order year, refund lands in the refund year", () => {
    const m = analyzeOrderMoney({
      orders: [moneyOrder({ id: "c", amount_total: 30_000, order_status: "order_cancelled", created_at: "2025-12-30T18:00:00Z" })],
      payments: [
        { order_id: "c", amount_paid_usd: 300, payment_status: "paid", payment_type: "checkout", payment_date: "2025-12-30T18:00:00Z" },
        { order_id: "c", amount_paid_usd: -291.0, payment_status: "paid", payment_type: "refund", payment_date: "2026-01-05T18:00:00Z" },
      ],
      claimRefunds: [], storeCredits: [], creditTxns: [], stripeTxns: null,
    });
    const y2025 = salesEventTotals(m.salesEvents, "2025-01-01", "2025-12-31T23:59:59Z");
    const y2026 = salesEventTotals(m.salesEvents, "2026-01-01", "2026-12-31T23:59:59Z");
    expect(y2025.cancelledSaleCents - y2025.moneyRefundCents).toBe(30_000); // unchanged by the January refund
    expect(y2026.cancelledSaleCents - y2026.moneyRefundCents).toBe(-29_100);
    expect(m.byOrder.get("c")!.netSalesCents).toBe(900); // all periods: the kept $9 fee
  });

  it("a Stripe-only refund (not yet synced) is dated by Stripe's refund record", () => {
    const m = analyzeOrderMoney({
      orders: [moneyOrder({ id: "s", amount_total: 10_000, stripe_payment_intent_id: "pi_s", created_at: "2026-03-30T00:00:00Z" })],
      payments: [{ order_id: "s", amount_paid_usd: 100, payment_status: "paid", payment_type: "checkout", payment_date: "2026-03-30T00:00:00Z" }],
      claimRefunds: [], storeCredits: [], creditTxns: [],
      stripeTxns: [
        { payment_intent_id: "pi_s", reporting_category: "charge", amount_cents: 10_000, created_at_stripe: "2026-03-30T00:00:00Z" },
        { payment_intent_id: "pi_s", reporting_category: "refund", amount_cents: -2_000, created_at_stripe: "2026-04-02T00:00:00Z" },
      ],
    });
    expect(m.salesEvents).toEqual([{ orderId: "s", date: "2026-04-02T00:00:00Z", cents: 2_000, kind: "money_refund" }]);
    expect(salesEventTotals(m.salesEvents, "2026-01-01", "2026-03-31T23:59:59Z").moneyRefundCents).toBe(0); // Q1 untouched
  });
});

// ── Sales & Tax report (same scenario, money-event view) ───────────────────

function rawOrder(p: Partial<RawOrder> & { id: string; order_number: string; amount_total: number }): RawOrder {
  return {
    created_at: "2026-08-01T18:00:00Z", status: "paid", order_status: "delivered", cancellation_reason: null, source: "stripe",
    currency: "usd", discount_amount_cents: 0, subtotal_before_discount_cents: null, fee_breakdown: null, store_credit_used_cents: 0,
    sourcing_credit_applied: 0, reservation_deposit_credit_cents: 0, stripe_session_id: null, stripe_payment_intent_id: null,
    capture_status: null, captured_at: null, shipping_address_id: null,
    shipping_address_json: { country: "US", state_or_region: "WA", city: "Seattle", postal_code: "98101" },
    ...p,
  };
}

const chargeTxn = (id: string, pi: string, amount: number, fee: number, at: string) => ({
  id, type: "charge", reporting_category: "charge", amount_cents: amount, fee_cents: fee, net_cents: amount - fee, currency: "usd",
  source_currency: "usd", source_amount_cents: amount, created_at_stripe: at, source_id: `ch_${id}`, charge_id: `ch_${id}`,
  payment_intent_id: pi, refund_id: null, dispute_id: null, payment_method_type: "card", card_country: "US", reason: null,
  dispute_status: null, livemode: true, description: null,
});

describe("Sales & Tax: #BBJ-1320 → #BBJ-1361", () => {
  function raw(): RawData {
    return {
      orders: [
        rawOrder({ id: O1320.id, order_number: "BBJ-1320", amount_total: O1320.amount, order_status: "order_cancelled", stripe_payment_intent_id: "pi_1320" }),
        rawOrder({ id: O1361.id, order_number: "BBJ-1361", amount_total: O1361.amount, store_credit_used_cents: O1361.credit, stripe_payment_intent_id: "pi_1361", created_at: "2026-08-18T19:00:00Z" }),
      ],
      items: [], addresses: [], payments: [], claims: [], claimRefunds: [], claimEvents: [], returnOrderIds: [],
      storeCredits: [{ id: "sc1320", source_order_id: O1320.id, reason: "damaged_lost_package", original_amount_cents: 208_837, issued_at: "2026-08-18T18:00:00Z" }],
      storeCreditTxns: [],
      stripeTxns: [
        chargeTxn("t1", "pi_1320", 208_837, 6_086, "2026-08-01T18:00:05Z"),
        chargeTxn("t2", "pi_1361", 21_063, 641, "2026-08-18T19:00:05Z"),
      ],
      checkoutBreakdowns: [], linkedPaymentIntents: [], stripeCacheAvailable: true, lastStripeSyncAt: "2026-12-01T00:00:00Z",
    } as RawData;
  }

  it("records the credit as a non-cash refund and the redemption as a sale without new cash", () => {
    const { rows, warnings } = buildReport(raw());
    const credit = rows.find((r) => r.orderNumber === "BBJ-1320" && r.type === "store_credit_refund")!;
    expect(credit.paymentOut).toBe(0);
    expect(credit.netCash).toBe(0);
    const sale1361 = rows.find((r) => r.orderNumber === "BBJ-1361" && r.type === "sale")!;
    expect(sale1361.paymentIn).toBe(21_063);
    expect(sale1361.storeCreditUsed).toBe(208_837);
    // Cash in across both orders is the two card charges only.
    expect(rows.reduce((s, r) => s + (r.paymentIn ?? 0), 0)).toBe(229_900);
    // The credit explains the cancellation: no "cancelled with no refund" warning.
    expect(warnings.find((w) => /cancel/i.test(w.code))).toBeUndefined();
  });
});
