import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/stripe", () => ({ stripe: {} }));
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: {} }));
import { planRefundLedger, type LedgerRowLite, type StripeRefundLite } from "@/lib/stripe-refund-sync";
import { computeOrderRevenue, ledgerCash, type OrderPaymentLedgerRow } from "@/lib/revenue";

const PI = "pi_1";
const original = (o: Partial<LedgerRowLite> = {}): LedgerRowLite => ({
  id: "row-orig", payment_type: "checkout", provider_transaction_id: PI, payment_status: "paid",
  amount_paid_usd: 486.72, payment_fee_usd: 21.72, net_received_usd: 465, ...o,
});
const refund = (id: string, cents: number, o: Partial<StripeRefundLite> = {}): StripeRefundLite => ({
  id, amount: cents, status: "succeeded", created: 1_765_000_000, currency: "usd", reason: null, metadata: null, ...o,
});

/** Apply a plan to rows the way syncStripeRefundsForPaymentIntent does, then compute revenue. */
function applyAndRevenue(rows: LedgerRowLite[], plan: ReturnType<typeof planRefundLedger>, orderStatus = "delivered") {
  const next = rows.map((r) => ({ ...r, ...(plan.updates.find((u) => u.id === r.id) ?? {}) }));
  for (const { refund: rf } of plan.inserts) {
    next.push({ id: rf.id, payment_type: "refund", provider_transaction_id: rf.id, payment_status: "paid", amount_paid_usd: -rf.amount / 100, payment_fee_usd: 0, net_received_usd: -rf.amount / 100 });
  }
  const rev = computeOrderRevenue({ amountTotalCents: 48672, storeCreditUsedCents: 0, orderStatus }, next as unknown as OrderPaymentLedgerRow[]);
  return { next, rev };
}

describe("planRefundLedger", () => {
  it("records a partial refund as its own negative row and nets revenue once", () => {
    const rows = [original()];
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 10000)], claimRefundIds: new Set(), rows });
    expect(plan.inserts.map((i) => i.refund.id)).toEqual(["re_1"]);
    expect(plan.updates).toEqual([{ id: "row-orig", payment_status: "partially_refunded" }]);
    expect(plan.fullyRefunded).toBe(false);
    expect(applyAndRevenue(rows, plan).rev.netRevenueCents).toBe(38672);
  });

  it("is idempotent: a second run inserts and changes nothing", () => {
    const rows = [original()];
    const first = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 10000)], claimRefundIds: new Set(), rows });
    const { next } = applyAndRevenue(rows, first);
    const second = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 10000)], claimRefundIds: new Set(), rows: next });
    expect(second.inserts).toEqual([]);
    expect(second.updates).toEqual([]);
  });

  it("restores gross net on rows an older sync reduced by the refund", () => {
    const rows = [original({ payment_status: "partially_refunded", net_received_usd: 365 })];
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 10000)], claimRefundIds: new Set(), rows });
    expect(plan.updates).toEqual([{ id: "row-orig", net_received_usd: 465 }]);
  });

  it("full refund: original labelled refunded, refund row stays a settled outflow, nets to $0 once", () => {
    const rows = [original()];
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 48672)], claimRefundIds: new Set(), rows });
    expect(plan.fullyRefunded).toBe(true);
    expect(plan.updates).toEqual([{ id: "row-orig", payment_status: "refunded" }]);
    const { next, rev } = applyAndRevenue(rows, plan, "order_refunded");
    expect(next.find((r) => r.id === "re_1")?.payment_status).toBe("paid");
    expect(ledgerCash(next as unknown as OrderPaymentLedgerRow[])).toEqual({ collectedCents: 48672, refundedCents: 48672, netCents: 0, hasRefund: true });
    expect(rev.netCashCents).toBe(0);
    expect(rev.netSalesCents).toBe(0);
  });

  it("partial then the rest: one new row, original becomes refunded, earlier row untouched", () => {
    const rows = [original({ payment_status: "partially_refunded" }), { id: "row-re1", payment_type: "refund", provider_transaction_id: "re_1", payment_status: "paid", amount_paid_usd: -100, payment_fee_usd: 0, net_received_usd: -100 }];
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 10000), refund("re_2", 38672)], claimRefundIds: new Set(), rows });
    expect(plan.inserts.map((i) => i.refund.id)).toEqual(["re_2"]);
    expect(plan.updates).toEqual([{ id: "row-orig", payment_status: "refunded" }]);
  });

  it("released authorization hold (nothing captured): records nothing", () => {
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 0, refunds: [refund("re_1", 48672)], claimRefundIds: new Set(), rows: [] });
    expect(plan).toEqual({ refundedCents: 0, fullyRefunded: false, inserts: [], updates: [] });
  });

  it("pending refunds are not recorded until they succeed", () => {
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [{ ...refund("re_1", 10000), status: "pending" }], claimRefundIds: new Set(), rows: [original()] });
    expect(plan.inserts).toEqual([]);
    expect(plan.refundedCents).toBe(0);
  });

  it("a recorded refund that later failed on Stripe is marked failed and stops counting", () => {
    const rows = [original({ payment_status: "partially_refunded" }), { id: "row-re1", payment_type: "refund", provider_transaction_id: "re_1", payment_status: "paid", amount_paid_usd: -100, payment_fee_usd: 0, net_received_usd: -100 }];
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [{ ...refund("re_1", 10000), status: "failed" }], claimRefundIds: new Set(), rows });
    expect(plan.updates).toEqual(expect.arrayContaining([{ id: "row-orig", payment_status: "paid" }, { id: "row-re1", payment_status: "failed" }]));
    expect(plan.inserts).toEqual([]);
  });

  it("a refund id listed twice in one run is counted and inserted once", () => {
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 10000), refund("re_1", 10000)], claimRefundIds: new Set(), rows: [original()] });
    expect(plan.refundedCents).toBe(10000);
    expect(plan.inserts).toHaveLength(1);
  });

  it("normalizes refund rows an earlier version labelled refunded", () => {
    const rows = [original({ payment_status: "refunded" }), { id: "row-re1", payment_type: "refund", provider_transaction_id: "re_1", payment_status: "refunded", amount_paid_usd: -486.72, payment_fee_usd: 0, net_received_usd: -486.72 }];
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 48672)], claimRefundIds: new Set(), rows });
    expect(plan.updates).toEqual([{ id: "row-re1", payment_status: "paid" }]);
  });

  it("skips claims refunds (already subtracted via claim_refunds) but counts them toward the status", () => {
    const rows = [original()];
    const byId = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_claim", 5000)], claimRefundIds: new Set(["re_claim"]), rows });
    expect(byId.inserts).toEqual([]);
    expect(byId.updates).toEqual([{ id: "row-orig", payment_status: "partially_refunded" }]);
    const byMeta = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_x", 5000, { metadata: { source: "claim" } })], claimRefundIds: new Set(), rows });
    expect(byMeta.inserts).toEqual([]);
  });

  it("no payment row in the ledger (#1310/#1386/#1418/#1419/#1423): records nothing, so cash never goes negative", () => {
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 47500)], claimRefundIds: new Set(), rows: [] });
    expect(plan).toMatchObject({ inserts: [], updates: [], skipped: "no_original_payment", refundedCents: 47500 });
    const onlyFailed = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_1", 47500)], claimRefundIds: new Set(), rows: [original({ payment_status: "failed" })] });
    expect(onlyFailed.inserts).toEqual([]);
  });

  it("ignores pending and failed refunds, and never touches failed payment rows", () => {
    const rows = [original(), original({ id: "row-failed", payment_status: "failed", provider_transaction_id: PI })];
    const plan = planRefundLedger({ paymentIntentId: PI, chargedCents: 48672, refunds: [refund("re_p", 1000, { status: "pending" }), refund("re_f", 1000, { status: "failed" })], claimRefundIds: new Set(), rows });
    expect(plan.inserts).toEqual([]);
    expect(plan.updates).toEqual([]);
    expect(plan.refundedCents).toBe(0);
  });
});

