import Link from "next/link";
import type { DataQualityReport, Reliability } from "@/lib/inventory-investments/data-quality";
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
  const high = report.issues.filter((i) => i.severity === "high").length;
  return (
    <Card title="Financial Reliability">
      <div className="flex flex-wrap gap-1.5 mb-3">
        {KEY_METRICS.map((m) => (
          <Pill key={m} tone={LABEL[report.reliability[m]].tone} title={`${METRIC_DEFINITIONS[m].label}: ${LABEL[report.reliability[m]].text}`}>
            {METRIC_DEFINITIONS[m].label}: {LABEL[report.reliability[m]].text}
          </Pill>
        ))}
      </div>
      {report.issues.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">No known data gaps affect these figures.</p>
      ) : (
        <details open={high > 0}>
          <summary className="cursor-pointer text-sm text-gray-700 dark:text-gray-300">
            {report.issues.length} data issue{report.issues.length === 1 ? "" : "s"} found{high ? `, ${high} affecting profit figures` : ""}
          </summary>
          <ul className="mt-3 space-y-3">
            {report.issues.map((i) => (
              <li key={i.id} className="text-sm">
                <div className="flex items-center gap-2 flex-wrap">
                  <Pill tone={i.severity === "high" ? "red" : i.severity === "medium" ? "amber" : "gray"}>{i.severity}</Pill>
                  <span className="font-medium text-gray-900 dark:text-gray-100">{i.title}</span>
                  {i.amountCents !== undefined && <span className="text-xs text-gray-400 tabular-nums">{fmtCents(i.amountCents)}</span>}
                </div>
                <p className="text-gray-600 dark:text-gray-300 mt-0.5">{i.message}</p>
                {i.effects.length > 0 && <p className="text-xs text-gray-500 dark:text-gray-400">Effect: {i.effects.join("; ")}.</p>}
                {i.entities.length > 0 && (
                  <p className="text-xs mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                    {i.entities.slice(0, 8).map((e) => {
                      const href = entityHref(e);
                      return href ? <Link key={`${e.type}:${e.id}`} href={href} className="text-emerald-600 dark:text-emerald-400 hover:underline">{e.name}</Link> : null;
                    })}
                    {i.entities.length > 8 && <span className="text-gray-400">+{i.entities.length - 8} more</span>}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}
