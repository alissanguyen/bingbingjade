"use client";

/**
 * Supplier-batch cost allocation: status, preview, apply, finalize/lock,
 * missing-item placeholders. All numbers come from the server planner
 * (lib/inventory-investments/allocation.ts); this component only displays
 * them and sends explicit admin decisions.
 */

import { useCallback, useEffect, useState } from "react";
import { MISSING_PRICE_STRATEGIES, REFERENCE_SOURCE_LABEL, type AllocationPlan, type AllocationStatus, type MissingPriceStrategy } from "@/lib/inventory-investments/allocation";
import { Pill, fmtCents, fmtPct } from "@/app/inventory-investments/_components/ui";

interface Summary {
  status: AllocationStatus;
  plan: AllocationPlan;
  currentAllocatedCents: number;
  recalcRecommended: boolean;
  calculatedAt: string | null;
  history: { id: string; action: string; status_before: string | null; status_after: string | null; allocated_cents: number | null; affects_sold: boolean; reason: string | null; created_at: string }[];
}

const STATUS_TONE: Record<AllocationStatus, "gray" | "amber" | "emerald" | "violet"> = { unallocated: "gray", provisional: "amber", finalized: "emerald", locked: "violet" };
const STATUS_HELP: Record<AllocationStatus, string> = {
  unallocated: "No cost has been allocated to items yet. Sold items show $0 cost, so margins are overstated.",
  provisional: "Costs are allocated but rest on estimates or incomplete records. Profit figures are useful but may change.",
  finalized: "Reviewed and accepted. Costs won't change unless you reopen the allocation.",
  locked: "Frozen for historical reporting. Reopening requires a reason.",
};

const input = "rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2.5 py-1.5 text-sm text-gray-900 dark:text-gray-100 focus:border-emerald-500 focus:outline-none";
const btn = "px-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 text-xs text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50";
const btnPrimary = "px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-xs font-medium text-white disabled:opacity-50";

