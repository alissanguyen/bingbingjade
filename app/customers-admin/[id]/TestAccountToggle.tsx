"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function TestAccountToggle({ customerId, isTestAccount }: { customerId: string; isTestAccount: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/customers/${customerId}/test-account`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isTestAccount: !isTestAccount }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(json.error ?? "Could not update.");
      setConfirming(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update.");
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <button type="button" onClick={() => setConfirming(true)} className="rounded-md border border-gray-300 px-3 py-1.5 text-xs font-medium hover:bg-gray-50 dark:border-gray-700 dark:hover:bg-gray-800">
        {isTestAccount ? "Remove test designation" : "Mark as test account"}
      </button>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <span className="text-xs text-gray-600 dark:text-gray-300">{isTestAccount ? "Make this a genuine account again?" : "Mark as a test account?"}</span>
      <button type="button" disabled={busy} onClick={apply} className="rounded-md bg-gray-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50">
        {busy ? "Saving…" : "Confirm"}
      </button>
      <button type="button" disabled={busy} onClick={() => setConfirming(false)} className="rounded-md px-2 py-1.5 text-xs text-gray-600">Cancel</button>
      {error && <span className="text-xs text-red-600">{error}</span>}
    </div>
  );
}
