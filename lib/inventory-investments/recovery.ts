/**
 * Capital recovery & break-even — reconstructed from dated financial events.
 *
 * The break-even date is never estimated from today's totals. Events
 * (sales, refunds, chargebacks, supplier refunds on returned stock…) are
 * replayed in chronological order and the first instant cumulative net
 * proceeds reach the investment is the break-even date. If later refunds
 * push the running total back under the investment, the original
 * break-even date is preserved, the current status becomes "reversed", and
 * a later re-recovery is reported separately.
 *
 * Pure — no I/O. Money in integer cents, dates as ISO strings / YYYY-MM-DD.
 */

import { pacificYmd } from "@/lib/sales-report/dates";
import type { Cents } from "./money";

export type RecoveryEventKind = "sale" | "refund" | "chargeback" | "adjustment" | "disposition";

export interface RecoveryEvent {
  /** ISO instant or YYYY-MM-DD. null = amount known but undated (flags data as incomplete). */
  date: string | null;
  /** Signed net attributable proceeds. Positive = money recovered. */
  amountCents: Cents;
  kind: RecoveryEventKind;
  label?: string;
  orderNumber?: string | null;
}

export type RecoveryStatus =
  | "no_investment" // nothing invested (or cost unknown)
  | "no_sales"      // invested, no proceeds yet
  | "unrecovered"   // some proceeds, never reached break-even
  | "recovered"     // currently at or above break-even
  | "reversed";     // reached break-even once, refunds pushed it back under

export interface TimelinePoint {
  date: string; // YYYY-MM-DD (Pacific)
  amountCents: Cents;
  cumulativeCents: Cents;
  kind: RecoveryEventKind;
  label: string;
  orderNumber: string | null;
  crossedBreakEven: boolean;
  fellBelow: boolean;
}

export interface RecoveryInput {
  investmentCents: Cents;
  purchaseDate: string | null;
  /** First date the inventory was listed / available for sale. */
  availableDate: string | null;
  events: RecoveryEvent[];
  /** First-sale date of each unit in the investment (null = never sold). */
  unitFirstSaleDates?: Array<string | null>;
  /** Today in YYYY-MM-DD — injectable for tests. */
  today?: string;
}

export interface RecoveryResult {
  investmentCents: Cents;
  cumulativeCents: Cents;
  /** Can exceed 100. null when there is no investment to recover. */
  recoveryPct: number | null;
  remainingCents: Cents;
  /** cumulative − investment (negative = deficit). */
  surplusCents: Cents;
  status: RecoveryStatus;
  recovered: boolean;
  firstBreakEvenDate: string | null;
  /** Most recent date the running total climbed back over the line after a reversal. */
  latestRecoveryDate: string | null;
  reversedDate: string | null;
  daysPurchaseToBreakEven: number | null;
  daysAvailableToBreakEven: number | null;
  unitsSoldAtBreakEven: number | null;
  pctSoldAtBreakEven: number | null;
  /** Age of the investment today (days since purchase). */
  ageDays: number | null;
  firstSaleDate: string | null;
  daysToFirstSale: number | null;
  timeline: TimelinePoint[];
  /** True when some proceeds have no date, so dates/durations may be wrong. */
  incomplete: boolean;
  undatedCents: Cents;
}

export function toYmd(d: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : pacificYmd(d);
}

