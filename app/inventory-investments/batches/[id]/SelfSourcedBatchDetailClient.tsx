"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ComputedItem, CostReconciliation, InvestmentSummary, RawInvBatch } from "@/lib/inventory-investments/metrics";
import type { InvestmentSettings } from "@/lib/inventory-investments/load";
import { CURRENCIES } from "@/lib/inventory-investments/money";
import { BulkEntry } from "../../_components/BulkEntry";
import { AiAnalystPanel } from "../../_components/AiAnalystPanel";
import { DocumentsPanel, type DocumentRow } from "../../_components/DocumentsPanel";
import { AuditList, type AuditRow } from "../../_components/AuditList";
import {
  Card, IncompleteNote, Kpi, KpiGrid, LifecycleTimeline, ListingKpis, Pill, RecoveryKpis, RecoveryTimeline, StatusBadge, investmentMilestones,
  btnDanger, btnPrimary, btnSecondary, fmtCents, fmtDays, fmtNumber, fmtPct, inputCls, labelCls,
} from "../../_components/ui";

const SHARED_FIELDS = [["freight_cost_usd", "Int'l shipping"], ["duties_cost_usd", "Customs / duties"], ["insurance_cost_usd", "Insurance"], ["certification_cost_usd", "Shared certification"], ["misc_cost_usd", "Other direct"]] as const;

