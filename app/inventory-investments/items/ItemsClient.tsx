"use client";

import { useDeferredValue, useMemo, useState } from "react";
import Link from "next/link";
import type { ItemStatus } from "@/lib/inventory-investments/metrics";
import type { CostBasis } from "@/lib/inventory-investments/money";
import { BulkEntry } from "../_components/BulkEntry";
import { Card, EmptyState, IncompleteNote, Pill, StatusBadge, btnSecondary, fmtCents, fmtDate, fmtDays, fmtNumber, fmtPct, inputCls } from "../_components/ui";

export interface ItemRow {
  id: string;
  code: string | null;
  name: string;
  category: string | null;
  status: ItemStatus;
  archived: boolean;
  purchaseDate: string | null;
  currency: string | null;
  originalAmount: number | null;
  goodsCents: number;
  costBasis: CostBasis;
  landedCents: number;
  priceCents: number | null;
  priceIsPlanned: boolean;
  soldCents: number | null;
  profitCents: number | null;
  profitIsRealized: boolean;
  daysSincePurchase: number | null;
  daysSinceListing: number | null;
  productId: string | null;
  productName: string | null;
  imageUrl: string | null;
  tripId: string | null;
  tripName: string | null;
  incomplete: boolean;
}

type StatusFilter = "all" | "unlisted" | "listed" | "sold" | "disposed" | "archived";
type SortKey = "purchase" | "cost" | "age" | "profit" | "name";
const PAGE = 50;

const STATUS_GROUP: Record<StatusFilter, (s: ItemStatus, archived: boolean) => boolean> = {
  all: (_s, a) => !a,
  unlisted: (s, a) => !a && (s === "purchased" || s === "in_transit" || s === "unlisted"),
  listed: (s, a) => !a && (s === "listed" || s === "reserved"),
  sold: (s, a) => !a && s === "sold",
  disposed: (s, a) => !a && (s === "damaged" || s === "lost" || s === "written_off" || s === "returned_to_supplier"),
  archived: (_s, a) => a,
};

