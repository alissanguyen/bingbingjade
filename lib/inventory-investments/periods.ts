/**
 * Historical period analysis — deterministic, from dated events in the
 * shared engine's output. The AI analyst only explains these numbers.
 *
 * Comparisons are like-for-like: a period-to-date is compared with the
 * previous period's SAME elapsed length (Dec 1–6 vs Nov 1–6), never a
 * partial period against a completed one.
 *
 * Two semantics, never mixed:
 *   sales period     money and sales events dated inside the window
 *   purchase cohort  inventory purchased inside the window
 * Stock state (units held, capital held, listing completion, age) is
 * reconstructed "as of" each window end from recorded dates.
 */

import type { ComputedItem, InvestmentSummary } from "./metrics";
import { daysBetween, median, mean, toYmd } from "./recovery";
import type { Cents } from "./money";

export const PERIOD_PRESETS = ["week", "month", "quarter", "year", "all", "custom"] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

export interface DateWindow { from: string; to: string }

export interface PeriodSpec {
  preset: PeriodPreset;
  current: DateWindow | null; // null = all time
  previous: DateWindow | null;
  /** True when the current window ends today (period-to-date). */
  toDate: boolean;
  label: string;
  key: string;
}

const ymd = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const shift = (d: string, days: number) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + days); return t.toISOString().slice(0, 10); };

export function isPeriodPreset(v: unknown): v is PeriodPreset {
  return typeof v === "string" && (PERIOD_PRESETS as readonly string[]).includes(v);
}

export function resolvePeriod(preset: PeriodPreset, today: string, custom?: { from?: string | null; to?: string | null }): PeriodSpec {
  const y = +today.slice(0, 4), m = +today.slice(5, 7), d = +today.slice(8, 10);
  let from: string;
  let prevFrom: string;
  switch (preset) {
    case "all":
      return { preset, current: null, previous: null, toDate: true, label: "All time", key: "all" };
    case "week": {
      const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
      from = shift(today, -dow);
      prevFrom = shift(from, -7);
      break;
    }
    case "month":
      from = ymd(y, m, 1);
      prevFrom = ymd(y, m - 1, 1);
      break;
    case "quarter": {
      const qm = Math.floor((m - 1) / 3) * 3 + 1;
      from = ymd(y, qm, 1);
      prevFrom = ymd(y, qm - 3, 1);
      break;
    }
    case "year":
      from = ymd(y, 1, 1);
      prevFrom = ymd(y - 1, 1, 1);
      break;
    case "custom": {
      const f = custom?.from && /^\d{4}-\d{2}-\d{2}$/.test(custom.from) ? custom.from : null;
      const t = custom?.to && /^\d{4}-\d{2}-\d{2}$/.test(custom.to) ? custom.to : today;
      if (!f || f > t) return resolvePeriod("all", today);
      const len = daysBetween(f, t) as number;
      const pTo = shift(f, -1);
      return {
        preset, current: { from: f, to: t }, previous: { from: shift(pTo, -len), to: pTo },
        toDate: t >= today, label: `${f} – ${t}`, key: `custom:${f}..${t}`,
      };
    }
  }
  const elapsed = daysBetween(from, today) as number;
  // Same elapsed length in the previous period, capped at that period's end.
  const prevEnd = shift(from, -1);
  let prevTo = shift(prevFrom, elapsed);
  if (prevTo > prevEnd) prevTo = prevEnd;
  void d;
  const names: Record<string, string> = { week: "This week", month: "This month", quarter: "This quarter", year: "This year" };
  return { preset, current: { from, to: today }, previous: { from: prevFrom, to: prevTo }, toDate: true, label: `${names[preset]} to date`, key: preset };
}

const inWin = (d: string | null, w: DateWindow | null) => !!d && (!w || (toYmd(d) >= w.from && toYmd(d) <= w.to));

export interface PeriodMetrics {
  window: DateWindow | null;
  days: number | null;
  // Sales-period (events dated in the window)
  merchandiseRevenueCents: Cents;
  netProceedsCents: Cents;
  refundsCents: Cents;
  unitsSold: number;
  realizedCogsCents: Cents;
  realizedGrossProfitCents: Cents;
  grossMarginPct: number | null;
  realizedContributionCents: Cents;
  medianDaysToSell: number | null;
  avgDaysToSell: number | null;
  sellThroughOfStartingStockPct: number | null;
  unitsListed: number;
  // Purchase cohort (bought in the window)
  cohortInvestments: number;
  cohortCapitalInvestedCents: Cents;
  cohortUnits: number;
  // Investments that broke even inside the window
  breakEvens: number;
  medianDaysToBreakEven: number | null;
  avgDaysToBreakEven: number | null;
  // Stock state as of window end (reconstructed from dates)
  asOfEnd: StockState | null;
}

export interface StockState {
  date: string;
  unitsHeld: number;
  capitalHeldCents: Cents;
  listingCompletionPct: number | null;
  medianAgeDays: number | null;
  unrecoveredInvestments: number;
}