export function SelfSourcedBatchDetailClient({ batch, inv, items, reconciliation, manualAllocations, documents, audit, trips, settings, existingCertificates, openAdd, ai }: {
  ai: { enabled: boolean; reason: string | null };
  batch: RawInvBatch;
  inv: InvestmentSummary;
  items: ComputedItem[];
  reconciliation: CostReconciliation;
  manualAllocations: Record<string, number | null>;
  documents: DocumentRow[];
  audit: AuditRow[];
  trips: { id: string; name: string }[];
  settings: InvestmentSettings;
  existingCertificates: string[];
  openAdd: boolean;
}) {
  const router = useRouter();
  const [showAdd, setShowAdd] = useState(openAdd);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const v = (x: unknown) => (x === null || x === undefined ? "" : String(x));
  const [form, setForm] = useState({
    name: batch.name, batch_code: v(batch.batch_code), vendor: v(batch.vendor), country: v(batch.country), description: v(batch.description),
    sourcing_trip_id: v(batch.sourcing_trip_id), purchase_date: v(batch.purchase_date), purchase_date_end: v(batch.purchase_date_end),
    received_date: v(batch.received_date), status: batch.status, default_currency: v(batch.default_currency) || "CNY",
    default_exchange_rate: v(batch.default_exchange_rate), shared_expense_allocation_method: v(batch.shared_expense_allocation_method) || "proportional",
    freight_cost_usd: v(batch.freight_cost_usd), duties_cost_usd: v(batch.duties_cost_usd), insurance_cost_usd: v(batch.insurance_cost_usd),
    certification_cost_usd: v(batch.certification_cost_usd), misc_cost_usd: v(batch.misc_cost_usd), notes: v(batch.notes), reason: "",
  });
  const [manual, setManual] = useState<Record<string, string>>(() => Object.fromEntries(items.map((i) => [i.id, v(manualAllocations[i.id])])));
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function call(url: string, method: string, body?: unknown, ok = "Saved.") {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Failed." }); return false; }
      setMsg({ ok: true, text: ok });
      router.refresh();
      return true;
    } finally {
      setBusy(false);
    }
  }

  async function saveBatch() {
    const body: Record<string, unknown> = { ...form };
    for (const [k] of SHARED_FIELDS) body[k] = parseFloat(String(body[k]) || "0") || 0;
    if (await call(`/api/admin/inventory-batches/${batch.id}`, "PATCH", body, "Batch updated.")) setEditing(false);
  }

  async function saveManual() {
    setBusy(true);
    try {
      for (const it of items) {
        const nv = manual[it.id] ?? "";
        if (nv === v(manualAllocations[it.id])) continue;
        const res = await fetch(`/api/admin/inventory-investments/items/${it.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manual_shared_allocation_usd: nv, reason: "manual shared-cost allocation" }) });
        if (!res.ok) { setMsg({ ok: false, text: (await res.json()).error ?? "Failed." }); return; }
      }
      setMsg({ ok: true, text: "Manual allocation saved." });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const archived = !!batch.archived_at;
  const manualMode = batch.shared_expense_allocation_method === "manual";
  const manualTotal = Object.values(manual).reduce((s, x) => s + (Math.round(Number(x || 0) * 100) || 0), 0);

  return (
    <div className="space-y-5">
      {msg && <p className={`text-sm ${msg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{msg.text}</p>}

      <Card title="Capital Recovery" actions={<div className="flex gap-2">{archived && <Pill>Archived</Pill>}<IncompleteNote show={inv.incomplete} /></div>}>
        <LifecycleTimeline milestones={investmentMilestones(inv)} />
        <div className="mt-4"><RecoveryKpis r={inv.recovery} /></div>
        <div className="mt-4"><RecoveryTimeline r={inv.recovery} purchaseDate={batch.purchase_date} /></div>
      </Card>

      <AiAnalystPanel kind="investment" scope={`batch:${batch.id}`} title="AI Batch Analysis" enabled={ai.enabled} disabledReason={ai.reason} />

      <Card title="Listing Progress">
        <ListingKpis inv={inv} />
        {!inv.receivedDate && <p className="text-xs text-amber-600 dark:text-amber-400 mt-3">No received date recorded. Add it under Batch Information (or per item) to enable receipt-based measures. The purchase date is never used in its place.</p>}
      </Card>

      <Card title="Financial Summary">
        <KpiGrid cols={5}>
          <Kpi label="Items" value={`${inv.itemsRecorded}`} sub={`${inv.itemsLinked} linked · ${inv.itemsUnlisted} unlisted`} />
          <Kpi label="Sold" value={`${inv.itemsSold}`} sub={`${fmtPct(inv.sellThroughPct, 0)} sell-through`} />
          <Kpi label="Merchandise Revenue" value={fmtCents(inv.realizedMerchandiseCents)} sub={`gross ${fmtCents(inv.grossMerchandiseCents)}`} />
          <Kpi label="Realized COGS" value={fmtCents(inv.realizedCogsCents)} />
          <Kpi label="Realized Gross Profit" value={fmtCents(inv.realizedGrossProfitCents)} sub={`${fmtPct(inv.realizedGrossMarginPct)} margin`} tone={inv.realizedGrossProfitCents >= 0 ? "good" : "bad"} />
          <Kpi label="Net Proceeds" value={fmtCents(inv.netProceedsCents)} />
          <Kpi label="Realized Contribution" value={fmtCents(inv.realizedContributionCents)} sub={`ROI ${fmtPct(inv.realizedRoiPct, 0)}`} tone={inv.realizedContributionCents >= 0 ? "good" : "bad"} />
          <Kpi label="Remaining at Cost" value={fmtCents(inv.remainingCostCents)} sub={`+ ${fmtCents(inv.pendingSellingExpenseCents)} est. selling exp. pending`} />
          <Kpi label="Projected Retail" value={fmtCents(inv.projectedRetailCents)} sub="projected" />
          <Kpi label="Projected Contribution" value={fmtCents(inv.projectedContributionCents)} sub="projected" />
        </KpiGrid>
      </Card>

      <Card title="Items & Costs" actions={<button className={btnSecondary} onClick={() => setShowAdd((s) => !s)} disabled={archived}>{showAdd ? "Close entry" : "+ Add items"}</button>}>
        {showAdd && !archived && (
          <div className="mb-5 pb-5 border-b border-gray-100 dark:border-gray-800">
            <BulkEntry
              batch={{ id: batch.id, currency: batch.default_currency ?? null, rate: batch.default_exchange_rate != null ? Number(batch.default_exchange_rate) : null, purchaseDate: batch.purchase_date }}
              trips={trips} settings={settings} existingCertificates={existingCertificates}
            />
          </div>
        )}
        {items.length === 0 ? (
          <p className="text-sm text-gray-400">No items yet. Each item&apos;s own purchase price sets the batch&apos;s goods cost.</p>
        ) : (
          <div className="overflow-x-auto -mx-5 px-5">
            <table className="w-full text-sm min-w-[980px]">
              <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
                <th className="py-2 pr-2 font-medium">Item</th><th className="py-2 px-2 font-medium">Status</th>
                <th className="py-2 px-2 font-medium text-right">Original</th><th className="py-2 px-2 font-medium text-right">USD Cost</th>
                <th className="py-2 px-2 font-medium text-right">Shared</th><th className="py-2 px-2 font-medium text-right">Direct</th>
                <th className="py-2 px-2 font-medium text-right">Landed</th><th className="py-2 px-2 font-medium text-right">Retail / Sold</th>
                <th className="py-2 pl-2 font-medium text-right">Profit</th>
              </tr></thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {items.map((i) => (
                  <tr key={i.id} className={i.archived ? "opacity-50" : ""}>
                    <td className="py-2 pr-2">
                      <Link href={`/inventory-investments/items/${i.id}`} className="font-medium text-gray-900 dark:text-gray-100 hover:underline">{i.name}</Link>
                      <span className="block text-xs text-gray-400 font-mono">{i.code}{i.productName ? <span className="font-sans"> · {i.productName}</span> : <span className="font-sans text-violet-500"> · no listing</span>}</span>
                    </td>
                    <td className="py-2 px-2"><StatusBadge status={i.status} /></td>
                    <td className="py-2 px-2 text-right tabular-nums text-xs text-gray-500">{i.originalAmount !== null ? `${fmtNumber(i.originalAmount)} ${i.currency}` : "—"}<span className="block">@ {fmtNumber(i.exchangeRate, 4)}</span></td>
                    <td className="py-2 px-2 text-right tabular-nums">{fmtCents(i.goodsCents)}<span className="block text-xs text-gray-400">{i.costBasis === "actual_usd" ? "paid" : "est."}</span></td>
                    <td className="py-2 px-2 text-right tabular-nums">
                      {manualMode && !i.archived
                        ? <input inputMode="decimal" value={manual[i.id] ?? ""} onChange={(e) => setManual((m) => ({ ...m, [i.id]: e.target.value }))} className="w-20 rounded border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-1.5 py-0.5 text-right text-xs" />
                        : fmtCents(i.sharedCents)}
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums">{fmtCents(i.directCapCents)}</td>
                    <td className="py-2 px-2 text-right tabular-nums font-medium">{fmtCents(i.landedCents)}</td>
                    <td className="py-2 px-2 text-right tabular-nums">{i.status === "sold" ? fmtCents(i.realizedMerchandiseCents) : fmtCents(i.projectedPriceCents)}<span className="block text-xs text-gray-400">{i.status === "sold" ? `sold in ${fmtDays(i.daysToSell)}` : i.currentPriceCents !== null ? "listed" : i.plannedRetailCents !== null ? "planned" : ""}</span></td>
                    <td className={`py-2 pl-2 text-right tabular-nums ${i.status === "sold" ? (i.realizedGrossProfitCents >= 0 ? "text-emerald-600" : "text-red-500") : "text-gray-400"}`}>
                      {i.status === "sold" ? fmtCents(i.realizedGrossProfitCents) : i.projectedPriceCents !== null ? fmtCents(i.projectedPriceCents - i.landedCents) : "—"}
                      <span className="block text-xs text-gray-400">{i.status === "sold" ? "realized" : i.projectedPriceCents !== null ? "est." : ""}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Shared Cost Allocation">
        <KpiGrid cols={4}>
          <Kpi label="Shared Costs" value={fmtCents(inv.sharedTotalCents)} />
          <Kpi label="Allocated" value={fmtCents(inv.sharedTotalCents - inv.unallocatedCents)} />
          <Kpi label="Unallocated" value={fmtCents(inv.unallocatedCents)} tone={Math.abs(inv.unallocatedCents) > 0 ? "warn" : "good"} sub={inv.unallocatedCents < 0 ? "over-allocated" : undefined} />
          <Kpi label="Method" value={batch.shared_expense_allocation_method === "equal" ? "Equal split" : manualMode ? "Manual" : "By item cost"} />
        </KpiGrid>
        {manualMode && (
          <div className="mt-3 flex items-center gap-3 flex-wrap">
            <button className={btnSecondary} disabled={busy} onClick={saveManual}>Save manual allocation</button>
            <span className="text-xs text-gray-500">Entered: {fmtCents(manualTotal)} of {fmtCents(inv.sharedTotalCents)}</span>
          </div>
        )}
        <div className="mt-4 text-xs text-gray-500 dark:text-gray-400 border-t border-gray-100 dark:border-gray-800 pt-3">
          <p className="font-semibold uppercase tracking-wider text-gray-400 mb-1">Cost reconciliation</p>
          <p className="tabular-nums">
            Investment {fmtCents(reconciliation.investmentCents)} = sold {fmtCents(reconciliation.soldCents)} + held {fmtCents(reconciliation.heldCents)} + written off {fmtCents(reconciliation.disposedCents)} + unallocated {fmtCents(reconciliation.unallocatedCents)}
            {reconciliation.differenceCents === 0 ? <span className="text-emerald-600"> ✓ reconciles</span> : <span className="text-red-500"> · difference {fmtCents(reconciliation.differenceCents)}</span>}
          </p>
        </div>
      </Card>

      <Card title="Batch Information" actions={<button className={btnSecondary} onClick={() => setEditing((e) => !e)}>{editing ? "Cancel" : "Edit"}</button>}>
        {!editing ? (
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-sm">
            {[
              ["Vendor / market", batch.vendor], ["Country", batch.country], ["Purchase date", batch.purchase_date + (batch.purchase_date_end ? ` → ${batch.purchase_date_end}` : "")],
              ["Received", batch.received_date], ["Status", batch.status], ["Default currency", batch.default_currency ? `${batch.default_currency} @ ${v(batch.default_exchange_rate) || "—"}` : null],
              ["Trip", trips.find((t) => t.id === batch.sourcing_trip_id)?.name], ["Description", batch.description],
            ].map(([k, val]) => (
              <div key={k as string}><dt className="text-[11px] uppercase tracking-wide text-gray-400">{k}</dt><dd className="text-gray-800 dark:text-gray-200">{(val as string) || "—"}</dd></div>
            ))}
          </dl>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="col-span-2"><label className={labelCls}>Name</label><input value={form.name} onChange={set("name")} className={inputCls} /></div>
              <div><label className={labelCls}>Code</label><input value={form.batch_code} onChange={set("batch_code")} className={inputCls} /></div>
              <div><label className={labelCls}>Status</label><select value={form.status} onChange={set("status")} className={inputCls}><option value="draft">Draft</option><option value="in_transit">In transit</option><option value="received">Received</option><option value="closed">Closed</option></select></div>
              <div><label className={labelCls}>Vendor</label><input value={form.vendor} onChange={set("vendor")} className={inputCls} /></div>
              <div><label className={labelCls}>Country</label><input value={form.country} onChange={set("country")} className={inputCls} /></div>
              <div><label className={labelCls}>Trip</label><select value={form.sourcing_trip_id} onChange={set("sourcing_trip_id")} className={inputCls}><option value="">None</option>{trips.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
              <div><label className={labelCls}>Purchase date</label><input type="date" value={form.purchase_date} onChange={set("purchase_date")} className={inputCls} /></div>
              <div><label className={labelCls}>…through</label><input type="date" value={form.purchase_date_end} onChange={set("purchase_date_end")} className={inputCls} /></div>
              <div><label className={labelCls}>Received</label><input type="date" value={form.received_date} onChange={set("received_date")} className={inputCls} /></div>
              <div><label className={labelCls}>Default currency</label><select value={form.default_currency} onChange={set("default_currency")} className={inputCls}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></div>
              <div><label className={labelCls}>Default rate</label><input inputMode="decimal" value={form.default_exchange_rate} onChange={set("default_exchange_rate")} className={inputCls} /></div>
              {SHARED_FIELDS.map(([k, l]) => <div key={k}><label className={labelCls}>{l} ($)</label><input type="number" min="0" step="0.01" value={form[k]} onChange={set(k)} className={inputCls} /></div>)}
              <div><label className={labelCls}>Allocate by</label><select value={form.shared_expense_allocation_method} onChange={set("shared_expense_allocation_method")} className={inputCls}><option value="proportional">Item cost</option><option value="equal">Equal split</option><option value="manual">Manual</option></select></div>
              <div className="col-span-2 sm:col-span-4"><label className={labelCls}>Description</label><textarea rows={2} value={form.description} onChange={set("description")} className={`${inputCls} resize-none`} /></div>
              <div className="col-span-2 sm:col-span-4"><label className={labelCls}>Reason for change (audit log)</label><input value={form.reason} onChange={set("reason")} className={inputCls} /></div>
            </div>
            <p className="text-xs text-gray-400">Changing the default currency or rate only affects items added later. Existing items keep the rate they were recorded with.</p>
            <button className={btnPrimary} disabled={busy} onClick={saveBatch}>Save batch</button>
          </div>
        )}
      </Card>

      <Card title="Documentation"><DocumentsPanel entityType="batch" entityId={batch.id} documents={documents} /></Card>
      <Card title="Change History"><AuditList rows={audit} /></Card>

      <div className="flex flex-wrap gap-2">
        <button className={btnSecondary} disabled={busy} onClick={() => call(`/api/admin/inventory-batches/${batch.id}`, "PATCH", { archived: !archived }, archived ? "Restored." : "Archived — history is kept.")}>{archived ? "Restore batch" : "Archive batch"}</button>
        <button className={btnDanger} disabled={busy} onClick={async () => { if (await call(`/api/admin/inventory-batches/${batch.id}`, "DELETE")) router.push("/inventory-investments/batches"); }} title="Only allowed when no item has order history">Delete batch</button>
      </div>
    </div>
  );
}
