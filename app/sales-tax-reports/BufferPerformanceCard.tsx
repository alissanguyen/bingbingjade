"use client";

/**
 * Compact pricing-buffer performance section: realized embedded buffer vs
 * the actual processing fees and insurance it is meant to cover. Helps
 * decide whether the configured buffer should go up or down. Internal only.
 */

import { useEffect, useState } from "react";

type Perf = {
  orders: number;
  ordersWithEmbeddedBuffer: number;
  merchandiseCents: number;
  adjustedMerchandiseCents: number;
  realizedBufferCents: number;
  coveredExpenseCents: number;
  processingFeeCents: number;
  insuranceExpenseCents: number;
  varianceCents: number | null;
  effectiveExpenseRatePct: number | null;
  effectiveProcessingRatePct: number | null;
  effectiveInsuranceRatePct: number | null;
  incompleteOrders: number;
  provisional: boolean;
  byPaymentMethod: { method: string; merchandiseCents: number; bufferCents: number; processingFeeCents: number; orders: number }[];
};

type Resp = { from: string; to: string; configuredBufferPct: number; snapshotsAvailable: boolean; performance: Perf };

const usd = (c: number | null | undefined) =>
  c == null ? "—" : (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const pct = (n: number | null | undefined) => (n == null ? "—" : `${n.toFixed(2)}%`);

export function BufferPerformanceCard() {
  const [days, setDays] = useState<30 | 60 | 90 | "custom">(30);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [data, setData] = useState<Resp | null>(null);
  // Result of the last finished request, keyed by its query, so "loading"
  // and a stale error are derived rather than set inside the effect.
  const [result, setResult] = useState<{ q: string; error: string | null } | null>(null);
  const q = days === "custom" ? (from && to ? `from=${from}&to=${to}` : null) : `days=${days}`;
  const loading = q != null && result?.q !== q;
  const error = result?.q === q ? result.error : null;

  useEffect(() => {
    if (!q) return;
    let alive = true;
    fetch(`/api/admin/pricing/buffer-performance?${q}`)
      .then(async (r) => {
        const j = await r.json();
        if (!alive) return;
        if (r.ok) setData(j as Resp);
        setResult({ q, error: r.ok ? null : j.error ?? "Failed to load." });
      })
      .catch(() => { if (alive) setResult({ q, error: "Failed to load." }); });
    return () => { alive = false; };
  }, [q]);

  const p = data?.performance;
  return (
    <section className="mx-auto max-w-7xl px-4 sm:px-6 pb-12">
      <div className="rounded-xl border border-gray-200 dark:border-gray-800 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-200">Pricing buffer performance</h2>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Buffer built into prices vs. the actual fees and insurance it is meant to cover. Captured money only.
              {data && <> Configured buffer: {data.configuredBufferPct}%.</>}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {([30, 60, 90] as const).map((d) => (
              <button key={d} type="button" onClick={() => setDays(d)}
                className={`rounded-md border px-2 py-1 ${days === d ? "border-emerald-500 text-emerald-700 dark:text-emerald-300" : "border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300"}`}>
                Last {d} days
              </button>
            ))}
            <button type="button" onClick={() => setDays("custom")}
              className={`rounded-md border px-2 py-1 ${days === "custom" ? "border-emerald-500 text-emerald-700 dark:text-emerald-300" : "border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300"}`}>
              Custom
            </button>
            {days === "custom" && (
              <>
                <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="rounded border border-gray-300 dark:border-gray-700 bg-transparent px-1 py-0.5" />
                <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="rounded border border-gray-300 dark:border-gray-700 bg-transparent px-1 py-0.5" />
              </>
            )}
          </div>
        </div>

        {error && <p className="mt-3 text-xs text-red-500">{error}</p>}
        {loading && !data && <p className="mt-3 text-xs text-gray-400">Loading…</p>}
        {p && (
          <>
            <dl className="mt-4 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 text-xs">
              <Stat label="Merchandise revenue" value={usd(p.merchandiseCents)} sub={`${p.orders} orders`} />
              <Stat label="Adjusted merchandise" value={usd(p.adjustedMerchandiseCents)} sub="management metric" />
              <Stat label="Realized buffer" value={usd(p.realizedBufferCents)} sub={`${p.ordersWithEmbeddedBuffer} orders with buffered prices`} />
              <Stat label="Covered expenses" value={usd(p.coveredExpenseCents)} sub={`fees ${usd(p.processingFeeCents)} · insurance ${usd(p.insuranceExpenseCents)}`} />
              <Stat label="Effective expense rate" value={pct(p.effectiveExpenseRatePct)} sub={`fees ${pct(p.effectiveProcessingRatePct)} · ins. ${pct(p.effectiveInsuranceRatePct)}`} />
              <Stat
                label={p.varianceCents != null && p.varianceCents < 0 ? "Buffer shortfall" : "Buffer surplus"}
                value={p.varianceCents == null ? "—" : usd(Math.abs(p.varianceCents))}
                sub={p.varianceCents == null ? "no buffered sales yet" : p.provisional ? "provisional" : "realized buffer − covered expenses"}
                tone={p.varianceCents == null ? undefined : p.varianceCents < 0 ? "bad" : "good"}
              />
              <Stat label="Incomplete expense data" value={String(p.incompleteOrders)} sub="orders missing fee or insurance cost" tone={p.incompleteOrders ? "warn" : undefined} />
            </dl>
            {p.byPaymentMethod.length > 0 && (
              <table className="mt-4 w-full text-xs tabular-nums">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr><th className="text-left font-medium py-1">Payment method</th><th className="text-right font-medium">Orders</th><th className="text-right font-medium">Merchandise</th><th className="text-right font-medium">Realized buffer</th><th className="text-right font-medium">Processing fees (buffered lines)</th></tr>
                </thead>
                <tbody className="text-gray-700 dark:text-gray-300">
                  {p.byPaymentMethod.map((m) => (
                    <tr key={m.method} className="border-t border-gray-100 dark:border-gray-800">
                      <td className="py-1">{m.method}</td><td className="text-right">{m.orders}</td><td className="text-right">{usd(m.merchandiseCents)}</td><td className="text-right">{usd(m.bufferCents)}</td><td className="text-right">{usd(m.processingFeeCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="mt-3 text-[11px] text-gray-400 dark:text-gray-500">
              Covered expenses = actual processing fees − customer-paid transaction fees + actual insurance expense − customer-paid insurance, on order lines whose price embeds a buffer.
              The buffer is internal pricing metadata, not an expense or liability; an unused buffer is ordinary business proceeds. Sales tax is always charged on the full selling price.
              {data && !data.snapshotsAvailable && " Order pricing snapshots aren't available yet (run migration 140)."}
            </p>
          </>
        )}
      </div>
    </section>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "good" | "bad" | "warn" }) {
  const color = tone === "good" ? "text-emerald-700 dark:text-emerald-400" : tone === "bad" ? "text-red-600 dark:text-red-400" : tone === "warn" ? "text-amber-600 dark:text-amber-400" : "text-gray-900 dark:text-gray-100";
  return (
    <div>
      <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className={`text-sm font-semibold ${color}`}>{value}</dd>
      {sub && <dd className="text-[11px] text-gray-400 dark:text-gray-500">{sub}</dd>}
    </div>
  );
}