describe("net revenue on cancelled orders with a kept amount", () => {
  const row = (amount: number, status: string, type = "checkout") => ({ amount_paid_usd: amount, payment_status: status, payment_type: type }) as unknown as OrderPaymentLedgerRow;
  const rev = (rows: OrderPaymentLedgerRow[], status = "order_cancelled", claim: { amount_usd: number; status: "succeeded" }[] = []) =>
    computeOrderRevenue({ amountTotalCents: 32982, storeCreditUsedCents: 0, orderStatus: status }, rows, claim).netRevenueCents;

  it("#BBJ-1310-style: kept shipping + Stripe fee after a partial refund", () => {
    expect(rev([row(329.82, "partially_refunded"), row(-297.5, "paid", "refund")])).toBe(3232);
  });
  it("#BBJ-1386-style: kept only the Stripe fee", () => {
    expect(rev([row(248.98, "partially_refunded"), row(-241.45, "paid", "refund")])).toBe(753);
  });
  it("#BBJ-1347-style: manual full refund entered as a positive 'refunded' row nets to $0", () => {
    expect(rev([row(950, "paid", "manual"), row(950, "refunded", "refund")])).toBe(0);
  });
  it("#BBJ-1320-style: cancelled with a paid row but no refund on record stays $0", () => {
    expect(rev([row(2088.37, "paid")])).toBe(0);
  });
  it("full Stripe refund on a refunded order stays $0", () => {
    expect(rev([row(329.82, "refunded"), row(-329.82, "refunded", "refund")], "order_refunded")).toBe(0);
  });
  it("claims cash refund on a cancelled order also counts as a refund on record", () => {
    expect(rev([row(329.82, "paid")], "order_cancelled", [{ amount_usd: 300, status: "succeeded" }])).toBe(2982);
  });
});
