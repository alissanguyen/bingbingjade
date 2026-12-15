"use client";

import { useState } from "react";
import { NOTIFICATION_CATEGORIES, NOTIFICATION_FREQUENCIES, type NotificationFrequency, type NotificationKey } from "@/lib/customer-platform/customer-settings";

export function NotificationsForm({ initial, newsletter }: { initial: Record<NotificationKey, boolean> & { notify_frequency: NotificationFrequency }; newsletter: "subscribed" | "unsubscribed" | "none" }) {
  const [v, setV] = useState(initial);
  const [news, setNews] = useState(newsletter);
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const anyAlert = NOTIFICATION_CATEGORIES.some((c) => c.alert && v[c.key]);

  async function put(body: Record<string, unknown>, okText: string) {
    setBusy(true);
    setStatus(null);
    try {
      const res = await fetch("/api/account/notifications", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setStatus(res.ok ? { kind: "ok", text: okText } : { kind: "err", text: data.error ?? "We couldn't save your choices." });
      return res.ok;
    } catch {
      setStatus({ kind: "err", text: "We couldn't save your choices. Please check your connection." });
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <ul className="divide-y divide-gray-100 dark:divide-gray-800">
        {NOTIFICATION_CATEGORIES.map((c) => (
          <li key={c.key} className="flex items-center justify-between gap-4 py-3">
            <label htmlFor={c.key} className="text-sm text-gray-700 dark:text-gray-200">{c.label}</label>
            <input id={c.key} type="checkbox" role="switch" checked={v[c.key]} onChange={(e) => setV({ ...v, [c.key]: e.target.checked })} className="h-5 w-5 accent-emerald-700" />
          </li>
        ))}
      </ul>
      {anyAlert && (
        <label className="mt-4 flex items-center gap-3 text-sm text-gray-600 dark:text-gray-300">
          How often for alerts
          <select value={v.notify_frequency} onChange={(e) => setV({ ...v, notify_frequency: e.target.value as NotificationFrequency })} className="rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-1.5 text-sm">
            {NOTIFICATION_FREQUENCIES.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
          </select>
        </label>
      )}
      <div className="mt-6 flex flex-wrap items-center gap-4">
        <button type="button" disabled={busy} onClick={() => void put(v, "Your notification choices are saved.")} className="rounded-full bg-emerald-700 px-6 py-2.5 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
          Save choices
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            if (!window.confirm("Turn off all promotional emails, including the newsletter?")) return;
            const off = Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c.key, false])) as Record<NotificationKey, boolean>;
            if (await put({ withdraw_all: true }, "You won't receive promotional emails from us. Order updates and sign-in codes still arrive.")) {
              setV({ ...v, ...off });
              if (news === "subscribed") setNews("unsubscribed");
            }
          }}
          className="text-sm text-gray-500 hover:text-red-600"
        >
          Unsubscribe from all promotional emails
        </button>
      </div>
      {status && <p role="status" className={`mt-3 text-sm ${status.kind === "ok" ? "text-emerald-700 dark:text-emerald-400" : "text-red-600"}`}>{status.text}</p>}
      <p className="mt-6 text-xs text-gray-500 dark:text-gray-400">
        BingBing Jade newsletter: {news === "subscribed" ? "subscribed" : news === "unsubscribed" ? "unsubscribed" : "not subscribed"}.{" "}
        {news !== "subscribed" && "To subscribe, use the newsletter form at the bottom of any page."}
      </p>
    </div>
  );
}
