/**
 * Sales & Tax Report — filtering and aggregate metrics (pure, no I/O).
 *
 * Every metric is a plain sum over the filtered rows, so the dashboard
 * cards, the summary CSV and a SUM() over the exported itemized CSV always
 * agree. Rows whose value is null (not recorded) are excluded from that
 * metric's sum and counted in `unknownCounts` so the UI can say so.
 */

import type { Cents, ReportFilters, ReportRow } from "./types";
import { endOfDayPacificMs, startOfDayPacificMs } from "./dates";

export function filterRows(rows: ReportRow[], f: ReportFilters): ReportRow[] {
  const fromMs = f.from ? startOfDayPacificMs(f.from) : null;
  const toMs = f.to ? endOfDayPacificMs(f.to) : null;
  const dated = fromMs !== null || toMs !== null;
  const q = f.q?.trim().toLowerCase() || null;
  const countries = f.countries?.length ? new Set(f.countries.map((c) => c.toUpperCase())) : null;
  const states = f.states?.length ? new Set(f.states.map((s) => s.toUpperCase())) : null;
  const methods = f.paymentMethods?.length ? new Set(f.paymentMethods) : null;
  const excluded = f.excludePaymentMethods?.length ? new Set(f.excludePaymentMethods) : null;
  const types = f.types?.length ? new Set(f.types) : null;
  const orderStatuses = f.orderStatuses?.length ? new Set(f.orderStatuses) : null;
  const paymentStatuses = f.paymentStatuses?.length ? new Set(f.paymentStatuses) : null;

  return rows.filter((r) => {
    if (r.transactionDate) {
      const ms = new Date(r.transactionDate).getTime();
      if (fromMs !== null && ms < fromMs) return false;
      if (toMs !== null && ms > toMs) return false;
    } else if (dated || f.includeUndated === false) {
      return false;
    }
    if (countries && !countries.has((r.destination.country ?? "").toUpperCase())) return false;
    if (states && !states.has((r.destination.state ?? "").toUpperCase())) return false;
    if (methods && !methods.has(r.paymentMethodKey)) return false;
    if (excluded && excluded.has(r.paymentMethodKey)) return false;
    if (types && !types.has(r.type)) return false;
    if (orderStatuses && !orderStatuses.has(r.orderStatus)) return false;
    if (paymentStatuses && !paymentStatuses.has(r.paymentStatus)) return false;
    if (f.taxable && r.taxable !== f.taxable) return false;
    if (q) {
      const hay = [r.orderNumber, r.transactionId, r.products, r.skus, r.location, r.paymentMethod, r.refundReason, r.note]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function sum(rows: ReportRow[], pick: (r: ReportRow) => Cents | null, where: (r: ReportRow) => boolean = () => true) {
  let total = 0;
  let unknown = 0;
  for (const r of rows) {
    if (!where(r)) continue;
    const v = pick(r);
    if (v === null) unknown++;
    else total += v;
  }
  return { total, unknown };
}

const isSale = (r: ReportRow) => r.type === "sale";
const isRefund = (r: ReportRow) => r.type === "refund" || r.type === "store_credit_refund";

export interface Metric {
  key: string;
  label: string;
  kind: "money" | "count" | "percent";
  /** Cents for money, plain number for count / percent; null when undefined (e.g. 0 denominator). */
  value: number | null;
  /** Rows that should have contributed but had no recorded value. */
  unknown: number;
  hint?: string;
}

export interface ReportSummary {
  rowCount: number;
  paidOrders: number;
  metrics: Metric[];
}

export function summarize(rows: ReportRow[]): ReportSummary {
  const m: Metric[] = [];
  const add = (key: string, label: string, s: { total: number; unknown: number }, hint?: string) =>
    m.push({ key, label, kind: "money", value: s.total, unknown: s.unknown, hint });

  const paidOrders = new Set(rows.filter((r) => isSale(r) && r.orderId).map((r) => r.orderId)).size;

  const gross = sum(rows, (r) => r.productSubtotal, isSale);
  const discounts = sum(rows, (r) => r.discount, isSale);
  const merch = sum(rows, (r) => r.productRevenue, isSale);
  const shipping = sum(rows, (r) => r.shipping, isSale);
  const insurance = sum(rows, (r) => r.insurance, isSale);
  const productShippingRefunds = sum(rows, (r) => sumOrNull(r.refundedProduct, r.refundedShipping), isRefund);
  const unsplitRefunds = sum(rows, (r) => (r.refundedProduct === null && r.otherRevenue !== null ? r.otherRevenue : 0), isRefund);
  const revenueExTax = sum(rows, (r) => r.revenueExTax, (r) => isSale(r) || isRefund(r));
  const taxCollected = sum(rows, (r) => r.salesTax, isSale);
  const taxRefunded = sum(rows, (r) => r.refundedTax, isRefund);
  const payments = sum(rows, (r) => r.paymentIn);
  const cashRefunds = sum(rows, (r) => r.paymentOut);
  const creditRefunds = sum(rows, (r) => r.totalRefund, (r) => r.type === "store_credit_refund");
  const storeCreditRedeemed = sum(rows, (r) => r.storeCreditUsed, isSale);
  const chargebacks = sum(rows, (r) => r.disputeAmount, (r) => r.type === "chargeback");
  const disputeReversals = sum(rows, (r) => r.disputeAmount, (r) => r.type === "dispute_reversal");
  const procFees = sum(rows, (r) => r.netProcessingFee, (r) => r.type !== "account_fee" && r.paymentMethodKey !== "store_credit" && r.type !== "store_credit_refund");
  const accountFees = sum(rows, (r) => r.netProcessingFee, (r) => r.type === "account_fee");
  const disputeFees = sum(rows, (r) => r.disputeFee);
  const retained = sum(rows, (r) => r.retainedFee ?? 0, isRefund);
  const netFunds = sum(rows, (r) => r.netCash);

  const feeCollected = sum(rows, (r) => r.customerFeeCharged, isSale);
  const feeRefunded = sum(rows, (r) => r.customerFeeRefunded, isRefund);
  const netFeeRevenue = feeCollected.total + feeRefunded.total;
  const recoveryDiff = netFeeRevenue - procFees.total;
  const recoveryPct = procFees.total !== 0 ? Math.round((netFeeRevenue / procFees.total) * 10000) / 100 : null;

  m.push({ key: "paid_orders", label: "Total paid orders", kind: "count", value: paidOrders, unknown: 0 });
  add("gross_product_sales", "Gross product sales (before discounts & refunds)", gross);
  add("discounts", "Total discounts", discounts);
  add("gross_merchandise_revenue", "Gross merchandise revenue (after discounts)", merch);
  add("shipping_revenue", "Total shipping revenue", shipping);
  add("insurance_revenue", "Shipping insurance revenue", insurance);
  add("customer_fees_collected", "Customer transaction fees collected", feeCollected);
  add("customer_fees_refunded", "Customer transaction fees refunded", feeRefunded);
  add("net_customer_fee_revenue", "Net transaction fee revenue", { total: netFeeRevenue, unknown: feeCollected.unknown + feeRefunded.unknown });
  add("product_shipping_refunds", "Product & shipping refunds (itemized)", productShippingRefunds,
    "Refunds whose component split was recorded or fully determined");
  add("unallocated_refunds", "Refunds with no component split", unsplitRefunds,
    "Partial refunds of untaxed sales — revenue impact known, product/shipping split not recorded");
  add("net_revenue_ex_tax", "Net sales revenue excluding tax", revenueExTax,
    "Sales minus refunds, excluding sales tax. Excludes processing fees.");
  add("sales_tax_collected", "Total sales tax collected", taxCollected);
  add("sales_tax_refunded", "Total sales tax refunded", taxRefunded);
  add("net_sales_tax", "Net sales tax collected", { total: taxCollected.total + taxRefunded.total, unknown: taxCollected.unknown + taxRefunded.unknown });
  add("customer_payments", "Total customer payments (cash in)", payments);
  add("customer_refunds_cash", "Total customer refunds (cash out)", cashRefunds);
  add("customer_refunds_store_credit", "Refunds issued as store credit (non-cash)", creditRefunds);
  add("store_credit_redeemed", "Store credit redeemed on sales (non-cash tender)", storeCreditRedeemed);
  add("chargebacks", "Chargebacks", chargebacks);
  add("dispute_reversals", "Dispute reversals (won)", disputeReversals);
  add("processing_fees", "Actual payment processing expenses", procFees,
    "Actual Stripe/PayPal fees net of reversals — an expense, not deducted from revenue above");
  add("account_fees", "Other Stripe account fees", accountFees);
  add("dispute_fees", "Dispute fees", disputeFees);
  add("retained_fees", "Retained restocking & cancellation fees", retained,
    "Part of the original sale revenue the customer did not get back — not added to revenue again");
  add("fee_recovery_difference", "Transaction fee recovery difference", { total: recoveryDiff, unknown: procFees.unknown });
  m.push({
    key: "fee_recovery_pct", label: "Processing fee recovery %", kind: "percent", value: recoveryPct, unknown: procFees.unknown,
    hint: "Net customer transaction fee revenue ÷ net processing fee expense × 100",
  });
  add("net_proceeds_ex_tax_fees", "Net proceeds excluding sales tax & processing fees",
    { total: revenueExTax.total - procFees.total, unknown: revenueExTax.unknown + procFees.unknown });
  add("net_funds", "Net funds after refunds, disputes & fees", netFunds,
    "Net transaction proceeds — not the same as bank deposits, which batch transactions and land on payout dates");

  return { rowCount: rows.length, paidOrders, metrics: m };
}

function sumOrNull(a: Cents | null, b: Cents | null): Cents | null {
  if (a === null || b === null) return null;
  return a + b;
}

// ── Geographic & tax breakdown ──────────────────────────────────────────────

export interface GeoRow {
  key: string; // state code or country
  scope: "WA" | "US" | "INTL" | "UNKNOWN";
  orders: number;
  revenueExTax: Cents;
  taxableSales: Cents;
  nontaxableSales: Cents;
  taxCollected: Cents;
  taxRefunded: Cents;
  netTax: Cents;
  unknownTaxRows: number;
}

export interface JurisdictionRow {
  jurisdiction: string;
  rate: string | null;
  orders: number;
  taxableAmount: Cents | null;
  taxCollected: Cents;
}

export interface GeoBreakdown {
  washington: GeoRow;
  otherUs: GeoRow;
  international: GeoRow;
  unknown: GeoRow;
  byState: GeoRow[];
  byCountry: GeoRow[];
  waJurisdictions: JurisdictionRow[];
}

function emptyGeo(key: string, scope: GeoRow["scope"]): GeoRow {
  return { key, scope, orders: 0, revenueExTax: 0, taxableSales: 0, nontaxableSales: 0, taxCollected: 0, taxRefunded: 0, netTax: 0, unknownTaxRows: 0 };
}

function scopeOf(r: ReportRow): GeoRow["scope"] {
  const c = (r.destination.country ?? "").toUpperCase();
  if (!c) return "UNKNOWN";
  if (c !== "US" && c !== "USA") return "INTL";
  const s = (r.destination.state ?? "").toUpperCase();
  return s === "WA" || s === "WASHINGTON" ? "WA" : "US";
}

export function geoBreakdown(rows: ReportRow[]): GeoBreakdown {
  const wa = emptyGeo("WA", "WA");
  const us = emptyGeo("Other US states", "US");
  const intl = emptyGeo("International", "INTL");
  const unk = emptyGeo("Unknown destination", "UNKNOWN");
  const byState = new Map<string, GeoRow>();
  const byCountry = new Map<string, GeoRow>();
  const jur = new Map<string, JurisdictionRow & { orderIds: Set<string> }>();
  const orderSets = new Map<GeoRow, Set<string>>();

  const touch = (g: GeoRow, r: ReportRow) => {
    if (isSale(r) && r.orderId) {
      const set = orderSets.get(g) ?? new Set<string>();
      set.add(r.orderId);
      orderSets.set(g, set);
      g.orders = set.size;
    }
    if (isSale(r) || isRefund(r)) {
      g.revenueExTax += r.revenueExTax ?? 0;
      if (r.salesTax === null) g.unknownTaxRows++;
    }
    if (isSale(r)) {
      if (r.taxable === "Yes") g.taxableSales += r.revenueExTax ?? 0;
      else if (r.taxable === "No") g.nontaxableSales += r.revenueExTax ?? 0;
      g.taxCollected += r.salesTax ?? 0;
    }
    if (isRefund(r)) g.taxRefunded += r.refundedTax ?? 0;
    g.netTax = g.taxCollected + g.taxRefunded;
  };

  for (const r of rows) {
    if (!(isSale(r) || isRefund(r))) continue;
    const scope = scopeOf(r);
    const bucket = scope === "WA" ? wa : scope === "US" ? us : scope === "INTL" ? intl : unk;
    touch(bucket, r);
    const country = (r.destination.country ?? "Unknown").toUpperCase();
    const cg = byCountry.get(country) ?? emptyGeo(country, scope === "UNKNOWN" ? "UNKNOWN" : scope === "INTL" ? "INTL" : "US");
    byCountry.set(country, cg);
    touch(cg, r);
    if (scope === "WA" || scope === "US") {
      const st = (r.destination.state ?? "Unknown").toUpperCase();
      const sg = byState.get(st) ?? emptyGeo(st, scope);
      byState.set(st, sg);
      touch(sg, r);
    }
    if (scope === "WA" && isSale(r) && (r.salesTax ?? 0) > 0) {
      const name = r.taxJurisdiction ?? "Jurisdiction not recorded";
      const key = `${name}|${r.taxRate ?? ""}`;
      const j = jur.get(key) ?? { jurisdiction: name, rate: r.taxRate, orders: 0, taxableAmount: 0, taxCollected: 0, orderIds: new Set<string>() };
      if (r.orderId) j.orderIds.add(r.orderId);
      j.orders = j.orderIds.size;
      j.taxableAmount = j.taxableAmount === null || r.taxableAmount === null ? null : j.taxableAmount + r.taxableAmount;
      j.taxCollected += r.salesTax ?? 0;
      jur.set(key, j);
    }
  }

  const sortGeo = (a: GeoRow, b: GeoRow) => b.revenueExTax - a.revenueExTax;
  return {
    washington: wa,
    otherUs: us,
    international: intl,
    unknown: unk,
    byState: [...byState.values()].sort(sortGeo),
    byCountry: [...byCountry.values()].sort(sortGeo),
    waJurisdictions: [...jur.values()]
      .map((j): JurisdictionRow => ({ jurisdiction: j.jurisdiction, rate: j.rate, orders: j.orders, taxableAmount: j.taxableAmount, taxCollected: j.taxCollected }))
      .sort((a, b) => b.taxCollected - a.taxCollected),
  };
}

// ── Filter option lists for the UI ──────────────────────────────────────────

export function filterOptions(rows: ReportRow[]) {
  const uniq = (vals: Array<string | null | undefined>) => [...new Set(vals.filter((v): v is string => !!v))].sort();
  return {
    countries: uniq(rows.map((r) => r.destination.country?.toUpperCase())),
    states: uniq(rows.filter((r) => ["US", "USA"].includes((r.destination.country ?? "").toUpperCase())).map((r) => r.destination.state?.toUpperCase())),
    orderStatuses: uniq(rows.map((r) => r.orderStatus).filter((s) => s !== "—")),
    paymentStatuses: uniq(rows.map((r) => r.paymentStatus).filter((s) => s !== "—")),
  };
}
