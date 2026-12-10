/**
 * Read-only tools for "Ask your inventory analyst".
 *
 * Each tool is a narrow function over the deterministic engine's output
 * (already loaded in memory for this request). No SQL, no database handle,
 * no write path exists here. Every result is recorded so the final answer's
 * figures and entity references can be verified against what the tools
 * actually returned.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { aggregate, agingReport, byCategory, SOURCING_METHOD_LABEL, type InvestmentSummary } from "../metrics";
import type { InvestmentDataset } from "../load";
import { assessDataQuality } from "../data-quality";
import { comparePeriods, isPeriodPreset, resolvePeriod } from "../periods";
import {
  buildInvestmentSnapshot, buildPortfolioSnapshot, buildTripSnapshot, collectNumbers, refId, sanitizeName,
  type BusinessTargets, type SnapshotEntity,
} from "./snapshot";

const SORTS = ["largest", "least_recovered", "best_recovered", "fastest_break_even", "slowest_break_even", "most_unlisted_capital", "most_capital_held", "newest"] as const;
const METHODS = ["any", "supplier_batch", "self_sourced_batch", "individual"] as const;
const PERIODS = ["all", "week", "month", "quarter", "year", "custom"] as const;

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object" as const, additionalProperties: false, properties, required });

export const ANALYST_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "get_portfolio_summary",
    description: "Portfolio-wide metrics, sourcing-method comparison, categories, aging, representative investments, sourcing trips, data-quality issues, and a like-for-like comparison for the chosen period.",
    input_schema: obj({ period: { type: "string", enum: [...PERIODS] }, custom_from: { type: "string", description: "YYYY-MM-DD when period=custom, else empty" }, custom_to: { type: "string", description: "YYYY-MM-DD when period=custom, else empty" } }, ["period", "custom_from", "custom_to"]),
    strict: true,
  },
  {
    name: "list_investments",
    description: "Ranked list of inventory investments (supplier batches, self-sourced batches, individual items) with recovery, break-even, listing and sell-through figures.",
    input_schema: obj({ sort_by: { type: "string", enum: [...SORTS] }, method: { type: "string", enum: [...METHODS] }, limit: { type: "integer", minimum: 1, maximum: 20 } }, ["sort_by", "method", "limit"]),
    strict: true,
  },
  {
    name: "get_investment_details",
    description: "Full detail for one investment: recovery timeline milestones, lifecycle durations, unit counts, reference points, data issues. ref is an entity ref like 'batch:<uuid>' or 'item:<uuid>'.",
    input_schema: obj({ ref: { type: "string" } }, ["ref"]),
    strict: true,
  },
  {
    name: "get_trip_details",
    description: "Sourcing trip detail: inventory-only vs full-trip recovery, travel costs, its investments, supplier-batch context. ref is 'trip:<uuid>'.",
    input_schema: obj({ ref: { type: "string" } }, ["ref"]),
    strict: true,
  },
  {
    name: "get_category_performance",
    description: "Per product category: units, sell-through, revenue, gross margin, median days to sell, unsold cost.",
    input_schema: obj({}, []),
    strict: true,
  },
  {
    name: "get_inventory_aging",
    description: "Unsold inventory by age, unlisted vs listed capital, stagnant listings, items bought but not listed.",
    input_schema: obj({}, []),
    strict: true,
  },
  {
    name: "compare_periods",
    description: "Sales-period and purchase-cohort metrics for a period to date vs the same elapsed length of the previous period, with stock levels at each period end.",
    input_schema: obj({ period: { type: "string", enum: ["week", "month", "quarter", "year", "custom"] }, custom_from: { type: "string" }, custom_to: { type: "string" } }, ["period", "custom_from", "custom_to"]),
    strict: true,
  },
  {
    name: "get_data_quality",
    description: "Known data gaps and which figures they make unreliable (e.g. understated COGS → overstated margins).",
    input_schema: obj({}, []),
    strict: true,
  },
];

export interface ToolSession {
  ds: InvestmentDataset;
  targets: BusinessTargets;
  /** Every number any tool returned — the universe of citable figures. */
  numbers: number[];
  /** Every entity any tool returned — the only refs the answer may cite. */
  entities: Record<string, SnapshotEntity & { route?: "supplier" | "self_sourced" }>;
}

const usd = (c: number | null | undefined) => (c === null || c === undefined ? null : Math.round(c) / 100);
const r1 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

