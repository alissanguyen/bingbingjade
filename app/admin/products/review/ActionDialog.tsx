"use client";

import { useEffect, useState } from "react";
import { btnPrimary, btnSecondary, inputCls, labelCls } from "@/app/inventory-investments/_components/ui";
import { DELIST_REASONS, reasonLabel, type ActionParams, type ActionPreview, type ActionResult, type DelistReason, type LifecycleAction, type Selection } from "@/lib/listings/types";

export interface PendingAction { action: LifecycleAction; selection: Selection; label: string }

const COPY: Record<LifecycleAction, { title: string; verb: string; explain: string }> = {
  confirm: { title: "Confirm availability", verb: "Confirm", explain: "Restarts the review clock from today. Prices, sales and details stay the same." },
  delist: { title: "Delist", verb: "Delist", explain: "Removes the listing from the storefront and blocks purchases. Nothing is deleted or marked sold, and you can relist it any time." },
  mark_sold: { title: "Mark sold", verb: "Mark sold:", explain: "Marks the listing and every size on it as sold. It stays on the storefront as sold and can't be bought. No order or revenue is recorded." },
  relist: { title: "Relist", verb: "Relist", explain: "Puts the same listing back on the storefront at its original link." },
  snooze: { title: "Snooze review", verb: "Snooze", explain: "Hides it from the queue until the date you pick. This doesn't count as confirming availability." },
  exempt: { title: "Exempt from review", verb: "Exempt", explain: "It won't come up for review again until you remove the exemption." },
  unexempt: { title: "Remove exemption", verb: "Remove exemption from", explain: "It goes back to the normal review schedule." },
  refresh: { title: "Refresh placement", verb: "Refresh", explain: "Moves it to the top of the newest-first collection. Listing, purchase and received dates don't change." },
  snooze_refresh: { title: "Snooze refresh reminder", verb: "Snooze", explain: "Hides the reminder until the date you pick." },
};

const pieces = (n: number) => `${n.toLocaleString()} ${n === 1 ? "piece" : "pieces"}`;
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

