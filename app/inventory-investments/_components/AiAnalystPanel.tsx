"use client";

/**
 * AI Inventory Analyst — executive summary + action center.
 *
 * Loads the latest stored analysis on mount (no model call). A model call
 * happens only when the admin clicks Generate / Refresh, and even then the
 * server reuses the stored analysis if the underlying data hasn't changed.
 * Every figure shown in a metric chip comes from the current deterministic
 * snapshot, not from the model's text.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { METRIC_DEFINITIONS, type MetricId } from "@/lib/inventory-investments/metric-definitions";
import { Card, Pill, btnPrimary, btnSecondary, inputCls } from "./ui";

interface Insight { text: string; metric_ids: MetricId[]; entity_refs: string[] }
interface Action { title: string; priority: "high" | "medium" | "low"; explanation: string; benefit: string; metric_ids: MetricId[]; entity_refs: string[]; href: string }
interface Analysis { headline: string; summary: string; positives: Insight[]; concerns: Insight[]; opportunities: Insight[]; data_quality: Insight[]; next_steps: Insight[]; actions: Action[]; limitations: string[] }
interface Stored {
  id: string; created_at: string; model: string | null; estimated_cost_usd: number | null; rejected_claims: number;
  result: { analysis: Analysis; period: { label: string }; as_of: string; model: string } | null;
}
interface State {
  config: { enabled: boolean; reason: string | null; model: string };
  latest: Stored | null;
  stale: boolean;
  metrics: Partial<Record<MetricId, { value: number | null; unit: "usd" | "pct" | "days" | "count"; reliability: string }>>;
  entities: Record<string, { name: string; href: string | null }>;
  period?: { label: string };
  usage?: { requests30d: number; costUsd30d: number; failed30d: number } | null;
}

const PERIODS = [["all", "All time"], ["week", "This week"], ["month", "This month"], ["quarter", "This quarter"], ["year", "This year"], ["custom", "Custom…"]] as const;

function fmtValue(v: number | null, unit: string): string {
  if (v === null) return "n/a";
  if (unit === "usd") return v.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: v >= 1000 ? 0 : 2 });
  if (unit === "pct") return `${v.toFixed(1)}%`;
  if (unit === "days") return `${Math.round(v)} days`;
  return String(v);
}

function relTime(iso: string): string {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} h ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function AiAnalystPanel({ kind, scope, title = "AI Analyst", enabled, disabledReason, periodSelectable = false }: {
  kind: "portfolio" | "investment" | "trip";
  scope: string;
  title?: string;
  enabled: boolean;
  disabledReason: string | null;
  periodSelectable?: boolean;
}) {
  const storageKey = `ai-panel-collapsed:${kind}`;
  const [collapsed, setCollapsed] = useState(false);
  const [period, setPeriod] = useState("all");
  const [custom, setCustom] = useState({ from: "", to: "" });
  const [state, setState] = useState<State | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);

  useEffect(() => {
    try { setCollapsed(localStorage.getItem(storageKey) === "1"); } catch { /* storage unavailable */ }
  }, [storageKey]);

  const qs = useCallback(() => {
    const p = new URLSearchParams({ kind, scope, period });
    if (period === "custom") { if (custom.from) p.set("from", custom.from); if (custom.to) p.set("to", custom.to); }
    return p;
  }, [kind, scope, period, custom]);

  const load = useCallback(async () => {
    if (!enabled) { setLoading(false); return; }
    if (period === "custom" && !custom.from) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/inventory-investments/ai?${qs()}`);
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "Analyst unavailable."); setState(null); return; }
      setState(data);
    } catch {
      setError("Couldn't reach the analyst. The rest of the dashboard is unaffected.");
    } finally {
      setLoading(false);
    }
  }, [enabled, qs, period, custom.from]);

  useEffect(() => { void load(); }, [load]);

  async function generate(force: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = { kind, scope, period, ...(period === "custom" ? { from: custom.from, to: custom.to } : {}), force };
      const res = await fetch("/api/admin/inventory-investments/ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "Analysis failed."); return; }
      await load();
    } catch {
      setError("The analysis request failed. Nothing was changed.");
    } finally {
      setBusy(false);
    }
  }

  function toggle() {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem(storageKey, next ? "1" : "0"); } catch { /* ignore */ }
  }

  const analysis = state?.latest?.result?.analysis ?? null;
  const chips = (ids: MetricId[]) => ids.filter((id) => state?.metrics[id]).map((id) => {
    const m = state!.metrics[id]!;
    return (
      <span key={id} className="inline-flex items-center gap-1 rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-[11px] text-gray-600 dark:text-gray-300" title={`${METRIC_DEFINITIONS[id].plain} (current value from the financial engine)`}>
        {METRIC_DEFINITIONS[id].label}: <strong className="tabular-nums">{fmtValue(m.value, m.unit)}</strong>{m.reliability !== "reliable" && <span className="text-amber-500">*</span>}
      </span>
    );
  });
  const refs = (r: string[]) => r.map((ref) => {
    const e = state?.entities[ref];
    if (!e) return null;
    return e.href ? <Link key={ref} href={e.href} className="text-[11px] text-emerald-600 dark:text-emerald-400 hover:underline">{e.name}</Link> : <span key={ref} className="text-[11px] text-gray-500">{e.name}</span>;
  });
  const section = (label: string, list: Insight[], tone: string) => list.length > 0 && (
    <div>
      <p className={`text-xs font-semibold uppercase tracking-wider mb-1.5 ${tone}`}>{label}</p>
      <ul className="space-y-2">
        {list.map((i, k) => (
          <li key={k} className="text-sm text-gray-700 dark:text-gray-300">
            {i.text}
            {(i.metric_ids.length > 0 || i.entity_refs.length > 0) && <div className="mt-1 flex flex-wrap items-center gap-1.5">{chips(i.metric_ids)}{refs(i.entity_refs)}</div>}
          </li>
        ))}
      </ul>
    </div>
  );

  const actions = [...(analysis?.actions ?? [])].sort((a, b) => ["high", "medium", "low"].indexOf(a.priority) - ["high", "medium", "low"].indexOf(b.priority));

  return (
    <Card
      title={<span className="flex items-center gap-2">{title}<Pill tone="violet">AI</Pill></span>}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {!collapsed && enabled && periodSelectable && (
            <>
              <select value={period} onChange={(e) => setPeriod(e.target.value)} className={`${inputCls} w-auto py-1 text-xs`} aria-label="Comparison period">
                {PERIODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              {period === "custom" && (
                <>
                  <input type="date" value={custom.from} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} className={`${inputCls} w-auto py-1 text-xs`} />
                  <input type="date" value={custom.to} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} className={`${inputCls} w-auto py-1 text-xs`} />
                </>
              )}
            </>
          )}
          {!collapsed && enabled && (
            <button className={analysis ? btnSecondary : btnPrimary} disabled={busy || loading || (period === "custom" && !custom.from)} onClick={() => generate(!!analysis && !state?.stale)}>
              {busy ? "Analyzing…" : analysis ? (state?.stale ? "Refresh analysis" : "Regenerate") : "Generate analysis"}
            </button>
          )}
          <button className="text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-200" onClick={toggle} aria-expanded={!collapsed}>{collapsed ? "Show" : "Hide"}</button>
        </div>
      }
    >
      {collapsed ? (
        <p className="text-xs text-gray-400">Analyst hidden.</p>
      ) : !enabled ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">The AI analyst isn&apos;t available: {disabledReason} Every figure on this page works without it.</p>
      ) : loading ? (
        <div className="space-y-2 animate-pulse" aria-busy="true"><div className="h-4 w-2/3 rounded bg-gray-100 dark:bg-gray-800" /><div className="h-3 w-full rounded bg-gray-100 dark:bg-gray-800" /><div className="h-3 w-5/6 rounded bg-gray-100 dark:bg-gray-800" /></div>
      ) : (
        <div className="space-y-4">
          {error && <p className="text-sm text-red-500">{error}</p>}
          {busy && <p className="text-sm text-gray-500 dark:text-gray-400">Reading your verified figures and writing an explanation. This usually takes under a minute.</p>}
          {!analysis && !busy && !error && (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              No analysis yet. <strong>Generate analysis</strong> asks Claude to explain your inventory figures in plain English and suggest next steps. It only reads figures already calculated here, can&apos;t change anything, and runs only when you click.
            </p>
          )}
          {analysis && state?.latest && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
                <span>Generated {relTime(state.latest.created_at)}</span>
                <span>· {state.latest.result?.period.label}</span>
                <span>· data as of {state.latest.result?.as_of}</span>
                {state.latest.model && <span>· {state.latest.model}</span>}
                {state.latest.estimated_cost_usd !== null && <span>· ≈ ${Number(state.latest.estimated_cost_usd).toFixed(3)}</span>}
                {state.stale && <Pill tone="amber">Data changed since this analysis. Refresh for an up-to-date read.</Pill>}
                {state.latest.rejected_claims > 0 && <Pill tone="gray" title="Statements whose figures or references couldn't be matched to your verified data were removed before display.">{state.latest.rejected_claims} unverified statement{state.latest.rejected_claims === 1 ? "" : "s"} removed</Pill>}
              </div>
              <div>
                <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">{analysis.headline}</h3>
                <div className="mt-1.5 space-y-2 text-sm text-gray-700 dark:text-gray-300 leading-relaxed">
                  {analysis.summary.split(/\n{2,}/).map((p, k) => <p key={k}>{p}</p>)}
                </div>
              </div>

              {actions.length > 0 && (
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 mb-2">Action Center</p>
                  <ul className="space-y-2">
                    {actions.map((a, k) => (
                      <li key={k} className="rounded-lg border border-gray-200 dark:border-gray-800 px-3 py-2.5">
                        <div className="flex items-start justify-between gap-3 flex-wrap">
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium text-gray-900 dark:text-gray-100 flex items-center gap-2 flex-wrap">
                              <Pill tone={a.priority === "high" ? "red" : a.priority === "medium" ? "amber" : "gray"}>{a.priority}</Pill>{a.title}
                            </p>
                            <p className="text-sm text-gray-600 dark:text-gray-300 mt-1">{a.explanation}</p>
                            {a.benefit && <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Why it helps: {a.benefit}</p>}
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">{chips(a.metric_ids)}{refs(a.entity_refs)}</div>
                          </div>
                          <Link href={a.href} className="text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:underline whitespace-nowrap">Open →</Link>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="text-[11px] text-gray-400 mt-2">Suggestions only. The analyst can&apos;t edit prices, inventory, products, refunds or purchases. You make every change.</p>
                </div>
              )}

              <button className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline" onClick={() => setShowDetail((v) => !v)} aria-expanded={showDetail}>
                {showDetail ? "Hide detailed insights" : "Show detailed insights"}
              </button>
              {showDetail && (
                <div className="grid gap-5 md:grid-cols-2">
                  {section("Going well", analysis.positives, "text-emerald-600 dark:text-emerald-400")}
                  {section("Concerns", analysis.concerns, "text-red-500")}
                  {section("Opportunities", analysis.opportunities, "text-blue-600 dark:text-blue-400")}
                  {section("Data quality", analysis.data_quality, "text-amber-600 dark:text-amber-400")}
                  {section("Next steps", analysis.next_steps, "text-gray-500")}
                  {analysis.limitations.length > 0 && (
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wider mb-1.5 text-gray-400">Limitations</p>
                      <ul className="list-disc pl-4 space-y-1 text-xs text-gray-500 dark:text-gray-400">{analysis.limitations.map((l, k) => <li key={k}>{l}</li>)}</ul>
                    </div>
                  )}
                </div>
              )}
              <p className="text-[11px] text-gray-400">AI-written explanation of figures calculated by the app. Metric chips show current values from the financial engine. Starred values are affected by incomplete data. Not tax, legal or financial advice.</p>
            </>
          )}
          {state?.usage && <p className="text-[11px] text-gray-400">AI usage, last 30 days: {state.usage.requests30d} request{state.usage.requests30d === 1 ? "" : "s"} · ≈ ${state.usage.costUsd30d.toFixed(2)}</p>}
        </div>
      )}
    </Card>
  );
}
