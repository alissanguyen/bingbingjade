"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { RecoveryResult } from "@/lib/inventory-investments/recovery";
import { CURRENCIES } from "@/lib/inventory-investments/money";
import { breakEvenText, ListingProgress } from "../_components/ui";
import { Card, EmptyState, IncompleteNote, Pill, RecoveryBadge, RecoveryBar, btnPrimary, btnSecondary, fmtCents, fmtDate, fmtDays, fmtPct, inputCls, labelCls } from "../_components/ui";

export interface BatchCard {
  id: string;
  name: string;
  code: string | null;
  vendor: string | null;
  country: string | null;
  purchaseDate: string | null;
  status: string;
  archived: boolean;
  tripName: string | null;
  investmentCents: number;
  items: number;
  sold: number;
  unlisted: number;
  sellThroughPct: number | null;
  unallocatedCents: number;
  recovery: RecoveryResult;
  incomplete: boolean;
  purchased: number;
  listed: number;
  soldListed: number;
  soldWithoutListing: number;
  unlistedCostCents: number;
}

export function SelfSourcedBatchesClient({ cards, trips, settings, openCreate, presetTripId }: {
  cards: BatchCard[];
  trips: { id: string; name: string }[];
  settings: { cnyPerUsd: number; vndPerUsd: number };
  openCreate: boolean;
  presetTripId: string | null;
}) {
  const router = useRouter();
  const [show, setShow] = useState(openCreate);
  const [showArchived, setShowArchived] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: "", batch_code: "", description: "", vendor: "", country: "China", sourcing_trip_id: presetTripId ?? "",
    purchase_date: new Date().toISOString().slice(0, 10), purchase_date_end: "", received_date: "", status: "draft",
    default_currency: "CNY", default_exchange_rate: String(settings.cnyPerUsd), shared_expense_allocation_method: "proportional",
    freight_cost_usd: "", insurance_cost_usd: "", duties_cost_usd: "", certification_cost_usd: "", misc_cost_usd: "", notes: "",
  });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const v = e.target.value;
    setForm((f) => ({ ...f, [k]: v, ...(k === "default_currency" ? { default_exchange_rate: v === "USD" ? "1" : v === "VND" ? String(settings.vndPerUsd) : String(settings.cnyPerUsd) } : {}) }));
  };

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { ...form, sourcing_type: "self_sourced_batch" };
      for (const k of ["freight_cost_usd", "insurance_cost_usd", "duties_cost_usd", "certification_cost_usd", "misc_cost_usd"]) body[k] = parseFloat(String(body[k]) || "0") || 0;
      const res = await fetch("/api/admin/inventory-batches", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "Could not create batch."); return; }
      router.push(`/inventory-investments/batches/${data.batch.id}?add=1`);
    } finally {
      setSaving(false);
    }
  }

  const visible = cards.filter((c) => showArchived || !c.archived);

  return (
    <div className="space-y-5">
      <div className="flex justify-between items-center gap-3 flex-wrap">
        <label className="text-xs text-gray-500 dark:text-gray-400 flex items-center gap-2"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label>
        <div className="flex gap-2">
          <a className={btnSecondary} href="/api/admin/inventory-investments/export?kind=investments">Export CSV</a>
          <button className={btnSecondary} onClick={() => setShow((s) => !s)}>{show ? "Close" : "+ New self-sourced batch"}</button>
        </div>
      </div>

      {show && (
        <Card title="New Self-Sourced Batch">
          <form onSubmit={create} className="space-y-4">
            {error && <p className="text-sm text-red-500">{error}</p>}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="col-span-2"><label className={labelCls}>Batch name *</label><input required value={form.name} onChange={set("name")} placeholder="e.g. Foshan — Lavender Bangle Collection" className={inputCls} /></div>
              <div><label className={labelCls}>Batch code</label><input value={form.batch_code} onChange={set("batch_code")} placeholder="e.g. CN-2026-11-A" className={inputCls} /></div>
              <div><label className={labelCls}>Sourcing trip</label><select value={form.sourcing_trip_id} onChange={set("sourcing_trip_id")} className={inputCls}><option value="">None</option>{trips.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
              <div><label className={labelCls}>Vendor / market</label><input value={form.vendor} onChange={set("vendor")} className={inputCls} /></div>
              <div><label className={labelCls}>Country</label><input value={form.country} onChange={set("country")} className={inputCls} /></div>
              <div><label className={labelCls}>Purchase date *</label><input required type="date" value={form.purchase_date} onChange={set("purchase_date")} className={inputCls} /></div>
              <div><label className={labelCls}>…through (optional)</label><input type="date" value={form.purchase_date_end} onChange={set("purchase_date_end")} className={inputCls} /></div>
              <div><label className={labelCls}>Received date</label><input type="date" value={form.received_date} onChange={set("received_date")} className={inputCls} /></div>
              <div><label className={labelCls}>Status</label><select value={form.status} onChange={set("status")} className={inputCls}><option value="draft">Draft</option><option value="in_transit">In transit</option><option value="received">Received</option><option value="closed">Closed</option></select></div>
              <div><label className={labelCls}>Default currency</label><select value={form.default_currency} onChange={set("default_currency")} className={inputCls}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></div>
              <div><label className={labelCls}>Default rate (per USD)</label><input type="number" step="0.0001" min="0" disabled={form.default_currency === "USD"} value={form.default_exchange_rate} onChange={set("default_exchange_rate")} className={inputCls} /></div>
            </div>
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 mb-2">Shared acquisition costs (USD)</p>
              <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
                {([["freight_cost_usd", "Int'l shipping"], ["duties_cost_usd", "Customs / duties"], ["insurance_cost_usd", "Insurance"], ["certification_cost_usd", "Shared certification"], ["misc_cost_usd", "Other direct"]] as const).map(([k, l]) => (
                  <div key={k}><label className={labelCls}>{l}</label><input type="number" min="0" step="0.01" value={form[k]} onChange={set(k)} placeholder="0.00" className={inputCls} /></div>
                ))}
                <div><label className={labelCls}>Allocate by</label><select value={form.shared_expense_allocation_method} onChange={set("shared_expense_allocation_method")} className={inputCls}><option value="proportional">Item cost</option><option value="equal">Equal split</option><option value="manual">Manual</option></select></div>
              </div>
              <p className="text-xs text-gray-400 mt-1">Only enter costs here that aren&apos;t also recorded as trip travel expenses, so nothing is counted twice. The batch&apos;s goods cost is the sum of each item&apos;s price.</p>
            </div>
            <div><label className={labelCls}>Description / notes</label><textarea rows={2} value={form.description} onChange={set("description")} className={`${inputCls} resize-none`} /></div>
            <button type="submit" className={btnPrimary} disabled={saving}>{saving ? "Creating…" : "Create batch & add items"}</button>
          </form>
        </Card>
      )}

      {visible.length === 0 ? (
        <EmptyState icon="🧺" title="No self-sourced batches yet.">Create one, then enter each piece&apos;s price. Shared shipping, duties and certification costs are spread across the pieces for you.</EmptyState>
      ) : (
        <div className="space-y-3">
          {visible.map((b) => (
            <Link key={b.id} href={`/inventory-investments/batches/${b.id}`} className="block rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-4 hover:border-emerald-300 dark:hover:border-emerald-700 transition-colors">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-semibold text-gray-900 dark:text-gray-100">{b.name}</p>
                    {b.code && <span className="font-mono text-xs text-gray-400">{b.code}</span>}
                    <RecoveryBadge r={b.recovery} />
                    {b.archived && <Pill>Archived</Pill>}
                    <IncompleteNote show={b.incomplete} />
                  </div>
                  <p className="text-xs text-gray-400 mt-1">{[b.vendor, b.country, b.tripName, b.purchaseDate && `Purchased ${fmtDate(b.purchaseDate)}`].filter(Boolean).join(" · ")}</p>
                </div>
                <div className="text-right shrink-0">
                  <p className="font-bold text-gray-900 dark:text-gray-100">{fmtCents(b.investmentCents)}</p>
                  <p className="text-xs text-gray-400">{b.items} items · {b.sold} sold ({fmtPct(b.sellThroughPct, 0)})</p>
                </div>
              </div>
              <div className="mt-3 flex items-center justify-between gap-3 flex-wrap">
                <div className="flex-1 min-w-[200px]"><RecoveryBar r={b.recovery} /></div>
                <span className="text-xs text-gray-500 dark:text-gray-400" title="Received → Break-Even (headline) · Purchase → Break-Even">
                  {b.recovery.firstBreakEvenDate
                    ? `Received → break-even: ${breakEvenText(b.recovery, "received").value} · from purchase ${fmtDays(b.recovery.daysPurchaseToBreakEven)}`
                    : `${fmtCents(b.recovery.remainingCents)} to recover · ${b.recovery.daysSinceReceived !== null ? `${fmtDays(b.recovery.daysSinceReceived)} since receipt` : "not received yet"}`}
                </span>
                {b.unlisted > 0 && <Pill tone="violet">{b.unlisted} unlisted · {fmtCents(b.unlistedCostCents)}</Pill>}
                <div className="w-full"><ListingProgress purchased={b.purchased} listed={b.listed} sold={b.sold} soldListed={b.soldListed} soldWithoutListing={b.soldWithoutListing} /></div>
                {Math.abs(b.unallocatedCents) > 100 && <Pill tone="amber">{fmtCents(b.unallocatedCents)} unallocated</Pill>}
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
