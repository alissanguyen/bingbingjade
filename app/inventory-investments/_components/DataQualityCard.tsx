import Link from "next/link";
import type { DataQualityIssue, DataQualityReport, Reliability } from "@/lib/inventory-investments/data-quality";
import { METRIC_DEFINITIONS, type MetricId } from "@/lib/inventory-investments/metric-definitions";
import { entityHref } from "@/lib/inventory-investments/ai/contract";
import { Card, Pill, fmtCents } from "./ui";

const KEY_METRICS: MetricId[] = [
  "capital_recovery", "net_proceeds", "merchandise_revenue", "realized_cogs", "gross_margin", "realized_contribution",
  "roi", "capital_held", "projected_contribution", "breakeven_received", "listing_completion", "sell_through",
];

const LABEL: Record<Reliability, { text: string; tone: "emerald" | "amber" | "gray" }> = {
  reliable: { text: "Reliable", tone: "emerald" },
  incomplete: { text: "Incomplete", tone: "amber" },
  not_assessable: { text: "Not assessable", tone: "gray" },
};

/**
 * Deterministic financial-reliability summary. Works with or without the AI
 * analyst. Reliability is a state with a stated reason, not a confidence score.
 */
export function DataQualityCard({ report }: { report: DataQualityReport }) {
  const actionable = report.issues.filter((i) => !i.fix.informational);
  const notes = report.issues.filter((i) => i.fix.informational);
  const high = actionable.filter((i) => i.severity === "high").length;
  return (
    <Card title="Financial Reliability">
      <div className="flex flex-wrap gap-1.5 mb-3">
        {KEY_METRICS.map((m) => (
          <Pill key={m} tone={LABEL[report.reliability[m]].tone} title={`${METRIC_DEFINITIONS[m].label}: ${LABEL[report.reliability[m]].text}`}>
            {METRIC_DEFINITIONS[m].label}: {LABEL[report.reliability[m]].text}
          </Pill>
        ))}
      </div>
      {actionable.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">No known data gaps affect these figures.</p>
      ) : (
        <details open={high > 0}>
          <summary className="cursor-pointer text-sm text-gray-700 dark:text-gray-300">
            {actionable.length} data issue{actionable.length === 1 ? "" : "s"} to fix{high ? `, ${high} affecting profit figures` : ""}
          </summary>
          <ul className="mt-3 space-y-4">
            {actionable.map((i) => <IssueRow key={i.id} issue={i} />)}
          </ul>
        </details>
      )}
      {notes.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-xs text-gray-500 dark:text-gray-400">{notes.length} note{notes.length === 1 ? "" : "s"} (no action needed)</summary>
          <ul className="mt-2 space-y-3">{notes.map((i) => <IssueRow key={i.id} issue={i} />)}</ul>
        </details>
      )}
    </Card>
  );
}

function IssueRow({ issue: i }: { issue: DataQualityIssue }) {
  const shown = i.entities.slice(0, 10);
  return (
    <li className="text-sm">
      <div className="flex items-center gap-2 flex-wrap">
        {!i.fix.informational && <Pill tone={i.severity === "high" ? "red" : i.severity === "medium" ? "amber" : "gray"}>{i.severity}</Pill>}
        <span className="font-medium text-gray-900 dark:text-gray-100">{i.title}</span>
        {i.amountCents !== undefined && <span className="text-xs text-gray-400 tabular-nums">{fmtCents(i.amountCents)}</span>}
      </div>
      <p className="text-gray-600 dark:text-gray-300 mt-0.5">{i.message}</p>
      {i.effects.length > 0 && !i.fix.informational && <p className="text-xs text-gray-500 dark:text-gray-400">Effect: {i.effects.join("; ")}.</p>}
      <p className="text-xs text-gray-700 dark:text-gray-200 mt-1">
        {!i.fix.informational && <span className="font-medium">How to fix: </span>}{i.fix.fix}
        {i.fix.action && <> <Link href={i.fix.action.href} className="text-emerald-600 dark:text-emerald-400 hover:underline whitespace-nowrap">{i.fix.action.label} →</Link></>}
      </p>
      {shown.length > 0 && !i.fix.informational && (
        <p className="text-xs mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
          {shown.map((e) => {
            const href = entityHref(e);
            const label = `${e.name}${e.count && e.count > 1 ? ` (${e.count})` : ""}`;
            return href ? <Link key={`${e.type}:${e.id}`} href={`${href}${e.type === "batch" ? i.fix.anchor ?? "" : ""}`} className="text-emerald-600 dark:text-emerald-400 hover:underline">{label} →</Link> : null;
          })}
          {i.entities.length > shown.length && <span className="text-gray-400">+{i.entities.length - shown.length} more</span>}
        </p>
      )}
    </li>
  );
}
