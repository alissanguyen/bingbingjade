"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  aggregate, agingReport, byCategory, ITEM_STATUS_LABEL, SOURCING_METHOD_LABEL,
  type ComputedItem, type InvestmentSummary, type ItemStatus, type SourcingMethod,
} from "@/lib/inventory-investments/metrics";
import { agingBucket, median, BREAK_EVEN_BASES, BREAK_EVEN_BASIS_LABEL, type AgingBucketKey, type BreakEvenBasis, type DurationStats } from "@/lib/inventory-investments/recovery";
import { Card, Kpi, KpiGrid, Pill, StatsLine, StatusBadge, breakEvenText, btnSecondary, fmtCents, fmtDate, fmtDays, fmtPct, inputCls, labelCls } from "../_components/ui";
import { BasisSelector } from "../_components/BasisSelector";

type Preset = "all" | "year" | "quarter" | "month" | "prev_month" | "custom";
type DateMode = "cohort" | "sales";
const METHODS: SourcingMethod[] = ["supplier_batch", "self_sourced_batch", "individual"];

interface TripRow { id: string; name: string; start: string | null; inventory: number; travel: number; revenue: number; contribution: number; roi: number | null; invPct: number | null; fullPct: number | null; invDays: number | null; fullDays: number | null; archived: boolean }

function presetRange(p: Preset, today: string): [string | null, string | null] {
  const y = +today.slice(0, 4), m = +today.slice(5, 7);
  const ymd = (yy: number, mm: number, dd: number) => new Date(Date.UTC(yy, mm - 1, dd)).toISOString().slice(0, 10);
  switch (p) {
    case "year": return [ymd(y, 1, 1), today];
    case "quarter": return [ymd(y, Math.floor((m - 1) / 3) * 3 + 1, 1), today];
    case "month": return [ymd(y, m, 1), today];
    case "prev_month": return [ymd(y, m - 1, 1), ymd(y, m, 0)];
    default: return [null, null];
  }
}

const inRange = (d: string | null, from: string | null, to: string | null) => !!d && (!from || d.slice(0, 10) >= from) && (!to || d.slice(0, 10) <= to);

