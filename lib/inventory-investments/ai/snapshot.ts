/**
 * Analytics snapshot — the ONLY data the AI analyst sees.
 *
 * Every number here comes from the deterministic engine (metrics.ts,
 * periods.ts, data-quality.ts). The model interprets; it never calculates.
 * Aggregates only: no customer names, emails, addresses, order contents,
 * payment details or documents. Admin-entered names/vendors are sanitized
 * and marked untrusted (they're data, never instructions).
 *
 * The snapshot hash fingerprints the financial content only — fields that
 * change merely because a day passed (ages, days elapsed, "as of") are
 * excluded, so an analysis goes stale when the data changes, not nightly.
 */

import { createHash } from "crypto";
import { aggregate, agingReport, byCategory, SOURCING_METHOD_LABEL, type InvestmentSummary, type TripSummary } from "../metrics";
import { BREAK_EVEN_BASES, daysBetween, type DurationStats } from "../recovery";
import { assessDataQuality, type DataQualityReport } from "../data-quality";
import { METRIC_DEFINITIONS, type MetricId } from "../metric-definitions";
import { comparePeriods, type PeriodComparison, type PeriodMetrics, type PeriodSpec } from "../periods";
import type { InvestmentDataset } from "../load";

export interface BusinessTargets {
  breakeven_days: number | null;
  gross_margin_pct: number | null;
  contribution_margin_pct: number | null;
  listing_prep_days: number | null;
  sell_through_pct: number | null;
  max_unsold_age_days: number | null;
  inventory_budget_usd: number | null;
}

export const EMPTY_TARGETS: BusinessTargets = {
  breakeven_days: null, gross_margin_pct: null, contribution_margin_pct: null, listing_prep_days: null,
  sell_through_pct: null, max_unsold_age_days: null, inventory_budget_usd: null,
};

export type MetricUnit = "usd" | "pct" | "days" | "count";
export interface SnapshotMetric { value: number | null; unit: MetricUnit; reliability: string }
export interface SnapshotEntity { type: "batch" | "item" | "trip"; id: string; name: string }

export interface AnalyticsSnapshot {
  kind: "portfolio" | "investment" | "trip";
  scope: string;
  as_of: string;
  currency: "USD";
  units_note: string;
  period: { label: string; key: string; current: PeriodSpec["current"]; previous: PeriodSpec["previous"] };
  metrics: Partial<Record<MetricId, SnapshotMetric>>;
  facts: Record<string, number | string | null>;
  definitions: Partial<Record<MetricId, { label: string; plain: string; how: string; limitations?: string }>>;
  data: Record<string, unknown>;
  data_quality: { id: string; severity: string; title: string; message: string; effects: string[]; count: number; amount_usd?: number; entity_refs: string[] }[];
  targets: Partial<BusinessTargets>;
  /** ref id ("batch:<uuid>") → entity. The only entities the model may reference. */
  entities: Record<string, SnapshotEntity>;
  fixed_caveats: string[];
}

const usd = (c: number | null | undefined) => (c === null || c === undefined ? null : Math.round(c) / 100);
const r1 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

