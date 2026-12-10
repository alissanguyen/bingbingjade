"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { InvestmentSummary, RawTripExpense, TripSummary } from "@/lib/inventory-investments/metrics";
import { SOURCING_METHOD_LABEL } from "@/lib/inventory-investments/metrics";
import { DocumentsPanel, type DocumentRow } from "../../_components/DocumentsPanel";
import { AiAnalystPanel } from "../../_components/AiAnalystPanel";
import { AuditList, type AuditRow } from "../../_components/AuditList";
import {
  Card, Kpi, KpiGrid, Pill, RecoveryBadge, RecoveryBar, RecoveryKpis, RecoveryTimeline,
  btnDanger, btnPrimary, btnSecondary, fmtCents, fmtDate, fmtPct, inputCls, labelCls,
} from "../../_components/ui";

const EXPENSE_TYPES: [string, string][] = [
  ["flights", "Flights"], ["accommodation", "Accommodation"], ["local_transport", "Local transport"], ["rail", "High-speed rail"],
  ["meals", "Business meals"], ["market_transport", "Market transport"], ["translator", "Translator"], ["sourcing_assistant", "Sourcing assistant"],
  ["certification", "Certification"], ["international_shipping", "International shipping"], ["customs_duties", "Customs & duties"], ["other", "Other"],
];
const CAPITALIZABLE = new Set(["certification", "international_shipping", "customs_duties"]);

