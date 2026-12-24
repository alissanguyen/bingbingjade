"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { clearLocalRecent } from "@/lib/customer-platform/local-lists";

/** Clear history + account-level opt-out of browsing-based personalisation. */
export function HistoryControls({ optedOut, hasHistory }: { optedOut: boolean; hasHistory: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function call(url: string, init: RequestInit, ok: string) {
    setBusy(true);
    setMsg(null);
    const res = await fetch(url, init).catch(() => null);
    setBusy(false);
    if (res?.ok) {
      clearLocalRecent(); // nothing stale can reappear from this browser either
      setMsg(ok);
      router.refresh();
    } else setMsg("Something went wrong. Please try again.");
  }

  return (
    <div className="space-y-4">
      {hasHistory && (
        <button type="button" disabled={busy} onClick={() => { if (window.confirm("Clear your browsing history?")) void call("/api/account/recently-viewed", { method: "DELETE" }, "Your browsing history has been cleared."); }}
          className="rounded-full border border-gray-200 dark:border-gray-700 px-5 py-2 text-sm text-gray-700 dark:text-gray-200 hover:border-red-300 hover:text-red-600 disabled:opacity-50">
          Clear browsing history
        </button>
      )}
      <label className="flex items-start gap-3 text-sm text-gray-700 dark:text-gray-200">
        <input type="checkbox" role="switch" className="mt-0.5 h-5 w-5 accent-emerald-700" checked={!optedOut} disabled={busy}
          onChange={(e) => void call("/api/account/privacy", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ personalization_opt_out: !e.target.checked }) },
            e.target.checked ? "Browsing history is on." : "Browsing history is off, and your past history has been cleared.")} />
        <span>
          Remember pieces I view to personalise my suggestions
          <span className="block text-xs text-gray-500 dark:text-gray-400">Turning this off also clears your history. Saved Pieces, orders and your jade preferences keep working.</span>
        </span>
      </label>
      {msg && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">{msg}</p>}
    </div>
  );
}
