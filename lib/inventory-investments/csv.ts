/**
 * CSV exports for Inventory Investments. Reuses the Sales & Tax CSV writer
 * (lib/sales-report/csv.ts): UTF-8 BOM, CRLF, RFC 4180 quoting, money as
 * plain decimals, and formula-injection escaping on every text cell.
 */

import { toCsv, type Cell } from "@/lib/sales-report/csv";
import { ITEM_STATUS_LABEL, SOURCING_METHOD_LABEL, type ComputedItem, type InvestmentSummary } from "./metrics";
import type { Cents } from "./money";
import { breakEvenDuration, BREAK_EVEN_BASES, BREAK_EVEN_BASIS_LABEL, type BreakEvenBasis, type RecoveryResult } from "./recovery";

/** Break-even duration as a CSV cell: days, or an explicit reason — never a fake 0. */
function beCell(r: RecoveryResult, basis: BreakEvenBasis): Cell {
  const d = breakEvenDuration(r, basis);
  if (d.kind === "days") return { t: "num", v: d.days };
  return { t: "text", v: d.kind === "before_start" ? (basis === "received" ? "Recovered before receipt" : "Recovered before listing") : d.kind === "missing_date" ? "N/A (date missing)" : "Not recovered" };
}

const t = (v: string | null | undefined): Cell => ({ t: "text", v });
const m = (v: Cents | null): Cell => ({ t: "money", v });
const n = (v: number | null): Cell => ({ t: "num", v: v === null ? null : Math.round(v * 100) / 100 });

const ITEM_HEADER = [
  "Inventory ID", "Item", "Category", "Sourcing Method", "Batch ID", "Trip ID", "Purchase Date", "Received Date",
  "Country", "Vendor", "Purchase Currency", "Original Amount", "Exchange Rate (per USD)", "Converted USD Cost",
  "Cost Basis", "USD Goods Cost", "Allocated Shared Cost", "Capitalized Item Expenses", "Landed Cost",
  "Selling Expenses", "Status", "Linked Product", "Product Public ID", "Listed Date", "Listed Date Estimated",
  "Sold Without Listing", "Received Date Source", "Purchase → Received Days", "Received → Listed Days", "Listed → Sold Days",
  "Received → Sold Days", "Planned Retail",
  "Current Price", "Gross Merchandise Revenue", "Realized Merchandise Revenue", "Fee Adjustment",
  "Disposition Recovery", "Net Attributable Proceeds", "Realized COGS", "Realized Gross Profit",
  "Realized Contribution", "First Sale Date", "Days to Sell", "Days Since Purchase", "Certificate",
  "Disposition", "Archived", "Data Incomplete",
];

export function itemsCsv(items: ComputedItem[]): string {
  return toCsv(ITEM_HEADER, items.map((i) => [
    t(i.code), t(i.name), t(i.category), t(SOURCING_METHOD_LABEL[i.method]), t(i.batchId), t(i.tripId),
    t(i.purchaseDate), t(i.receivedDate), t(i.country), t(i.vendor), t(i.currency),
    { t: "num", v: i.originalAmount }, { t: "num", v: i.exchangeRate }, m(i.convertedCents),
    t(i.costBasis), m(i.goodsCents), m(i.sharedCents), m(i.directCapCents), m(i.landedCents),
    m(i.sellingExpenseCents), t(ITEM_STATUS_LABEL[i.status]), t(i.productName), t(i.productPublicId),
    t(i.listedDate), t(i.listedDate ? (i.listedDateEstimated ? "Yes" : "No") : null), t(i.soldWithoutListing ? "Yes" : "No"),
    t(i.receivedDateSource), n(i.daysPurchaseToReceived), n(i.daysReceivedToListed), n(i.daysListedToSold), n(i.daysReceivedToSold),
    m(i.plannedRetailCents), m(i.currentPriceCents), m(i.grossMerchandiseCents),
    m(i.realizedMerchandiseCents), m(i.feeAdjustmentCents), m(i.dispositionRecoveryCents), m(i.netProceedsCents),
    m(i.realizedCogsCents), m(i.realizedGrossProfitCents), m(i.realizedContributionCents), t(i.firstSaleDate),
    n(i.daysToSell), n(i.daysSincePurchase), t(i.certificateId), t(i.disposition), t(i.archived ? "Yes" : "No"),
    t(i.incomplete ? "Yes" : "No"),
  ]));
}

