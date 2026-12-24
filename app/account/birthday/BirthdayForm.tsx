"use client";

import { useState } from "react";
import Link from "next/link";
import { MONTHS, daysInMonth, formatBirthday } from "@/lib/customer-platform/customer-settings";
import { BUSINESS_TIMEZONE, type BirthdayLockState } from "@/lib/customer-platform/birthday-rewards";

type View = { month: number | null; day: number | null; lock: BirthdayLockState; startsNextYear: boolean };

const BEFORE_SAVE =
  "Make sure your birthday is correct, as it cannot be changed after 24 hours. Register your birthday at least 10 days in advance to receive your annual birthday surprise. ♡";
const STARTS_NEXT_YEAR =
  "Your birthday is saved. Since this year’s is just around the corner, your birthday surprise will begin next year. ♡";
/** Locked view: the "saved" sentence is already in the note below. */
const STARTS_NEXT_YEAR_LOCKED = "This year’s birthday is just around the corner, so your birthday surprise will begin next year. ♡";

function fmtWindowEnd(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { timeZone: BUSINESS_TIMEZONE, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " PT";
}

function LockIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="inline-block w-3.5 h-3.5 -mt-0.5 text-gray-400 dark:text-gray-500" fill="currentColor">
      <path fillRule="evenodd" d="M10 2a4 4 0 0 0-4 4v2H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1h-1V6a4 4 0 0 0-4-4Zm2 6V6a2 2 0 1 0-4 0v2h4Z" clipRule="evenodd" />
    </svg>
  );
}

export function BirthdayForm({ initial }: { initial: View }) {
  const [view, setView] = useState<View>(initial);
  const [month, setMonth] = useState(initial.month ? String(initial.month) : "");
  const [day, setDay] = useState(initial.day ? String(initial.day) : "");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const maxDay = month ? daysInMonth(Number(month)) : 31;
  const saved = formatBirthday(view.month, view.day);

  if (view.lock.status === "locked" && saved) {
    return (
      <div>
        <p className="text-sm text-gray-700 dark:text-gray-200">
          Your birthday: <span className="font-semibold">{saved}</span> <LockIcon />
        </p>
        {view.startsNextYear && <p className="mt-3 text-sm text-emerald-700 dark:text-emerald-400">{STARTS_NEXT_YEAR_LOCKED}</p>}
        <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
          Your birthday is saved to personalize your rewards. Please{" "}
          <Link href="/contact" className="underline underline-offset-2 hover:text-emerald-700 dark:hover:text-emerald-400">contact us</Link>{" "}
          if you need to update this information.
        </p>
      </div>
    );
  }

  async function submit() {
    setBusy(true);
    setStatus(null);
    try {
      const res = await fetch("/api/account/birthday", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ month: Number(month), day: Number(day) }) });
      const data = (await res.json().catch(() => ({}))) as { error?: string; outcome?: string; lock?: BirthdayLockState; startsNextYear?: boolean };
      if (res.status === 409 && data.outcome === "locked") {
        setView((v) => ({ ...v, lock: { status: "locked", lockedAt: new Date().toISOString() } }));
      } else if (!res.ok) {
        setStatus({ kind: "err", text: data.error ?? "We couldn't save your birthday." });
      } else {
        setView({ month: Number(month), day: Number(day), lock: data.lock ?? view.lock, startsNextYear: !!data.startsNextYear });
        setStatus({ kind: "ok", text: data.startsNextYear ? STARTS_NEXT_YEAR : "Your birthday is saved. ♡" });
      }
    } catch {
      setStatus({ kind: "err", text: "We couldn't save your birthday. Please check your connection." });
    }
    setBusy(false);
  }

  const unchanged = saved && Number(month) === view.month && Number(day) === view.day;
  const select = "rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-emerald-500";
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (month && day && !unchanged) void submit(); }}>
      {saved ? (
        <p className="mb-4 text-sm text-gray-700 dark:text-gray-200">
          Your birthday: <span className="font-semibold">{saved}</span>
          {view.lock.status === "open" && (
            <span className="block mt-1 text-xs text-gray-400 dark:text-gray-500">You can correct it until {fmtWindowEnd(view.lock.windowEndsAt)}. After that it&rsquo;s locked.</span>
          )}
        </p>
      ) : (
        <p className="mb-4 text-sm text-gray-600 dark:text-gray-300 leading-relaxed">{BEFORE_SAVE}</p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm text-gray-600 dark:text-gray-300">
          <span className="block mb-1 text-xs font-medium">Month</span>
          <select className={select} value={month} onChange={(e) => { setMonth(e.target.value); if (e.target.value && Number(day) > daysInMonth(Number(e.target.value))) setDay(""); }}>
            <option value="">Month</option>
            {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </select>
        </label>
        <label className="text-sm text-gray-600 dark:text-gray-300">
          <span className="block mb-1 text-xs font-medium">Day</span>
          <select className={select} value={day} onChange={(e) => setDay(e.target.value)}>
            <option value="">Day</option>
            {Array.from({ length: maxDay }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <button type="submit" disabled={busy || !month || !day || !!unchanged} className="rounded-full bg-emerald-700 px-6 py-2.5 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
          {busy ? "Saving…" : saved ? "Correct birthday" : "Save birthday"}
        </button>
      </div>
      <p className="mt-3 text-xs text-gray-400 dark:text-gray-500">We only ask for the month and day — never your birth year or age.</p>
      {status && <p role="status" className={`mt-3 text-sm ${status.kind === "ok" ? "text-emerald-700 dark:text-emerald-400" : "text-red-600"}`}>{status.text}</p>}
      {!status && view.startsNextYear && <p className="mt-3 text-sm text-emerald-700 dark:text-emerald-400">{STARTS_NEXT_YEAR}</p>}
    </form>
  );
}