export function AllocationPanel({ batchId, onChanged }: { batchId: string; onChanged: () => void }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [strategy, setStrategy] = useState<MissingPriceStrategy>("average");
  const [defaultRef, setDefaultRef] = useState("");
  const [preview, setPreview] = useState<AllocationPlan | null>(null);
  const [recalcSold, setRecalcSold] = useState(false);
  const [confirmSold, setConfirmSold] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/admin/inventory-batches/${batchId}/allocation`);
    const data = await res.json();
    if (!res.ok) { setLoadError(data.error ?? "Allocation unavailable."); return; }
    setSummary(data);
  }, [batchId]);
  useEffect(() => { void load(); }, [load]);

  async function runPreview() {
    setBusy(true); setMsg(null);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batchId}/allocate`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "preview", strategy, default_reference_price_usd: defaultRef === "" ? null : Number(defaultRef), recalculate_sold: recalcSold }),
      });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Preview failed." }); return; }
      setPreview(data.plan);
      setConfirmSold(false);
    } finally { setBusy(false); }
  }

  async function apply() {
    if (!preview) return;
    setBusy(true); setMsg(null);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batchId}/allocate`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "apply", strategy, default_reference_price_usd: defaultRef === "" ? null : Number(defaultRef), recalculate_sold: recalcSold, confirm_sold_changes: confirmSold, reason }),
      });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Apply failed — nothing was changed." }); if (data.plan) setPreview(data.plan); return; }
      setMsg({ ok: true, text: "Allocation saved." });
      setPreview(null); setReason("");
      onChanged();
    } finally { setBusy(false); }
  }

  async function transition(action: "finalize" | "lock" | "unlock" | "reopen") {
    if ((action === "reopen" || action === "unlock") && !reason.trim()) { setMsg({ ok: false, text: "Enter a reason first." }); return; }
    setBusy(true); setMsg(null);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batchId}/allocation`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, reason }) });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Failed." }); return; }
      setReason("");
      await load();
      onChanged();
    } finally { setBusy(false); }
  }

  async function createMissing(n: number) {
    if (!confirm(`Create ${n} placeholder inventory item${n === 1 ? "" : "s"} for purchased pieces not yet recorded? You can add certificates and descriptions later. No product listings are created.`)) return;
    setBusy(true); setMsg(null);
    try {
      const res = await fetch(`/api/admin/inventory-batches/${batchId}/placeholders`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ count: n }) });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Couldn't create items." }); return; }
      setMsg({ ok: true, text: `Created ${data.created} placeholder item${data.created === 1 ? "" : "s"}.` });
      onChanged();
    } finally { setBusy(false); }
  }

  if (loadError) return <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-4 mb-5 text-sm text-gray-500">{loadError}</div>;
  if (!summary) return <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-4 mb-5 h-24 animate-pulse" />;

  const p = summary.plan;
  const frozen = summary.status === "finalized" || summary.status === "locked";
  const completion = p.totalCents > 0 ? (summary.currentAllocatedCents / p.totalCents) * 100 : null;
  const shown = preview ?? null;

  return (
    <div id="allocation" className="scroll-mt-20 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-4 mb-5 space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 flex items-center gap-2">
            Cost Allocation <Pill tone={STATUS_TONE[summary.status]}>{summary.status}</Pill>
            {summary.recalcRecommended && <Pill tone="amber" title="Prices, items or methods changed since the last allocation">Recalculation recommended</Pill>}
          </h2>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 max-w-xl">{STATUS_HELP[summary.status]}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {summary.status === "provisional" && <button className={btn} disabled={busy} onClick={() => transition("finalize")}>Finalize reviewed allocation</button>}
          {summary.status === "finalized" && <button className={btn} disabled={busy} onClick={() => transition("lock")}>Lock</button>}
          {summary.status === "locked" && <button className={btn} disabled={busy} onClick={() => transition("unlock")}>Unlock…</button>}
          {frozen && <button className={btn} disabled={busy} onClick={() => transition("reopen")}>Reopen…</button>}
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-sm">
        <Stat label="Batch cost" value={fmtCents(p.totalCents)} />
        <Stat label="Allocated (saved)" value={fmtCents(summary.currentAllocatedCents)} sub={`${fmtPct(completion, 0)} complete`} />
        <Stat label="Unallocated" value={fmtCents(p.totalCents - summary.currentAllocatedCents)} tone={p.totalCents - summary.currentAllocatedCents > 0 ? "warn" : undefined} />
        <Stat label="Last calculated" value={summary.calculatedAt ? new Date(summary.calculatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "never"} />
        <Stat label="Manual items" value={String(p.manualCount)} />
        <Stat label="Known reference prices" value={String(p.knownReferenceCount)} />
        <Stat label="Estimated reference prices" value={String(p.estimatedReferenceCount)} tone={p.estimatedReferenceCount ? "warn" : undefined} />
        <Stat label="Purchased, not recorded" value={String(p.unrecordedUnits)} tone={p.unrecordedUnits ? "warn" : undefined} />
      </div>

      {p.unrecordedUnits > 0 && !frozen && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-700 dark:text-amber-400 flex flex-wrap items-center justify-between gap-2">
          <span>{p.unrecordedUnits} purchased item{p.unrecordedUnits === 1 ? " isn't" : "s aren't"} recorded. Their share of the cost is held back at batch level, never given to recorded items.</span>
          <button className={btn} disabled={busy} onClick={() => createMissing(p.unrecordedUnits)}>Create {p.unrecordedUnits} missing item{p.unrecordedUnits === 1 ? "" : "s"}</button>
        </div>
      )}

      {!frozen && (
        <div className="flex flex-wrap items-end gap-3 border-t border-gray-100 dark:border-gray-800 pt-3">
          <label className="text-xs text-gray-500">Items without a price
            <select value={strategy} onChange={(e) => setStrategy(e.target.value as MissingPriceStrategy)} className={`${input} block mt-1`}>
              {MISSING_PRICE_STRATEGIES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </label>
          {strategy === "default_price" && (
            <label className="text-xs text-gray-500">Default reference price ($)
              <input type="number" min="0" step="1" value={defaultRef} onChange={(e) => setDefaultRef(e.target.value)} className={`${input} block mt-1 w-32`} />
            </label>
          )}
          <label className="text-xs text-gray-500 flex items-center gap-1.5 pb-1.5"><input type="checkbox" checked={recalcSold} onChange={(e) => setRecalcSold(e.target.checked)} /> Also recalculate sold items&apos; costs (audited correction)</label>
          <button className={btnPrimary} disabled={busy} onClick={runPreview}>{busy && !preview ? "Calculating…" : "Preview allocation"}</button>
        </div>
      )}
      {msg && <p className={`text-xs ${msg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{msg.text}</p>}

      {shown && (
        <div className="space-y-3 border-t border-gray-100 dark:border-gray-800 pt-3">
          {shown.errors.map((e, k) => <p key={k} className="text-xs text-red-500">⚠ {e}</p>)}
          {shown.warnings.map((w, k) => <p key={k} className="text-xs text-amber-600 dark:text-amber-400">{w}</p>)}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-x-4 gap-y-2 text-xs">
            <Stat label="Manual" value={fmtCents(shown.manualCents)} />
            <Stat label="Locked / kept sold" value={fmtCents(shown.lockedCents + shown.preservedSoldCents)} />
            <Stat label="Proportional" value={fmtCents(shown.proportionalCents)} />
            <Stat label="Equal" value={fmtCents(shown.equalCents)} />
            <Stat label="Reserved: unrecorded" value={fmtCents(shown.reservedUnrecordedCents)} />
            <Stat label="Reserved: no price" value={fmtCents(shown.reservedMissingCents)} />
            <Stat label="Total allocated" value={fmtCents(shown.allocatedCents)} />
            <Stat label="Unallocated" value={fmtCents(shown.unallocatedCents)} />
            <Stat label="Rounding adjustment" value={`${shown.roundingCents}¢`} />
            <Stat label="Result" value={shown.status} sub={shown.provisionalReasons.join("; ") || "no estimates; ready to review & finalize"} />
          </div>
          <div className="overflow-x-auto -mx-5 px-5 max-h-96 overflow-y-auto">
            <table className="w-full text-xs min-w-[980px]">
              <thead className="sticky top-0 bg-white dark:bg-gray-900"><tr className="text-left text-[10px] uppercase tracking-wide text-gray-400">
                <th className="py-1.5 pr-2">Item</th><th className="py-1.5 px-2">Product</th><th className="py-1.5 px-2 text-right">Current price</th>
                <th className="py-1.5 px-2 text-right">Reference</th><th className="py-1.5 px-2">Source</th><th className="py-1.5 px-2">Method</th>
                <th className="py-1.5 px-2 text-right">Previous</th><th className="py-1.5 px-2 text-right">Proposed</th><th className="py-1.5 px-2 text-right">Change</th>
                <th className="py-1.5 px-2">Sold</th><th className="py-1.5 pl-2 text-right">Sell. exp.</th>
              </tr></thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {shown.items.map((i) => (
                  <tr key={i.id} className={i.sold && i.diffCents !== 0 ? "bg-amber-50/60 dark:bg-amber-950/20" : ""}>
                    <td className="py-1.5 pr-2"><span className="text-gray-900 dark:text-gray-100">{i.label}</span>{i.certificateId && <span className="block font-mono text-gray-400">Cert {i.certificateId}</span>}</td>
                    <td className="py-1.5 px-2 text-gray-500 truncate max-w-[160px]">{i.productName ?? "Unlinked"}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums">{fmtCents(i.currentPriceCents)}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums">{fmtCents(i.referenceCents)}</td>
                    <td className="py-1.5 px-2">{i.estimated ? <span className="text-amber-600 dark:text-amber-400">{REFERENCE_SOURCE_LABEL[i.referenceSource]}</span> : REFERENCE_SOURCE_LABEL[i.referenceSource]}{i.role === "reserved_missing" ? " · held back" : i.role === "preserved_sold" ? " · kept (sold)" : i.role === "locked" ? " · locked" : ""}</td>
                    <td className="py-1.5 px-2 capitalize">{i.method}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums text-gray-500">{fmtCents(i.beforeCents)}</td>
                    <td className="py-1.5 px-2 text-right tabular-nums font-medium">{fmtCents(i.afterCents)}</td>
                    <td className={`py-1.5 px-2 text-right tabular-nums ${i.diffCents > 0 ? "text-red-500" : i.diffCents < 0 ? "text-emerald-600" : "text-gray-400"}`}>{i.diffCents === 0 ? "—" : fmtCents(i.diffCents, { signed: true })}</td>
                    <td className="py-1.5 px-2">{i.sold ? "Sold" : ""}</td>
                    <td className="py-1.5 pl-2 text-right tabular-nums text-gray-500">{fmtCents(i.sellingExpenseCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {shown.soldImpact.items > 0 && (
            <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 space-y-1.5">
              <p className="font-medium">This changes the cost of {shown.soldImpact.items} sold item{shown.soldImpact.items === 1 ? "" : "s"}.</p>
              <p>Realized COGS {fmtCents(shown.soldImpact.cogsBeforeCents)} → {fmtCents(shown.soldImpact.cogsAfterCents)} ({fmtCents(shown.soldImpact.deltaCents, { signed: true })}). Realized gross profit and contribution change by {fmtCents(-shown.soldImpact.deltaCents, { signed: true })}. Remaining inventory value changes by the opposite of the other items&apos; changes. Sales proceeds and capital recovery don&apos;t change.</p>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={confirmSold} onChange={(e) => setConfirmSold(e.target.checked)} /> I understand this changes reported profit for sold items</label>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={shown.soldImpact.items ? "Reason (required, saved in history)" : "Reason / note (optional)"} className={`${input} flex-1 min-w-[220px]`} />
            <button className={btnPrimary} disabled={busy || !shown.ok || (shown.soldImpact.items > 0 && (!confirmSold || !reason.trim()))} onClick={apply}>{busy ? "Saving…" : "Apply allocation"}</button>
            <button className={btn} onClick={() => setPreview(null)}>Cancel</button>
          </div>
          <p className="text-[11px] text-gray-400">Applying saves every item&apos;s cost in one transaction and records the change in the history below. Reference prices are internal and never change a product&apos;s public price.</p>
        </div>
      )}

      {frozen && (
        <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 dark:border-gray-800 pt-3">
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason for reopening / unlocking" className={`${input} flex-1 min-w-[220px]`} />
        </div>
      )}

      {summary.history.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-gray-500">Allocation history ({summary.history.length})</summary>
          <ul className="mt-2 space-y-1 text-gray-500 dark:text-gray-400">
            {summary.history.map((h) => (
              <li key={h.id}>{new Date(h.created_at).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })} · {h.action}{h.status_before !== h.status_after ? ` (${h.status_before} → ${h.status_after})` : ""}{h.allocated_cents !== null ? ` · ${fmtCents(h.allocated_cents)} allocated` : ""}{h.affects_sold ? " · changed sold items" : ""}{h.reason ? ` · “${h.reason}”` : ""}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "warn" }) {
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wide text-gray-400">{label}</p>
      <p className={`font-semibold tabular-nums ${tone === "warn" ? "text-amber-600 dark:text-amber-400" : "text-gray-900 dark:text-gray-100"}`}>{value}</p>
      {sub && <p className="text-[10px] text-gray-400">{sub}</p>}
    </div>
  );
}