export function TripDetailClient({ summary, investments, expenses, unlinkedExpenses, attachable, documents, audit, ai }: {
  ai: { enabled: boolean; reason: string | null };
  summary: TripSummary;
  investments: InvestmentSummary[];
  expenses: RawTripExpense[];
  unlinkedExpenses: { id: string; expense_date: string; vendor: string | null; amount_usd: number; category: string; notes: string | null }[];
  attachable: { kind: "batch" | "item"; id: string; name: string }[];
  documents: DocumentRow[];
  audit: AuditRow[];
}) {
  const router = useRouter();
  const t = summary.trip;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [exp, setExp] = useState({ trip_expense_type: "flights", expense_date: t.start_date ?? "", amount_usd: "", business_use_percent: "100", vendor: "", notes: "" });
  const [attach, setAttach] = useState("");
  const [link, setLink] = useState({ id: "", type: "other" });
  const [edit, setEdit] = useState(false);
  const [form, setForm] = useState({ name: t.name, trip_code: t.trip_code ?? "", start_date: t.start_date ?? "", end_date: t.end_date ?? "", countries: (t.countries ?? []).join(", "), cities: t.cities ?? "", description: t.description ?? "", status: t.status });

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

  const attachTarget = (kind: string, id: string, tripId: string | null) =>
    kind === "batch" ? call(`/api/admin/inventory-batches/${id}`, "PATCH", { sourcing_trip_id: tripId }, tripId ? "Attached." : "Detached.")
      : call(`/api/admin/inventory-investments/items/${id}`, "PATCH", { sourcing_trip_id: tripId }, tripId ? "Attached." : "Detached.");
  const invHref = (i: InvestmentSummary) => i.method === "individual" ? `/inventory-investments/items/${i.id}` : i.method === "supplier_batch" ? `/inventory-batches/${i.id}` : `/inventory-investments/batches/${i.id}`;
  const m = summary.metrics;

  return (
    <div className="space-y-5">
      {msg && <p className={`text-sm ${msg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{msg.text}</p>}

      <Card title="Trip Investment">
        <KpiGrid cols={5}>
          <Kpi label="Individual Items" value={fmtCents(summary.individualInvestmentCents)} />
          <Kpi label="Batches" value={fmtCents(summary.batchInvestmentCents)} />
          <Kpi label="Inventory (landed)" value={fmtCents(summary.inventoryInvestmentCents)} sub={`incl. ${fmtCents(summary.directAcquisitionCents)} shared/direct acquisition`} />
          <Kpi label="Travel (business share)" value={fmtCents(summary.travelExpenseCents)} sub={summary.personalPortionCents ? `${fmtCents(summary.personalPortionCents)} personal, excluded` : undefined} />
          <Kpi label="Total Trip Investment" value={fmtCents(summary.totalTripInvestmentCents)} />
          <Kpi label="Items" value={`${m.itemsPurchased}`} sub={`${m.itemsLinked} listed/linked · ${m.itemsSold} sold`} />
          <Kpi label="Merchandise Revenue" value={fmtCents(m.realizedMerchandiseCents)} />
          <Kpi label="Gross Profit" value={fmtCents(m.realizedGrossProfitCents)} sub={fmtPct(m.realizedGrossMarginPct)} />
          <Kpi label="Contribution" value={fmtCents(m.realizedContributionCents)} />
          <Kpi label="Trip ROI" value={fmtPct(summary.tripRoiPct, 0)} title="(realized contribution − travel) ÷ (inventory + travel)" />
          <Kpi label="Remaining at Cost" value={fmtCents(m.remainingCostCents)} />
          <Kpi label="Projected Retail" value={fmtCents(m.projectedRetailCents)} sub="projected" />
        </KpiGrid>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Inventory Break-Even" actions={<RecoveryBadge r={summary.inventoryRecovery} />}>
          <RecoveryBar r={summary.inventoryRecovery} />
          <p className="text-xs text-gray-500 mt-2">Net proceeds vs. landed inventory cost only.</p>
          <div className="mt-3"><RecoveryKpis r={summary.inventoryRecovery} purchaseLabel="Trip start" trip /></div>
        </Card>
        <Card title="Full-Trip Break-Even" actions={<RecoveryBadge r={summary.fullTripRecovery} />}>
          <RecoveryBar r={summary.fullTripRecovery} />
          <p className="text-xs text-gray-500 mt-2">Also includes the business share of travel expenses. Costs already in landed cost are not counted again.</p>
          <div className="mt-3"><RecoveryKpis r={summary.fullTripRecovery} purchaseLabel="Trip start" trip /></div>
        </Card>
      </div>
      <AiAnalystPanel kind="trip" scope={`trip:${t.id}`} title="AI Trip Analysis" enabled={ai.enabled} disabledReason={ai.reason} />

      <Card title="Recovery Timeline (full trip)"><RecoveryTimeline r={summary.fullTripRecovery} purchaseDate={t.start_date} /></Card>

      <Card title={`Purchases (${investments.length})`}>
        {investments.length === 0 ? <p className="text-sm text-gray-400">Nothing attached yet.</p> : (
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {investments.map((i) => (
              <li key={i.key} className="py-2 flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <Link href={invHref(i)} className="text-sm font-medium text-gray-900 dark:text-gray-100 hover:underline">{i.name}</Link>
                  <p className="text-xs text-gray-400">{SOURCING_METHOD_LABEL[i.method]} · {i.itemsSold}/{i.itemsPurchased} sold · {fmtDate(i.purchaseDate)}</p>
                </div>
                <div className="flex items-center gap-3">
                  <span className="tabular-nums text-sm">{fmtCents(i.investmentCents)}</span>
                  <RecoveryBar r={i.recovery} compact />
                  <button className="text-xs text-gray-400 hover:text-red-500" disabled={busy} onClick={() => attachTarget(i.method === "individual" ? "item" : "batch", i.id, null)}>Detach</button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {attachable.length > 0 && (
          <div className="flex flex-wrap gap-2 mt-3">
            <select value={attach} onChange={(e) => setAttach(e.target.value)} className={`${inputCls} w-auto max-w-md`}>
              <option value="">Attach an existing purchase…</option>
              {attachable.map((a) => <option key={`${a.kind}:${a.id}`} value={`${a.kind}:${a.id}`}>{a.name}</option>)}
            </select>
            <button className={btnSecondary} disabled={busy || !attach} onClick={() => { const [k, id] = attach.split(":"); attachTarget(k, id, t.id).then(() => setAttach("")); }}>Attach</button>
          </div>
        )}
        <div className="flex gap-3 mt-3 text-xs">
          <Link href={`/inventory-investments/batches?new=1&trip=${t.id}`} className="text-emerald-600 dark:text-emerald-400 hover:underline">+ New self-sourced batch for this trip</Link>
          <Link href="/inventory-investments/items?bulk=1" className="text-emerald-600 dark:text-emerald-400 hover:underline">+ Individual items</Link>
        </div>
      </Card>

      <Card title={`Travel & Sourcing Expenses · ${fmtCents(summary.travelExpenseCents)}`}>
        {expenses.length > 0 && (
          <ul className="divide-y divide-gray-100 dark:divide-gray-800 mb-4">
            {expenses.map((e) => {
              const pct = Number(e.business_use_percent ?? 100);
              return (
                <li key={e.id} className="py-2 flex items-center justify-between gap-3 text-sm">
                  <div>
                    <p className="text-gray-900 dark:text-gray-100">{EXPENSE_TYPES.find(([v]) => v === e.trip_expense_type)?.[1] ?? "Other"}{e.vendor ? ` — ${e.vendor}` : ""}</p>
                    <p className="text-xs text-gray-400">{fmtDate(e.expense_date)}{pct < 100 ? ` · ${pct}% business` : ""}{e.notes ? ` · ${e.notes}` : ""}</p>
                    {CAPITALIZABLE.has(e.trip_expense_type ?? "") && <Pill tone="amber" title="If this is also entered as a batch shared cost or item expense it would be counted twice">Check: not also in landed cost</Pill>}
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="tabular-nums">{fmtCents(Math.round(Number(e.deductible_amount_usd ?? e.amount_usd) * 100))}</span>
                    <button className="text-xs text-gray-400 hover:text-red-500" disabled={busy} onClick={() => call(`/api/admin/inventory-investments/trips/${t.id}/expenses?expenseId=${e.id}`, "DELETE", undefined, "Unlinked (the expense stays in Full Accounting).")}>Unlink</button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
          <div><label className={labelCls}>Type</label><select value={exp.trip_expense_type} onChange={(e) => setExp((x) => ({ ...x, trip_expense_type: e.target.value }))} className={inputCls}>{EXPENSE_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
          <div><label className={labelCls}>Date</label><input type="date" value={exp.expense_date} onChange={(e) => setExp((x) => ({ ...x, expense_date: e.target.value }))} className={inputCls} /></div>
          <div><label className={labelCls}>Amount (USD)</label><input inputMode="decimal" value={exp.amount_usd} onChange={(e) => setExp((x) => ({ ...x, amount_usd: e.target.value }))} className={inputCls} /></div>
          <div><label className={labelCls}>Business use %</label><input type="number" min="0" max="100" value={exp.business_use_percent} onChange={(e) => setExp((x) => ({ ...x, business_use_percent: e.target.value }))} className={inputCls} /></div>
          <div><label className={labelCls}>Vendor</label><input value={exp.vendor} onChange={(e) => setExp((x) => ({ ...x, vendor: e.target.value }))} className={inputCls} /></div>
          <div><label className={labelCls}>Notes</label><input value={exp.notes} onChange={(e) => setExp((x) => ({ ...x, notes: e.target.value }))} className={inputCls} /></div>
        </div>
        <button className={`${btnSecondary} mt-3`} disabled={busy || !exp.amount_usd} onClick={async () => { if (await call(`/api/admin/inventory-investments/trips/${t.id}/expenses`, "POST", exp, "Expense recorded (also appears in Full Accounting).")) setExp((x) => ({ ...x, amount_usd: "", vendor: "", notes: "" })); }}>Add expense</button>
        <p className="text-xs text-gray-400 mt-2">Trip expenses are saved as business expenses, so they appear once in Full Accounting. Set business use below 100% for mixed personal/business costs. Only the business share counts here.</p>

        {unlinkedExpenses.length > 0 && (
          <div className="mt-4 pt-3 border-t border-gray-100 dark:border-gray-800">
            <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 mb-2">Already recorded around these dates? Link instead of re-entering</p>
            <div className="flex flex-wrap gap-2">
              <select value={link.id} onChange={(e) => setLink((l) => ({ ...l, id: e.target.value }))} className={`${inputCls} w-auto max-w-md`}>
                <option value="">Choose an existing expense…</option>
                {unlinkedExpenses.map((e) => <option key={e.id} value={e.id}>{e.expense_date} · {e.vendor ?? e.category} · ${Number(e.amount_usd).toFixed(2)}</option>)}
              </select>
              <select value={link.type} onChange={(e) => setLink((l) => ({ ...l, type: e.target.value }))} className={`${inputCls} w-auto`}>{EXPENSE_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              <button className={btnSecondary} disabled={busy || !link.id} onClick={() => call(`/api/admin/inventory-investments/trips/${t.id}/expenses`, "POST", { link_expense_id: link.id, trip_expense_type: link.type }, "Linked.")}>Link</button>
            </div>
          </div>
        )}
      </Card>

      <Card title="Trip Details" actions={<button className={btnSecondary} onClick={() => setEdit((e) => !e)}>{edit ? "Cancel" : "Edit"}</button>}>
        {!edit ? (
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-sm">
            {[["Code", t.trip_code], ["Dates", `${fmtDate(t.start_date)}${t.end_date ? ` – ${fmtDate(t.end_date)}` : ""}`], ["Countries", (t.countries ?? []).join(", ")], ["Cities / markets", t.cities], ["Status", t.status], ["Description", t.description]].map(([k, val]) => (
              <div key={k as string}><dt className="text-[11px] uppercase tracking-wide text-gray-400">{k}</dt><dd className="text-gray-800 dark:text-gray-200">{(val as string) || "—"}</dd></div>
            ))}
          </dl>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="col-span-2"><label className={labelCls}>Name</label><input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className={inputCls} /></div>
              <div><label className={labelCls}>Code</label><input value={form.trip_code} onChange={(e) => setForm((f) => ({ ...f, trip_code: e.target.value }))} className={inputCls} /></div>
              <div><label className={labelCls}>Status</label><select value={form.status} onChange={(e) => setForm((f) => ({ ...f, status: e.target.value }))} className={inputCls}><option value="planned">Planned</option><option value="in_progress">In progress</option><option value="completed">Completed</option><option value="archived">Archived</option></select></div>
              <div><label className={labelCls}>Start</label><input type="date" value={form.start_date} onChange={(e) => setForm((f) => ({ ...f, start_date: e.target.value }))} className={inputCls} /></div>
              <div><label className={labelCls}>End</label><input type="date" value={form.end_date} onChange={(e) => setForm((f) => ({ ...f, end_date: e.target.value }))} className={inputCls} /></div>
              <div><label className={labelCls}>Countries</label><input value={form.countries} onChange={(e) => setForm((f) => ({ ...f, countries: e.target.value }))} className={inputCls} /></div>
              <div><label className={labelCls}>Cities / markets</label><input value={form.cities} onChange={(e) => setForm((f) => ({ ...f, cities: e.target.value }))} className={inputCls} /></div>
              <div className="col-span-2 sm:col-span-4"><label className={labelCls}>Description</label><textarea rows={2} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} className={`${inputCls} resize-none`} /></div>
            </div>
            <button className={btnPrimary} disabled={busy} onClick={async () => { if (await call(`/api/admin/inventory-investments/trips/${t.id}`, "PATCH", form, "Trip updated.")) setEdit(false); }}>Save trip</button>
          </div>
        )}
      </Card>

      <Card title="Documentation"><DocumentsPanel entityType="trip" entityId={t.id} documents={documents} /></Card>
      <Card title="Change History"><AuditList rows={audit} /></Card>

      <div className="flex gap-2">
        <button className={btnDanger} disabled={busy} onClick={async () => { if (await call(`/api/admin/inventory-investments/trips/${t.id}`, "DELETE")) router.push("/inventory-investments/trips"); }} title="Only when nothing is linked; otherwise set status to Archived">Delete trip</button>
      </div>
    </div>
  );
}