function remember(session: ToolSession, result: unknown, entities: Record<string, SnapshotEntity>) {
  collectNumbers(result, session.numbers);
  for (const [k, e] of Object.entries(entities)) {
    const inv = session.ds.investments.find((i) => i.id === e.id);
    session.entities[k] = { ...e, route: inv?.method === "self_sourced_batch" ? "self_sourced" : inv?.method === "supplier_batch" ? "supplier" : undefined };
  }
}

function listInvestments(ds: InvestmentDataset, sort: (typeof SORTS)[number], method: (typeof METHODS)[number], limit: number) {
  let list = ds.investments.filter((i) => !i.archived && i.investmentCents > 0 && (method === "any" || i.method === method));
  const be = (i: InvestmentSummary) => i.recovery.daysReceivedToBreakEven ?? i.recovery.daysPurchaseToBreakEven;
  const sorters: Record<(typeof SORTS)[number], (a: InvestmentSummary, b: InvestmentSummary) => number> = {
    largest: (a, b) => b.investmentCents - a.investmentCents,
    least_recovered: (a, b) => (a.recovery.recoveryPct ?? 0) - (b.recovery.recoveryPct ?? 0),
    best_recovered: (a, b) => (b.recovery.recoveryPct ?? 0) - (a.recovery.recoveryPct ?? 0),
    fastest_break_even: (a, b) => (be(a) ?? Infinity) - (be(b) ?? Infinity),
    slowest_break_even: (a, b) => (be(b) ?? -1) - (be(a) ?? -1),
    most_unlisted_capital: (a, b) => b.unlistedCostCents - a.unlistedCostCents,
    most_capital_held: (a, b) => b.heldCapitalCents - a.heldCapitalCents,
    newest: (a, b) => (b.purchaseDate ?? "").localeCompare(a.purchaseDate ?? ""),
  };
  if (sort === "fastest_break_even" || sort === "slowest_break_even") list = list.filter((i) => i.recovery.firstBreakEvenDate);
  return list.sort(sorters[sort]).slice(0, Math.max(1, Math.min(20, limit)));
}

