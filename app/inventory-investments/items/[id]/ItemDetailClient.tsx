"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ComputedItem } from "@/lib/inventory-investments/metrics";
import type { RecoveryResult } from "@/lib/inventory-investments/recovery";
import { CURRENCIES, tryConvertToUsdCents } from "@/lib/inventory-investments/money";
import type { InvestmentSettings } from "@/lib/inventory-investments/load";
import {
  Card, IncompleteNote, Kpi, KpiGrid, LifecycleTimeline, Pill, RecoveryKpis, RecoveryTimeline, StatusBadge,
  btnDanger, btnPrimary, btnSecondary, fmtCents, fmtDate, fmtDays, fmtNumber, fmtPct, inputCls, labelCls,
} from "../../_components/ui";
import { PricingCalculator } from "../../_components/PricingCalculator";
import { ProductLinker } from "../../_components/ProductLinker";
import { DocumentsPanel, type DocumentRow } from "../../_components/DocumentsPanel";
import { AuditList, type AuditRow } from "../../_components/AuditList";
import { AiAnalystPanel } from "../../_components/AiAnalystPanel";

const CATEGORIES = ["bangle", "bracelet", "beads", "pendant", "ring", "necklace", "earring", "carving", "set", "raw_material", "other"];
const EXPENSE_TYPES = ["certification", "polishing", "restringing", "setting", "restoration", "shipping", "duties", "photography", "marketing", "other"];
const CLASS_LABEL: Record<string, string> = { capitalized: "Capitalized (landed cost)", selling: "Selling expense", operating: "Operating (excluded)" };

interface Expense { id: string; expense_type: string; classification: string; description: string | null; currency: string; amount_original: number; exchange_rate: number; amount_usd: number; expense_date: string | null }