export function AnalyticsClient({ investments, items, trips, tripSummaries, today }: {
  investments: InvestmentSummary[];
  items: ComputedItem[];
  trips: { id: string; name: string }[];
  tripSummaries: TripRow[];
  today: string;
}) {
  const [mode, setMode] = useState<DateMode>("cohort");
  // Received → Break-Even is the headline; applied to KPIs, tables and the CSV export.
  const [basis, setBasis] = useState<BreakEvenBasis>("received");
  const [preset, setPreset] = useState<Preset>("all");
  const [custom, setCustom] = useState({ from: "", to: "" });
  const [f, setF] = useState({ method: "", trip: "", country: "", vendor: "", category: "", status: "", recovery: "", age: "", costMin: "", costMax: "", retailMin: "", retailMax: "", archived: false });
  const [drill, setDrill] = useState<{ title: string; ids: string[] } | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF((x) => ({ ...x, [k]: e.target.type === "checkbox" ? (e.target as HTMLInputElement).checked : e.target.value }));

  const [from, to] = preset === "custom" ? [custom.from || null, custom.to || null] : presetRange(preset, today);
  const countries = useMemo(() => [...new Set(investments.map((i) => i.country).filter((x): x is string => !!x))].sort(), [investments]);
  const vendors = useMemo(() => [...new Set(investments.map((i) => i.vendor).filter((x): x is string => !!x))].sort(), [investments]);
  const categories = useMemo(() => [...new Set(items.map((i) => i.category ?? "uncategorized"))].sort(), [items]);

  // Investment-level filters (method, trip, country, vendor, recovery, purchase cohort).
  const filteredInv = useMemo(() => investments.filter((i) =>
    (f.archived || !i.archived) &&
    (!f.method || i.method === f.method) &&
    (!f.trip || i.tripId === f.trip) &&
    (!f.country || i.country === f.country) &&
    (!f.vendor || i.vendor === f.vendor) &&
    (!f.recovery || (f.recovery === "recovered" ? i.recovery.recovered : f.recovery === "reversed" ? i.recovery.status === "reversed" : !i.recovery.recovered)) &&
    (mode !== "cohort" || (!from && !to) || inRange(i.purchaseDate, from, to))
  ), [investments, f, mode, from, to]);

  // Item-level filters (category, status, price ranges, age) on items of the selected investments.
  const invItemIds = useMemo(() => new Set(filteredInv.flatMap((i) => i.itemIds)), [filteredInv]);
  const filteredItems = useMemo(() => items.filter((i) => {
    if (!invItemIds.has(i.id)) return false;
    if (f.category && (i.category ?? "uncategorized") !== f.category) return false;
    if (f.status && i.status !== f.status) return false;
    if (f.age && agingBucket(i.daysSincePurchase) !== f.age) return false;
    const cost = i.landedCents / 100;
    if (f.costMin && cost < Number(f.costMin)) return false;
    if (f.costMax && cost > Number(f.costMax)) return false;
    const retail = (i.status === "sold" ? i.realizedMerchandiseCents : i.projectedPriceCents ?? 0) / 100;
    if (f.retailMin && retail < Number(f.retailMin)) return false;
    if (f.retailMax && retail > Number(f.retailMax)) return false;
    return true;
  }), [items, invItemIds, f]);

  const agg = useMemo(() => aggregate(filteredInv), [filteredInv]);
  const byMethod = useMemo(() => METHODS.map((m) => {
    const list = filteredInv.filter((i) => i.method === m);
    const unitItems = filteredItems.filter((i) => i.method === m);
    return { method: m, agg: aggregate(list), unitMedianMargin: median(unitItems.filter((i) => i.status === "sold" && i.realizedMerchandiseCents > 0).map((i) => (i.realizedGrossProfitCents / i.realizedMerchandiseCents) * 100)) };
  }), [filteredInv, filteredItems]);
  const cats = useMemo(() => byCategory(filteredItems), [filteredItems]);
  const aging = useMemo(() => agingReport(filteredItems), [filteredItems]);

  // Sales-period view: money events dated inside the period, regardless of purchase date.
  const period = useMemo(() => {
    if (mode !== "sales") return null;
    let merch = 0, proceeds = 0, refunds = 0, units = 0;
    for (const it of filteredItems) for (const e of it.events) {
      if (!inRange(e.date, from, to) && (from || to)) continue;
      merch += e.merchandiseCents;
      proceeds += e.proceedsCents;
      if (e.kind === "refund" || e.kind === "chargeback") refunds += e.merchandiseCents;
      if (e.kind === "sale" && e.label === "Sale" && e.merchandiseCents > 0) units++;
    }
    return { merch, proceeds, refunds, units };
  }, [mode, filteredItems, from, to]);

  const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const itemHref = (i: ComputedItem) => i.method === "supplier_batch" ? `/inventory-batches/${i.batchId}` : `/inventory-investments/items/${i.id}`;

  return (
    <div className="space-y-6">
      <Card title="Filters">
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <span className="text-xs text-gray-500">Date filter applies to:</span>
          {(["cohort", "sales"] as DateMode[]).map((m) => (
            <button key={m} onClick={() => setMode(m)} className={`rounded-full px-3 py-1 text-xs border ${mode === m ? "bg-emerald-600 border-emerald-600 text-white" : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300"}`}>
              {m === "cohort" ? "Purchase cohort" : "Sales period"}
            </button>
          ))}
          <select value={preset} onChange={(e) => setPreset(e.target.value as Preset)} className={`${inputCls} w-auto`}>
            <option value="all">All time</option><option value="year">This year</option><option value="quarter">This quarter</option>
            <option value="month">This month</option><option value="prev_month">Previous month</option><option value="custom">Custom…</option>
          </select>
          {preset === "custom" && <>
            <input type="date" value={custom.from} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} className={`${inputCls} w-auto`} />
            <input type="date" value={custom.to} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} className={`${inputCls} w-auto`} />
          </>}
        </div>
        <p className="text-xs text-gray-400 mb-3">
          {mode === "cohort"
            ? "Purchase cohort: inventory bought in this period, and how it has performed since (sales on any date count)."
            : "Sales period: sales, refunds and fees dated in this period, whatever the purchase date. Investment-level KPIs below still describe each investment's full life."}
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2">
          <div><label className={labelCls}>Sourcing method</label><select value={f.method} onChange={set("method")} className={inputCls}><option value="">All</option>{METHODS.map((m) => <option key={m} value={m}>{SOURCING_METHOD_LABEL[m]}</option>)}</select></div>
          <div><label className={labelCls}>Trip</label><select value={f.trip} onChange={set("trip")} className={inputCls}><option value="">All</option>{trips.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
          <div><label className={labelCls}>Country</label><select value={f.country} onChange={set("country")} className={inputCls}><option value="">All</option>{countries.map((c) => <option key={c}>{c}</option>)}</select></div>
          <div><label className={labelCls}>Vendor</label><select value={f.vendor} onChange={set("vendor")} className={inputCls}><option value="">All</option>{vendors.map((c) => <option key={c}>{c}</option>)}</select></div>
          <div><label className={labelCls}>Category</label><select value={f.category} onChange={set("category")} className={inputCls}><option value="">All</option>{categories.map((c) => <option key={c}>{c}</option>)}</select></div>
          <div><label className={labelCls}>Status</label><select value={f.status} onChange={set("status")} className={inputCls}><option value="">All</option>{(Object.keys(ITEM_STATUS_LABEL) as ItemStatus[]).map((s) => <option key={s} value={s}>{ITEM_STATUS_LABEL[s]}</option>)}</select></div>
          <div><label className={labelCls}>Recovery</label><select value={f.recovery} onChange={set("recovery")} className={inputCls}><option value="">All</option><option value="recovered">Recovered</option><option value="unrecovered">Not recovered</option><option value="reversed">Reversed</option></select></div>
          <div><label className={labelCls}>Inventory age</label><select value={f.age} onChange={set("age")} className={inputCls}><option value="">All</option>{aging.byPurchaseAge.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}</select></div>
          <div><label className={labelCls}>Cost $ min–max</label><div className="flex gap-1"><input value={f.costMin} onChange={set("costMin")} className={inputCls} inputMode="decimal" /><input value={f.costMax} onChange={set("costMax")} className={inputCls} inputMode="decimal" /></div></div>
          <div><label className={labelCls}>Retail $ min–max</label><div className="flex gap-1"><input value={f.retailMin} onChange={set("retailMin")} className={inputCls} inputMode="decimal" /><input value={f.retailMax} onChange={set("retailMax")} className={inputCls} inputMode="decimal" /></div></div>
          <label className="flex items-end gap-2 text-xs text-gray-500 pb-2"><input type="checkbox" checked={f.archived} onChange={set("archived")} /> Include archived</label>
          <div className="flex items-end gap-2">
            <a className={btnSecondary} href="/api/admin/inventory-investments/export?kind=items">Units CSV</a>
            <a className={btnSecondary} href={`/api/admin/inventory-investments/export?kind=investments&basis=${basis}`}>Investments CSV</a>
          </div>
        </div>
        <p className="text-xs text-gray-400 mt-2">{filteredInv.length} investments · {filteredItems.length} units in scope. Method, trip, country, vendor and recovery filter whole investments. Category, status, price and age filter the unit-level sections.</p>
      </Card>

      {period && (
        <Card title={`Sales Period ${from ? fmtDate(from) : "start"} – ${to ? fmtDate(to) : "today"}`}>
          <KpiGrid cols={4}>
            <Kpi label="Merchandise Revenue" value={fmtCents(period.merch)} sub="after discounts & refunds" />
            <Kpi label="Net Proceeds" value={fmtCents(period.proceeds)} />
            <Kpi label="Refunds / Chargebacks" value={fmtCents(period.refunds)} tone={period.refunds < 0 ? "bad" : null} />
            <Kpi label="Units Sold" value={period.units} />
          </KpiGrid>
        </Card>
      )}

      <Card title="Portfolio (filtered)">
        <KpiGrid cols={6}>
          <Kpi label="Capital Invested" value={fmtCents(agg.capitalInvestedCents)} sub={`held ${fmtCents(agg.heldCapitalCents)} incl. unallocated`} />
          <Kpi label="Revenue" value={fmtCents(agg.realizedMerchandiseCents)} />
          <Kpi label="Net Proceeds" value={fmtCents(agg.netProceedsCents)} />
          <Kpi label="Realized COGS" value={fmtCents(agg.realizedCogsCents)} tone={agg.cogsUnderstatedCount ? "warn" : null} sub={agg.cogsUnderstatedCount ? `understated (${agg.cogsUnderstatedCount} unallocated)` : undefined} />
          <Kpi label="Gross Profit" value={fmtCents(agg.realizedGrossProfitCents)} sub={fmtPct(agg.realizedGrossMarginPct)} />
          <Kpi label="Contribution" value={fmtCents(agg.realizedContributionCents)} sub={`ROI ${fmtPct(agg.realizedRoiPct, 0)}`} />
          <Kpi label="Total Sell-Through" value={fmtPct(agg.sellThroughPct, 0)} sub={`${agg.itemsSold} of ${agg.itemsPurchased}`} />
          <Kpi label="Listing Completion" value={fmtPct(agg.listingCompletionPct, 0)} sub={`${agg.itemsHistoricallyListed} ever listed`} />
          <Kpi label="Listed Sell-Through" value={fmtPct(agg.listedSellThroughPct, 0)} sub={`${agg.itemsSoldListed} of ${agg.itemsHistoricallyListed}${agg.itemsSoldWithoutListing ? ` · +${agg.itemsSoldWithoutListing} sold unlisted` : ""}`} />
          <Kpi label="Unlisted at Cost" value={fmtCents(agg.unlistedCostCents)} sub={`median ${fmtDays(agg.unlistedAge.median)} since purchase`} tone={agg.unlistedCostCents ? "warn" : null} />
          <Kpi label="Capital Recovery" value={fmtPct(agg.capitalRecoveryPct, 0)} sub={`${fmtCents(agg.remainingToRecoverCents)} to go`} />
          <Kpi label="Broke Even" value={`${agg.recoveredCount} of ${agg.investments}`} sub={agg.reversedCount ? `${agg.reversedCount} reversed` : undefined} />
          <Kpi label={BREAK_EVEN_BASIS_LABEL[basis]} value={fmtDays(agg.breakEven[basis].median)} sub={<StatsLine s={agg.breakEven[basis]} />} />
          <Kpi label="Unrecovered Age" value={fmtDays(median(agg.unrecoveredAges))} sub={`median of ${agg.unrecoveredAges.length} still recovering`} />
          <Kpi label="Projected Contribution" value={fmtCents(agg.projectedContributionCents)} sub={`on ${fmtCents(agg.projectedRetailCents)} retail`} />
        </KpiGrid>
      </Card>

      <div className="flex justify-end"><BasisSelector value={basis} onChange={setBasis} /></div>

      <Card title="Sourcing Method Comparison — Profitability">
        <div className="overflow-x-auto -mx-5 px-5">
          <table className="w-full text-sm min-w-[1000px]">
            <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
              <th className="py-2 pr-2 font-medium">Method</th>
              <th className="py-2 px-2 font-medium text-right">Invested</th><th className="py-2 px-2 font-medium text-right">Revenue</th>
              <th className="py-2 px-2 font-medium text-right">Gross Profit</th><th className="py-2 px-2 font-medium text-right">Margin (weighted)</th>
              <th className="py-2 px-2 font-medium text-right">Median Margin / Investment</th><th className="py-2 px-2 font-medium text-right">Median Margin / Unit</th>
              <th className="py-2 px-2 font-medium text-right">ROI</th><th className="py-2 px-2 font-medium text-right">Sell-Through</th>
              <th className="py-2 px-2 font-medium text-right">Recovery</th><th className="py-2 px-2 font-medium text-right">{BREAK_EVEN_BASIS_LABEL[basis]}</th>
              <th className="py-2 px-2 font-medium text-right">Days to Sell</th><th className="py-2 pl-2 font-medium text-right">Unrecovered</th>
            </tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {byMethod.map(({ method, agg: a, unitMedianMargin }) => (
                <tr key={method}>
                  <td className="py-2 pr-2 font-medium text-gray-900 dark:text-gray-100">{SOURCING_METHOD_LABEL[method]}<span className="block text-xs font-normal text-gray-400">{a.investments} investments · {a.itemsPurchased} units</span></td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtCents(a.capitalInvestedCents)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtCents(a.realizedMerchandiseCents)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtCents(a.realizedGrossProfitCents)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(a.realizedGrossMarginPct)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(a.medianInvestmentMarginPct)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(unitMedianMargin)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(a.realizedRoiPct, 0)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(a.sellThroughPct, 0)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(a.capitalRecoveryPct, 0)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtDays(a.breakEven[basis].median)}<StatsLine s={a.breakEven[basis]} /></td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtDays(a.medianDaysToSell)}<span className="block text-xs text-gray-400">avg {fmtDays(a.avgDaysToSell)}</span></td>
                  <td className="py-2 pl-2 text-right tabular-nums">{fmtCents(a.remainingToRecoverCents)}<span className="block text-xs text-gray-400">{a.unrecoveredCount} inv. · median age {fmtDays(median(a.unrecoveredAges))}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray-400 mt-3">
          Break-even durations use the selected start date (median, with sample size). Investments without that date, or still recovering, are counted separately and never treated as 0 days. The weighted margin is total gross profit ÷ total revenue, which is the fair comparison. The median columns show what a typical investment (batch or item) and a typical sold unit earned. Break-even durations only include investments that have actually broken even (n). Unrecovered investments are counted separately with their current age, not left out. A supplier batch is one investment of many units, and an individual item is one investment of one unit, so compare per-unit columns for unit economics.
        </p>
      </Card>

      <Card title="Sourcing Method Comparison — Lifecycle & Speed">
        <div className="overflow-x-auto -mx-5 px-5">
          <table className="w-full text-sm min-w-[1100px]">
            <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
              <th className="py-2 pr-2 font-medium">Method</th>
              {BREAK_EVEN_BASES.map((b) => (
                <th key={b} className={`py-2 px-2 font-medium text-right ${b === basis ? "text-emerald-600 dark:text-emerald-400" : ""}`}>{BREAK_EVEN_BASIS_LABEL[b]}</th>
              ))}
              <th className="py-2 px-2 font-medium text-right">Purchase → Received</th>
              <th className="py-2 px-2 font-medium text-right">Listing Prep<span className="block normal-case font-normal">received → listed / unit</span></th>
              <th className="py-2 px-2 font-medium text-right">Selling Time<span className="block normal-case font-normal">listed → sold / unit</span></th>
              <th className="py-2 px-2 font-medium text-right">Listing Completion</th>
              <th className="py-2 px-2 font-medium text-right">Sell-Through<span className="block normal-case font-normal">listed · total</span></th>
              <th className="py-2 pl-2 font-medium text-right">Unlisted at Cost</th>
            </tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {byMethod.map(({ method, agg: a }) => (
                <tr key={method}>
                  <td className="py-2 pr-2 font-medium text-gray-900 dark:text-gray-100">{SOURCING_METHOD_LABEL[method]}<span className="block text-xs font-normal text-gray-400">{a.investments} inv. · {a.missingReceivedCount} missing received date</span></td>
                  {BREAK_EVEN_BASES.map((b) => <DurCell key={b} s={a.breakEven[b]} highlight={b === basis} />)}
                  <DurCell s={a.purchaseToReceived} />
                  <DurCell s={a.receivedToListed} unit=" units" />
                  <DurCell s={a.listedToSold} unit=" units" />
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(a.listingCompletionPct, 0)}<span className="block text-xs text-gray-400">{a.itemsHistoricallyListed} / {a.itemsPurchased}</span></td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(a.listedSellThroughPct, 0)} · {fmtPct(a.sellThroughPct, 0)}{a.itemsSoldWithoutListing > 0 && <span className="block text-xs text-gray-400">+{a.itemsSoldWithoutListing} sold unlisted</span>}</td>
                  <td className="py-2 pl-2 text-right tabular-nums">{fmtCents(a.unlistedCostCents)}<span className="block text-xs text-gray-400">median {fmtDays(a.unlistedAge.median)} old</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray-400 mt-3">
          <strong>Received → Break-Even</strong> (operational) starts when stock is physically on hand. <strong>Purchase → Break-Even</strong> (capital efficiency) starts when the money went out. <strong>Listed → Break-Even</strong> (selling efficiency) starts at the first listing. The break-even date is the same in all three. <strong>Listing completion</strong> = units ever listed ÷ units purchased. <strong>Listed sell-through</strong> = sold listed units ÷ units ever listed, which separates slow listing from slow selling. Units sold without a public listing are shown separately and left out of listed sell-through. &ldquo;Before start&rdquo; counts presales that recovered capital before receipt or listing. A missing received date is never replaced with the purchase date.
        </p>
      </Card>

      <Card title="By Product Category (units)">
        <div className="overflow-x-auto -mx-5 px-5">
          <table className="w-full text-sm min-w-[760px]">
            <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
              <th className="py-2 pr-2 font-medium">Category</th><th className="py-2 px-2 font-medium text-right">Units</th><th className="py-2 px-2 font-medium text-right">Sell-Through</th>
              <th className="py-2 px-2 font-medium text-right">Cost</th><th className="py-2 px-2 font-medium text-right">Revenue</th><th className="py-2 px-2 font-medium text-right">Gross Profit</th>
              <th className="py-2 px-2 font-medium text-right">Margin</th><th className="py-2 px-2 font-medium text-right">Median Days to Sell</th><th className="py-2 pl-2 font-medium text-right">Unsold at Cost</th>
            </tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {cats.map((c) => (
                <tr key={c.category}>
                  <td className="py-2 pr-2 capitalize">{c.category.replace("_", " ")}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{c.items}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(c.sellThroughPct, 0)} <span className="text-xs text-gray-400">({c.sold})</span></td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtCents(c.costCents)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtCents(c.realizedMerchandiseCents)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtCents(c.realizedGrossProfitCents)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtPct(c.realizedGrossMarginPct)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmtDays(c.medianDaysToSell)}</td>
                  <td className="py-2 pl-2 text-right tabular-nums">{fmtCents(c.remainingCostCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray-400 mt-2">Categories come from the inventory record, or else the linked product&apos;s category. Supplier batch units only have a category once they&apos;re linked to a product.</p>
      </Card>

      <div id="aging" className="grid gap-6 lg:grid-cols-2">
        <Card title="Inventory Aging — Since Purchase">
          <KpiGrid cols={3}>
            <Kpi label="Unsold Capital" value={fmtCents(aging.unsoldCostCents)} sub={`${aging.unsoldItems} units · incl. unallocated share`} title="Allocated cost plus, for items still awaiting cost allocation, an equal share of their batch's unallocated cost" />
            <Kpi label="Median Age" value={fmtDays(aging.medianAgeDays)} sub={`avg ${fmtDays(aging.avgAgeDays)}`} />
            <Kpi label="Unlisted" value={fmtCents(aging.unlistedCostCents)} sub={`${aging.unlistedCount} units`} tone={aging.unlistedCount ? "warn" : null} />
          </KpiGrid>
          <AgingBars buckets={aging.byPurchaseAge} total={aging.unsoldCostCents} onDrill={(b) => setDrill({ title: `Purchased ${b.label} ago`, ids: b.itemIds })} />
        </Card>
        <Card title="Inventory Aging — Since Listing">
          <KpiGrid cols={3}>
            <Kpi label="Listed, Unsold" value={fmtCents(aging.listedUnsoldCostCents)} sub={`${aging.listedUnsoldCount} units`} />
            <Kpi label="Stagnant (90+ days)" value={aging.stagnantItemIds.length} tone={aging.stagnantItemIds.length ? "warn" : null} />
            <Kpi label="Unlisted 30+ days" value={aging.unlistedAgingItemIds.length} tone={aging.unlistedAgingItemIds.length ? "warn" : null} />
          </KpiGrid>
          <AgingBars buckets={aging.byListingAge} total={aging.listedUnsoldCostCents} onDrill={(b) => setDrill({ title: `Listed ${b.label}`, ids: b.itemIds })} />
          <div className="flex flex-wrap gap-2 mt-3">
            <button className={btnSecondary} onClick={() => setDrill({ title: "Listed 90+ days without a sale", ids: aging.stagnantItemIds })}>Show stagnant</button>
            <button className={btnSecondary} onClick={() => setDrill({ title: "Bought 30+ days ago, still unlisted", ids: aging.unlistedAgingItemIds })}>Show unlisted</button>
          </div>
        </Card>
      </div>

      {drill && (
        <Card title={`${drill.title} (${drill.ids.length})`} actions={<button className={btnSecondary} onClick={() => setDrill(null)}>Close</button>}>
          {drill.ids.length === 0 ? <p className="text-sm text-gray-400">Nothing here.</p> : (
            <ul className="divide-y divide-gray-100 dark:divide-gray-800 max-h-96 overflow-y-auto">
              {drill.ids.map((id) => itemById.get(id)).filter((x): x is ComputedItem => !!x).sort((a, b) => b.landedCents - a.landedCents).map((i) => (
                <li key={i.id} className="py-2 flex items-center justify-between gap-3 text-sm">
                  <Link href={itemHref(i)} className="min-w-0 hover:underline">
                    <span className="block truncate text-gray-900 dark:text-gray-100">{i.name}</span>
                    <span className="block text-xs text-gray-400">{SOURCING_METHOD_LABEL[i.method]} · bought {fmtDays(i.daysSincePurchase)} ago{i.daysSinceListing !== null ? ` · listed ${fmtDays(i.daysSinceListing)}` : ""}</span>
                  </Link>
                  <div className="flex items-center gap-2 shrink-0">
                    <StatusBadge status={i.status} />
                    <span className="tabular-nums">{fmtCents(i.landedCents)}</span>
                    {i.projectedPriceCents !== null && <span className="text-xs text-gray-400 tabular-nums">→ {fmtCents(i.projectedPriceCents)}</span>}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-gray-400 mt-2">Age never changes availability. Owned stock stays listed until it actually sells or you record a disposition. To bring a listing back to the top of the store, use the Ready-to-Ship <strong>Renew</strong> action on the product. The original listing date is kept.</p>
        </Card>
      )}

      <Card title="Sourcing Trips">
        {tripSummaries.filter((t) => !t.archived).length === 0 ? <p className="text-sm text-gray-400">No trips yet.</p> : (
          <div className="overflow-x-auto -mx-5 px-5">
            <table className="w-full text-sm min-w-[760px]">
              <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
                <th className="py-2 pr-2 font-medium">Trip</th><th className="py-2 px-2 font-medium text-right">Inventory</th><th className="py-2 px-2 font-medium text-right">Travel</th>
                <th className="py-2 px-2 font-medium text-right">Revenue</th><th className="py-2 px-2 font-medium text-right">Contribution</th><th className="py-2 px-2 font-medium text-right">Inventory Recovery</th>
                <th className="py-2 px-2 font-medium text-right">Full-Trip Recovery</th><th className="py-2 pl-2 font-medium text-right">Trip ROI</th>
              </tr></thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {tripSummaries.filter((t) => !t.archived).map((t) => (
                  <tr key={t.id}>
                    <td className="py-2 pr-2"><Link className="hover:underline" href={`/inventory-investments/trips/${t.id}`}>{t.name}</Link><span className="block text-xs text-gray-400">{fmtDate(t.start)}</span></td>
                    <td className="py-2 px-2 text-right tabular-nums">{fmtCents(t.inventory)}</td>
                    <td className="py-2 px-2 text-right tabular-nums">{fmtCents(t.travel)}</td>
                    <td className="py-2 px-2 text-right tabular-nums">{fmtCents(t.revenue)}</td>
                    <td className="py-2 px-2 text-right tabular-nums">{fmtCents(t.contribution)}</td>
                    <td className="py-2 px-2 text-right tabular-nums">{fmtPct(t.invPct, 0)}<span className="block text-xs text-gray-400">{t.invDays !== null ? fmtDays(t.invDays) : "not yet"}</span></td>
                    <td className="py-2 px-2 text-right tabular-nums">{fmtPct(t.fullPct, 0)}<span className="block text-xs text-gray-400">{t.fullDays !== null ? fmtDays(t.fullDays) : "not yet"}</span></td>
                    <td className="py-2 pl-2 text-right tabular-nums">{fmtPct(t.roi, 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Investments in Scope">
        <div className="overflow-x-auto -mx-5 px-5 max-h-[480px] overflow-y-auto">
          <table className="w-full text-sm min-w-[900px]">
            <thead className="sticky top-0 bg-white dark:bg-gray-900"><tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
              <th className="py-2 pr-2 font-medium">Investment</th><th className="py-2 px-2 font-medium text-right">Invested</th><th className="py-2 px-2 font-medium text-right">Proceeds</th>
              <th className="py-2 px-2 font-medium text-right">Recovery</th><th className="py-2 px-2 font-medium text-right">{BREAK_EVEN_BASIS_LABEL[basis]}</th><th className="py-2 px-2 font-medium text-right">Gross Margin</th>
              <th className="py-2 pl-2 font-medium text-right">Sold</th>
            </tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {[...filteredInv].sort((a, b) => b.investmentCents - a.investmentCents).map((i) => (
                <tr key={i.key}>
                  <td className="py-1.5 pr-2">
                    <Link className="hover:underline" href={i.method === "individual" ? `/inventory-investments/items/${i.id}` : i.method === "supplier_batch" ? `/inventory-batches/${i.id}` : `/inventory-investments/batches/${i.id}`}>{i.name}</Link>
                    <span className="block text-xs text-gray-400">{SOURCING_METHOD_LABEL[i.method]} · {fmtDate(i.purchaseDate)}</span>
                  </td>
                  <td className="py-1.5 px-2 text-right tabular-nums">{fmtCents(i.investmentCents)}</td>
                  <td className="py-1.5 px-2 text-right tabular-nums">{fmtCents(i.netProceedsCents)}</td>
                  <td className="py-1.5 px-2 text-right tabular-nums">{fmtPct(i.recovery.recoveryPct, 0)}{i.recovery.status === "reversed" && <Pill tone="red">reversed</Pill>}</td>
                  <td className="py-1.5 px-2 text-right tabular-nums">{(() => { const t = breakEvenText(i.recovery, basis); return <>{t.value}{t.sub && <span className="block text-xs text-gray-400">{t.sub}</span>}</>; })()}</td>
                  <td className="py-1.5 px-2 text-right tabular-nums">{fmtPct(i.realizedGrossMarginPct)}</td>
                  <td className="py-1.5 pl-2 text-right tabular-nums">{i.itemsSold}/{i.itemsPurchased}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Methodology" className="text-sm">
        <div id="methodology" className="space-y-2 text-gray-600 dark:text-gray-300 text-xs leading-relaxed">
          <p><strong>Total investment</strong> is the landed acquisition cost: the purchase price in USD (actual USD paid if recorded, otherwise the original amount at the rate stored on the purchase), plus allocated shared costs, plus item costs classified as capitalized. Supplier batches use the batch total, as before. Any cost not yet assigned to a unit is shown as unallocated.</p>
          <p><strong>Net attributable proceeds</strong> come from each order&apos;s dated payment, refund and chargeback events (the same events the Sales &amp; Tax report uses). They are merchandise revenue after discounts and refunds, plus the customer-paid transaction fee, minus the actual processing fee. Sales tax, shipping and insurance are excluded. When an order has several products, each event is split by line value. Unpaid, authorized-only and failed payments never count.</p>
          <p><strong>Break-even</strong> is the first date cumulative net proceeds reach the investment, replayed event by event. If refunds later push the total back under, the first break-even date is kept and the status shows <em>reversed</em>.</p>
          <p><strong>Realized COGS</strong> is the landed cost of units that are currently sold. <strong>Gross profit</strong> is merchandise revenue minus realized COGS. <strong>Contribution</strong> is net proceeds minus realized COGS, unit-level selling expenses and written-off cost. It is not company net profit, because overhead, payroll and income tax aren&apos;t included. <strong>ROI</strong> is contribution ÷ (realized COGS + written-off cost). Projected figures use current or planned prices for unsold, priced units.</p>
          <p>Partner contributions and repayments on supplier batches are shown separately and never count as sales proceeds or inventory cost.</p>
        </div>
      </Card>
    </div>
  );
}

function AgingBars({ buckets, total, onDrill }: { buckets: { key: AgingBucketKey; label: string; count: number; costCents: number; itemIds: string[] }[]; total: number; onDrill: (b: { label: string; itemIds: string[] }) => void }) {
  return (
    <div className="mt-4 space-y-1.5">
      {buckets.map((b) => {
        const pct = total > 0 ? (b.costCents / total) * 100 : 0;
        return (
          <button key={b.key} onClick={() => onDrill(b)} disabled={b.count === 0} className="w-full flex items-center gap-3 text-xs text-left hover:opacity-80 disabled:opacity-50">
            <span className="w-24 text-gray-500 dark:text-gray-400">{b.label}</span>
            <span className="flex-1 h-2 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden"><span className="block h-full bg-emerald-500/70" style={{ width: `${pct}%` }} /></span>
            <span className="w-28 text-right tabular-nums text-gray-600 dark:text-gray-300">{fmtCents(b.costCents)} · {b.count}</span>
          </button>
        );
      })}
    </div>
  );
}


function DurCell({ s, unit = "", highlight = false }: { s: DurationStats; unit?: string; highlight?: boolean }) {
  return (
    <td className={`py-2 px-2 text-right tabular-nums ${highlight ? "bg-emerald-50/60 dark:bg-emerald-950/20" : ""}`}>
      {fmtDays(s.median)}
      <StatsLine s={s} unit={unit} />
    </td>
  );
}
