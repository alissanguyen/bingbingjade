/**
 * Shared presentation pieces for the Inventory Investments admin. Pure
 * display — every number arrives already computed by
 * lib/inventory-investments (the shared engine).
 */
import type { ReactNode } from "react";
import type { RecoveryResult, TimelinePoint } from "@/lib/inventory-investments/recovery";
import { ITEM_STATUS_LABEL, type ItemStatus } from "@/lib/inventory-investments/metrics";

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

export function Kpi({ label, value, sub, tone, title }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "good" | "bad" | "warn" | null; title?: string }) {
  const color = tone === "good" ? "text-emerald-600 dark:text-emerald-400" : tone === "bad" ? "text-red-500" : tone === "warn" ? "text-amber-600 dark:text-amber-400" : "text-gray-900 dark:text-gray-100";
  return (
    <div title={title}>
      <p className="text-[11px] text-gray-400 uppercase tracking-wide mb-0.5">{label}</p>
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
export function RecoveryKpis({ r, purchaseLabel = "Purchase" }: { r: RecoveryResult; purchaseLabel?: string }) {
  return (
    <KpiGrid cols={4}>
      <Kpi label="Total Investment" value={fmtCents(r.investmentCents)} />
      <Kpi label="Net Proceeds" value={fmtCents(r.cumulativeCents)} title="Net attributable sales proceeds: merchandise after discounts and refunds, plus customer-paid fees minus actual processing fees. Excludes sales tax, shipping and insurance." />
      <Kpi label="Capital Recovery" value={fmtPct(r.recoveryPct)} tone={r.recovered ? "good" : r.status === "reversed" ? "bad" : null} sub={<RecoveryBadge r={r} />} />
      <Kpi label={r.surplusCents >= 0 ? "Recovery Surplus" : "Remaining to Recover"} value={fmtCents(r.surplusCents >= 0 ? r.surplusCents : r.remainingCents)} tone={r.surplusCents >= 0 ? "good" : "warn"} />
      <Kpi label="First Break-Even" value={fmtDate(r.firstBreakEvenDate)} sub={r.latestRecoveryDate && r.latestRecoveryDate !== r.firstBreakEvenDate ? `Re-recovered ${fmtDate(r.latestRecoveryDate)}` : undefined} />
      <Kpi label={`${purchaseLabel} → Break-Even`} value={fmtDays(r.daysPurchaseToBreakEven)} />
      <Kpi label="Listed → Break-Even" value={fmtDays(r.daysAvailableToBreakEven)} />
      <Kpi label={r.firstBreakEvenDate ? "Sold at Break-Even" : "Investment Age"} value={r.firstBreakEvenDate ? (r.unitsSoldAtBreakEven !== null ? `${r.unitsSoldAtBreakEven} (${fmtPct(r.pctSoldAtBreakEven, 0)})` : "—") : fmtDays(r.ageDays)} />
    </KpiGrid>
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
