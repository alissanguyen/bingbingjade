"use client";

import { useState } from "react";
import { MONTHS, daysInMonth } from "@/lib/customer-platform/customer-settings";

export function BirthdayForm({ initialMonth, initialDay, locked }: { initialMonth: number | null; initialDay: number | null; locked: boolean }) {
  const [month, setMonth] = useState(initialMonth ? String(initialMonth) : "");
  const [day, setDay] = useState(initialDay ? String(initialDay) : "");
  const [saved, setSaved] = useState({ month: initialMonth, day: initialDay });
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const maxDay = month ? daysInMonth(Number(month)) : 31;

  async function submit(body: Record<string, unknown>) {
    setBusy(true);
    setStatus(null);
    try {
      const res = await fetch("/api/account/birthday", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { error?: string; outcome?: string };
      if (!res.ok) setStatus({ kind: "err", text: data.error ?? "We couldn't save your birthday." });
      else if (data.outcome === "request_submitted") setStatus({ kind: "ok", text: "Thanks — we've received your request to update your birthday and will review it shortly." });
      else if (data.outcome === "request_pending") setStatus({ kind: "ok", text: "You already have a birthday update request with us. We'll be in touch." });
      else if (data.outcome === "clear") {
        setSaved({ month: null, day: null });
        setMonth("");
        setDay("");
        setStatus({ kind: "ok", text: "Your birthday has been removed." });
      } else {
        setSaved({ month: Number(month), day: Number(day) });
        setStatus({ kind: "ok", text: "Your birthday is saved." });
      }
    } catch {
      setStatus({ kind: "err", text: "We couldn't save your birthday. Please check your connection." });
    }
    setBusy(false);
  }

  const select = "rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-emerald-500";
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (month && day) void submit({ month: Number(month), day: Number(day) }); }}>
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
        <button type="submit" disabled={busy || !month || !day} className="rounded-full bg-emerald-700 px-6 py-2.5 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
          {busy ? "Saving…" : locked && saved.month ? "Request a change" : "Save birthday"}
        </button>
        {saved.month && (
          <button type="button" disabled={busy} onClick={() => { if (window.confirm("Remove your birthday?")) void submit({ clear: true }); }} className="text-sm text-gray-500 hover:text-red-600 py-2.5">
            Remove
          </button>
        )}
      </div>
      <p className="mt-3 text-xs text-gray-400 dark:text-gray-500">We only ask for the month and day — never your birth year or age.</p>
      {status && <p role="status" className={`mt-3 text-sm ${status.kind === "ok" ? "text-emerald-700 dark:text-emerald-400" : "text-red-600"}`}>{status.text}</p>}
    </form>
  );
}
