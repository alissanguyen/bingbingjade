"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { MONTHS, daysInMonth } from "@/lib/customer-platform/customer-settings";

type Action = "correct" | "lock" | "suspend" | "restore" | "override" | "issue";

const TITLES: Record<Action, string> = {
  correct: "Correct birthday",
  lock: "Lock birthday now",
  suspend: "Suspend birthday rewards",
  restore: "Restore birthday rewards",
  override: "Waive the 10-day rule",
  issue: "Issue birthday reward now",
};

export function BirthdayAdminControls(props: {
  customerId: string; month: number | null; day: number | null; suspended: boolean; locked: boolean; overrideYear: number | null; targetYear: number; termsLabel: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState<Action | null>(null);
  const [reason, setReason] = useState("");
  const [month, setMonth] = useState(props.month ? String(props.month) : "");
  const [day, setDay] = useState(props.day ? String(props.day) : "");
  const [year, setYear] = useState(String(props.overrideYear ?? props.targetYear));
  const [clearOverride, setClearOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const start = (a: Action) => { setOpen(a); setReason(""); setMsg(null); setClearOverride(false); };

  async function confirm() {
    if (!open) return;
    setBusy(true);
    setMsg(null);
    const body: Record<string, unknown> = { action: open, reason };
    if (open === "correct") { body.month = Number(month); body.day = Number(day); }
    if (open === "override") body.year = clearOverride ? null : Number(year);
    try {
      const res = await fetch(`/api/admin/customers/${props.customerId}/birthday`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!res.ok) setMsg({ ok: false, text: data.error ?? "Failed." });
      else { setMsg({ ok: true, text: data.message ?? "Saved." }); setOpen(null); router.refresh(); }
    } catch {
      setMsg({ ok: false, text: "Network error." });
    }
    setBusy(false);
  }

  const btn = "rounded-md border border-gray-200 dark:border-gray-700 px-2.5 py-1 text-xs hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40";
  const field = "rounded-md border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-xs";
  const valid = reason.trim().length >= 3 && (open !== "correct" || (month && day)) && (open !== "override" || clearOverride || /^\d{4}$/.test(year));

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap justify-end gap-1.5">
        <button type="button" className={btn} onClick={() => start("correct")}>Correct</button>
        <button type="button" className={btn} disabled={props.locked || props.month == null} onClick={() => start("lock")}>Lock now</button>
        {props.suspended
          ? <button type="button" className={btn} onClick={() => start("restore")}>Restore rewards</button>
          : <button type="button" className={btn} onClick={() => start("suspend")}>Suspend rewards</button>}
        <button type="button" className={btn} disabled={props.month == null} onClick={() => start("override")}>10-day waiver</button>
        <button type="button" className={btn} disabled={props.month == null || props.suspended} onClick={() => start("issue")}>Issue now</button>
      </div>
      {msg && !open && <p className={`text-xs ${msg.ok ? "text-emerald-700" : "text-red-600"}`}>{msg.text}</p>}

      {open && (
        <div role="dialog" aria-modal="true" aria-labelledby="bday-dialog-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => !busy && setOpen(null)}>
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-gray-900 p-5 shadow-xl space-y-3 text-sm" onClick={(e) => e.stopPropagation()}>
            <h3 id="bday-dialog-title" className="font-semibold">{TITLES[open]}</h3>
            {open === "correct" && (
              <>
                <p className="text-xs text-gray-500">Restarts the 10-day notice from now and locks the birthday. Rewards already issued stay recorded, so a year that already has one cannot get another.</p>
                <div className="flex gap-2">
                  <select className={field} value={month} onChange={(e) => { setMonth(e.target.value); if (Number(day) > daysInMonth(Number(e.target.value))) setDay(""); }}>
                    <option value="">Month</option>
                    {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
                  </select>
                  <select className={field} value={day} onChange={(e) => setDay(e.target.value)}>
                    <option value="">Day</option>
                    {Array.from({ length: month ? daysInMonth(Number(month)) : 31 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </div>
              </>
            )}
            {open === "lock" && <p className="text-xs text-gray-500">The customer will no longer be able to correct their birthday.</p>}
            {open === "suspend" && <p className="text-xs text-gray-500">No automatic or manual birthday reward will be issued until restored. Existing coupons are not changed.</p>}
            {open === "restore" && <p className="text-xs text-gray-500">Birthday rewards resume under the normal rules.</p>}
            {open === "override" && (
              <>
                <p className="text-xs text-gray-500">Lets one year&rsquo;s reward be issued even though the birthday was saved fewer than 10 days before it. Still one reward per year.</p>
                <div className="flex items-center gap-3 text-xs">
                  <label className="flex items-center gap-1.5">Year <input className={`${field} w-20`} value={year} disabled={clearOverride} onChange={(e) => setYear(e.target.value.replace(/\D/g, "").slice(0, 4))} /></label>
                  {props.overrideYear && <label className="flex items-center gap-1.5"><input type="checkbox" checked={clearOverride} onChange={(e) => setClearOverride(e.target.checked)} /> Remove the waiver</label>}
                </div>
              </>
            )}
            {open === "issue" && <p className="text-xs text-gray-500">Issues the birthday coupon ({props.termsLabel}) for the current birthday year if this customer is eligible and hasn&rsquo;t received one. It&rsquo;s emailed only if they opted in to birthday surprises. For extra goodwill, issue a separate coupon or store credit instead.</p>}
            <label className="block text-xs">
              <span className="block mb-1 font-medium">Reason (required, recorded)</span>
              <textarea className={`${field} w-full`} rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            {msg && !msg.ok && <p className="text-xs text-red-600">{msg.text}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className={btn} disabled={busy} onClick={() => setOpen(null)}>Cancel</button>
              <button type="button" className="rounded-md bg-emerald-700 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-40" disabled={busy || !valid} onClick={() => void confirm()}>
                {busy ? "Working…" : "Confirm"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
