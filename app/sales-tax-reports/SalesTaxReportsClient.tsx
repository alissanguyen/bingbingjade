"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReportRow, ReportWarning } from "@/lib/sales-report/types";
import { TXN_TYPE_LABEL, PAYMENT_METHOD_LABEL } from "@/lib/sales-report/types";
import type { GeoBreakdown, GeoRow, Metric, ReportSummary } from "@/lib/sales-report/summary";
import { presetRange, quarterRange, monthRange, yearRange, pacificYmd, periodLabel, type PresetId } from "@/lib/sales-report/dates";

// ── Types for the API payload ───────────────────────────────────────────────

interface ReportResponse {
  summary: ReportSummary;
  geo: GeoBreakdown;
  refundSummary: { refunds: number; storeCreditRefunds: number; chargebacks: number; disputeReversals: number; undatedRefunds: number };
  warnings: ReportWarning[];
  flaggedRows: number;
  syncInfo: { finished_at: string | null; synced_through: string | null; status: string; livemode: boolean | null } | null;
  stripeCacheAvailable: boolean;
  filterOptions: { countries: string[]; states: string[]; orderStatuses: string[]; paymentStatuses: string[] };
  total: number;
  page: number;
  pageSize: number;
  rows: ReportRow[];
  generatedAt: string;
}

type Version = "all" | "excl-zelle";

// ── Formatting ──────────────────────────────────────────────────────────────

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function money(c: number | null | undefined): string {
  if (c === null || c === undefined) return "—";
  return usd.format(c / 100);
}
function metricValue(m: Metric | undefined): string {
  if (!m) return "—";
  if (m.kind === "money") return money(m.value);
  if (m.kind === "percent") return m.value === null ? "n/a" : `${m.value.toFixed(2)}%`;
  return m.value === null ? "—" : m.value.toLocaleString();
}
function fmtDate(iso: string | null): string {
  return iso ? pacificYmd(iso) : "Undated";
}
function fmtDateTime(iso: string | null): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" }) + " PT";
}

const card = "bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800";
const inputCls =
  "px-2.5 py-1.5 text-sm rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500";