/** Admin-entered text → inert, bounded string. */
export function sanitizeName(s: string | null | undefined, max = 80): string {
  return String(s ?? "")
    .replace(/[\u0000-\u001f\u007f<>`{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max) || "(unnamed)";
}

export const refId = (type: SnapshotEntity["type"], id: string) => `${type}:${id}`;
const invRef = (i: InvestmentSummary) => refId(i.method === "individual" ? "item" : "batch", i.id);

const FIXED_CAVEATS = [
  "Contribution and capital recovery are NOT company-wide net profit: rent, software, advertising, payroll and income tax are not included.",
  "Capital recovery describes inventory paying back its own cost. It does not show cash on hand, solvency, debts, tax owed or whether more purchases are affordable.",
  "Portfolio capital recovery can exceed 100% while individual investments are still unrecovered. Report both. This is expected, not an inconsistency.",
  "Realized figures come from recorded sales and refunds. Projected figures are estimates at current or planned prices.",
  "Sales tax collected is a liability, never revenue.",
];

function stats(s: DurationStats) {
  return { median_days: r1(s.median), avg_days: r1(s.avg), sample_size: s.n, missing_date: s.missing, before_start: s.beforeStart, still_pending: s.pending };
}

function periodBlock(p: PeriodMetrics) {
  return {
    window: p.window, days: p.days,
    sales_period: {
      merchandise_revenue_usd: usd(p.merchandiseRevenueCents), net_proceeds_usd: usd(p.netProceedsCents), refunds_usd: usd(p.refundsCents),
      units_sold: p.unitsSold, realized_cogs_usd: usd(p.realizedCogsCents), realized_gross_profit_usd: usd(p.realizedGrossProfitCents),
      gross_margin_pct: r1(p.grossMarginPct), realized_contribution_usd: usd(p.realizedContributionCents),
      median_days_to_sell: r1(p.medianDaysToSell), avg_days_to_sell: r1(p.avgDaysToSell),
      sell_through_of_starting_stock_pct: r1(p.sellThroughOfStartingStockPct), units_newly_listed: p.unitsListed,
      investments_reaching_break_even: p.breakEvens, median_days_purchase_to_break_even: r1(p.medianDaysToBreakEven),
    },
    purchase_cohort: { investments_purchased: p.cohortInvestments, capital_invested_usd: usd(p.cohortCapitalInvestedCents), units_purchased: p.cohortUnits },
    stock_at_period_end: p.asOfEnd && {
      date: p.asOfEnd.date, units_held: p.asOfEnd.unitsHeld, capital_held_usd: usd(p.asOfEnd.capitalHeldCents),
      listing_completion_pct: r1(p.asOfEnd.listingCompletionPct), median_unsold_age_days: r1(p.asOfEnd.medianAgeDays),
      unrecovered_investments: p.asOfEnd.unrecoveredInvestments,
    },
  };
}

function investmentRow(i: InvestmentSummary) {
  return {
    ref: invRef(i), name: sanitizeName(i.name), method: SOURCING_METHOD_LABEL[i.method],
    purchase_date: i.purchaseDate, received_date: i.receivedDate,
    investment_usd: usd(i.investmentCents), net_proceeds_usd: usd(i.netProceedsCents),
    capital_recovery_pct: r1(i.recovery.recoveryPct), remaining_to_recover_usd: usd(i.recovery.remainingCents),
    recovery_status: i.recovery.status, first_break_even: i.recovery.firstBreakEvenDate,
    days_purchase_to_break_even: i.recovery.daysPurchaseToBreakEven,
    days_received_to_break_even: i.recovery.daysReceivedToBreakEven !== null && i.recovery.daysReceivedToBreakEven >= 0 ? i.recovery.daysReceivedToBreakEven : null,
    investment_age_days: i.recovery.ageDays,
    items_purchased: i.itemsPurchased, items_linked: i.itemsLinked, items_ever_listed: i.itemsHistoricallyListed, items_sold: i.itemsSold,
    total_sell_through_pct: r1(i.sellThroughPct), listed_sell_through_pct: r1(i.listedSellThroughPct),
    realized_gross_margin_pct: i.cogsUnderstated ? null : r1(i.realizedGrossMarginPct),
    cogs_understated: i.cogsUnderstated,
    cost_allocation: i.allocation ? {
      status: i.allocation.status, completion_pct: r1(i.allocation.completionPct), provisional_costs: i.costProvisional,
      items_with_estimated_reference_price: i.allocation.estimatedReferenceCount, purchased_items_not_recorded: i.allocation.unrecordedUnits,
      recalculation_recommended: i.allocation.recalcRecommended,
    } : null,
    unallocated_cost_usd: usd(i.unallocatedCents), capital_held_usd: usd(i.heldCapitalCents),
    unlisted_capital_usd: usd(i.unlistedCostCents),
  };
}

function metricsBlock(agg: ReturnType<typeof aggregate>, dq: DataQualityReport): Partial<Record<MetricId, SnapshotMetric>> {
  const m = (id: MetricId, value: number | null, unit: MetricUnit): [MetricId, SnapshotMetric] => [id, { value, unit, reliability: dq.reliability[id] }];
  return Object.fromEntries([
    m("capital_invested", usd(agg.capitalInvestedCents), "usd"),
    m("merchandise_revenue", usd(agg.realizedMerchandiseCents), "usd"),
    m("adjusted_merchandise_revenue", usd(agg.adjustedMerchandiseCents), "usd"),
    m("realized_pricing_buffer", usd(agg.realizedBufferCents), "usd"),
    m("adjusted_investment_recovery", r1(agg.adjustedInvestmentRecoveryPct), "pct"),
    m("net_proceeds", usd(agg.netProceedsCents), "usd"),
    m("realized_cogs", usd(agg.realizedCogsCents), "usd"),
    m("realized_gross_profit", usd(agg.realizedGrossProfitCents), "usd"),
    m("gross_margin", r1(agg.realizedGrossMarginPct), "pct"),
    m("realized_contribution", usd(agg.realizedContributionCents), "usd"),
    m("contribution_margin", r1(agg.realizedContributionMarginPct), "pct"),
    m("capital_recovery", r1(agg.capitalRecoveryPct), "pct"),
    m("recovery_surplus", usd(Math.max(0, agg.netProceedsCents - agg.capitalInvestedCents)), "usd"),
    m("remaining_to_recover", usd(agg.remainingToRecoverCents), "usd"),
    m("inventory_at_cost", usd(agg.remainingCostCents), "usd"),
    m("unallocated_cost", usd(agg.unallocatedCents), "usd"),
    m("capital_held", usd(agg.heldCapitalCents), "usd"),
    m("roi", r1(agg.realizedRoiPct), "pct"),
    m("projected_retail", usd(agg.projectedRetailCents), "usd"),
    m("projected_contribution", usd(agg.projectedContributionCents), "usd"),
    m("breakeven_purchase", r1(agg.breakEven.purchase.median), "days"),
    m("breakeven_received", r1(agg.breakEven.received.median), "days"),
    m("breakeven_listed", r1(agg.breakEven.listed.median), "days"),
    m("days_to_sell", r1(agg.medianDaysToSell), "days"),
    m("sell_through", r1(agg.sellThroughPct), "pct"),
    m("listed_sell_through", r1(agg.listedSellThroughPct), "pct"),
    m("listing_completion", r1(agg.listingCompletionPct), "pct"),
    m("linking_completion", r1(agg.linkingCompletionPct), "pct"),
  ]);
}

function definitionsFor(ids: MetricId[]) {
  return Object.fromEntries(ids.map((id) => {
    const d = METRIC_DEFINITIONS[id] as { label: string; plain: string; how: string; limitations?: string };
    return [id, { label: d.label, plain: d.plain, how: d.how, ...(d.limitations ? { limitations: d.limitations } : {}) }];
  }));
}

function dqBlock(dq: DataQualityReport, entities: Record<string, SnapshotEntity>, scopeRefs?: Set<string>) {
  return dq.issues
    .map((i) => ({
      id: i.id, severity: i.severity, title: i.title, message: i.message, effects: i.effects, count: i.count, how_to_fix: i.fix.fix, informational: i.fix.informational ?? false,
      ...(i.amountCents !== undefined ? { amount_usd: usd(i.amountCents) as number } : {}),
      entity_refs: i.entities.map((e) => {
        const r = refId(e.type, e.id);
        entities[r] ??= { type: e.type, id: e.id, name: sanitizeName(e.name) };
        return r;
      }).filter((r) => !scopeRefs || scopeRefs.has(r)).slice(0, 12),
    }))
    .filter((i) => !scopeRefs || i.entity_refs.length > 0);
}

function cleanTargets(t: BusinessTargets): Partial<BusinessTargets> {
  return Object.fromEntries(Object.entries(t).filter(([, v]) => v !== null)) as Partial<BusinessTargets>;
}

export function buildPortfolioSnapshot(ds: InvestmentDataset, spec: PeriodSpec, targets: BusinessTargets): AnalyticsSnapshot {
  const live = ds.investments.filter((i) => !i.archived && i.investmentCents > 0);
  const agg = aggregate(live);
  const dq = assessDataQuality({ investments: ds.investments, items: ds.items, trips: ds.tripSummaries, salesWarnings: ds.warnings });
  const aging = agingReport(ds.items);
  const cmp: PeriodComparison = comparePeriods(ds.items, ds.investments, spec, ds.today);
  const entities: Record<string, SnapshotEntity> = {};
  const addEntity = (i: InvestmentSummary) => { const r = invRef(i); entities[r] = { type: i.method === "individual" ? "item" : "batch", id: i.id, name: sanitizeName(i.name) }; return r; };

  // Representative investments: largest, slowest to recover, best recovered, highest unrecovered.
  const pick = new Map<string, InvestmentSummary>();
  const take = (list: InvestmentSummary[], n: number) => list.slice(0, n).forEach((i) => pick.set(i.key, i));
  take([...live].sort((a, b) => b.investmentCents - a.investmentCents), 8);
  take([...live].filter((i) => !i.recovery.recovered).sort((a, b) => b.recovery.remainingCents - a.recovery.remainingCents), 8);
  take([...live].filter((i) => i.recovery.recovered).sort((a, b) => (b.recovery.recoveryPct ?? 0) - (a.recovery.recoveryPct ?? 0)), 6);
  take([...live].filter((i) => i.unlistedCostCents > 0).sort((a, b) => b.unlistedCostCents - a.unlistedCostCents), 6);
  const invRows = [...pick.values()].slice(0, 25).map((i) => { addEntity(i); return investmentRow(i); });

  const methods = (["supplier_batch", "self_sourced_batch", "individual"] as const).map((m) => {
    const a = aggregate(live.filter((i) => i.method === m));
    return {
      method: SOURCING_METHOD_LABEL[m], investments: a.investments, capital_invested_usd: usd(a.capitalInvestedCents),
      merchandise_revenue_usd: usd(a.realizedMerchandiseCents), net_proceeds_usd: usd(a.netProceedsCents),
      gross_margin_pct: r1(a.realizedGrossMarginPct), cogs_understated_investments: a.cogsUnderstatedCount,
      capital_recovery_pct: r1(a.capitalRecoveryPct), total_sell_through_pct: r1(a.sellThroughPct),
      listed_sell_through_pct: r1(a.listedSellThroughPct), listing_completion_pct: r1(a.listingCompletionPct),
      break_even_received: stats(a.breakEven.received), break_even_purchase: stats(a.breakEven.purchase),
      capital_held_usd: usd(a.heldCapitalCents), remaining_to_recover_usd: usd(a.remainingToRecoverCents),
    };
  }).filter((m) => m.investments > 0);

  const tripRows = ds.tripSummaries.filter((t) => !t.trip.archived_at).map((t) => {
    entities[refId("trip", t.trip.id)] = { type: "trip", id: t.trip.id, name: sanitizeName(t.trip.name) };
    return tripRow(t, ds.today);
  });

  const snapshot: AnalyticsSnapshot = {
    kind: "portfolio",
    scope: "portfolio",
    as_of: ds.today,
    currency: "USD",
    units_note: "Money in US dollars. pct = percent. days = calendar days. Durations are medians unless named avg.",
    period: { label: spec.label, key: spec.key, current: spec.current, previous: spec.previous },
    metrics: metricsBlock(agg, dq),
    facts: {
      investments: agg.investments, investments_recovered: agg.recoveredCount, investments_not_recovered: agg.unrecoveredCount,
      investments_recovery_reversed: agg.reversedCount, items_purchased: agg.itemsPurchased, items_linked: agg.itemsLinked,
      items_unlinked: agg.itemsUnlinked, items_ever_listed: agg.itemsHistoricallyListed, items_sold: agg.itemsSold,
      items_sold_without_listing: agg.itemsSoldWithoutListing, items_cost_allocation_pending: agg.itemsCostPending,
      unlisted_capital_usd: usd(agg.unlistedCostCents), listed_unsold_capital_usd: usd(agg.listedUnsoldCostCents),
      pending_selling_expense_usd: usd(agg.pendingSellingExpenseCents), written_off_usd: usd(agg.writtenOffCents),
      investments_with_understated_cogs: agg.cogsUnderstatedCount, investments_missing_received_date: agg.missingReceivedCount,
      investments_with_provisional_costs: agg.costProvisionalCount,
      supplier_batches_cost_allocation_unallocated: agg.allocationStatusCounts.unallocated,
      supplier_batches_cost_allocation_provisional: agg.allocationStatusCounts.provisional,
      supplier_batches_cost_allocation_finalized: agg.allocationStatusCounts.finalized,
      supplier_batches_cost_allocation_locked: agg.allocationStatusCounts.locked,
      median_unrecovered_investment_age_days: r1(agg.unrecoveredAges.length ? [...agg.unrecoveredAges].sort((a, b) => a - b)[Math.floor(agg.unrecoveredAges.length / 2)] : null),
    },
    definitions: definitionsFor(Object.keys(METRIC_DEFINITIONS) as MetricId[]),
    data: {
      break_even_by_basis: Object.fromEntries(BREAK_EVEN_BASES.map((b) => [b, stats(agg.breakEven[b])])),
      listing_prep_received_to_listed_per_unit: stats(agg.receivedToListed),
      selling_time_listed_to_sold_per_unit: stats(agg.listedToSold),
      sourcing_methods: methods,
      categories: byCategory(ds.items).slice(0, 10).map((c) => ({
        category: sanitizeName(c.category, 30), units: c.items, sold: c.sold, sell_through_pct: r1(c.sellThroughPct),
        merchandise_revenue_usd: usd(c.realizedMerchandiseCents), gross_margin_pct: r1(c.realizedGrossMarginPct),
        median_days_to_sell: r1(c.medianDaysToSell), unsold_cost_usd: usd(c.remainingCostCents),
      })),
      inventory_aging: {
        unsold_units: aging.unsoldItems, unsold_capital_usd: usd(aging.unsoldCostCents),
        unlisted_units: aging.unlistedCount, unlisted_capital_usd: usd(aging.unlistedCostCents),
        listed_unsold_units: aging.listedUnsoldCount, listed_unsold_capital_usd: usd(aging.listedUnsoldCostCents),
        median_age_days: r1(aging.medianAgeDays),
        by_age_since_purchase: aging.byPurchaseAge.map((b) => ({ bucket: b.label, units: b.count, capital_usd: usd(b.costCents) })),
        listed_over_90_days_without_sale: aging.stagnantItemIds.length,
        bought_over_30_days_ago_not_listed: aging.unlistedAgingItemIds.length,
      },
      investments: invRows,
      sourcing_trips: tripRows,
      period_comparison: { current: periodBlock(cmp.current), previous: cmp.previous ? periodBlock(cmp.previous) : null, caveats: cmp.caveats },
    },
    data_quality: [],
    targets: cleanTargets(targets),
    entities,
    fixed_caveats: FIXED_CAVEATS,
  };
  snapshot.data_quality = dqBlock(dq, snapshot.entities);
  return snapshot;
}

function tripRow(t: TripSummary, today: string) {
  const ended = t.trip.end_date ?? t.trip.start_date;
  return {
    ref: refId("trip", t.trip.id), name: sanitizeName(t.trip.name), start_date: t.trip.start_date, end_date: t.trip.end_date,
    days_since_trip_ended: ended ? daysBetween(ended, today) : null,
    inventory_investment_usd: usd(t.inventoryInvestmentCents), travel_expenses_usd: usd(t.travelExpenseCents),
    total_trip_investment_usd: usd(t.totalTripInvestmentCents),
    inventory_recovery_pct: r1(t.inventoryRecovery.recoveryPct), full_trip_recovery_pct: r1(t.fullTripRecovery.recoveryPct),
    inventory_break_even: t.inventoryRecovery.firstBreakEvenDate, full_trip_break_even: t.fullTripRecovery.firstBreakEvenDate,
    trip_roi_pct: r1(t.tripRoiPct), items_purchased: t.metrics.itemsPurchased, items_sold: t.metrics.itemsSold,
    listing_completion_pct: r1(t.metrics.listingCompletionPct),
  };
}

/** One investment (batch or individual item) with its units and portfolio reference points. */
export function buildInvestmentSnapshot(ds: InvestmentDataset, key: string, targets: BusinessTargets): AnalyticsSnapshot | null {
  const inv = ds.investments.find((i) => i.key === key);
  if (!inv) return null;
  const units = ds.items.filter((i) => inv.itemIds.includes(i.id) && !i.archived);
  const dq = assessDataQuality({ investments: [inv], items: units, trips: [], salesWarnings: ds.warnings });
  const agg = aggregate([inv]);
  const live = ds.investments.filter((i) => !i.archived && i.investmentCents > 0);
  const peers = aggregate(live.filter((i) => i.method === inv.method));
  const portfolio = aggregate(live);
  const entities: Record<string, SnapshotEntity> = { [invRef(inv)]: { type: inv.method === "individual" ? "item" : "batch", id: inv.id, name: sanitizeName(inv.name) } };
  const r = inv.recovery;
  const snapshot: AnalyticsSnapshot = {
    kind: "investment",
    scope: invRef(inv),
    as_of: ds.today,
    currency: "USD",
    units_note: "Money in US dollars. pct = percent. days = calendar days.",
    period: { label: "Since purchase", key: "lifetime", current: null, previous: null },
    metrics: metricsBlock(agg, dq),
    facts: {},
    definitions: definitionsFor(Object.keys(METRIC_DEFINITIONS) as MetricId[]),
    data: {
      investment: investmentRow(inv),
      milestones: inv.milestones,
      recovery: {
        status: r.status, first_break_even: r.firstBreakEvenDate, reversed_on: r.reversedDate, latest_recovery: r.latestRecoveryDate,
        days_purchase_to_break_even: r.daysPurchaseToBreakEven,
        days_received_to_break_even: r.recoveredBeforeReceipt ? "recovered before receipt" : r.daysReceivedToBreakEven,
        days_listed_to_break_even: r.recoveredBeforeListing ? "recovered before listing" : r.daysAvailableToBreakEven,
        days_since_received_if_not_recovered: r.recovered ? null : r.daysSinceReceived,
        units_sold_at_break_even: r.unitsSoldAtBreakEven, incomplete_dates: r.incomplete,
      },
      lifecycle_per_unit: {
        purchase_to_received_days: inv.receivedDate && inv.purchaseDate ? daysBetween(inv.purchaseDate, inv.receivedDate) : null,
        received_to_listed: stats(agg.receivedToListed), listed_to_sold: stats(agg.listedToSold),
      },
      unit_summary: {
        purchased: inv.itemsPurchased, recorded: inv.itemsRecorded, linked: inv.itemsLinked, unlinked: inv.itemsUnlinked,
        ever_listed: inv.itemsHistoricallyListed, sold: inv.itemsSold, sold_without_listing: inv.itemsSoldWithoutListing,
        cost_allocation_pending: inv.itemsCostPending, not_yet_recorded: inv.missingItems,
        unlisted_capital_usd: usd(inv.unlistedCostCents), listed_unsold_capital_usd: usd(inv.listedUnsoldCostCents),
        pending_selling_expense_usd: usd(inv.pendingSellingExpenseCents),
      },
      reference_points: {
        note: "Medians of other investments for context. Not targets, and not an industry benchmark.",
        same_method: { method: SOURCING_METHOD_LABEL[inv.method], investments: peers.investments, break_even_received: stats(peers.breakEven.received), break_even_purchase: stats(peers.breakEven.purchase), total_sell_through_pct: r1(peers.sellThroughPct), listing_completion_pct: r1(peers.listingCompletionPct) },
        portfolio: { investments: portfolio.investments, break_even_received: stats(portfolio.breakEven.received), total_sell_through_pct: r1(portfolio.sellThroughPct) },
      },
      partner_payments: inv.method === "supplier_batch" ? { received_usd: usd(inv.partnerPaymentInCents), paid_back_usd: usd(inv.partnerPaymentOutCents), note: "Partner money is not sales revenue or inventory cost." } : null,
    },
    data_quality: [],
    targets: cleanTargets(targets),
    entities,
    fixed_caveats: FIXED_CAVEATS,
  };
  snapshot.data_quality = dqBlock(dq, snapshot.entities);
  return snapshot;
}

export function buildTripSnapshot(ds: InvestmentDataset, tripId: string, targets: BusinessTargets): AnalyticsSnapshot | null {
  const t = ds.tripSummaries.find((x) => x.trip.id === tripId);
  if (!t) return null;
  const invs = ds.investments.filter((i) => t.investmentIds.includes(i.key));
  const units = ds.items.filter((i) => invs.some((v) => v.itemIds.includes(i.id)) && !i.archived);
  const dq = assessDataQuality({ investments: invs, items: units, trips: [t], salesWarnings: ds.warnings });
  const entities: Record<string, SnapshotEntity> = { [refId("trip", t.trip.id)]: { type: "trip", id: t.trip.id, name: sanitizeName(t.trip.name) } };
  invs.forEach((i) => { entities[invRef(i)] = { type: i.method === "individual" ? "item" : "batch", id: i.id, name: sanitizeName(i.name) }; });
  const supplier = aggregate(ds.investments.filter((i) => !i.archived && i.method === "supplier_batch" && i.investmentCents > 0));
  const snapshot: AnalyticsSnapshot = {
    kind: "trip",
    scope: refId("trip", t.trip.id),
    as_of: ds.today,
    currency: "USD",
    units_note: "Money in US dollars. pct = percent. days = calendar days.",
    period: { label: "Since the trip", key: "lifetime", current: null, previous: null },
    metrics: metricsBlock(t.metrics, dq),
    facts: {},
    definitions: definitionsFor(Object.keys(METRIC_DEFINITIONS) as MetricId[]),
    data: {
      trip: tripRow(t, ds.today),
      expense_types_usd: Object.fromEntries(Object.entries(t.expenseTypes).map(([k, v]) => [k, usd(v)])),
      personal_portion_excluded_usd: usd(t.personalPortionCents),
      inventory_recovery: { pct: r1(t.inventoryRecovery.recoveryPct), first_break_even: t.inventoryRecovery.firstBreakEvenDate, days_trip_start_to_break_even: t.inventoryRecovery.daysPurchaseToBreakEven },
      full_trip_recovery: { pct: r1(t.fullTripRecovery.recoveryPct), first_break_even: t.fullTripRecovery.firstBreakEvenDate, days_trip_start_to_break_even: t.fullTripRecovery.daysPurchaseToBreakEven },
      investments: invs.map(investmentRow),
      market_exposure_note: "If the trip ended recently or most items aren't listed yet, judge it as early-stage, not as a success or failure.",
      supplier_batches_for_context: { capital_recovery_pct: r1(supplier.capitalRecoveryPct), total_sell_through_pct: r1(supplier.sellThroughPct), break_even_received: stats(supplier.breakEven.received) },
    },
    data_quality: [],
    targets: cleanTargets(targets),
    entities,
    fixed_caveats: FIXED_CAVEATS,
  };
  snapshot.data_quality = dqBlock(dq, snapshot.entities);
  return snapshot;
}

// ── Fingerprint ──────────────────────────────────────────────────────────

const VOLATILE_KEY = /(^as_of$|age_days|days_since|_age$|^date$|still_pending|investment_age)/;

function stableClone(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stableClone);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>).sort()
        .filter((k) => !VOLATILE_KEY.test(k))
        .map((k) => [k, stableClone((v as Record<string, unknown>)[k])])
    );
  }
  return v;
}

/** Hash of the financial content (day-to-day ageing excluded). */
export function snapshotHash(s: AnalyticsSnapshot): string {
  const { definitions: _d, fixed_caveats: _c, ...rest } = s;
  void _d; void _c;
  return createHash("sha256").update(JSON.stringify(stableClone(rest))).digest("hex").slice(0, 32);
}

/** Every number in the snapshot — the universe of figures the model may cite. */
export function collectNumbers(v: unknown, out: number[] = []): number[] {
  if (typeof v === "number" && Number.isFinite(v)) out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectNumbers(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectNumbers(x, out));
  return out;
}
