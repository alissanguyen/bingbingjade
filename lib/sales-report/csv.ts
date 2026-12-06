/**
 * CSV builders for the Sales & Tax report.
 *
 * Excel / Google Sheets compatibility:
 *   - UTF-8 with BOM (Excel otherwise mis-decodes "—" and non-ASCII names)
 *   - CRLF line endings, RFC 4180 quoting
 *   - Money as plain decimals ("1105.50", "-105.50"), no "$" or thousands
 *     separators, so SUM() works. A missing value is an EMPTY cell; a
 *     recorded zero is "0.00" — the two are never conflated.
 *   - Dates as YYYY-MM-DD in America/Los_Angeles.
 *
 * Formula injection: any TEXT cell that begins with = + - @ tab or CR is
 * prefixed with a single quote so a spreadsheet shows it as text instead of
 * executing it. Numeric cells are typed separately and never prefixed, so
 * negative amounts stay numbers.
 */

import type { Cents, ReportRow } from "./types";
import { TXN_TYPE_LABEL } from "./types";
import { pacificYmd } from "./dates";
import type { GeoBreakdown, GeoRow, ReportSummary } from "./summary";

export type Cell = { t: "text"; v: string | null | undefined } | { t: "money"; v: Cents | null } | { t: "num"; v: number | null };

const text = (v: string | null | undefined): Cell => ({ t: "text", v });
const money = (v: Cents | null): Cell => ({ t: "money", v });
const num = (v: number | null): Cell => ({ t: "num", v });

const FORMULA_START = /^[=+\-@\t\r]/;

export function sanitizeText(v: string): string {
  return FORMULA_START.test(v) ? `'${v}` : v;
}

export function formatCents(c: Cents | null): string {
  if (c === null || c === undefined) return "";
  const negative = c < 0;
  const abs = Math.abs(Math.trunc(c));
  const s = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
  return negative ? `-${s}` : s;
}