export function ItemDetailClient({ item, raw, recovery, batch, product, expenses, documents, audit, trips, selfSourcedBatches, settings, ai }: {
  ai: { enabled: boolean; reason: string | null };
  item: ComputedItem;
  raw: Record<string, unknown>;
  recovery: RecoveryResult | null;
  batch: { id: string; name: string; type: string; currency: string | null; rate: number | null } | null;
  product: { id: string; name: string; imageUrl: string | null; publicUrl: string | null; status: string | null; priceCents: number | null } | null;
  expenses: Expense[];
  documents: DocumentRow[];
  audit: AuditRow[];
  trips: { id: string; name: string }[];
  selfSourcedBatches: { id: string; name: string }[];
  settings: InvestmentSettings;
}) {
  const router = useRouter();
  const supplier = batch?.type === "supplier_batch";
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const s = (k: string) => (raw[k] === null || raw[k] === undefined ? "" : String(raw[k]));

  const [info, setInfo] = useState({
    item_name: s("item_name") || item.name, category: s("category"), purchase_date: s("purchase_date"), received_date: s("received_date"),
    country: s("country"), vendor: s("vendor"), sourcing_trip_id: s("sourcing_trip_id"), certificate_id: s("certificate_id"), notes: s("notes"),
    item_expense_usd: s("item_expense_usd") || "0",
  });
  const [cost, setCost] = useState({
    purchase_currency: s("purchase_currency") || "CNY", purchase_price_original: s("purchase_price_original"),
    exchange_rate: s("exchange_rate") || String(settings.cnyPerUsd), actual_usd_cost: s("actual_usd_cost"), reason: "",
  });
  const [exp, setExp] = useState({ expense_type: "certification", classification: "capitalized", currency: "USD", amount_original: "", exchange_rate: "", description: "", expense_date: "" });
  const [dispo, setDispo] = useState({ disposition: s("disposition"), disposition_date: s("disposition_date"), disposition_recovery_usd: s("disposition_recovery_usd") === "0" ? "" : s("disposition_recovery_usd"), disposition_notes: s("disposition_notes"), reason: "" });
  const [transferTo, setTransferTo] = useState("");

  async function patch(body: Record<string, unknown>, ok = "Saved.") {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/admin/inventory-investments/items/${item.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Save failed." }); return false; }
      setMsg({ ok: true, text: ok });
      router.refresh();
      return true;
    } finally {
      setBusy(false);
    }
  }

  async function addExpense() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/admin/inventory-investments/items/${item.id}/expenses`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...exp, exchange_rate: exp.exchange_rate || undefined }) });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Could not add expense." }); return; }
      setExp((e) => ({ ...e, amount_original: "", description: "" }));
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function removeExpense(id: string) {
    setBusy(true);
    try {
      await fetch(`/api/admin/inventory-investments/items/${item.id}/expenses?expenseId=${id}`, { method: "DELETE" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function del() {
    setBusy(true);
    try {
      const res = await fetch(`/api/admin/inventory-investments/items/${item.id}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error }); return; }
      router.push(batch ? `/inventory-investments/batches/${batch.id}` : "/inventory-investments/items");
    } finally {
      setBusy(false);
    }
  }

  const rateDefault = (cur: string) => (cur === "USD" ? "1" : batch?.currency === cur && batch.rate ? String(batch.rate) : cur === "VND" ? String(settings.vndPerUsd) : String(settings.cnyPerUsd));
  const previewUsd = tryConvertToUsdCents(cost.purchase_price_original, cost.purchase_currency, cost.purchase_currency === "USD" ? 1 : cost.exchange_rate);
  const setI = (k: keyof typeof info) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setInfo((f) => ({ ...f, [k]: e.target.value }));
  const setC = (k: keyof typeof cost) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const v = e.target.value;
    setCost((f) => ({ ...f, [k]: v, ...(k === "purchase_currency" ? { exchange_rate: rateDefault(v) } : {}) }));
  };
  const capTotal = expenses.filter((e) => e.classification === "capitalized").reduce((t, e) => t + Math.round(Number(e.amount_usd) * 100), 0);

  return (
    <div className="space-y-5">
      {msg && <p className={`text-sm ${msg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{msg.text}</p>}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2 flex-wrap">
            <StatusBadge status={item.status} />
            {item.hadRefund && <Pill tone="amber">Returned / refunded before</Pill>}
            <IncompleteNote show={item.incomplete} />
            {batch && <Link href={supplier ? `/inventory-batches/${batch.id}` : `/inventory-investments/batches/${batch.id}`} className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">{batch.name} →</Link>}
          </div>
          <span className="text-xs text-gray-400">Inventory ID <span className="font-mono">{item.code}</span></span>
        </div>
        <KpiGrid cols={6}>
          <Kpi label="Landed Cost" value={fmtCents(item.landedCents)} sub={item.costBasis === "actual_usd" ? "actual USD paid" : item.costBasis === "converted_estimate" ? "est. at stored rate" : item.costBasis === "assigned" ? "batch allocation" : "no cost yet"} />
          <Kpi label={item.status === "sold" ? "Sold For" : "Retail"} value={fmtCents(item.status === "sold" ? item.realizedMerchandiseCents : item.projectedPriceCents)} sub={item.status === "sold" ? "merchandise, after discounts/refunds" : item.currentPriceCents !== null ? "current listing" : item.plannedRetailCents !== null ? "planned" : undefined} />
          <Kpi label={item.status === "sold" ? "Realized Gross Profit" : "Est. Gross Profit"} value={fmtCents(item.status === "sold" ? item.realizedGrossProfitCents : item.projectedPriceCents !== null ? item.projectedPriceCents - item.landedCents : null)} tone={item.status === "sold" ? (item.realizedGrossProfitCents >= 0 ? "good" : "bad") : null} />
          <Kpi label="Contribution" value={fmtCents(item.realizedContributionCents)} sub="net proceeds − COGS − selling" />
          <Kpi label="Days Since Purchase" value={fmtDays(item.daysSincePurchase)} sub={item.daysToSell !== null ? `sold in ${fmtDays(item.daysToSell)}` : item.daysSinceListing !== null ? `listed ${fmtDays(item.daysSinceListing)}` : undefined} />
          <Kpi label="Purchased" value={fmtDate(item.purchaseDate)} sub={item.receivedDate ? `received ${fmtDate(item.receivedDate)}` : undefined} />
        </KpiGrid>
      </Card>

      <Card title="Lifecycle">
        <LifecycleTimeline milestones={[
          { key: "purchased", label: "Purchased", date: item.purchaseDate },
          { key: "received", label: "Received", date: item.receivedDate, note: item.receivedDateSource === "batch" ? "batch date" : !item.receivedDate ? "add received date" : undefined },
          { key: "listed", label: "First Listed", date: item.listedDate, estimated: item.listedDateEstimated, note: item.soldWithoutListing ? "sold without a listing" : undefined },
          { key: "sale", label: "First Sale", date: item.firstSaleDate },
          ...(recovery ? [{ key: "be", label: "Break-Even", date: recovery.firstBreakEvenDate, note: recovery.status === "reversed" ? "reversed by refunds" : undefined }] : []),
          { key: "sold", label: "Sold", date: item.saleDate, note: item.hadRefund && item.saleDate ? "resold after return" : undefined },
        ]} />
        <div className="mt-4">
          <KpiGrid cols={5}>
            <Kpi label="Purchase → Received" value={fmtDays(item.daysPurchaseToReceived)} sub={item.receivedDate ? undefined : "no received date"} />
            <Kpi label="Received → Listed" value={item.daysReceivedToListed !== null && item.daysReceivedToListed < 0 ? "Listed before receipt" : fmtDays(item.daysReceivedToListed)} />
            <Kpi label="Listed → Sold" value={fmtDays(item.daysListedToSold)} sub={item.listedDateEstimated ? "listing date estimated" : undefined} />
            <Kpi label="Received → Sold" value={item.daysReceivedToSold !== null && item.daysReceivedToSold < 0 ? "Sold before receipt" : fmtDays(item.daysReceivedToSold)} />
            <Kpi label="Purchase → Sold" value={fmtDays(item.daysToSell)} />
          </KpiGrid>
        </div>
      </Card>

      {supplier && (
        <p className="text-sm text-gray-500 dark:text-gray-400 rounded-lg border border-gray-200 dark:border-gray-800 px-4 py-3">
          This unit belongs to a supplier batch. Its cost allocation and product link are managed on the <Link href={`/inventory-batches/${batch?.id}`} className="underline">batch page</Link>. Lifecycle and documentation can be updated here.
        </p>
      )}

      {!supplier && (
        <Card title="Purchase Information">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div className="col-span-2 sm:col-span-1"><label className={labelCls}>Item name</label><input value={info.item_name} onChange={setI("item_name")} className={inputCls} /></div>
            <div><label className={labelCls}>Category</label>
              <select value={info.category} onChange={setI("category")} className={inputCls}><option value="">—</option>{CATEGORIES.map((c) => <option key={c} value={c}>{c.replace("_", " ")}</option>)}</select>
            </div>
            <div><label className={labelCls}>Purchase date{batch && <span className="font-normal text-gray-400"> (blank = batch)</span>}</label><input type="date" value={info.purchase_date} onChange={setI("purchase_date")} className={inputCls} /></div>
            <div><label className={labelCls}>Received date</label><input type="date" value={info.received_date} onChange={setI("received_date")} className={inputCls} /></div>
            <div><label className={labelCls}>Country</label><input value={info.country} onChange={setI("country")} className={inputCls} /></div>
            <div><label className={labelCls}>Vendor / market</label><input value={info.vendor} onChange={setI("vendor")} className={inputCls} /></div>
            {!batch && (
              <div><label className={labelCls}>Sourcing trip</label>
                <select value={info.sourcing_trip_id} onChange={setI("sourcing_trip_id")} className={inputCls}><option value="">None</option>{trips.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
              </div>
            )}
            <div><label className={labelCls}>Certificate number</label><input value={info.certificate_id} onChange={setI("certificate_id")} className={inputCls} /></div>
            <div><label className={labelCls} title="Estimated shipping + packaging when sold. Projected while unsold; deducted when sold; never acquisition cost.">Selling expense ($, est.)</label><input type="number" min="0" step="0.01" value={info.item_expense_usd} onChange={setI("item_expense_usd")} className={inputCls} /></div>
            <div className="col-span-2 sm:col-span-3"><label className={labelCls}>Notes</label><textarea rows={2} value={info.notes} onChange={setI("notes")} className={`${inputCls} resize-none`} /></div>
          </div>
          <button className={`${btnPrimary} mt-3`} disabled={busy} onClick={() => patch(info)}>Save details</button>
        </Card>
      )}

      {!supplier && (
        <Card title="Purchase Cost & Currency Conversion">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div><label className={labelCls}>Currency</label><select value={cost.purchase_currency} onChange={setC("purchase_currency")} className={inputCls}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></div>
            <div><label className={labelCls}>Original price ({cost.purchase_currency})</label><input inputMode="decimal" value={cost.purchase_price_original} onChange={setC("purchase_price_original")} className={inputCls} /></div>
            <div><label className={labelCls}>Rate ({cost.purchase_currency} per USD)</label><input inputMode="decimal" value={cost.purchase_currency === "USD" ? "1" : cost.exchange_rate} disabled={cost.purchase_currency === "USD"} onChange={setC("exchange_rate")} className={inputCls} /></div>
            <div><label className={labelCls}>Converted USD</label><p className="py-2 text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100">{previewUsd === null ? "Invalid input" : fmtCents(previewUsd)}</p></div>
            <div><label className={labelCls}>Actual USD paid (optional)</label><input inputMode="decimal" value={cost.actual_usd_cost} onChange={setC("actual_usd_cost")} placeholder="from card / remittance" className={inputCls} /></div>
            <div className="col-span-2 sm:col-span-3"><label className={labelCls}>Reason for change (audit log)</label><input value={cost.reason} onChange={setC("reason")} placeholder="e.g. corrected rate from bank statement" className={inputCls} /></div>
          </div>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-2">
            {cost.actual_usd_cost ? "Cost uses the actual USD paid; the original amount and estimate are kept for reference." : "Cost is an estimate using the rate stored on this purchase. Changing the default rate in settings never changes it."}
            {item.convertedCents !== null && item.costBasis === "actual_usd" && ` Stored estimate: ${fmtCents(item.convertedCents)}.`}
            {item.originalAmount !== null && ` Recorded: ${fmtNumber(item.originalAmount)} ${item.currency} @ ${fmtNumber(item.exchangeRate, 6)}.`}
          </p>
          <button className={`${btnPrimary} mt-3`} disabled={busy || previewUsd === null} onClick={() => patch({
            purchase_currency: cost.purchase_currency, purchase_price_original: cost.purchase_price_original,
            exchange_rate: cost.purchase_currency === "USD" ? 1 : cost.exchange_rate, actual_usd_cost: cost.actual_usd_cost, reason: cost.reason,
          }, "Cost updated.")}>Save cost</button>
        </Card>
      )}

      <Card title={`Acquisition & Item Expenses${capTotal ? ` · ${fmtCents(capTotal)} capitalized` : ""}`}>
        {item.sharedCents > 0 && <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">Allocated share of batch shared costs: <strong>{fmtCents(item.sharedCents)}</strong> (set on the batch).</p>}
        {expenses.length > 0 && (
          <ul className="divide-y divide-gray-100 dark:divide-gray-800 mb-3">
            {expenses.map((e) => (
              <li key={e.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <div>
                  <p className="text-gray-900 dark:text-gray-100">{e.expense_type.replace("_", " ")}{e.description ? ` — ${e.description}` : ""}</p>
                  <p className="text-xs text-gray-400">{CLASS_LABEL[e.classification]}{e.currency !== "USD" ? ` · ${fmtNumber(Number(e.amount_original))} ${e.currency} @ ${e.exchange_rate}` : ""}{e.expense_date ? ` · ${fmtDate(e.expense_date)}` : ""}</p>
                </div>
                <div className="flex items-center gap-3">
                  <span className="tabular-nums font-medium">{fmtCents(Math.round(Number(e.amount_usd) * 100))}</span>
                  <button className="text-xs text-gray-400 hover:text-red-500" disabled={busy} onClick={() => removeExpense(e.id)}>Remove</button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <select value={exp.expense_type} onChange={(e) => setExp((x) => ({ ...x, expense_type: e.target.value }))} className={inputCls}>{EXPENSE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}</select>
          <select value={exp.classification} onChange={(e) => setExp((x) => ({ ...x, classification: e.target.value }))} className={inputCls}>{Object.entries(CLASS_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          <select value={exp.currency} onChange={(e) => setExp((x) => ({ ...x, currency: e.target.value, exchange_rate: "" }))} className={inputCls}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select>
          <input inputMode="decimal" value={exp.amount_original} onChange={(e) => setExp((x) => ({ ...x, amount_original: e.target.value }))} placeholder={`Amount (${exp.currency})`} className={inputCls} />
          {exp.currency !== "USD" && <input inputMode="decimal" value={exp.exchange_rate} onChange={(e) => setExp((x) => ({ ...x, exchange_rate: e.target.value }))} placeholder={`Rate (default ${rateDefault(exp.currency)})`} className={inputCls} />}
          <input type="date" value={exp.expense_date} onChange={(e) => setExp((x) => ({ ...x, expense_date: e.target.value }))} className={inputCls} />
          <input value={exp.description} onChange={(e) => setExp((x) => ({ ...x, description: e.target.value }))} placeholder="Description" className={`${inputCls} col-span-2`} />
        </div>
        <p className="text-xs text-gray-400 dark:text-gray-500 mt-2">Capitalized costs (certification, polishing, setting…) become part of landed cost and COGS. Selling expenses reduce contribution but not COGS. Operating costs are recorded but kept out of unit economics.</p>
        <button className={`${btnSecondary} mt-2`} disabled={busy || !exp.amount_original} onClick={addExpense}>Add expense</button>
      </Card>

      <Card title="Pricing Calculator">
        <PricingCalculator
          landedCents={item.landedCents}
          initialRetailCents={item.currentPriceCents ?? item.plannedRetailCents}
          initialTargetMargin={raw.target_margin_pct !== null && raw.target_margin_pct !== undefined ? Number(raw.target_margin_pct) : null}
          // The item's own estimated selling expense is the fixed selling cost.
          defaults={{ variableSellingPct: settings.variableSellingPct, fixedSellingUsd: item.sellingExpenseCents / 100 }}
          saving={busy}
          onSavePlanned={(usd, margin) => patch({ planned_retail_price_usd: usd, target_margin_pct: margin }, "Planned retail saved (live product price unchanged).")}
        />
      </Card>

      <Card title="Linked Product">
        {product ? (
          <div className="flex items-center gap-3 mb-4">
            {product.imageUrl ? <img src={product.imageUrl} alt="" className="w-14 h-14 rounded-lg object-cover" /> : <span className="w-14 h-14 rounded-lg bg-gray-100 dark:bg-gray-800" />}
            <div className="min-w-0">
              <p className="font-medium text-gray-900 dark:text-gray-100">{product.name}</p>
              <p className="text-xs text-gray-400">{product.status} · {fmtCents(product.priceCents)}</p>
              <div className="flex gap-3 text-xs mt-1">
                <Link href={`/edit/${product.id}`} className="text-emerald-600 dark:text-emerald-400 hover:underline">Edit product (admin)</Link>
                {product.publicUrl && <a href={product.publicUrl} target="_blank" rel="noreferrer" className="text-emerald-600 dark:text-emerald-400 hover:underline">View listing ↗</a>}
              </div>
            </div>
          </div>
        ) : (
          <div className="mb-3 text-sm text-gray-500 dark:text-gray-400">
            <Pill tone="violet">Not linked to a listing</Pill>
            <p className="mt-2">Create the listing the usual way (<Link href="/add" className="underline" target="_blank">Add product</Link>), then link it here. Nothing is published from this page.</p>
          </div>
        )}
        {!supplier && (
          <ProductLinker
            currentProductId={item.productId}
            busy={busy}
            onLink={(pid) => patch({ product_id: pid }, "Product linked.")}
            onUnlink={(reason) => patch({ product_id: null, reason }, "Product unlinked.")}
          />
        )}
      </Card>

      <Card title="Sales History">
        {item.events.length === 0 ? (
          <p className="text-sm text-gray-400 dark:text-gray-500">{item.productId ? "No paid sales recorded for this product yet." : "Link a product to see its sales."}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[560px]">
              <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
                <th className="py-1 pr-2 font-medium">Date</th><th className="py-1 px-2 font-medium">Event</th><th className="py-1 px-2 font-medium">Order</th>
                <th className="py-1 px-2 font-medium text-right">Merchandise</th><th className="py-1 px-2 font-medium text-right">Fee adj.</th><th className="py-1 pl-2 font-medium text-right">Net proceeds</th>
              </tr></thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {item.events.map((e, i) => (
                  <tr key={i}>
                    <td className="py-1.5 pr-2 whitespace-nowrap">{e.date ? fmtDate(e.date) : <Pill tone="amber">undated</Pill>}</td>
                    <td className="py-1.5 px-2 capitalize">{e.label}{e.estimated && <span className="ml-1 text-amber-500" title="Split estimated conservatively">*</span>}</td>
                    <td className="py-1.5 px-2 font-mono text-xs">{e.orderNumber}</td>
                    <td className={`py-1.5 px-2 text-right tabular-nums ${e.merchandiseCents < 0 ? "text-red-500" : ""}`}>{fmtCents(e.merchandiseCents)}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums text-gray-500">{fmtCents(e.feeAdjustmentCents, { signed: true })}</td>
                    <td className={`py-1.5 pl-2 text-right tabular-nums font-medium ${e.proceedsCents < 0 ? "text-red-500" : ""}`}>{fmtCents(e.proceedsCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-xs text-gray-400 mt-2">Merchandise is this item&apos;s share of each order after discounts. Sales tax, shipping and insurance are excluded. The fee adjustment is the customer-paid transaction fee minus the actual processing fee.</p>
          </div>
        )}
      </Card>

      {recovery && item.method === "individual" && (
        <AiAnalystPanel kind="investment" scope={`item:${item.id}`} title="AI Item Analysis" enabled={ai.enabled} disabledReason={ai.reason} />
      )}

      {recovery && (
        <Card title="Financial Performance & Capital Recovery">
          <RecoveryKpis r={recovery} />
          <div className="mt-4"><RecoveryTimeline r={recovery} purchaseDate={item.purchaseDate} /></div>
          <KpiGrid cols={4}>
            <Kpi label="Gross Merchandise" value={fmtCents(item.grossMerchandiseCents)} />
            <Kpi label="Realized Merchandise" value={fmtCents(item.realizedMerchandiseCents)} />
            <Kpi label="Realized COGS" value={fmtCents(item.realizedCogsCents)} />
            <Kpi label="Gross Margin" value={fmtPct(item.realizedMerchandiseCents ? (item.realizedGrossProfitCents / item.realizedMerchandiseCents) * 100 : null)} />
          </KpiGrid>
        </Card>
      )}

      <Card title="Inventory Lifecycle">
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">
          Availability comes from the linked product and its orders. Use a disposition only for outcomes the store can&apos;t record: damaged, lost, written off, or returned to the supplier. Any money recovered (supplier refund, insurance) counts toward capital recovery.
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div><label className={labelCls}>Disposition</label>
            <select value={dispo.disposition} onChange={(e) => setDispo((d) => ({ ...d, disposition: e.target.value }))} className={inputCls}>
              <option value="">None (normal)</option><option value="damaged">Damaged</option><option value="lost">Lost</option><option value="written_off">Written off</option><option value="returned_to_supplier">Returned to supplier</option>
            </select>
          </div>
          <div><label className={labelCls}>Date</label><input type="date" value={dispo.disposition_date} onChange={(e) => setDispo((d) => ({ ...d, disposition_date: e.target.value }))} className={inputCls} /></div>
          <div><label className={labelCls}>Recovered ($)</label><input inputMode="decimal" value={dispo.disposition_recovery_usd} onChange={(e) => setDispo((d) => ({ ...d, disposition_recovery_usd: e.target.value }))} className={inputCls} /></div>
          <div><label className={labelCls}>Reason</label><input value={dispo.reason} onChange={(e) => setDispo((d) => ({ ...d, reason: e.target.value }))} className={inputCls} /></div>
          <div className="col-span-2 sm:col-span-4"><label className={labelCls}>Notes</label><input value={dispo.disposition_notes} onChange={(e) => setDispo((d) => ({ ...d, disposition_notes: e.target.value }))} className={inputCls} /></div>
        </div>
        <button className={`${btnSecondary} mt-3`} disabled={busy} onClick={() => patch({ ...dispo, disposition: dispo.disposition || null }, "Lifecycle updated.")}>Save lifecycle</button>

        {!supplier && (
          <div className="mt-5 pt-4 border-t border-gray-100 dark:border-gray-800">
            <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 mb-2">Move</p>
            <div className="flex flex-wrap items-center gap-2">
              <select value={transferTo} onChange={(e) => setTransferTo(e.target.value)} className={`${inputCls} w-auto`}>
                <option value="">Choose destination…</option>
                {batch && <option value="__individual">Independent item (no batch)</option>}
                {selfSourcedBatches.filter((b) => b.id !== batch?.id).map((b) => <option key={b.id} value={b.id}>Into batch: {b.name}</option>)}
              </select>
              <button className={btnSecondary} disabled={busy || !transferTo} onClick={() => patch({ batch_id: transferTo === "__individual" ? null : transferTo, reason: "transfer" }, "Moved. Original purchase date, currency, rate and cost were kept.")}>Move item</button>
            </div>
            <p className="text-xs text-gray-400 mt-1">Moving changes which investment the piece belongs to. The original purchase date, currency, amount, rate, product link and sales history all stay the same. Shared batch costs are re-allocated automatically.</p>
          </div>
        )}

        <div className="mt-5 pt-4 border-t border-gray-100 dark:border-gray-800 flex flex-wrap gap-2">
          {item.archived
            ? <button className={btnSecondary} disabled={busy} onClick={() => patch({ archived: false }, "Restored.")}>Restore from archive</button>
            : <button className={btnSecondary} disabled={busy} onClick={() => patch({ archived: true }, "Archived. Its history is kept, and the linked product isn't touched.")}>Archive</button>}
          {!supplier && <button className={btnDanger} disabled={busy} onClick={del} title="Only allowed when the product has no order history">Delete permanently</button>}
        </div>
      </Card>

      <Card title="Documentation"><DocumentsPanel entityType="item" entityId={item.id} documents={documents} /></Card>
      <Card title="Change History"><AuditList rows={audit} /></Card>
    </div>
  );
}