const investmentHeader = (basis: BreakEvenBasis) => [
  `Headline Days to Break-Even (${BREAK_EVEN_BASIS_LABEL[basis]})`, ...INVESTMENT_HEADER,
  "Received Date", "Received Date Source", "First Listed Estimated", "50% Listed Date", "100% Listed Date", "Sold Out Date",
  ...BREAK_EVEN_BASES.map((b) => `${BREAK_EVEN_BASIS_LABEL[b]} (days)`),
  "Items Ever Listed", "Listing Completion %", "Listed Sell-Through %", "Sold Without Listing", "Unlisted at Cost", "Listed Unsold at Cost",
  "Cost Allocation Status", "Allocation Completion %", "Estimated Reference Prices", "Costs Provisional",
];

const INVESTMENT_HEADER = [
  "Investment", "Code", "Sourcing Method", "Vendor", "Country", "Trip ID", "Purchase Date", "First Listed",
  "Items Purchased", "Items Recorded", "Items Sold", "Items Unlisted", "Sell-Through %", "Total Investment",
  "Shared Costs", "Unallocated Cost", "Gross Merchandise Revenue", "Realized Merchandise Revenue",
  "Net Attributable Proceeds", "Realized COGS", "Realized Gross Profit", "Realized Gross Margin %",
  "Realized Contribution", "Realized Contribution Margin %", "Realized ROI %", "Remaining Inventory at Cost",
  "Written Off at Cost", "Projected Retail Value", "Projected Contribution", "Capital Recovery %",
  "Remaining to Recover", "Recovery Surplus / Deficit", "Recovery Status", "First Break-Even Date",
  "Days Purchase → Break-Even", "Days Listed → Break-Even", "Reversed On", "Partner Payments In",
  "Payments to Partner", "Archived", "Data Incomplete",
];

export function investmentsCsv(list: InvestmentSummary[], basis: BreakEvenBasis = "received"): string {
  return toCsv(investmentHeader(basis), list.map((i) => [
    beCell(i.recovery, basis),
    t(i.name), t(i.code), t(SOURCING_METHOD_LABEL[i.method]), t(i.vendor), t(i.country), t(i.tripId),
    t(i.purchaseDate), t(i.availableDate), n(i.itemsPurchased), n(i.itemsRecorded), n(i.itemsSold), n(i.itemsUnlisted),
    n(i.sellThroughPct), m(i.investmentCents), m(i.sharedTotalCents), m(i.unallocatedCents), m(i.grossMerchandiseCents),
    m(i.realizedMerchandiseCents), m(i.netProceedsCents), m(i.realizedCogsCents), m(i.realizedGrossProfitCents),
    n(i.realizedGrossMarginPct), m(i.realizedContributionCents), n(i.realizedContributionMarginPct), n(i.realizedRoiPct),
    m(i.remainingCostCents), m(i.writtenOffCents), m(i.projectedRetailCents), m(i.projectedContributionCents),
    n(i.recovery.recoveryPct), m(i.recovery.remainingCents), m(i.recovery.surplusCents), t(i.recovery.status),
    t(i.recovery.firstBreakEvenDate), n(i.recovery.daysPurchaseToBreakEven), n(i.recovery.daysAvailableToBreakEven),
    t(i.recovery.reversedDate), m(i.partnerPaymentInCents), m(i.partnerPaymentOutCents), t(i.archived ? "Yes" : "No"),
    t(i.incomplete ? "Yes" : "No"),
    t(i.receivedDate), t(i.receivedDateSource), t(i.milestones.firstListed ? (i.milestones.firstListedEstimated ? "Yes" : "No") : null),
    t(i.milestones.listed50), t(i.milestones.listed100), t(i.milestones.soldOut),
    ...BREAK_EVEN_BASES.map((b) => beCell(i.recovery, b)),
    n(i.itemsHistoricallyListed), n(i.listingCompletionPct), n(i.listedSellThroughPct), n(i.itemsSoldWithoutListing),
    m(i.unlistedCostCents), m(i.listedUnsoldCostCents),
    t(i.allocation?.status ?? null), n(i.allocation?.completionPct ?? null), n(i.allocation?.estimatedReferenceCount ?? null),
    t(i.costProvisional ? "Yes" : "No"),
  ]));
}

/** Template for CSV import into bulk entry. */
export const IMPORT_TEMPLATE_HEADER = [
  "item_name", "category", "purchase_price_original", "purchase_currency", "exchange_rate", "actual_usd_cost",
  "purchase_date", "vendor", "country", "planned_retail_price_usd", "certificate_id", "notes",
];

export function importTemplateCsv(): string {
  return toCsv(IMPORT_TEMPLATE_HEADER, [[
    t("Lavender bangle 56mm"), t("bangle"), { t: "num", v: 1200 }, t("CNY"), { t: "num", v: 6.45 }, m(null),
    t("2026-11-12"), t("Pingzhou market"), t("China"), m(59900), t("NGTC-000000"), t(""),
  ]]);
}