const PRESETS: Array<{ id: PresetId; label: string }> = [
  { id: "this_month", label: "This month" },
  { id: "last_month", label: "Last month" },
  { id: "this_quarter", label: "This quarter" },
  { id: "last_quarter", label: "Last quarter" },
  { id: "ytd", label: "Year to date" },
  { id: "previous_year", label: "Previous year" },
  { id: "all_time", label: "All time" },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ── Component ───────────────────────────────────────────────────────────────

export function SalesTaxReportsClient() {
  const initial = presetRange("last_quarter");
  const [from, setFrom] = useState<string>(initial.from ?? "");
  const [to, setTo] = useState<string>(initial.to ?? "");
  const [year, setYear] = useState<number>(Number((initial.from ?? pacificYmd(new Date())).slice(0, 4)));
  const [version, setVersion] = useState<Version>("all");
  const [country, setCountry] = useState("");
  const [stateCode, setStateCode] = useState("");
  const [method, setMethod] = useState("");
  const [txnType, setTxnType] = useState("");
  const [orderStatus, setOrderStatus] = useState("");
  const [paymentStatus, setPaymentStatus] = useState("");
  const [taxable, setTaxable] = useState("");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [sort, setSort] = useState("transactionDate");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  const [data, setData] = useState<ReportResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  const filterQuery = useMemo(() => {
    const sp = new URLSearchParams();
    if (from) sp.set("from", from);
    if (to) sp.set("to", to);
    sp.set("version", version);
    if (country) sp.set("country", country);
    if (stateCode) sp.set("state", stateCode);
    if (method) sp.set("method", method);
    if (txnType) sp.set("type", txnType);
    if (orderStatus) sp.set("orderStatus", orderStatus);
    if (paymentStatus) sp.set("paymentStatus", paymentStatus);
    if (taxable) sp.set("taxable", taxable);
    return sp;
  }, [from, to, version, country, stateCode, method, txnType, orderStatus, paymentStatus, taxable]);

  // Any filter change returns to page 1.
  useEffect(() => setPage(1), [filterQuery, debouncedSearch, pageSize]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const sp = new URLSearchParams(filterQuery);
    if (debouncedSearch) sp.set("q", debouncedSearch);
    sp.set("page", String(page));
    sp.set("pageSize", String(pageSize));
    sp.set("sort", sort);
    sp.set("dir", dir);
    try {
      const res = await fetch(`/api/admin/sales-report?${sp.toString()}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load report");
    } finally {
      setLoading(false);
    }
  }, [filterQuery, debouncedSearch, page, pageSize, sort, dir]);

  useEffect(() => { load(); }, [load]);

  function applyRange(r: { from: string | null; to: string | null }) {
    setFrom(r.from ?? "");
    setTo(r.to ?? "");
    if (r.from) setYear(Number(r.from.slice(0, 4)));
  }

  async function sync(mode: "incremental" | "full") {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const res = await fetch("/api/admin/sales-report/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setSyncMsg(
        json.status === "partial"
          ? `Partially synced through ${fmtDateTime(json.syncedThrough)} — click Sync again to continue.`
          : `Synced ${json.balanceTxns} Stripe transactions and ${json.checkoutSessions} checkouts.`
      );
      await load();
    } catch (err) {
      setSyncMsg(`Sync failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncing(false);
    }
  }

  function toggleSort(key: string) {
    if (sort === key) setDir(dir === "asc" ? "desc" : "asc");
    else { setSort(key); setDir("desc"); }
  }

  function exportHref(kind: string, v: Version = version) {
    const sp = new URLSearchParams(filterQuery);
    sp.set("version", v);
    sp.set("kind", kind);
    return `/api/admin/sales-report/export?${sp.toString()}`;
  }

  const metric = (key: string) => data?.summary.metrics.find((m) => m.key === key);
  const period = periodLabel({ from: from || null, to: to || null });
  const years = useMemo(() => {
    const now = Number(pacificYmd(new Date()).slice(0, 4));
    return Array.from({ length: now - 2024 + 1 }, (_, i) => now - i);
  }, []);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      {/* Header */}
      <div className="bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-800 px-4 sm:px-6 py-4">
        <div className="max-w-[1400px] mx-auto flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Sales &amp; Tax Reports</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
              Transaction-level sales, sales tax, refunds, disputes and processing fees · America/Los_Angeles
            </p>
          </div>
          <div className="flex flex-col items-end gap-1">
            <div className="flex items-center gap-2">
              <button
                onClick={() => sync("incremental")}
                disabled={syncing}
                className="px-3 py-1.5 text-sm font-medium rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white"
              >
                {syncing ? "Syncing…" : "Sync Stripe"}
              </button>
              <button
                onClick={() => sync("full")}
                disabled={syncing}
                title="Re-read all Stripe history from the first order onward"
                className="px-3 py-1.5 text-sm font-medium rounded-lg border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50"
              >
                Full resync
              </button>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Last Stripe sync: {fmtDateTime(data?.syncInfo?.finished_at ?? null)}
              {data?.syncInfo?.status === "partial" ? " (partial)" : ""}
            </p>
            {syncMsg && <p className="text-xs text-gray-600 dark:text-gray-300 max-w-sm text-right">{syncMsg}</p>}
          </div>
        </div>
      </div>

      <div className="max-w-[1400px] mx-auto px-4 sm:px-6 py-6 space-y-6">
        {/* Period & version */}
        <section className={`${card} p-4 space-y-4`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400 mr-1">Version</span>
            {(["all", "excl-zelle"] as const).map((v) => (
              <button
                key={v}
                onClick={() => setVersion(v)}
                className={`px-3 py-1.5 text-sm rounded-lg border ${version === v
                  ? "bg-emerald-600 border-emerald-600 text-white"
                  : "border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"}`}
              >
                {v === "all" ? "1 · All transactions" : "2 · Excluding Zelle"}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400 mr-1">Period</span>
            {PRESETS.map((p) => (
              <button key={p.id} onClick={() => applyRange(presetRange(p.id))}
                className="px-2.5 py-1 text-sm rounded-lg border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800">
                {p.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs text-gray-500 dark:text-gray-400">Year
              <select className={`${inputCls} block mt-1`} value={year} onChange={(e) => { const y = Number(e.target.value); setYear(y); applyRange(yearRange(y)); }}>
                {years.map((y) => <option key={y} value={y}>{y}</option>)}
              </select>
            </label>
            <div className="flex gap-1">
              {([1, 2, 3, 4] as const).map((q) => {
                const r = quarterRange(year, q);
                const active = from === r.from && to === r.to;
                return (
                  <button key={q} onClick={() => applyRange(r)}
                    className={`px-3 py-1.5 text-sm rounded-lg border ${active ? "bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 border-gray-900 dark:border-gray-100" : "border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"}`}>
                    Q{q}
                  </button>
                );
              })}
            </div>
            <label className="text-xs text-gray-500 dark:text-gray-400">Month
              <select className={`${inputCls} block mt-1`} value="" onChange={(e) => e.target.value && applyRange(monthRange(year, Number(e.target.value)))}>
                <option value="">Select…</option>
                {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m} {year}</option>)}
              </select>
            </label>
            <label className="text-xs text-gray-500 dark:text-gray-400">From
              <input type="date" className={`${inputCls} block mt-1`} value={from} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label className="text-xs text-gray-500 dark:text-gray-400">To
              <input type="date" className={`${inputCls} block mt-1`} value={to} onChange={(e) => setTo(e.target.value)} />
            </label>
            <span className="text-sm text-gray-600 dark:text-gray-300 pb-2">Showing <strong>{period}</strong></span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2">
            <SelectFilter label="Country" value={country} onChange={setCountry} options={data?.filterOptions.countries ?? []} />
            <SelectFilter label="State" value={stateCode} onChange={setStateCode} options={data?.filterOptions.states ?? []} />
            <SelectFilter label="Payment method" value={method} onChange={setMethod}
              options={Object.keys(PAYMENT_METHOD_LABEL)} labels={PAYMENT_METHOD_LABEL as Record<string, string>} />
            <SelectFilter label="Transaction type" value={txnType} onChange={setTxnType}
              options={Object.keys(TXN_TYPE_LABEL)} labels={TXN_TYPE_LABEL as Record<string, string>} />
            <SelectFilter label="Order status" value={orderStatus} onChange={setOrderStatus} options={data?.filterOptions.orderStatuses ?? []} />
            <SelectFilter label="Payment status" value={paymentStatus} onChange={setPaymentStatus} options={data?.filterOptions.paymentStatuses ?? []} />
            <SelectFilter label="Taxable" value={taxable} onChange={setTaxable} options={["Yes", "No", "Unknown"]} />
          </div>
        </section>

        {error && (
          <div role="alert" className="rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-4 text-sm text-red-800 dark:text-red-300">
            ✕ Error: {error}
          </div>
        )}

        {/* Data completeness */}
        {data && (data.warnings.length > 0 || data.flaggedRows > 0) && (
          <section className="space-y-2" aria-label="Data completeness warnings">
            {data.warnings.map((w) => <WarningBanner key={w.code} w={w} />)}
            {data.flaggedRows > 0 && (
              <WarningBanner w={{
                code: "flagged", severity: "info",
                message: `${data.flaggedRows} transaction(s) in this view carry data flags (missing tax / fee / refund detail, or tax treatment to review). Expand a row or see the “Data Flags” CSV column.`,
              }} />
            )}
          </section>
        )}

        {/* Exports */}
        <section className={`${card} p-4`}>
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100 mb-3">Export CSV <span className="font-normal text-gray-500">· {period} · all rows matching the filters, not just this page</span></h2>
          <div className="flex flex-wrap gap-2">
            <ExportLink href={exportHref("itemized", "all")} primary>Itemized sales — Version 1 (all transactions)</ExportLink>
            <ExportLink href={exportHref("itemized", "excl-zelle")} primary>Itemized sales — Version 2 (excluding Zelle)</ExportLink>
            <ExportLink href={exportHref("summary")}>Financial summary</ExportLink>
            <ExportLink href={exportHref("tax")}>Sales tax by state &amp; jurisdiction</ExportLink>
            <ExportLink href={exportHref("wa")}>Washington-only transactions</ExportLink>
            <ExportLink href={exportHref("refunds")}>Refunds &amp; chargebacks</ExportLink>
            <ExportLink href={exportHref("tax-review")}>Tax treatment review</ExportLink>
          </div>
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
            Summary, tax, WA, refund and review exports follow the version selected above ({version === "all" ? "all transactions" : "excluding Zelle"}).
          </p>
        </section>

        {/* KPI cards */}
        <section className={`grid grid-cols-2 md:grid-cols-4 gap-3 ${loading && data ? "opacity-60" : ""}`} aria-busy={loading}>
          <StatCard label="Net sales revenue (excl. tax)" value={metricValue(metric("net_revenue_ex_tax"))} unknown={metric("net_revenue_ex_tax")?.unknown} />
          <StatCard label="Net sales tax collected" value={metricValue(metric("net_sales_tax"))} unknown={metric("net_sales_tax")?.unknown} />
          <StatCard label="Customer payments (cash in)" value={metricValue(metric("customer_payments"))} />
          <StatCard label="Net funds after refunds, disputes & fees" value={metricValue(metric("net_funds"))} unknown={metric("net_funds")?.unknown} />
          <StatCard label="Paid orders" value={metricValue(metric("paid_orders"))} />
          <StatCard label="Processing expenses" value={metricValue(metric("processing_fees"))} unknown={metric("processing_fees")?.unknown} />
          <StatCard label="Fee recovery %" value={metricValue(metric("fee_recovery_pct"))} sub={`Difference ${metricValue(metric("fee_recovery_difference"))}`} />
          <StatCard label="Customer refunds (cash out)" value={metricValue(metric("customer_refunds_cash"))} />
        </section>

        {/* Full metrics */}
        <div className="grid lg:grid-cols-2 gap-6">
          <section className={`${card} overflow-hidden`}>
            <h2 className="px-4 py-3 text-sm font-semibold text-gray-900 dark:text-gray-100 border-b border-gray-200 dark:border-gray-800">Revenue &amp; sales tax breakdown</h2>
            <MetricTable metrics={data?.summary.metrics ?? []} keys={[
              "gross_product_sales", "discounts", "gross_merchandise_revenue", "shipping_revenue", "insurance_revenue",
              "customer_fees_collected", "customer_fees_refunded", "net_customer_fee_revenue", "product_shipping_refunds",
              "unallocated_refunds", "net_revenue_ex_tax", "sales_tax_collected", "sales_tax_refunded", "net_sales_tax",
            ]} />
          </section>
          <section className={`${card} overflow-hidden`}>
            <h2 className="px-4 py-3 text-sm font-semibold text-gray-900 dark:text-gray-100 border-b border-gray-200 dark:border-gray-800">Cash, fees &amp; disputes</h2>
            <MetricTable metrics={data?.summary.metrics ?? []} keys={[
              "customer_payments", "customer_refunds_cash", "customer_refunds_store_credit", "store_credit_redeemed",
              "chargebacks", "dispute_reversals", "processing_fees", "account_fees", "dispute_fees", "retained_fees",
              "fee_recovery_difference", "fee_recovery_pct", "net_proceeds_ex_tax_fees", "net_funds",
            ]} />
            {data && (
              <p className="px-4 py-3 text-xs text-gray-500 dark:text-gray-400 border-t border-gray-100 dark:border-gray-800">
                {data.refundSummary.refunds} refund(s) · {data.refundSummary.storeCreditRefunds} store-credit refund(s) ·{" "}
                {data.refundSummary.chargebacks} chargeback(s) · {data.refundSummary.disputeReversals} dispute reversal(s)
                {data.refundSummary.undatedRefunds > 0 ? ` · ${data.refundSummary.undatedRefunds} undated refund(s) overall` : ""}.
                Net funds are transaction proceeds, not bank deposits (payouts batch transactions on later dates).
              </p>
            )}
          </section>
        </div>

        {/* Geography */}
        {data && <GeoSection geo={data.geo} />}

        {/* Transactions */}
        <section className={`${card} overflow-hidden`}>
          <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-800 flex flex-wrap items-center gap-3 justify-between">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Transactions {data ? <span className="font-normal text-gray-500">({data.total.toLocaleString()})</span> : null}
            </h2>
            <input type="search" placeholder="Search order, SKU, product, transaction ID…" value={search} onChange={(e) => setSearch(e.target.value)}
              className={`${inputCls} w-full sm:w-80`} aria-label="Search transactions" />
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-800/50 text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                <tr>
                  <Th k="transactionDate" sort={sort} dir={dir} onSort={toggleSort}>Date</Th>
                  <Th k="orderNumber" sort={sort} dir={dir} onSort={toggleSort}>Order</Th>
                  <Th k="type" sort={sort} dir={dir} onSort={toggleSort}>Type</Th>
                  <Th k="paymentMethod" sort={sort} dir={dir} onSort={toggleSort}>Method</Th>
                  <th className="px-3 py-2 text-left">Payment status</th>
                  <Th k="location" sort={sort} dir={dir} onSort={toggleSort}>Location</Th>
                  <Th k="revenueExTax" sort={sort} dir={dir} onSort={toggleSort} right>Revenue excl. tax</Th>
                  <Th k="salesTax" sort={sort} dir={dir} onSort={toggleSort} right>Sales tax</Th>
                  <Th k="totalInclTax" sort={sort} dir={dir} onSort={toggleSort} right>Total</Th>
                  <Th k="netProcessingFee" sort={sort} dir={dir} onSort={toggleSort} right>Proc. fee</Th>
                  <Th k="netCash" sort={sort} dir={dir} onSort={toggleSort} right>Net cash</Th>
                  <th className="px-3 py-2" aria-label="Flags" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {data?.rows.map((r) => (
                  <TxnRow key={r.eventId} r={r} open={expanded === r.eventId} onToggle={() => setExpanded(expanded === r.eventId ? null : r.eventId)} />
                ))}
                {data && data.rows.length === 0 && (
                  <tr><td colSpan={12} className="px-3 py-10 text-center text-gray-500">No transactions match these filters.</td></tr>
                )}
                {!data && loading && (
                  <tr><td colSpan={12} className="px-3 py-10 text-center text-gray-500">Loading…</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="px-4 py-3 border-t border-gray-200 dark:border-gray-800 flex flex-wrap items-center justify-between gap-3 text-sm text-gray-600 dark:text-gray-300">
            <div className="flex items-center gap-2">
              Rows per page
              <select className={inputCls} value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                {[25, 50, 100, 200].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </div>
            <div className="flex items-center gap-2">
              <button disabled={page <= 1} onClick={() => setPage(page - 1)} className="px-3 py-1 rounded-lg border border-gray-300 dark:border-gray-700 disabled:opacity-40">Previous</button>
              <span>Page {page} of {totalPages}</span>
              <button disabled={page >= totalPages} onClick={() => setPage(page + 1)} className="px-3 py-1 rounded-lg border border-gray-300 dark:border-gray-700 disabled:opacity-40">Next</button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

// ── Pieces ──────────────────────────────────────────────────────────────────

function SelectFilter({ label, value, onChange, options, labels }: {
  label: string; value: string; onChange: (v: string) => void; options: string[]; labels?: Record<string, string>;
}) {
  return (
    <label className="text-xs text-gray-500 dark:text-gray-400">{label}
      <select className={`${inputCls} block mt-1 w-full`} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">All</option>
        {options.map((o) => <option key={o} value={o}>{labels?.[o] ?? o}</option>)}
      </select>
    </label>
  );
}

function StatCard({ label, value, sub, unknown }: { label: string; value: string; sub?: string; unknown?: number }) {
  return (
    <div className={`${card} p-4`}>
      <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-gray-900 dark:text-gray-100">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{sub}</p>}
      {!!unknown && <p className="mt-0.5 text-xs text-amber-700 dark:text-amber-400">⚠ Excludes {unknown} row(s) with missing data</p>}
    </div>
  );
}

function MetricTable({ metrics, keys }: { metrics: Metric[]; keys: string[] }) {
  const byKey = new Map(metrics.map((m) => [m.key, m]));
  return (
    <table className="w-full text-sm">
      <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
        {keys.map((k) => {
          const m = byKey.get(k);
          if (!m) return null;
          return (
            <tr key={k}>
              <td className="px-4 py-2 text-gray-700 dark:text-gray-300">
                {m.label}
                {m.hint && <span className="block text-xs text-gray-400 dark:text-gray-500">{m.hint}</span>}
              </td>
              <td className="px-4 py-2 text-right tabular-nums font-medium text-gray-900 dark:text-gray-100 whitespace-nowrap">
                {metricValue(m)}
                {m.unknown > 0 && <span className="block text-xs font-normal text-amber-700 dark:text-amber-400">⚠ {m.unknown} missing</span>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function WarningBanner({ w }: { w: ReportWarning }) {
  const styles = {
    error: { cls: "border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-300", icon: "✕", label: "Action needed" },
    warning: { cls: "border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 text-amber-900 dark:text-amber-300", icon: "⚠", label: "Data gap" },
    info: { cls: "border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 text-gray-700 dark:text-gray-300", icon: "ℹ", label: "Note" },
  }[w.severity];
  return (
    <div className={`rounded-xl border p-3 text-sm ${styles.cls}`}>
      <span aria-hidden className="mr-1.5">{styles.icon}</span>
      <strong className="mr-1">{styles.label}:</strong>{w.message}
      {w.orderNumbers && w.orderNumbers.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs underline">Show orders</summary>
          <p className="mt-1 text-xs break-words">{w.orderNumbers.join(", ")}{(w.count ?? 0) > w.orderNumbers.length ? " …" : ""}</p>
        </details>
      )}
    </div>
  );
}

function ExportLink({ href, children, primary }: { href: string; children: React.ReactNode; primary?: boolean }) {
  return (
    <a href={href}
      className={`px-3 py-1.5 text-sm font-medium rounded-lg ${primary
        ? "bg-emerald-600 hover:bg-emerald-700 text-white"
        : "border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"}`}>
      ↓ {children}
    </a>
  );
}

function Th({ k, sort, dir, onSort, right, children }: {
  k: string; sort: string; dir: "asc" | "desc"; onSort: (k: string) => void; right?: boolean; children: React.ReactNode;
}) {
  const active = sort === k;
  return (
    <th className={`px-3 py-2 ${right ? "text-right" : "text-left"}`} aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}>
      <button onClick={() => onSort(k)} className={`uppercase tracking-wide ${active ? "text-gray-900 dark:text-gray-100" : ""}`}>
        {children}{active ? (dir === "asc" ? " ▲" : " ▼") : ""}
      </button>
    </th>
  );
}

function TxnRow({ r, open, onToggle }: { r: ReportRow; open: boolean; onToggle: () => void }) {
  const neg = (c: number | null) => (c !== null && c < 0 ? "text-red-700 dark:text-red-400" : "text-gray-900 dark:text-gray-100");
  return (
    <>
      <tr className="hover:bg-gray-50 dark:hover:bg-gray-800/40 cursor-pointer" onClick={onToggle} aria-expanded={open}>
        <td className="px-3 py-2 whitespace-nowrap tabular-nums text-gray-700 dark:text-gray-300">{fmtDate(r.transactionDate)}</td>
        <td className="px-3 py-2 whitespace-nowrap font-medium text-gray-900 dark:text-gray-100">{r.orderNumber ?? "—"}</td>
        <td className="px-3 py-2 whitespace-nowrap text-gray-700 dark:text-gray-300">{TXN_TYPE_LABEL[r.type]}</td>
        <td className="px-3 py-2 whitespace-nowrap text-gray-700 dark:text-gray-300">{r.paymentMethod}</td>
        <td className="px-3 py-2 text-gray-700 dark:text-gray-300">{r.paymentStatus}</td>
        <td className="px-3 py-2 whitespace-nowrap text-gray-700 dark:text-gray-300">{r.location ?? "—"}</td>
        <td className={`px-3 py-2 text-right tabular-nums ${neg(r.revenueExTax)}`}>{money(r.revenueExTax)}</td>
        <td className={`px-3 py-2 text-right tabular-nums ${neg(r.salesTax)}`}>{money(r.salesTax)}</td>
        <td className={`px-3 py-2 text-right tabular-nums ${neg(r.totalInclTax)}`}>{money(r.totalInclTax)}</td>
        <td className="px-3 py-2 text-right tabular-nums text-gray-700 dark:text-gray-300">{money(r.netProcessingFee)}</td>
        <td className={`px-3 py-2 text-right tabular-nums ${neg(r.netCash)}`}>{money(r.netCash)}</td>
        <td className="px-3 py-2 text-center">
          {r.flags.length > 0 && <span title={r.flags.join("\n")} className="text-amber-700 dark:text-amber-400 text-xs whitespace-nowrap">⚠ {r.flags.length}</span>}
        </td>
      </tr>
      {open && (
        <tr className="bg-gray-50 dark:bg-gray-800/30">
          <td colSpan={12} className="px-4 py-3 text-xs text-gray-700 dark:text-gray-300">
            <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-1">
              <Detail k="Transaction ID" v={r.transactionId} />
              <Detail k="Original order date" v={r.originalOrderDate ? fmtDate(r.originalOrderDate) : null} />
              <Detail k="Order status" v={r.orderStatus} />
              <Detail k="Refund method" v={r.refundMethod} />
              <Detail k="Products" v={r.products || null} />
              <Detail k="SKU" v={r.skus || null} />
              <Detail k="Destination" v={[r.destination.city, r.destination.state, r.destination.postal, r.destination.country].filter(Boolean).join(", ") || null} />
              <Detail k="Tax jurisdiction / rate" v={[r.taxJurisdiction, r.taxRate].filter(Boolean).join(" · ") || null} />
              <Detail k="Product subtotal / discount" v={`${money(r.productSubtotal)} / ${money(r.discount)}`} />
              <Detail k="Shipping / insurance" v={`${money(r.shipping)} / ${money(r.insurance)}`} />
              <Detail k="Customer txn fee (net)" v={money(r.netCustomerFee)} />
              <Detail k="Other / unallocated" v={money(r.otherRevenue)} />
              <Detail k="Store credit used / deposits" v={`${money(r.storeCreditUsed)} / ${money(r.depositsApplied)}`} />
              <Detail k="Money in / out" v={`${money(r.paymentIn)} / ${money(r.paymentOut)}`} />
              <Detail k="Dispute amount / fee" v={`${money(r.disputeAmount)} / ${money(r.disputeFee)}`} />
              <Detail k="Fee recovery difference" v={money(r.feeRecoveryDiff)} />
              <Detail k="Refund reason" v={r.refundReason} />
              <Detail k="Retained fee" v={r.retainedFee ? money(r.retainedFee) : null} />
              <Detail k="Reconciled to Stripe" v={r.paymentMethodKey === "stripe" ? (r.stripeReconciled ? "Yes" : "No") : "N/A"} />
            </div>
            {r.flags.length > 0 && (
              <ul className="mt-2 space-y-0.5 text-amber-800 dark:text-amber-300">
                {r.flags.map((f) => <li key={f}>⚠ {f}</li>)}
              </ul>
            )}
            {r.note && <p className="mt-2 text-gray-600 dark:text-gray-400">Note: {r.note}</p>}
          </td>
        </tr>
      )}
    </>
  );
}

function Detail({ k, v }: { k: string; v: string | null }) {
  return (
    <div className="flex gap-2 min-w-0">
      <span className="text-gray-500 dark:text-gray-400 shrink-0">{k}:</span>
      <span className="truncate" title={v ?? undefined}>{v ?? "—"}</span>
    </div>
  );
}

function GeoSection({ geo }: { geo: GeoBreakdown }) {
  const wa = geo.washington;
  return (
    <section className="space-y-4" aria-label="Geographic breakdown">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatCard label="Washington sales (excl. tax)" value={money(wa.revenueExTax)} sub={`${wa.orders} paid order(s)`} />
        <StatCard label="WA taxable / nontaxable" value={money(wa.taxableSales)} sub={`Nontaxable ${money(wa.nontaxableSales)}`} />
        <StatCard label="WA sales tax collected" value={money(wa.taxCollected)} sub={`Refunded ${money(wa.taxRefunded)} · Net ${money(wa.netTax)}`} unknown={wa.unknownTaxRows} />
        <StatCard label="Other US / International" value={money(geo.otherUs.revenueExTax)} sub={`International ${money(geo.international.revenueExTax)}`} />
      </div>
      <div className="grid lg:grid-cols-2 gap-6">
        <GeoTable title="By US state" rows={geo.byState} />
        <GeoTable title="By country" rows={geo.byCountry} />
      </div>
      <div className={`${card} overflow-hidden`}>
        <h3 className="px-4 py-3 text-sm font-semibold text-gray-900 dark:text-gray-100 border-b border-gray-200 dark:border-gray-800">Washington tax jurisdictions</h3>
        {geo.waJurisdictions.length === 0 ? (
          <p className="px-4 py-4 text-sm text-gray-500">No taxed Washington sales in this period.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-800/50 text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">
                <tr><th className="px-3 py-2 text-left">Jurisdiction</th><th className="px-3 py-2 text-right">Rate</th><th className="px-3 py-2 text-right">Orders</th><th className="px-3 py-2 text-right">Taxable amount</th><th className="px-3 py-2 text-right">Tax collected</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {geo.waJurisdictions.map((j) => (
                  <tr key={`${j.jurisdiction}|${j.rate}`}>
                    <td className="px-3 py-2 text-gray-700 dark:text-gray-300">{j.jurisdiction}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{j.rate ?? "—"}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{j.orders}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{money(j.taxableAmount)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{money(j.taxCollected)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="px-4 py-2 text-xs text-gray-500 dark:text-gray-400 border-t border-gray-100 dark:border-gray-800">
          Jurisdiction names and rates come from Stripe Tax and are only available for orders synced while Stripe still retained the calculation (~90 days). WA DOR location codes are not provided by Stripe.
        </p>
      </div>
    </section>
  );
}

function GeoTable({ title, rows }: { title: string; rows: GeoRow[] }) {
  return (
    <div className={`${card} overflow-hidden`}>
      <h3 className="px-4 py-3 text-sm font-semibold text-gray-900 dark:text-gray-100 border-b border-gray-200 dark:border-gray-800">{title}</h3>
      <div className="overflow-x-auto max-h-96">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 dark:bg-gray-800/50 text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400 sticky top-0">
            <tr><th className="px-3 py-2 text-left">Name</th><th className="px-3 py-2 text-right">Orders</th><th className="px-3 py-2 text-right">Revenue excl. tax</th><th className="px-3 py-2 text-right">Tax collected</th><th className="px-3 py-2 text-right">Tax refunded</th></tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
            {rows.map((g) => (
              <tr key={g.key}>
                <td className="px-3 py-2 text-gray-700 dark:text-gray-300">{g.key}</td>
                <td className="px-3 py-2 text-right tabular-nums">{g.orders}</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(g.revenueExTax)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(g.taxCollected)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{money(g.taxRefunded)}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={5} className="px-3 py-4 text-center text-gray-500">No sales.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
