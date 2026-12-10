/**
 * Shared presentation pieces for the Inventory Investments admin. Pure
 * display — every number arrives already computed by
 * lib/inventory-investments (the shared engine).
 */
import type { ReactNode } from "react";
import { breakEvenDuration, daysBetween, BREAK_EVEN_BASIS_LABEL, type BreakEvenBasis, type DurationStats, type RecoveryResult, type TimelinePoint } from "@/lib/inventory-investments/recovery";
import { ITEM_STATUS_LABEL, type InvestmentSummary, type ItemStatus } from "@/lib/inventory-investments/metrics";
import { METRIC_DEFINITIONS, type MetricId } from "@/lib/inventory-investments/metric-definitions";

export function fmtCents(c: number | null | undefined, opts: { signed?: boolean } = {}): string {
  if (c === null || c === undefined || !Number.isFinite(c)) return "—";
  const s = (Math.abs(c) / 100).toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (c < 0) return `−${s}`;
  return opts.signed && c > 0 ? `+${s}` : s;
}

export function fmtPct(p: number | null | undefined, digits = 1): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return "—";
  return `${p.toFixed(digits)}%`;
}

export function fmtDate(d: string | null | undefined): string {
  if (!d) return "—";
  const ymd = d.slice(0, 10);
  const [y, m, day] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

export function fmtDays(d: number | null | undefined): string {
  if (d === null || d === undefined || !Number.isFinite(d)) return "—";
  const r = Math.round(d);
  return `${r} day${r === 1 ? "" : "s"}`;
}

export function fmtNumber(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

export const inputCls = "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500 disabled:opacity-60";
export const labelCls = "block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1";
export const btnPrimary = "px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-50";
export const btnSecondary = "px-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50";
export const btnDanger = "px-3 py-1.5 rounded-lg border border-red-200 dark:border-red-900 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors disabled:opacity-50";

export function Card({ title, children, actions, className = "" }: { title?: ReactNode; children: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-4 ${className}`}>
      {(title || actions) && (
        <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
          {title && <h2 className="text-xs font-semibold uppercase tracking-wider text-gray-400">{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

/**
 * Plain-English explanation of a metric (deterministic content from
 * lib/inventory-investments/metric-definitions.ts — no AI call). A native
 * <details> popover: keyboard-accessible, works without JavaScript.
 */
export function MetricInfo({ id, reliability }: { id: MetricId; reliability?: "reliable" | "incomplete" | "not_assessable" }) {
  const d = METRIC_DEFINITIONS[id] as { label: string; plain: string; why: string; how: string; limitations?: string; nature: string };
  return (
    <details className="relative inline-block align-middle normal-case tracking-normal">
      <summary className="list-none cursor-pointer select-none text-gray-300 hover:text-emerald-600 dark:text-gray-600 dark:hover:text-emerald-400 [&::-webkit-details-marker]:hidden" aria-label={`What is ${d.label}?`}>ⓘ</summary>
      <div className="absolute z-30 left-0 mt-1 w-72 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-3 shadow-xl text-xs text-gray-600 dark:text-gray-300 space-y-1.5">
        <p className="font-semibold text-gray-900 dark:text-gray-100">{d.label}</p>
        <p>{d.plain}</p>
        <p><span className="font-medium">Why it matters:</span> {d.why}</p>
        <p><span className="font-medium">How it&apos;s calculated:</span> {d.how}</p>
        {d.limitations && <p><span className="font-medium">Keep in mind:</span> {d.limitations}</p>}
        <p className="text-[11px] text-gray-400">{d.nature === "projected" ? "Projection: an estimate, not money earned." : d.nature === "realized" ? "Realized: from recorded sales and refunds." : null}</p>
        {reliability && reliability !== "reliable" && (
          <p className="text-[11px] text-amber-600 dark:text-amber-400">{reliability === "incomplete" ? "Affected by incomplete data. See Financial reliability." : "Not assessable yet: there's not enough data."}</p>
        )}
      </div>
    </details>
  );
}

export function Kpi({ label, value, sub, tone, title, def, reliability }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "good" | "bad" | "warn" | null; title?: string; def?: MetricId; reliability?: "reliable" | "incomplete" | "not_assessable" }) {
  const color = tone === "good" ? "text-emerald-600 dark:text-emerald-400" : tone === "bad" ? "text-red-500" : tone === "warn" ? "text-amber-600 dark:text-amber-400" : "text-gray-900 dark:text-gray-100";
  return (
    <div title={title}>
      <p className="text-[11px] text-gray-400 uppercase tracking-wide mb-0.5">{label}{def && <> <MetricInfo id={def} reliability={reliability} /></>}{reliability && reliability !== "reliable" && <span className="ml-1 text-amber-500" title={reliability === "incomplete" ? "Incomplete data" : "Not assessable"}>{reliability === "incomplete" ? "*" : "†"}</span>}</p>
      <p className={`text-base font-bold tabular-nums ${color}`}>{value}</p>
      {sub && <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">{sub}</p>}
    </div>
  );
}

export function KpiGrid({ children, cols = 4 }: { children: ReactNode; cols?: 3 | 4 | 5 | 6 }) {
  const c = { 3: "sm:grid-cols-3", 4: "sm:grid-cols-4", 5: "sm:grid-cols-5", 6: "sm:grid-cols-3 lg:grid-cols-6" }[cols];
  return <div className={`grid grid-cols-2 ${c} gap-x-4 gap-y-3`}>{children}</div>;
}

const STATUS_COLORS: Record<ItemStatus, string> = {
  purchased: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400",
  in_transit: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  unlisted: "bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300",
  listed: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
  reserved: "bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300",
  sold: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
  archived: "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-500",
  damaged: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  lost: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  written_off: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  returned_to_supplier: "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400",
};

export function StatusBadge({ status }: { status: ItemStatus }) {
  return <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${STATUS_COLORS[status]}`}>{ITEM_STATUS_LABEL[status]}</span>;
}

export function Pill({ children, tone = "gray", title }: { children: ReactNode; tone?: "gray" | "amber" | "red" | "emerald" | "violet"; title?: string }) {
  const c = {
    gray: "border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 text-gray-600 dark:text-gray-300",
    amber: "border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400",
    red: "border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400",
    emerald: "border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400",
    violet: "border-violet-200 dark:border-violet-900 bg-violet-50 dark:bg-violet-950/40 text-violet-700 dark:text-violet-300",
  }[tone];
  return <span title={title} className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap ${c}`}>{children}</span>;
}

const RECOVERY_LABEL: Record<RecoveryResult["status"], { text: string; tone: "gray" | "amber" | "red" | "emerald" }> = {
  no_investment: { text: "No cost recorded", tone: "gray" },
  no_sales: { text: "No sales yet", tone: "gray" },
  unrecovered: { text: "Recovering", tone: "amber" },
  recovered: { text: "Capital recovered", tone: "emerald" },
  reversed: { text: "Recovery reversed", tone: "red" },
};

export function RecoveryBadge({ r }: { r: RecoveryResult }) {
  const l = RECOVERY_LABEL[r.status];
  return (
    <Pill tone={l.tone} title={r.status === "reversed" ? `Broke even ${fmtDate(r.firstBreakEvenDate)}, fell back below on ${fmtDate(r.reversedDate)} after refunds` : undefined}>
      {l.text}
    </Pill>
  );
}

/** Bar caps visually at 100%; the number itself can exceed 100%. */
export function RecoveryBar({ r, compact = false }: { r: RecoveryResult; compact?: boolean }) {
  const pct = r.recoveryPct ?? 0;
  const width = Math.max(0, Math.min(100, pct));
  const color = r.recovered ? "bg-emerald-500" : r.status === "reversed" ? "bg-red-400" : "bg-amber-400";
  return (
    <div className="flex items-center gap-2">
      <div className={`${compact ? "w-24" : "flex-1"} h-1.5 rounded-full bg-gray-200 dark:bg-gray-800 overflow-hidden`}>
        <div className={`h-full rounded-full ${color}`} style={{ width: `${width}%` }} />
      </div>
      <span className="text-xs tabular-nums text-gray-500 dark:text-gray-400 whitespace-nowrap">{fmtPct(r.recoveryPct, 0)} recovered</span>
    </div>
  );
}

export function IncompleteNote({ show, children }: { show: boolean; children?: ReactNode }) {
  if (!show) return null;
  return (
    <Pill tone="amber" title="Some sales or refunds couldn't be split precisely (e.g. a partial refund with no product/shipping breakdown, an unsynced Stripe fee, or an undated payment). The conservative value is used.">
      ⚠ {children ?? "Incomplete data"}
    </Pill>
  );
}

/**
 * Cumulative net proceeds vs. the investment line. Inline SVG so it needs
 * no chart dependency; colors come from currentColor/Tailwind for dark mode.
 */
export function RecoveryTimeline({ r, purchaseDate, height = 180 }: { r: RecoveryResult; purchaseDate: string | null; height?: number }) {
  const pts: TimelinePoint[] = r.timeline;
  if (pts.length === 0) {
    return <p className="text-sm text-gray-400 dark:text-gray-500 py-6 text-center">No sales or refunds recorded yet — the timeline starts with the first sale.</p>;
  }
  const W = 640;
  const H = height;
  const padL = 56, padR = 12, padT = 12, padB = 24;
  const toMs = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  const start = toMs((purchaseDate ?? pts[0].date).slice(0, 10));
  const end = Math.max(toMs(pts[pts.length - 1].date), start + 86_400_000);
  const maxY = Math.max(r.investmentCents, ...pts.map((p) => p.cumulativeCents), 1) * 1.08;
  const minY = Math.min(0, ...pts.map((p) => p.cumulativeCents));
  const x = (ms: number) => padL + ((ms - start) / (end - start)) * (W - padL - padR);
  const y = (v: number) => padT + (1 - (v - minY) / (maxY - minY)) * (H - padT - padB);

  // Step line: value holds until the next event.
  let d = `M ${x(start)} ${y(0)}`;
  for (const p of pts) {
    const px = x(toMs(p.date));
    d += ` H ${px} V ${y(p.cumulativeCents)}`;
  }
  d += ` H ${x(end)}`;

  const ticks = [0, r.investmentCents].filter((v, i, a) => a.indexOf(v) === i);
  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[480px] text-gray-400" role="img" aria-label="Capital recovery timeline">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={padL} x2={W - padR} y1={y(v)} y2={y(v)} stroke="currentColor" strokeOpacity={v === 0 ? 0.25 : 0} />
            <text x={padL - 6} y={y(v) + 4} textAnchor="end" fontSize="10" fill="currentColor">{fmtCents(v).replace(".00", "")}</text>
          </g>
        ))}
        {r.investmentCents > 0 && (
          <>
            <line x1={padL} x2={W - padR} y1={y(r.investmentCents)} y2={y(r.investmentCents)} stroke="#f59e0b" strokeDasharray="5 4" strokeWidth={1.5} />
            <text x={W - padR} y={y(r.investmentCents) - 4} textAnchor="end" fontSize="10" fill="#d97706">Investment</text>
          </>
        )}
        <path d={d} fill="none" stroke="#10b981" strokeWidth={2} />
        {pts.map((p, i) => (
          <circle key={i} cx={x(toMs(p.date))} cy={y(p.cumulativeCents)} r={p.crossedBreakEven ? 5 : p.amountCents < 0 ? 3.5 : 2.5}
            fill={p.crossedBreakEven ? "#059669" : p.amountCents < 0 ? "#ef4444" : "#10b981"}>
            <title>{`${fmtDate(p.date)} · ${p.label}${p.orderNumber ? ` (${p.orderNumber})` : ""}: ${fmtCents(p.amountCents, { signed: true })} → ${fmtCents(p.cumulativeCents)}${p.crossedBreakEven ? " · BREAK-EVEN" : ""}${p.fellBelow ? " · fell below investment" : ""}`}</title>
          </circle>
        ))}
        <text x={padL} y={H - 6} fontSize="10" fill="currentColor">{fmtDate(purchaseDate ?? pts[0].date)}</text>
        <text x={W - padR} y={H - 6} textAnchor="end" fontSize="10" fill="currentColor">{fmtDate(pts[pts.length - 1].date)}</text>
      </svg>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400 mt-1">
        <span><span className="inline-block w-2 h-2 rounded-full bg-emerald-500 mr-1" />Sale</span>
        <span><span className="inline-block w-2 h-2 rounded-full bg-red-500 mr-1" />Refund / chargeback</span>
        <span><span className="inline-block w-3 h-0.5 bg-amber-500 mr-1 align-middle" />Investment threshold</span>
        {r.firstBreakEvenDate && <span>Break-even: <strong className="text-gray-700 dark:text-gray-200">{fmtDate(r.firstBreakEvenDate)}</strong></span>}
        {r.reversedDate && <span className="text-red-500">Reversed {fmtDate(r.reversedDate)}</span>}
      </div>
    </div>
  );
}

/** Standard recovery KPI block used on batch / item / trip pages. */
/** Human text for a break-even duration on a given basis — never a fake 0 or a negative number. */
export function breakEvenText(r: RecoveryResult, basis: BreakEvenBasis): { value: string; sub?: string; tone?: "warn" | "good" | null } {
  const d = breakEvenDuration(r, basis);
  switch (d.kind) {
    case "days": return { value: fmtDays(d.days), tone: "good" };
    case "before_start": return { value: basis === "received" ? "Before receipt" : "Before listing", sub: basis === "received" ? "recovered via presales" : "sold before first listing" };
    case "missing_date": return { value: "N/A", sub: basis === "received" ? "no received date" : basis === "listed" ? "no listing date" : "no purchase date", tone: "warn" };
    case "not_recovered": return { value: "Not yet", sub: d.elapsedDays !== null ? `${fmtDays(d.elapsedDays)} since ${basis === "received" ? "receipt" : basis === "purchase" ? "purchase" : "listing"}` : undefined };
  }
}

export const BASIS_HINT: Record<BreakEvenBasis, string> = {
  received: "Operational: time from stock physically on hand to capital recovered",
  purchase: "Capital efficiency: how long the money was out",
  listed: "Selling efficiency: time from first listing to capital recovered",
};

/** Standard recovery KPI block. Received → Break-Even is the headline; trips use their own start date. */
export function RecoveryKpis({ r, purchaseLabel = "Purchase", trip = false }: { r: RecoveryResult; purchaseLabel?: string; trip?: boolean }) {
  const bases: BreakEvenBasis[] = trip ? ["purchase"] : ["received", "purchase", "listed"];
  return (
    <KpiGrid cols={4}>
      <Kpi label="Total Investment" def="capital_invested" value={fmtCents(r.investmentCents)} />
      <Kpi label="Net Proceeds" def="net_proceeds" value={fmtCents(r.cumulativeCents)} title="Net attributable sales proceeds: merchandise after discounts and refunds, plus customer-paid fees minus actual processing fees. Excludes sales tax, shipping and insurance." />
      <Kpi label="Capital Recovery" def="capital_recovery" value={fmtPct(r.recoveryPct)} tone={r.recovered ? "good" : r.status === "reversed" ? "bad" : null} sub={<RecoveryBadge r={r} />} />
      <Kpi label={r.surplusCents >= 0 ? "Recovery Surplus" : "Remaining to Recover"} def={r.surplusCents >= 0 ? "recovery_surplus" : "remaining_to_recover"} value={fmtCents(r.surplusCents >= 0 ? r.surplusCents : r.remainingCents)} tone={r.surplusCents >= 0 ? "good" : "warn"} />
      <Kpi label="First Break-Even" value={fmtDate(r.firstBreakEvenDate)}
        sub={r.firstBreakEvenDate
          ? [r.latestRecoveryDate && r.latestRecoveryDate !== r.firstBreakEvenDate ? `re-recovered ${fmtDate(r.latestRecoveryDate)}` : null, r.unitsSoldAtBreakEven !== null ? `${r.unitsSoldAtBreakEven} sold (${fmtPct(r.pctSoldAtBreakEven, 0)})` : null].filter(Boolean).join(" · ") || undefined
          : `investment age ${fmtDays(r.ageDays)}`} />
      {bases.map((b) => {
        const t = breakEvenText(r, b);
        const label = trip && b === "purchase" ? `${purchaseLabel} → Break-Even` : BREAK_EVEN_BASIS_LABEL[b];
        return <Kpi key={b} label={label} def={b === "received" ? "breakeven_received" : b === "listed" ? "breakeven_listed" : "breakeven_purchase"} value={t.value} sub={t.sub} tone={t.tone === "warn" ? "warn" : null} title={trip ? undefined : BASIS_HINT[b]} />;
      })}
    </KpiGrid>
  );
}

/** "median 34 days · avg 41 · n=6 · 2 missing date · 3 not recovered" */
export function StatsLine({ s, unit = "" }: { s: DurationStats; unit?: string }) {
  const parts = [
    `avg ${fmtDays(s.avg)}`,
    `n=${s.n}${unit}`,
    s.missing ? `${s.missing} missing date` : null,
    s.beforeStart ? `${s.beforeStart} before start` : null,
    s.pending ? `${s.pending} pending` : null,
  ].filter(Boolean);
  return <span className="block text-xs text-gray-400">{parts.join(" · ")}</span>;
}

/** Listing completion and the two sell-through measures, side by side. */
export function ListingProgress({ purchased, listed, sold, soldListed, soldWithoutListing }: { purchased: number; listed: number; sold: number; soldListed: number; soldWithoutListing: number }) {
  const listingPct = purchased > 0 ? (listed / purchased) * 100 : null;
  const listedST = listed > 0 ? (soldListed / listed) * 100 : null;
  const totalST = purchased > 0 ? (sold / purchased) * 100 : null;
  const bar = (pct: number | null, color: string) => (
    <div className="w-24 h-1.5 rounded-full bg-gray-200 dark:bg-gray-800 overflow-hidden"><div className={`h-full rounded-full ${color}`} style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }} /></div>
  );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
      <span className="flex items-center gap-2" title="Units ever published ÷ units purchased">{bar(listingPct, "bg-violet-400")}{fmtPct(listingPct, 0)} listed ({listed}/{purchased})</span>
      <span className="flex items-center gap-2" title="Sold listed units ÷ units ever listed — selling performance, independent of listing delays">{bar(listedST, "bg-blue-400")}{fmtPct(listedST, 0)} of listed sold</span>
      <span title="Net sold units ÷ units purchased">{fmtPct(totalST, 0)} total sell-through ({sold}/{purchased})</span>
      {soldWithoutListing > 0 && <span title="Sold without ever having a public listing (DM / livestream). Excluded from listed sell-through.">+{soldWithoutListing} sold unlisted</span>}
    </div>
  );
}

export interface Milestone { key: string; label: string; date: string | null; estimated?: boolean; note?: string }

export function investmentMilestones(inv: InvestmentSummary): Milestone[] {
  const m = inv.milestones;
  return [
    { key: "purchased", label: "Purchased", date: m.purchased },
    { key: "received", label: "Received", date: m.received, note: inv.receivedDateSource === "items" ? "earliest item date" : !m.received ? "add received date" : undefined },
    { key: "listed", label: "First Listed", date: m.firstListed, estimated: m.firstListedEstimated },
    { key: "sale", label: "First Sale", date: m.firstSale },
    { key: "be", label: "Break-Even", date: m.breakEven, note: inv.recovery.status === "reversed" ? "reversed by refunds" : inv.recovery.recoveredBeforeReceipt ? "before receipt" : undefined },
    { key: "soldout", label: "Sold Out", date: m.soldOut },
  ];
}

/** Listing completion KPIs: what's been listed vs. what's sold, plus capital parked in unlisted stock. */
export function ListingKpis({ inv }: { inv: InvestmentSummary }) {
  const days = (a: string | null, b: string | null) => (a && b ? daysBetween(a, b) : null);
  const recv = inv.milestones.received;
  return (
    <KpiGrid cols={4}>
      <Kpi label="Listing Completion" def="listing_completion" value={fmtPct(inv.listingCompletionPct, 0)} sub={`${inv.itemsHistoricallyListed} of ${inv.itemsPurchased} ever listed`} tone={inv.itemsUnlisted ? "warn" : null} />
      <Kpi label="Listed Sell-Through" def="listed_sell_through" value={fmtPct(inv.listedSellThroughPct, 0)} sub={`${inv.itemsSoldListed} of ${inv.itemsHistoricallyListed} listed sold${inv.itemsSoldWithoutListing ? ` · +${inv.itemsSoldWithoutListing} sold unlisted` : ""}`} />
      <Kpi label="Total Sell-Through" def="sell_through" value={fmtPct(inv.sellThroughPct, 0)} sub={`${inv.itemsSold} of ${inv.itemsPurchased} purchased`} />
      <Kpi label="Unlisted at Cost" value={fmtCents(inv.unlistedCostCents)} sub={inv.itemsUnlisted ? `${inv.itemsUnlisted} items · listed unsold ${fmtCents(inv.listedUnsoldCostCents)}` : `listed unsold ${fmtCents(inv.listedUnsoldCostCents)}`} tone={inv.unlistedCostCents ? "warn" : null} />
      <Kpi label="Purchase → Received" value={fmtDays(days(inv.milestones.purchased, recv))} sub={recv ? undefined : "no received date"} />
      <Kpi label="Received → First Listed" value={fmtDays(days(recv, inv.milestones.firstListed))} sub={inv.milestones.firstListedEstimated ? "listing date estimated" : undefined} />
      <Kpi label="Received → 50% / 100% Listed" value={`${fmtDays(days(recv, inv.milestones.listed50))} / ${fmtDays(days(recv, inv.milestones.listed100))}`} sub={!inv.milestones.listed100 ? "not fully listed yet" : undefined} />
      <Kpi label="Days to Sell Out" value={fmtDays(days(inv.milestones.purchased, inv.milestones.soldOut))} sub={inv.milestones.soldOut ? `${fmtDays(days(recv, inv.milestones.soldOut))} from receipt` : "not sold out"} />
    </KpiGrid>
  );
}

/**
 * Purchased → Received → First Listed → First Sale → Break-Even → Sold Out.
 * Completed milestones show their date and the days since the previous
 * completed one; milestones that haven't happened show as pending — never an
 * estimated date.
 */
export function LifecycleTimeline({ milestones, today }: { milestones: Milestone[]; today?: string }) {
  const firstDate = milestones.find((m) => m.date)?.date ?? null;
  // Days since the previous *completed* milestone, computed up front.
  const gaps = milestones.map((m, i) => {
    if (!m.date) return null;
    const prevDone = milestones.slice(0, i).reverse().find((x) => x.date);
    return prevDone?.date ? daysBetween(prevDone.date, m.date) : null;
  });
  return (
    <div className="overflow-x-auto">
      <ol className="flex min-w-[640px] items-start">
        {milestones.map((m, i) => {
          const gap = gaps[i];
          const fromStart = m.date && firstDate && i > 0 ? daysBetween(firstDate, m.date) : null;
          const done = !!m.date;
          return (
            <li key={m.key} className="flex-1 relative">
              {i > 0 && <span className={`absolute top-2 right-1/2 w-full h-0.5 ${done ? "bg-emerald-400" : "bg-gray-200 dark:bg-gray-700"}`} />}
              <div className="relative flex flex-col items-center text-center px-1">
                <span className={`w-4 h-4 rounded-full border-2 ${done ? "bg-emerald-500 border-emerald-500" : "bg-white dark:bg-gray-900 border-gray-300 dark:border-gray-600"}`} />
                <span className="mt-1.5 text-xs font-medium text-gray-700 dark:text-gray-300">{m.label}</span>
                <span className={`text-xs ${done ? "text-gray-600 dark:text-gray-300" : "text-gray-400 italic"}`}>
                  {done ? `${fmtDate(m.date)}${m.estimated ? " (est.)" : ""}` : "Pending"}
                </span>
                {gap !== null && i > 0 && <span className={`text-[11px] ${gap < 0 ? "text-amber-600" : "text-gray-400"}`}>{gap < 0 ? `${fmtDays(-gap)} earlier` : `+${fmtDays(gap)}`}{fromStart !== null && fromStart !== gap ? ` · day ${fromStart}` : ""}</span>}
                {m.note && <span className="text-[11px] text-gray-400">{m.note}</span>}
              </div>
            </li>
          );
        })}
      </ol>
      {today && !milestones[milestones.length - 1].date && firstDate && (
        <p className="text-xs text-gray-400 mt-2">Day {daysBetween(firstDate, today)} since {milestones.find((m) => m.date)?.label.toLowerCase()}.</p>
      )}
    </div>
  );
}

export function EmptyState({ icon = "📦", title, children }: { icon?: string; title: string; children?: ReactNode }) {
  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-8 py-14 text-center">
      <p className="text-4xl mb-3">{icon}</p>
      <p className="text-gray-600 dark:text-gray-300 text-sm font-medium">{title}</p>
      {children && <div className="text-gray-400 dark:text-gray-500 text-xs mt-1">{children}</div>}
    </div>
  );
}