function quote(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function render(cell: Cell): string {
  switch (cell.t) {
    case "text":
      return cell.v === null || cell.v === undefined ? "" : quote(sanitizeText(String(cell.v)));
    case "money":
      return formatCents(cell.v);
    case "num":
      return cell.v === null || cell.v === undefined || !Number.isFinite(cell.v) ? "" : String(cell.v);
  }
}

export function toCsv(header: string[], rows: Cell[][]): string {
  const lines = [header.map((h) => quote(sanitizeText(h))).join(","), ...rows.map((r) => r.map(render).join(","))];
  return "﻿" + lines.join("\r\n") + "\r\n";
}

const d = (iso: string | null) => (iso ? pacificYmd(iso) : null);

// ── Itemized transaction CSV ────────────────────────────────────────────────

const ITEMIZED_COLUMNS: Array<[string, (r: ReportRow) => Cell]> = [
  // Transaction
  ["Order ID", (r) => text(r.orderNumber)],
  ["Transaction ID", (r) => text(r.transactionId)],
  ["Original Order Date", (r) => text(d(r.originalOrderDate))],
  ["Transaction Date", (r) => text(d(r.transactionDate))],
  ["Transaction Type", (r) => text(TXN_TYPE_LABEL[r.type])],
  ["Order Status", (r) => text(r.orderStatus)],
  ["Payment Status", (r) => text(r.paymentStatus)],
  ["Payment Method", (r) => text(r.paymentMethod)],
  ["Refund Method", (r) => text(r.refundMethod)],
  ["Currency", (r) => text(r.currency)],
  // Product
  ["Product Name", (r) => text(r.products)],
  ["Product SKU", (r) => text(r.skus)],
  ["Quantity", (r) => num(r.quantity)],
  // Destination
  ["Location", (r) => text(r.location)],
  ["Destination Country", (r) => text(r.destination.country)],
  ["Destination State/Province", (r) => text(r.destination.state)],
  ["Destination City", (r) => text(r.destination.city)],
  ["Destination ZIP/Postal Code", (r) => text(r.destination.postal)],
  // Revenue
  ["Product Subtotal Before Discounts", (r) => money(r.productSubtotal)],
  ["Discount Amount", (r) => money(r.discount)],
  ["Product Revenue", (r) => money(r.productRevenue)],
  ["Shipping Amount", (r) => money(r.shipping)],
  ["Shipping Insurance", (r) => money(r.insurance)],
  ["Customer Transaction Fee Charged", (r) => money(r.customerFeeCharged)],
  ["Customer Transaction Fee Refunded", (r) => money(r.customerFeeRefunded)],
  ["Net Customer Transaction Fee Revenue", (r) => money(r.netCustomerFee)],
  ["Other / Unallocated Revenue", (r) => money(r.otherRevenue)],
  ["Total Revenue Excluding Sales Tax", (r) => money(r.revenueExTax)],
  // Tax
  ["Taxable", (r) => text(r.taxable)],
  ["Total Taxable Amount", (r) => money(r.taxableAmount)],
  ["Sales Tax", (r) => money(r.salesTax)],
  ["Tax Jurisdiction", (r) => text(r.taxJurisdiction)],
  ["Tax Rate", (r) => text(r.taxRate)],
  ["Total Transaction Amount Including Tax", (r) => money(r.totalInclTax)],
  // Tenders
  ["Store Credit Used", (r) => money(r.storeCreditUsed)],
  ["Prior Deposits / Credits Applied", (r) => money(r.depositsApplied)],
  // Cash & fees
  ["Payment Total (Money In)", (r) => money(r.paymentIn)],
  ["Payment Refunded (Money Out)", (r) => money(r.paymentOut)],
  ["Actual Stripe Processing Fee", (r) => money(r.stripeFee)],
  ["Other Payment Processor Fees", (r) => money(r.otherProcessorFee)],
  ["Processing Fee Reversals", (r) => money(r.feeReversal)],
  ["Net Processing Fee Expense", (r) => money(r.netProcessingFee)],
  ["Transaction Fee Recovery Difference", (r) => money(r.feeRecoveryDiff)],
  ["Chargeback / Dispute Amount", (r) => money(r.disputeAmount)],
  ["Dispute Fee", (r) => money(r.disputeFee)],
  ["Restocking / Cancellation Fee Retained", (r) => money(r.retainedFee)],
  ["Net Transaction Amount After Fees", (r) => money(r.netCash)],
  ["Net Proceeds After Processing Fees Excl. Sales Tax", (r) => money(r.netProceedsExTax)],
  // Refund
  ["Refund ID", (r) => text(r.refundId)],
  ["Refund Date", (r) => text(d(r.refundDate))],
  ["Refund Reason", (r) => text(r.refundReason)],
  ["Refunded Product Amount", (r) => money(r.refundedProduct)],
  ["Refunded Shipping Amount", (r) => money(r.refundedShipping)],
  ["Refunded Sales Tax", (r) => money(r.refundedTax)],
  ["Total Refund Amount", (r) => money(r.totalRefund)],
  // Audit
  ["Reconciled to Stripe", (r) => text(r.paymentMethodKey === "stripe" ? (r.stripeReconciled ? "Yes" : "No") : "N/A")],
  ["Data Flags", (r) => text(r.flags.join(" | "))],
  ["Note", (r) => text(r.note)],
];

export const ITEMIZED_HEADER = ITEMIZED_COLUMNS.map(([h]) => h);

export function itemizedCsv(rows: ReportRow[]): string {
  return toCsv(ITEMIZED_HEADER, rows.map((r) => ITEMIZED_COLUMNS.map(([, f]) => f(r))));
}

// ── Financial summary CSV ───────────────────────────────────────────────────

export function summaryCsv(summary: ReportSummary, meta: { period: string; version: string; generatedAt: string; warnings: string[] }): string {
  const rows: Cell[][] = [
    [text("Report"), text("BingBing Jade — Financial Summary"), text(null), text(null)],
    [text("Period (America/Los_Angeles)"), text(meta.period), text(null), text(null)],
    [text("Version"), text(meta.version), text(null), text(null)],
    [text("Generated"), text(meta.generatedAt), text(null), text(null)],
    [text("Transactions in report"), num(summary.rowCount), text(null), text(null)],
    [text(null), text(null), text(null), text(null)],
  ];
  for (const m of summary.metrics) {
    rows.push([
      text(m.label),
      m.kind === "money" ? money(m.value) : num(m.value),
      num(m.unknown || null),
      text(m.hint ?? null),
    ]);
  }
  if (meta.warnings.length) {
    rows.push([text(null), text(null), text(null), text(null)]);
    for (const w of meta.warnings) rows.push([text("Data completeness warning"), text(w), text(null), text(null)]);
  }
  return toCsv(["Metric", "Value (USD unless noted)", "Rows Missing This Value", "Notes"], rows);
}

// ── Sales tax breakdown CSV ─────────────────────────────────────────────────

function geoCells(level: string, g: GeoRow): Cell[] {
  return [
    text(level), text(g.key), num(g.orders), money(g.revenueExTax), money(g.taxableSales), money(g.nontaxableSales),
    money(g.taxCollected), money(g.taxRefunded), money(g.netTax), num(g.unknownTaxRows || null), text(null), text(null),
  ];
}

export function taxBreakdownCsv(geo: GeoBreakdown): string {
  const rows: Cell[][] = [
    geoCells("Summary", { ...geo.washington, key: "Washington State" }),
    geoCells("Summary", geo.otherUs),
    geoCells("Summary", geo.international),
  ];
  if (geo.unknown.orders || geo.unknown.revenueExTax) rows.push(geoCells("Summary", geo.unknown));
  for (const s of geo.byState) rows.push(geoCells("US State", s));
  for (const c of geo.byCountry) rows.push(geoCells("Country", c));
  for (const j of geo.waJurisdictions) {
    rows.push([
      text("WA Jurisdiction"), text(j.jurisdiction), num(j.orders), text(null), money(j.taxableAmount), text(null),
      money(j.taxCollected), text(null), text(null), text(null), text(j.rate), text(j.taxableAmount === null ? "Taxable base not recorded for some orders" : null),
    ]);
  }
  return toCsv(
    [
      "Level", "Name", "Paid Orders", "Revenue Excl. Tax (net of refunds)", "Taxable Sales", "Nontaxable Sales",
      "Sales Tax Collected", "Sales Tax Refunded", "Net Sales Tax", "Rows With Unknown Tax", "Tax Rate", "Notes",
    ],
    rows
  );
}

// ── Tax-treatment review CSV (spec §13) ─────────────────────────────────────

export function taxReviewCsv(rows: ReportRow[]): string {
  const review = rows.filter((r) => r.flags.some((f) => f.startsWith("Tax review:")));
  return toCsv(
    [
      "Order ID", "Transaction Date", "Location", "Product Revenue", "Discount", "Shipping", "Shipping Insurance",
      "Customer Transaction Fee", "Sales Tax Collected", "Total Taxable Amount", "Tax Rate", "Issue(s)",
    ],
    review.map((r) => [
      text(r.orderNumber), text(d(r.transactionDate)), text(r.location), money(r.productRevenue), money(r.discount),
      money(r.shipping), money(r.insurance), money(r.customerFeeCharged), money(r.salesTax), money(r.taxableAmount),
      text(r.taxRate), text(r.flags.filter((f) => f.startsWith("Tax review:")).map((f) => f.replace("Tax review: ", "")).join(" | ")),
    ])
  );
}

export function csvFilename(kind: string, period: string, version: "all" | "excl-zelle"): string {
  const v = version === "excl-zelle" ? "-excl-zelle" : "";
  return `bingbing-jade-${kind}${v}-${period}.csv`;
}