/** Execute one tool call. Unknown tools / bad refs return an explanatory error object, never throw. */
export function runTool(session: ToolSession, name: string, input: Record<string, unknown>): unknown {
  const { ds } = session;
  const live = ds.investments.filter((i) => !i.archived && i.investmentCents > 0);
  switch (name) {
    case "get_portfolio_summary": {
      const p = isPeriodPreset(input.period) ? input.period : "all";
      const spec = resolvePeriod(p, ds.today, { from: String(input.custom_from ?? ""), to: String(input.custom_to ?? "") });
      const snap = buildPortfolioSnapshot(ds, spec, session.targets);
      const result = { period: snap.period, metrics: snap.metrics, facts: snap.facts, data: snap.data, data_quality: snap.data_quality, targets: snap.targets };
      remember(session, result, snap.entities);
      return result;
    }
    case "list_investments": {
      const sort = (SORTS as readonly string[]).includes(String(input.sort_by)) ? (input.sort_by as (typeof SORTS)[number]) : "largest";
      const method = (METHODS as readonly string[]).includes(String(input.method)) ? (input.method as (typeof METHODS)[number]) : "any";
      const rows = listInvestments(ds, sort, method, Number(input.limit) || 10);
      const entities: Record<string, SnapshotEntity> = {};
      const result = rows.map((i) => {
        const ref = refId(i.method === "individual" ? "item" : "batch", i.id);
        entities[ref] = { type: i.method === "individual" ? "item" : "batch", id: i.id, name: sanitizeName(i.name) };
        return {
          ref, name: sanitizeName(i.name), method: SOURCING_METHOD_LABEL[i.method], purchase_date: i.purchaseDate, received_date: i.receivedDate,
          investment_usd: usd(i.investmentCents), net_proceeds_usd: usd(i.netProceedsCents), capital_recovery_pct: r1(i.recovery.recoveryPct),
          remaining_to_recover_usd: usd(i.recovery.remainingCents), recovery_status: i.recovery.status,
          days_received_to_break_even: i.recovery.daysReceivedToBreakEven !== null && i.recovery.daysReceivedToBreakEven >= 0 ? i.recovery.daysReceivedToBreakEven : null,
          days_purchase_to_break_even: i.recovery.daysPurchaseToBreakEven, items_purchased: i.itemsPurchased, items_ever_listed: i.itemsHistoricallyListed,
          items_sold: i.itemsSold, total_sell_through_pct: r1(i.sellThroughPct), listed_sell_through_pct: r1(i.listedSellThroughPct),
          gross_margin_pct: i.cogsUnderstated ? null : r1(i.realizedGrossMarginPct), cogs_understated: i.cogsUnderstated,
          capital_held_usd: usd(i.heldCapitalCents), unlisted_capital_usd: usd(i.unlistedCostCents),
        };
      });
      remember(session, result, entities);
      return { sort_by: sort, method, investments: result, note: sort.includes("break_even") ? "Only investments that have broken even are ranked by speed." : undefined };
    }
    case "get_investment_details": {
      const ref = String(input.ref ?? "");
      const m = /^(batch|item):([0-9a-f-]{36})$/i.exec(ref);
      if (!m) return { error: "Unknown ref. Use a ref like 'batch:<uuid>' from list_investments." };
      const snap = buildInvestmentSnapshot(ds, `${m[1]}:${m[2]}`, session.targets);
      if (!snap) return { error: "No investment with that ref." };
      const result = { metrics: snap.metrics, data: snap.data, data_quality: snap.data_quality };
      remember(session, result, snap.entities);
      return result;
    }
    case "get_trip_details": {
      const m = /^trip:([0-9a-f-]{36})$/i.exec(String(input.ref ?? ""));
      const snap = m ? buildTripSnapshot(ds, m[1], session.targets) : null;
      if (!snap) return { error: "No sourcing trip with that ref." };
      const result = { metrics: snap.metrics, data: snap.data, data_quality: snap.data_quality };
      remember(session, result, snap.entities);
      return result;
    }
    case "get_category_performance": {
      const result = byCategory(ds.items).map((c) => ({
        category: sanitizeName(c.category, 30), units: c.items, sold: c.sold, sell_through_pct: r1(c.sellThroughPct), cost_usd: usd(c.costCents),
        merchandise_revenue_usd: usd(c.realizedMerchandiseCents), gross_profit_usd: usd(c.realizedGrossProfitCents), gross_margin_pct: r1(c.realizedGrossMarginPct),
        median_days_to_sell: r1(c.medianDaysToSell), unsold_cost_usd: usd(c.remainingCostCents),
      }));
      remember(session, result, {});
      return { categories: result, note: "Margins include sold units whose batch cost may not be allocated yet. Check get_data_quality." };
    }
    case "get_inventory_aging": {
      const a = agingReport(ds.items);
      const result = {
        unsold_units: a.unsoldItems, unsold_capital_usd: usd(a.unsoldCostCents), unlisted_units: a.unlistedCount, unlisted_capital_usd: usd(a.unlistedCostCents),
        listed_unsold_units: a.listedUnsoldCount, listed_unsold_capital_usd: usd(a.listedUnsoldCostCents), median_age_days: r1(a.medianAgeDays),
        by_age_since_purchase: a.byPurchaseAge.map((b) => ({ bucket: b.label, units: b.count, capital_usd: usd(b.costCents) })),
        by_age_since_listing: a.byListingAge.map((b) => ({ bucket: b.label, units: b.count, capital_usd: usd(b.costCents) })),
        listed_over_90_days_without_sale: a.stagnantItemIds.length, bought_over_30_days_ago_not_listed: a.unlistedAgingItemIds.length,
      };
      remember(session, result, {});
      return result;
    }
    case "compare_periods": {
      const p = isPeriodPreset(input.period) && input.period !== "all" ? input.period : "month";
      const spec = resolvePeriod(p, ds.today, { from: String(input.custom_from ?? ""), to: String(input.custom_to ?? "") });
      const cmp = comparePeriods(ds.items, ds.investments, spec, ds.today);
      const snap = buildPortfolioSnapshot(ds, spec, session.targets);
      const result = { period: snap.period, comparison: (snap.data as Record<string, unknown>).period_comparison, caveats: cmp.caveats };
      remember(session, result, {});
      return result;
    }
    case "get_data_quality": {
      const dq = assessDataQuality({ investments: ds.investments, items: ds.items, trips: ds.tripSummaries, salesWarnings: ds.warnings });
      const entities: Record<string, SnapshotEntity> = {};
      const result = {
        reliability: dq.reliability,
        issues: dq.issues.map((i) => ({
          id: i.id, severity: i.severity, title: i.title, message: i.message, effects: i.effects, count: i.count,
          amount_usd: i.amountCents !== undefined ? usd(i.amountCents) : undefined,
          entity_refs: i.entities.slice(0, 10).map((e) => { const r = refId(e.type, e.id); entities[r] = { type: e.type, id: e.id, name: sanitizeName(e.name) }; return r; }),
        })),
        portfolio_note: `Portfolio capital recovery ${r1(aggregate(live).capitalRecoveryPct)}% can coexist with unrecovered individual investments.`,
      };
      remember(session, result, entities);
      return result;
    }
    default:
      return { error: `Unknown tool ${name}.` };
  }
}
