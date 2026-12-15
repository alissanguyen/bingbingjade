"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { btnPrimary, btnSecondary, fmtDate, inputCls, Pill } from "@/app/inventory-investments/_components/ui";
import { PRODUCTCARD_CATEGORIES, getCategoryLabel } from "@/app/products/categories";
import { bulkUpdateQuickShip } from "@/app/edit/bulk-actions";
import { productMicroUrl } from "@/lib/storage";
import { productSlug } from "@/lib/slug";
import {
  DELIST_REASONS, reasonLabel, SORTS, VIEWS,
  type ActionResult, type HealthFilter, type HealthMetrics, type HealthRow, type HealthSort, type HealthView, type LifecycleAction, type ReviewSettings,
} from "@/lib/listings/types";
import { ActionDialog, type PendingAction } from "./ActionDialog";
import { AiSummary } from "./AiSummary";
import { HistoryDialog } from "./HistoryDialog";
import { SettingsPanel } from "./SettingsPanel";

type Tab = "review" | "delisted" | "refresh";
const TABS: { id: Tab; label: string; view: HealthView }[] = [
  { id: "review", label: "Availability review", view: "due" },
  { id: "delisted", label: "Delisted", view: "delisted" },
  { id: "refresh", label: "Inventory refresh", view: "refresh" },
];
const tabOf = (v: HealthView): Tab => (v.startsWith("delisted") ? "delisted" : v.startsWith("refresh") ? "refresh" : "review");
const TAB_VIEWS: Record<Tab, HealthView[]> = {
  review: ["due", "overdue", "d60", "d90", "d120", "d180", "over30", "over90", "over120", "snoozed", "exempt", "protected", "confirmed_month", "conflict", "listed", "available", "sourced", "ship_now"],
  delisted: ["delisted", "delisted_month"],
  refresh: ["refresh", "refresh_snoozed"],
};
const defaultSort = (v: HealthView): HealthSort => (tabOf(v) === "refresh" ? "refresh_overdue" : tabOf(v) === "delisted" ? "recently_delisted" : "most_overdue");
const ACTION_LABEL: Record<LifecycleAction, string> = {
  confirm: "Confirm available", delist: "Delist", relist: "Relist", snooze: "Snooze", exempt: "Exempt", unexempt: "Remove exemption", refresh: "Refresh placement", snooze_refresh: "Snooze", mark_sold: "Mark sold",
};
const BULK: Record<Tab, LifecycleAction[]> = {
  review: ["confirm", "snooze", "exempt", "mark_sold", "delist"],
  delisted: ["relist"],
  refresh: ["refresh", "snooze_refresh"],
};

const money = (n: number | null) => (n === null ? "–" : `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`);
const ago = (d: number) => `${d.toLocaleString()} ${d === 1 ? "day" : "days"}`;

function toQuery(f: HealthFilter, sort: HealthSort, page: number): string {
  const p = new URLSearchParams({ view: f.view, sort, page: String(page) });
  if (f.category) p.set("category", f.category);
  if (f.vendor_id) p.set("vendor_id", f.vendor_id);
  if (f.min_price !== undefined) p.set("min_price", String(f.min_price));
  if (f.max_price !== undefined) p.set("max_price", String(f.max_price));
  if (f.on_sale) p.set("on_sale", "1");
  if (f.premium) p.set("premium", "1");
  if (f.q) p.set("q", f.q);
  return p.toString();
}

function rowActions(r: HealthRow, tab: Tab): LifecycleAction[] {
  if (r.lifecycle === "delisted") return ["relist"];
  if (r.lifecycle !== "listed") return [];
  if (tab === "refresh" || r.fulfillment === "ship_now") return r.protection ? [] : ["refresh", "snooze_refresh", "delist"];
  const sold: LifecycleAction[] = r.batch_id ? [] : ["mark_sold"]; // owned stock needs an order
  if (r.review_state === "exempt") return ["confirm", "unexempt", ...sold, "delist"];
  return r.protection ? ["confirm"] : ["confirm", "snooze", "exempt", ...sold, "delist"];
}