async function post<T>(body: unknown): Promise<T> {
  const res = await fetch("/api/admin/listing-health/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? "Something went wrong.");
  return data as T;
}

export function ActionDialog({ pending, onClose, onDone }: { pending: PendingAction; onClose: () => void; onDone: (r: ActionResult) => void }) {
  const { action, selection } = pending;
  const copy = COPY[action];
  const snoozing = action === "snooze" || action === "snooze_refresh";
  // One id per dialog: pressing the button again after a dropped connection can't apply it twice.
  const [operationId] = useState(() => crypto.randomUUID());
  const [preview, setPreview] = useState<ActionPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [note, setNote] = useState("");
  const [reason, setReason] = useState<DelistReason>("unconfirmed");
  const [days, setDays] = useState<number | "custom">(14);
  const [date, setDate] = useState("");
  const [range] = useState(() => ({ min: inDays(1).slice(0, 10), max: inDays(364).slice(0, 10) }));
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    let live = true;
    // Relist previews as if confirmed: the checkbox below supplies it.
    const params: ActionParams = action === "relist" ? { confirmed_available: true } : snoozing ? { until: inDays(14) } : {};
    post<ActionPreview>({ action, selection, params, preview: true })
      .then((p) => { if (live) setPreview(p); })
      .catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [action, selection, snoozing]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy) return;
      if (result) onDone(result); else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, result, onClose, onDone]);

  async function run() {
    if (!preview || busy) return;
    const params: ActionParams = { note: note || undefined };
    if (snoozing) params.until = days === "custom" ? new Date(`${date}T12:00:00`).toISOString() : inDays(days);
    if (action === "delist") params.reason = reason;
    if (action === "relist") params.confirmed_available = confirmed;
    setBusy(true);
    setError(null);
    try {
      const r = await post<ActionResult>({ action, selection, params, operationId, expected: preview.eligible });
      if (r.failed.length === 0 && r.skipped.length === 0) onDone(r);
      else setResult(r);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  const blocked = Object.entries(preview?.blocked ?? {});
  const ready = !!preview && preview.eligible > 0 && (!snoozing || days !== "custom" || !!date) && (action !== "relist" || confirmed);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy && !result) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="lh-dialog-title" className="w-full sm:max-w-md max-h-[90vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-white dark:bg-gray-900 p-5 shadow-xl">
        <h2 id="lh-dialog-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">{copy.title}</h2>
        <p className="mt-0.5 text-sm text-gray-500 dark:text-gray-400 line-clamp-2">{pending.label}</p>

        {result ? (
          <div className="mt-4 space-y-2 text-sm text-gray-700 dark:text-gray-300">
            <p>{pieces(result.done + result.alreadyDone)} updated.</p>
            {result.skipped.map((s) => <p key={s.reason}>{pieces(s.count)} skipped: {reasonLabel(s.reason)}</p>)}
            {result.failed.length > 0 && <p className="text-red-600 dark:text-red-400">{pieces(result.failed.length)} couldn&apos;t be updated. Trying again is safe; finished pieces won&apos;t change twice.</p>}
            {error && <p role="alert" className="text-red-600 dark:text-red-400">{error}</p>}
            <div className="flex justify-end gap-2 pt-3">
              {result.failed.length > 0 && <button type="button" className={btnSecondary} disabled={busy} onClick={run}>{busy ? "Retrying…" : "Try again"}</button>}
              <button type="button" className={btnPrimary} disabled={busy} onClick={() => onDone(result)}>Done</button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <p className="text-sm text-gray-600 dark:text-gray-300">{copy.explain}</p>
            {!preview && !error && <p className="text-sm text-gray-400">Checking…</p>}
            {preview && (
              <div className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5 text-sm">
                <p className="font-medium text-gray-900 dark:text-gray-100">{pieces(preview.eligible)} will be updated</p>
                {blocked.map(([code, n]) => <p key={code} className="mt-0.5 text-gray-500 dark:text-gray-400">{pieces(n)} will be skipped: {reasonLabel(code)}</p>)}
              </div>
            )}
            {snoozing && (
              <div>
                <span className={labelCls}>Until</span>
                <div className="flex flex-wrap gap-2">
                  {([7, 14, 30, 60, "custom"] as const).map((d) => (
                    <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}
                      className={`rounded-lg border px-3 py-1.5 text-sm ${days === d ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400" : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300"}`}>
                      {d === "custom" ? "Pick a date" : `${d} days`}
                    </button>
                  ))}
                </div>
                {days === "custom" && <input type="date" aria-label="Snooze until" value={date} min={range.min} max={range.max} onChange={(e) => setDate(e.target.value)} className={`${inputCls} mt-2`} />}
              </div>
            )}
            {action === "delist" && (
              <label className="block">
                <span className={labelCls}>Reason</span>
                <select value={reason} onChange={(e) => setReason(e.target.value as DelistReason)} className={inputCls}>
                  {Object.entries(DELIST_REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
                <span className="mt-1 block text-xs text-gray-400">If it sold through BingBing Jade, record the order instead so the revenue counts.</span>
              </label>
            )}
            {action === "mark_sold" && (
              <p className="text-xs text-gray-500 dark:text-gray-400">Use this when it really sold, such as through the supplier. If you just can&apos;t confirm it, delist it. If you sold it, record the order instead. To undo this, change the status and sizes on the Edit page.</p>
            )}
            {action === "relist" && (
              <label className="flex items-start gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5 accent-emerald-600" />
                I&apos;ve checked that {preview?.eligible === 1 ? "this piece is" : "these pieces are"} available.
              </label>
            )}
            {(action === "delist" || action === "exempt" || action === "mark_sold") && (
              <label className="block">
                <span className={labelCls}>Note (optional, only admins see it)</span>
                <textarea rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} />
              </label>
            )}
            {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className={btnSecondary} disabled={busy} onClick={onClose}>Cancel</button>
              <button type="button" disabled={!ready || busy} onClick={run}
                className={action === "delist" ? "px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-medium transition-colors disabled:opacity-50" : btnPrimary}>
                {busy ? "Working…" : preview ? `${copy.verb} ${pieces(preview.eligible)}` : copy.verb}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