export function ItemsClient({ rows, trips, settings, existingCertificates, openEntry }: {
  rows: ItemRow[];
  trips: { id: string; name: string }[];
  settings: { cnyPerUsd: number; vndPerUsd: number; fixedSellingUsd?: number };
  existingCertificates: string[];
  openEntry: boolean;
}) {
  const [showEntry, setShowEntry] = useState(openEntry);
  const [q, setQ] = useState("");
  const query = useDeferredValue(q.trim().toLowerCase());
  const [status, setStatus] = useState<StatusFilter>("all");
  const [category, setCategory] = useState("");
  const [trip, setTrip] = useState("");
  const [sort, setSort] = useState<SortKey>("purchase");
  const [page, setPage] = useState(0);

  const categories = useMemo(() => [...new Set(rows.map((r) => r.category).filter((c): c is string => !!c))].sort(), [rows]);
  const counts = useMemo(() => Object.fromEntries((Object.keys(STATUS_GROUP) as StatusFilter[]).map((k) => [k, rows.filter((r) => STATUS_GROUP[k](r.status, r.archived)).length])) as Record<StatusFilter, number>, [rows]);

  const filtered = useMemo(() => {
    const list = rows.filter((r) =>
      STATUS_GROUP[status](r.status, r.archived) &&
      (!category || r.category === category) &&
      (!trip || r.tripId === trip) &&
      (!query || [r.name, r.code, r.productName, r.tripName, r.category].some((v) => v?.toLowerCase().includes(query)))
    );
    const by: Record<SortKey, (a: ItemRow, b: ItemRow) => number> = {
      purchase: (a, b) => (b.purchaseDate ?? "").localeCompare(a.purchaseDate ?? ""),
      cost: (a, b) => b.landedCents - a.landedCents,
      age: (a, b) => (b.daysSincePurchase ?? -1) - (a.daysSincePurchase ?? -1),
      profit: (a, b) => (b.profitCents ?? -Infinity) - (a.profitCents ?? -Infinity),
      name: (a, b) => a.name.localeCompare(b.name),
    };
    return list.sort(by[sort]);
  }, [rows, status, category, trip, query, sort]);

  const pageRows = filtered.slice(page * PAGE, page * PAGE + PAGE);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const filteredCost = filtered.reduce((s, r) => s + r.landedCents, 0);

  return (
    <div className="space-y-5">
      <Card
        title={showEntry ? "Add Items" : undefined}
        actions={
          <div className="flex items-center gap-2 ml-auto">
            <a className={btnSecondary} href="/api/admin/inventory-investments/export?kind=items">Export CSV</a>
            <button className={btnSecondary} onClick={() => setShowEntry((s) => !s)}>{showEntry ? "Close entry" : "+ Add items"}</button>
          </div>
        }
      >
        {showEntry ? (
          <BulkEntry trips={trips} settings={settings} existingCertificates={existingCertificates} />
        ) : (
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Record pieces as soon as they&apos;re bought, before they&apos;re photographed or listed. Link each one to its product listing later. Prices in CNY and VND are converted with the rate you enter, and that rate stays on the record.
          </p>
        )}
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        {(Object.keys(STATUS_GROUP) as StatusFilter[]).map((s) => (
          <button key={s} onClick={() => { setStatus(s); setPage(0); }}
            className={`rounded-full px-3 py-1 text-xs font-medium border transition-colors ${status === s ? "bg-emerald-600 border-emerald-600 text-white" : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"}`}>
            {s === "unlisted" ? "Unlisted" : s === "listed" ? "Listed, unsold" : s[0].toUpperCase() + s.slice(1)} ({counts[s]})
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <input value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} placeholder="Search name, INV id, product, trip…" className={`${inputCls} col-span-2 sm:col-span-1`} />
        <select value={category} onChange={(e) => { setCategory(e.target.value); setPage(0); }} className={inputCls}>
          <option value="">All categories</option>
          {categories.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select value={trip} onChange={(e) => { setTrip(e.target.value); setPage(0); }} className={inputCls}>
          <option value="">All trips</option>
          {trips.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className={inputCls}>
          <option value="purchase">Newest purchase</option>
          <option value="cost">Highest cost</option>
          <option value="age">Oldest stock</option>
          <option value="profit">Highest profit</option>
          <option value="name">Name</option>
        </select>
      </div>

      {rows.length === 0 ? (
        <EmptyState icon="💎" title="No individual items yet.">Use “+ Add items” to record pieces bought on their own.</EmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState icon="🔍" title="No items match these filters." />
      ) : (
        <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 overflow-x-auto">
          <table className="w-full text-sm min-w-[1000px]">
            <thead className="bg-gray-50 dark:bg-gray-950/40">
              <tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
                <th className="py-2 pl-4 pr-2 font-medium">Item</th>
                <th className="py-2 px-2 font-medium">Status</th>
                <th className="py-2 px-2 font-medium">Purchased</th>
                <th className="py-2 px-2 font-medium text-right">Original</th>
                <th className="py-2 px-2 font-medium text-right">Landed Cost</th>
                <th className="py-2 px-2 font-medium text-right">Retail / Sold</th>
                <th className="py-2 px-2 font-medium text-right">Profit · Margin</th>
                <th className="py-2 px-2 font-medium text-right">Age</th>
                <th className="py-2 pl-2 pr-4 font-medium">Product · Trip</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {pageRows.map((r) => {
                const base = r.soldCents ?? r.priceCents;
                const margin = r.profitCents !== null && base ? (r.profitCents / base) * 100 : null;
                return (
                  <tr key={r.id} className="hover:bg-gray-50 dark:hover:bg-gray-800/40">
                    <td className="py-2 pl-4 pr-2">
                      <Link href={`/inventory-investments/items/${r.id}`} className="flex items-center gap-3 min-w-0">
                        {r.imageUrl
                          ? <img src={r.imageUrl} alt="" className="w-9 h-9 rounded-lg object-cover shrink-0" />
                          : <span className="w-9 h-9 rounded-lg bg-gray-100 dark:bg-gray-800 shrink-0 flex items-center justify-center text-gray-300">◇</span>}
                        <span className="min-w-0">
                          <span className="block font-medium text-gray-900 dark:text-gray-100 truncate max-w-[220px] hover:underline">{r.name}</span>
                          <span className="block text-xs text-gray-400 font-mono">{r.code}{r.category ? <span className="font-sans"> · {r.category}</span> : null}</span>
                        </span>
                      </Link>
                    </td>
                    <td className="py-2 px-2"><StatusBadge status={r.status} />{r.incomplete && <span className="ml-1"><IncompleteNote show>!</IncompleteNote></span>}</td>
                    <td className="py-2 px-2 text-gray-600 dark:text-gray-300 whitespace-nowrap">{fmtDate(r.purchaseDate)}</td>
                    <td className="py-2 px-2 text-right tabular-nums text-gray-600 dark:text-gray-300 whitespace-nowrap">
                      {r.originalAmount !== null ? `${fmtNumber(r.originalAmount)} ${r.currency}` : "—"}
                      <span className="block text-xs text-gray-400">{fmtCents(r.goodsCents)} {r.costBasis === "actual_usd" ? "paid" : r.costBasis === "converted_estimate" ? "est." : ""}</span>
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums font-medium text-gray-900 dark:text-gray-100">{fmtCents(r.landedCents)}</td>
                    <td className="py-2 px-2 text-right tabular-nums text-gray-700 dark:text-gray-300 whitespace-nowrap">
                      {r.soldCents !== null ? <>{fmtCents(r.soldCents)}<span className="block text-xs text-emerald-600">sold</span></>
                        : r.priceCents !== null ? <>{fmtCents(r.priceCents)}<span className="block text-xs text-gray-400">{r.priceIsPlanned ? "planned" : "listed"}</span></> : "—"}
                    </td>
                    <td className={`py-2 px-2 text-right tabular-nums whitespace-nowrap ${r.profitCents === null ? "text-gray-400" : r.profitCents >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>
                      {fmtCents(r.profitCents)}
                      <span className="block text-xs text-gray-400">{fmtPct(margin, 0)} {r.profitCents !== null ? (r.profitIsRealized ? "realized" : "est.") : ""}</span>
                    </td>
                    <td className="py-2 px-2 text-right text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
                      {fmtDays(r.daysSincePurchase)}
                      {r.daysSinceListing !== null && <span className="block">listed {fmtDays(r.daysSinceListing)}</span>}
                    </td>
                    <td className="py-2 pl-2 pr-4 text-xs">
                      {r.productId ? <span className="text-gray-700 dark:text-gray-300 truncate block max-w-[180px]">{r.productName}</span> : <Pill tone="violet">No listing yet</Pill>}
                      {r.tripName && <span className="block text-gray-400 truncate max-w-[180px]">{r.tripName}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="flex items-center justify-between gap-3 px-4 py-2 border-t border-gray-100 dark:border-gray-800 text-xs text-gray-500 dark:text-gray-400">
            <span>{filtered.length} items · {fmtCents(filteredCost)} landed cost</span>
            {pages > 1 && (
              <span className="flex items-center gap-2">
                <button className={btnSecondary} disabled={page === 0} onClick={() => setPage((p) => p - 1)}>‹</button>
                {page + 1} / {pages}
                <button className={btnSecondary} disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)}>›</button>
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