function ReviewState({ r }: { r: HealthRow }) {
  if (r.lifecycle === "delisted") return <Pill tone="gray">Delisted</Pill>;
  if (r.lifecycle !== "listed") return <Pill tone="gray">{r.lifecycle === "sold" ? "Sold" : r.lifecycle === "draft" ? "Draft" : "Archived"}</Pill>;
  if (r.protection) return <Pill tone="violet" title={reasonLabel(r.protection)}>Protected</Pill>;
  if (r.review_state === "due") return <Pill tone={r.days_since_confirmed >= r.review_interval_days + 30 ? "red" : "amber"}>Needs review</Pill>;
  if (r.review_state === "snoozed") return <Pill>Snoozed to {fmtDate(r.review_snoozed_until)}</Pill>;
  if (r.review_state === "exempt") return <Pill title={r.review_exempt_note ?? undefined}>Exempt</Pill>;
  if (r.review_state === "ship_now") return <Pill tone={r.refresh_due ? "amber" : "gray"}>{r.refresh_due ? "Ready to refresh" : "Ship Now"}</Pill>;
  return <Pill tone="emerald">Up to date</Pill>;
}

export function ListingHealthClient({ initialMetrics, initialSettings, initialFilter, vendors }: {
  initialMetrics: HealthMetrics; initialSettings: ReviewSettings; initialFilter: HealthFilter; vendors: { id: string; name: string }[];
}) {
  const [metrics, setMetrics] = useState(initialMetrics);
  const [settings, setSettings] = useState(initialSettings);
  const [showSettings, setShowSettings] = useState(false);
  const [filter, setFilter] = useState<HealthFilter>(initialFilter);
  const [sort, setSort] = useState<HealthSort>(defaultSort(initialFilter.view));
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState(initialFilter.q ?? "");
  const [data, setData] = useState<{ total: number; rows: HealthRow[]; pageSize: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [allMatching, setAllMatching] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [history, setHistory] = useState<{ id: string; name: string } | null>(null);
  const [stale, setStale] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);

  const tab = tabOf(filter.view);
  const query = toQuery(filter, sort, page);

  useEffect(() => {
    const ctrl = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refetch-on-filter-change loading flag; same pattern used elsewhere in this codebase
    setLoading(true);
    fetch(`/api/admin/listing-health?${query}`, { signal: ctrl.signal })
      .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error); return d; })
      .then(({ metrics: totals, ...d }) => { setData(d); if (totals) setMetrics(totals); setStale(!totals); setError(null); setLoading(false); })
      .catch((e: Error) => { if (e.name !== "AbortError") { setError(e.message || "Couldn't load listings."); setLoading(false); } });
    return () => ctrl.abort();
  }, [query, reload]);

  const clearSelection = useCallback(() => { setSelected(new Set()); setAllMatching(false); }, []);

  /** Any change to what's listed clears the selection, so an action never applies to rows you can't see. */
  const change = useCallback((patch: Partial<HealthFilter>) => {
    setFilter((f) => ({ ...f, ...patch }));
    if (patch.view) setSort(defaultSort(patch.view));
    setPage(1);
    clearSelection();
    setNotice(null);
  }, [clearSelection]);

  const open = useCallback((view: HealthView, extra: Partial<HealthFilter> = {}) => {
    setSearch("");
    change({ category: undefined, vendor_id: undefined, min_price: undefined, max_price: undefined, on_sale: undefined, premium: undefined, q: undefined, ...extra, view });
    setReload((x) => x + 1); // clicking the same card again still refreshes it
    tableRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [change]);

  useEffect(() => {
    const q = search.trim() || undefined;
    if (q === filter.q) return;
    const t = setTimeout(() => change({ q }), 300);
    return () => clearTimeout(t);
  }, [search, filter.q, change]);

  // Coming back to this tab picks up work done in another one, unless you're mid-selection.
  const idle = selected.size === 0 && !pending;
  useEffect(() => {
    if (!idle) return;
    const onFocus = () => setReload((x) => x + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [idle]);

  const closeDialog = useCallback(() => setPending(null), []);
  const finished = useCallback((r: ActionResult) => {
    const n = r.done + r.alreadyDone;
    setPending(null);
    setNotice(`${n.toLocaleString()} ${n === 1 ? "piece" : "pieces"} updated.`);
    clearSelection();
    setPage(1);
    setReload((x) => x + 1);
  }, [clearSelection]);

  const rows = data?.rows ?? [];
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / (data?.pageSize ?? 50)));
  const pageSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const count = allMatching ? total : selected.size;

  function toggle(id: string) {
    setAllMatching(false);
    setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }
  function togglePage() {
    setAllMatching(false);
    setSelected((s) => { const n = new Set(s); rows.forEach((r) => (pageSelected ? n.delete(r.id) : n.add(r.id))); return n; });
  }
  /** Settle a Ship Now / sourced mismatch. Sets both fields; price, dates and orders stay as they are. */
  async function setFulfillment(ids: string[], shipNow: boolean) {
    const n = `${ids.length} ${ids.length === 1 ? "piece" : "pieces"}`;
    if (!window.confirm(shipNow
      ? `Set ${n} to Ship Now? Customers will see fast shipping. Only do this for pieces you have in hand.`
      : `Set ${n} to Sourced? The Ship Now label comes off the store, and availability reviews start.`)) return;
    setFixing(true);
    setError(null);
    const r = await bulkUpdateQuickShip(ids, shipNow).catch(() => ({ error: "Couldn't update the fulfillment type." }));
    setFixing(false);
    if (r.error) setError(r.error);
    else finished({ done: ids.length, alreadyDone: 0, skipped: [], failed: [] });
  }
  function bulk(action: LifecycleAction) {
    setPending({
      action,
      selection: allMatching ? { mode: "filter", filter } : { mode: "ids", ids: [...selected] },
      label: allMatching ? `All ${total.toLocaleString()} matching “${VIEWS[filter.view]}”` : `${selected.size.toLocaleString()} selected`,
    });
  }

  const cards: { label: string; value: number | string; view: HealthView; tone?: string }[] = [
    { label: "Needs review", value: metrics.due, view: "due", tone: metrics.due ? "text-amber-600 dark:text-amber-400" : undefined },
    { label: "30+ days past due", value: metrics.overdue, view: "overdue", tone: metrics.overdue ? "text-red-600 dark:text-red-400" : undefined },
    { label: "Over 30 days unconfirmed", value: metrics.over_30 ?? "—", view: "over30" },
    { label: "Over 90 days unconfirmed", value: metrics.over_90, view: "over90" },
    { label: "Over 120 days unconfirmed", value: metrics.over_120, view: "over120" },
    { label: "Share of sourced due", value: `${metrics.due_pct}%`, view: "due" },
    { label: "Confirmed this month", value: metrics.confirmed_month, view: "confirmed_month" },
    { label: "Public listings", value: metrics.listed, view: "listed" },
    { label: "Available", value: metrics.available, view: "available" },
    { label: "Sourced For You", value: metrics.sourced, view: "sourced" },
    { label: "Ship Now", value: metrics.ship_now, view: "ship_now" },
    { label: "Ready to refresh", value: metrics.refresh_due, view: "refresh" },
    { label: "Delisted", value: metrics.delisted, view: "delisted" },
    { label: "Delisted this month", value: metrics.delisted_month, view: "delisted_month" },
    { label: "Protected", value: metrics.protected, view: "protected" },
  ];
  const control = inputCls.replace("w-full", "");

  return (
    <div>
      <div className="mb-6 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        {cards.map((c) => (
          <button key={c.label} type="button" onClick={() => open(c.view)}
            className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-3 py-2.5 text-left hover:border-emerald-400 dark:hover:border-emerald-700 transition-colors">
            <span className={`block text-lg font-semibold tabular-nums ${c.tone ?? "text-gray-900 dark:text-gray-100"}`}>{typeof c.value === "number" ? c.value.toLocaleString() : c.value}</span>
            <span className="block text-xs text-gray-500 dark:text-gray-400">{c.label}</span>
          </button>
        ))}
      </div>

      {stale && <p role="alert" className="mb-6 text-sm text-amber-700 dark:text-amber-400">The totals above couldn&apos;t be updated and may be old. <button type="button" className="underline" onClick={() => setReload((x) => x + 1)}>Try again</button></p>}

      {metrics.fulfillment_conflict > 0 && (
        <p className="mb-6 text-sm text-amber-700 dark:text-amber-400">
          {metrics.fulfillment_conflict} {metrics.fulfillment_conflict === 1 ? "piece is" : "pieces are"} marked Ship Now in one place and sourced in another. They&apos;re treated as Ship Now, so they skip review.{" "}
          <button type="button" className="underline" onClick={() => open("conflict")}>Fix them</button>
        </p>
      )}

      <AiSummary onOpen={open} />
      {showSettings && <SettingsPanel settings={settings} onClose={() => setShowSettings(false)} onSaved={(s) => { setSettings(s); setShowSettings(false); setNotice("Settings saved."); setReload((x) => x + 1); }} />}

      <div ref={tableRef} className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 dark:border-gray-800 scroll-mt-4">
        <div role="tablist" className="flex gap-5">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => open(t.view)}
              className={`-mb-px border-b-2 pb-2.5 text-sm font-medium transition-colors ${tab === t.id ? "border-emerald-600 text-emerald-700 dark:text-emerald-400" : "border-transparent text-gray-500 hover:text-gray-800 dark:hover:text-gray-200"}`}>
              {t.label}
            </button>
          ))}
        </div>
        <button type="button" className="pb-2.5 text-sm text-gray-500 hover:text-emerald-600" onClick={() => setShowSettings((v) => !v)}>Settings</button>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <input type="search" aria-label="Search listings" placeholder="Search name, ID or SKU" value={search} onChange={(e) => setSearch(e.target.value)} className={`${control} w-full sm:w-60`} />
        <select aria-label="Show" value={filter.view} onChange={(e) => change({ view: e.target.value as HealthView })} className={control}>
          {TAB_VIEWS[tab].map((v) => <option key={v} value={v}>{VIEWS[v]}</option>)}
        </select>
        <select aria-label="Category" value={filter.category ?? ""} onChange={(e) => change({ category: e.target.value || undefined })} className={control}>
          <option value="">All categories</option>
          {PRODUCTCARD_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </select>
        <select aria-label="Supplier" value={filter.vendor_id ?? ""} onChange={(e) => change({ vendor_id: e.target.value || undefined })} className={`${control} max-w-44`}>
          <option value="">All suppliers</option>
          {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
        <input type="number" min={0} aria-label="Minimum price" placeholder="Min $" value={filter.min_price ?? ""} onChange={(e) => change({ min_price: e.target.value === "" ? undefined : Number(e.target.value) })} className={`${control} w-24`} />
        <input type="number" min={0} aria-label="Maximum price" placeholder="Max $" value={filter.max_price ?? ""} onChange={(e) => change({ max_price: e.target.value === "" ? undefined : Number(e.target.value) })} className={`${control} w-24`} />
        <label className="flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-300"><input type="checkbox" className="accent-emerald-600" checked={!!filter.on_sale} onChange={(e) => change({ on_sale: e.target.checked || undefined })} />On sale</label>
        <label className="flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-300"><input type="checkbox" className="accent-emerald-600" checked={!!filter.premium} onChange={(e) => change({ premium: e.target.checked || undefined })} />{money(settings.premium_min_usd)} and up</label>
        <select aria-label="Sort" value={sort} onChange={(e) => { setSort(e.target.value as HealthSort); setPage(1); clearSelection(); }} className={`${control} sm:ml-auto`}>
          {(Object.keys(SORTS) as HealthSort[]).filter((s) => (s !== "recently_delisted" || tab === "delisted") && (s !== "refresh_overdue" || tab === "refresh")).map((s) => <option key={s} value={s}>{SORTS[s]}</option>)}
        </select>
      </div>

      {notice && <p role="status" className="mb-3 text-sm text-emerald-700 dark:text-emerald-400">{notice}</p>}
      {error && <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">{error} <button type="button" className="underline" onClick={() => setReload((x) => x + 1)}>Try again</button></p>}

      <div className="mb-2 flex min-h-9 flex-wrap items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
        {count === 0 ? (
          <span>{loading && !data ? "Loading…" : `${total.toLocaleString()} ${total === 1 ? "piece" : "pieces"}`}</span>
        ) : (
          <>
            <span className="font-medium text-gray-900 dark:text-gray-100">{count.toLocaleString()} selected</span>
            {!allMatching && pageSelected && total > rows.length && filter.view !== "conflict" && (
              <button type="button" className="text-emerald-600 dark:text-emerald-400 hover:underline" onClick={() => setAllMatching(true)}>Select all {total.toLocaleString()} matching</button>
            )}
            <button type="button" className="mr-2 text-gray-500 hover:underline" onClick={clearSelection}>Clear</button>
            {filter.view === "conflict" && ([true, false] as const).map((shipNow) => (
              <button key={String(shipNow)} type="button" disabled={fixing} className={shipNow ? btnPrimary.replace("py-2", "py-1.5") : btnSecondary} onClick={() => setFulfillment([...selected], shipNow)}>{shipNow ? "Set to Ship Now" : "Set to Sourced"}</button>
            ))}
            {(filter.view === "conflict" ? [] : filter.view === "exempt" ? (["confirm", "unexempt", "mark_sold", "delist"] as LifecycleAction[]) : filter.view === "ship_now" ? (["refresh", "delist"] as LifecycleAction[]) : BULK[tab]).map((a, i) => (
              <button key={a} type="button" className={i === 0 ? btnPrimary.replace("py-2", "py-1.5") : btnSecondary} onClick={() => bulk(a)}>{ACTION_LABEL[a]}</button>
            ))}
          </>
        )}
      </div>

      <div className={`relative overflow-x-auto rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 ${loading ? "opacity-60" : ""}`} aria-busy={loading}>
        <table className="w-full min-w-[1080px] text-left text-sm">
          <thead className="border-b border-gray-200 dark:border-gray-800 text-xs text-gray-500 dark:text-gray-400">
            <tr>
              <th className="w-10 px-3 py-2.5"><input type="checkbox" aria-label="Select this page" className="accent-emerald-600" checked={allMatching || pageSelected} onChange={togglePage} disabled={rows.length === 0} /></th>
              <th className="px-2 py-2.5 font-medium">Piece</th>
              <th className="px-2 py-2.5 font-medium">Price</th>
              <th className="px-2 py-2.5 font-medium">Listed</th>
              <th className="px-2 py-2.5 font-medium">{tab === "refresh" ? "Last refresh" : tab === "delisted" ? "Delisted" : "Last confirmed"}</th>
              <th className="px-2 py-2.5 font-medium">{tab === "refresh" ? "Holding since" : "Next review"}</th>
              <th className="px-2 py-2.5 font-medium">Status</th>
              <th className="px-2 py-2.5 font-medium">Supplier</th>
              <th className="px-3 py-2.5"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
            {rows.map((r) => {
              const actions = rowActions(r, tab);
              return (
                <tr key={r.id} className="align-top text-gray-600 dark:text-gray-300">
                  <td className="px-3 py-3"><input type="checkbox" aria-label={`Select ${r.name}`} className="accent-emerald-600" checked={allMatching || selected.has(r.id)} onChange={() => toggle(r.id)} /></td>
                  <td className="px-2 py-3">
                    <div className="flex gap-3">
                      <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-gray-100 dark:bg-gray-800">
                        {r.image && <Image src={productMicroUrl(r.image)} alt="" fill sizes="48px" loading="lazy" unoptimized className="object-cover" />}
                      </div>
                      <div className="min-w-0 max-w-72">
                        <Link href={`/products/${productSlug(r)}`} target="_blank" prefetch={false} className="line-clamp-2 font-medium text-gray-900 dark:text-gray-100 hover:text-emerald-700 dark:hover:text-emerald-400">{r.name}</Link>
                        <p className="text-xs text-gray-400">{getCategoryLabel(r.category)} · {r.sku ?? r.public_id} · {r.fulfillment === "ship_now" ? "Ship Now" : "Sourced"}</p>
                        {r.fulfillment_conflict && (
                          <p className="text-xs text-amber-600 dark:text-amber-400">
                            The store shows {r.quick_ship ? "Ship Now" : "standard shipping"}, but it was added as {r.quick_ship ? "sourced" : "in stock"}.{" "}
                            <button type="button" disabled={fixing} className="underline" onClick={() => setFulfillment([r.id], true)}>Set to Ship Now</button>{" · "}
                            <button type="button" disabled={fixing} className="underline" onClick={() => setFulfillment([r.id], false)}>Set to Sourced</button>
                          </p>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-2 py-3 tabular-nums">
                    {r.on_sale && r.sale_price !== null ? <><span className="text-gray-900 dark:text-gray-100">{money(r.sale_price)}</span><span className="block text-xs text-gray-400 line-through">{money(r.regular_price)}</span></> : <span className="text-gray-900 dark:text-gray-100">{money(r.regular_price)}</span>}
                  </td>
                  <td className="whitespace-nowrap px-2 py-3" title={r.listed_at_estimated ? "Estimated from when the product was added" : undefined}>
                    {r.listed_at_estimated && "~"}{fmtDate(r.listed_at)}<span className="block text-xs text-gray-400">{ago(r.listing_age_days)} ago</span>
                  </td>
                  <td className="px-2 py-3">
                    {tab === "refresh" ? (r.renewed_at ? fmtDate(r.renewed_at) : "Never")
                      : tab === "delisted" ? <>{fmtDate(r.delisted_at)}<span className="block text-xs text-gray-400">{r.delisted_reason ? DELIST_REASONS[r.delisted_reason] : ""}</span>{r.delisted_note && <span className="block max-w-48 text-xs text-gray-400 line-clamp-2" title={r.delisted_note}>{r.delisted_note}</span>}</>
                      : r.fulfillment === "ship_now" ? "–"
                      : <>{r.last_availability_confirmed_at ? fmtDate(r.last_availability_confirmed_at) : "Never"}<span className="block text-xs text-gray-400">{ago(r.days_since_confirmed)} unconfirmed</span></>}
                  </td>
                  <td className="whitespace-nowrap px-2 py-3">
                    {tab === "refresh" ? fmtDate(r.held_since) : r.lifecycle !== "listed" || r.fulfillment === "ship_now" || r.review_state === "exempt" ? "–" : fmtDate(r.review_snoozed_until && r.review_state === "snoozed" ? r.review_snoozed_until : r.review_due_at)}
                  </td>
                  <td className="px-2 py-3">
                    <ReviewState r={r} />
                    {r.protection && <span className="mt-1 block max-w-40 text-xs text-gray-400">{reasonLabel(r.protection)}</span>}
                  </td>
                  <td className="max-w-40 px-2 py-3">{r.vendor_name ?? "–"}{r.batch_name && <span className="block text-xs text-gray-400">{r.batch_name}</span>}</td>
                  <td className="px-3 py-3">
                    <div className="ml-auto flex w-56 flex-wrap items-center justify-end gap-x-3 gap-y-1.5 whitespace-nowrap text-xs">
                      {actions.map((a, i) => (
                        <button key={a} type="button" onClick={() => setPending({ action: a, selection: { mode: "ids", ids: [r.id] }, label: r.name })}
                          className={i === 0 ? "rounded-md bg-emerald-50 dark:bg-emerald-950/40 px-2 py-1 font-medium text-emerald-700 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/50" : a === "delist" ? "text-red-600 dark:text-red-400 hover:underline" : "text-gray-500 hover:underline"}>
                          {ACTION_LABEL[a]}
                        </button>
                      ))}
                      <Link href={`/edit/${r.id}`} target="_blank" prefetch={false} className="text-gray-500 hover:underline">{tab === "refresh" ? "Edit price, sale or photos" : "Edit"}</Link>
                      {r.lifecycle === "listed" && <Link href="/orders-admin" target="_blank" prefetch={false} className="text-gray-500 hover:underline">Record a sale</Link>}
                      <button type="button" className="text-gray-500 hover:underline" onClick={() => setHistory({ id: r.id, name: r.name })}>History</button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {!loading && rows.length === 0 && !error && (
              <tr><td colSpan={9} className="px-4 py-12 text-center text-gray-500 dark:text-gray-400">{filter.view === "due" && !filter.q ? "Nothing needs review right now." : "No pieces match."}</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {pages > 1 && (
        <div className="mt-4 flex items-center justify-between text-sm text-gray-500 dark:text-gray-400">
          <span>Page {page} of {pages}</span>
          <div className="flex gap-2">
            <button type="button" className={btnSecondary} disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>Previous</button>
            <button type="button" className={btnSecondary} disabled={page >= pages || loading} onClick={() => setPage(page + 1)}>Next</button>
          </div>
        </div>
      )}

      {pending && <ActionDialog pending={pending} onClose={closeDialog} onDone={finished} />}
      {history && <HistoryDialog productId={history.id} name={history.name} onClose={() => setHistory(null)} />}
    </div>
  );
}