/** Unit state at a past date, from recorded dates (returns/dispositions are as of today). */
export function stockAsOf(items: ComputedItem[], investments: InvestmentSummary[], date: string): StockState {
  const owned = items.filter((i) => !i.archived && i.purchaseDate && i.purchaseDate <= date);
  const held = owned.filter((i) => !(i.saleDate && i.saleDate <= date) && !(i.dispositionDate && i.dispositionDate <= date));
  const listed = owned.filter((i) => i.listedDate && i.listedDate <= date);
  const ages = held.map((i) => daysBetween(i.purchaseDate, date)).filter((x): x is number => x !== null);
  const unrecovered = investments.filter((v) => !v.archived && v.investmentCents > 0 && v.purchaseDate && v.purchaseDate <= date)
    .filter((v) => {
      const cum = v.recovery.timeline.filter((p) => p.date <= date).reduce((s, p) => s + p.amountCents, 0);
      return cum < v.investmentCents;
    }).length;
  return {
    date,
    unitsHeld: held.length,
    capitalHeldCents: held.reduce((s, i) => s + i.capitalCents, 0),
    listingCompletionPct: owned.length ? (listed.length / owned.length) * 100 : null,
    medianAgeDays: median(ages),
    unrecoveredInvestments: unrecovered,
  };
}

export function periodMetrics(items: ComputedItem[], investments: InvestmentSummary[], w: DateWindow | null, today: string): PeriodMetrics {
  const live = items.filter((i) => !i.archived);
  let merch = 0, proceeds = 0, refunds = 0, units = 0;
  for (const it of live) for (const e of it.events) {
    if (!inWin(e.date, w)) continue;
    merch += e.merchandiseCents;
    proceeds += e.proceedsCents;
    if (e.kind === "refund" || e.kind === "chargeback") refunds += e.merchandiseCents;
  }
  // Units whose standing sale is dated in the window (a resold unit counts once).
  const soldIn = live.filter((i) => i.status === "sold" && inWin(i.saleDate, w));
  units = soldIn.length;
  const cogs = soldIn.reduce((s, i) => s + i.realizedCogsCents, 0);
  const selling = soldIn.reduce((s, i) => s + i.sellingExpenseCents, 0);
  const dts = soldIn.map((i) => i.daysToSell).filter((x): x is number => x !== null);
  const startStock = w ? live.filter((i) => i.purchaseDate && i.purchaseDate < w.from && !(i.saleDate && i.saleDate < w.from)).length : null;
  const soldFromStart = w ? soldIn.filter((i) => i.purchaseDate && i.purchaseDate < w.from).length : null;
  const cohort = investments.filter((v) => !v.archived && v.investmentCents > 0 && inWin(v.purchaseDate, w));
  const be = investments.filter((v) => !v.archived && inWin(v.recovery.firstBreakEvenDate, w));
  const beDays = be.map((v) => v.recovery.daysPurchaseToBreakEven).filter((x): x is number => x !== null && x >= 0);
  const end = w ? (w.to > today ? today : w.to) : today;
  return {
    window: w,
    days: w ? (daysBetween(w.from, w.to) as number) + 1 : null,
    merchandiseRevenueCents: merch,
    netProceedsCents: proceeds,
    refundsCents: refunds,
    unitsSold: units,
    realizedCogsCents: cogs,
    realizedGrossProfitCents: merch - cogs,
    grossMarginPct: merch > 0 ? ((merch - cogs) / merch) * 100 : null,
    realizedContributionCents: proceeds - cogs - selling,
    medianDaysToSell: median(dts),
    avgDaysToSell: mean(dts),
    sellThroughOfStartingStockPct: startStock ? ((soldFromStart ?? 0) / startStock) * 100 : null,
    unitsListed: live.filter((i) => inWin(i.listedDate, w)).length,
    cohortInvestments: cohort.length,
    cohortCapitalInvestedCents: cohort.reduce((s, v) => s + v.investmentCents, 0),
    cohortUnits: cohort.reduce((s, v) => s + v.itemsPurchased, 0),
    breakEvens: be.length,
    medianDaysToBreakEven: median(beDays),
    avgDaysToBreakEven: mean(beDays),
    asOfEnd: w ? stockAsOf(items, investments, end) : null,
  };
}

export interface PeriodComparison {
  spec: PeriodSpec;
  current: PeriodMetrics;
  previous: PeriodMetrics | null;
  /** Explicit caveats the analyst must repeat (small samples, partial periods…). */
  caveats: string[];
}

export function comparePeriods(items: ComputedItem[], investments: InvestmentSummary[], spec: PeriodSpec, today: string): PeriodComparison {
  const current = periodMetrics(items, investments, spec.current, today);
  const previous = spec.previous ? periodMetrics(items, investments, spec.previous, today) : null;
  const caveats: string[] = [];
  if (spec.toDate && spec.preset !== "all") caveats.push(`${spec.label} is compared with the same number of days at the start of the previous period, not the full previous period.`);
  if (current.unitsSold < 5) caveats.push(`Only ${current.unitsSold} unit${current.unitsSold === 1 ? "" : "s"} sold in the current period, which is too few to read trends with confidence.`);
  if (previous && previous.unitsSold < 5) caveats.push(`Only ${previous.unitsSold} unit${previous.unitsSold === 1 ? "" : "s"} sold in the comparison period.`);
  caveats.push("Stock levels at each period end are reconstructed from recorded dates. Returns and write-offs are reflected as of today.");
  return { spec, current, previous, caveats };
}