export function daysBetween(fromYmd: string | null, toYmdStr: string | null): number | null {
  if (!fromYmd || !toYmdStr) return null;
  const a = Date.UTC(+fromYmd.slice(0, 4), +fromYmd.slice(5, 7) - 1, +fromYmd.slice(8, 10));
  const b = Date.UTC(+toYmdStr.slice(0, 4), +toYmdStr.slice(5, 7) - 1, +toYmdStr.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}

export function computeRecovery(input: RecoveryInput): RecoveryResult {
  const today = input.today ?? pacificYmd(new Date());
  const investment = Math.max(0, Math.round(input.investmentCents));
  const purchase = input.purchaseDate ? toYmd(input.purchaseDate) : null;
  const available = input.availableDate ? toYmd(input.availableDate) : null;

  const dated = input.events
    .map((e, idx) => ({ ...e, idx, ymd: e.date ? toYmd(e.date) : null, sortKey: e.date ?? "" }))
    .filter((e) => e.ymd !== null && e.amountCents !== 0)
    .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.idx - b.idx));
  const undatedCents = input.events.filter((e) => !e.date).reduce((s, e) => s + e.amountCents, 0);

  let cumulative = 0;
  let above = false;
  let firstBreakEven: string | null = null;
  let latestRecovery: string | null = null;
  let reversedDate: string | null = null;
  let firstSale: string | null = null;
  const timeline: TimelinePoint[] = [];

  for (const e of dated) {
    const ymd = e.ymd as string;
    cumulative += e.amountCents;
    if (!firstSale && e.kind === "sale" && e.amountCents > 0) firstSale = ymd;
    let crossed = false;
    let fell = false;
    if (investment > 0) {
      const nowAbove = cumulative >= investment;
      if (nowAbove && !above) {
        crossed = true;
        if (!firstBreakEven) firstBreakEven = ymd;
        latestRecovery = ymd;
        reversedDate = null;
      } else if (!nowAbove && above) {
        fell = true;
        reversedDate = ymd;
      }
      above = nowAbove;
    }
    timeline.push({
      date: ymd,
      amountCents: e.amountCents,
      cumulativeCents: cumulative,
      kind: e.kind,
      label: e.label ?? e.kind,
      orderNumber: e.orderNumber ?? null,
      crossedBreakEven: crossed,
      fellBelow: fell,
    });
  }

  // Undated proceeds still count toward today's total.
  const total = cumulative + undatedCents;
  const recovered = investment > 0 && total >= investment;

  let status: RecoveryStatus;
  if (investment === 0) status = "no_investment";
  else if (recovered) status = "recovered";
  else if (firstBreakEven) status = "reversed";
  else if (total > 0 || timeline.length > 0) status = "unrecovered";
  else status = "no_sales";

  const units = input.unitFirstSaleDates ?? [];
  let unitsSoldAtBreakEven: number | null = null;
  if (firstBreakEven && units.length > 0) {
    unitsSoldAtBreakEven = units.filter((d) => d && toYmd(d) <= (firstBreakEven as string)).length;
  }

  return {
    investmentCents: investment,
    cumulativeCents: total,
    recoveryPct: investment > 0 ? (total / investment) * 100 : null,
    remainingCents: Math.max(0, investment - total),
    surplusCents: total - investment,
    status,
    recovered,
    firstBreakEvenDate: firstBreakEven,
    latestRecoveryDate: recovered ? latestRecovery : null,
    reversedDate: status === "reversed" ? reversedDate : null,
    daysPurchaseToBreakEven: daysBetween(purchase, firstBreakEven),
    daysAvailableToBreakEven: daysBetween(available, firstBreakEven),
    unitsSoldAtBreakEven,
    pctSoldAtBreakEven: unitsSoldAtBreakEven !== null && units.length > 0 ? (unitsSoldAtBreakEven / units.length) * 100 : null,
    ageDays: daysBetween(purchase, today),
    firstSaleDate: firstSale,
    daysToFirstSale: daysBetween(purchase, firstSale),
    timeline,
    incomplete: undatedCents !== 0,
    undatedCents,
  };
}

// ── Small statistics helpers (shared by analytics) ────────────────────────

export function median(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function mean(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x));
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}

export const AGING_BUCKETS = [
  { key: "0-30", label: "0–30 days", min: 0, max: 30 },
  { key: "31-60", label: "31–60 days", min: 31, max: 60 },
  { key: "61-90", label: "61–90 days", min: 61, max: 90 },
  { key: "91-180", label: "91–180 days", min: 91, max: 180 },
  { key: "181-365", label: "181–365 days", min: 181, max: 365 },
  { key: "365+", label: "365+ days", min: 366, max: Infinity },
] as const;

export type AgingBucketKey = (typeof AGING_BUCKETS)[number]["key"];

export function agingBucket(days: number | null): AgingBucketKey | null {
  if (days === null || days < 0) return days !== null && days < 0 ? "0-30" : null;
  return (AGING_BUCKETS.find((b) => days >= b.min && days <= b.max) ?? AGING_BUCKETS[AGING_BUCKETS.length - 1]).key;
}
