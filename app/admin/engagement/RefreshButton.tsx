"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export function RefreshButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-3">
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setMsg(null);
          const res = await fetch("/api/admin/engagement/refresh", { method: "POST" }).catch(() => null);
          const data = res ? ((await res.json().catch(() => ({}))) as { ok?: boolean; skipped?: boolean; products?: number; error?: string }) : null;
          setBusy(false);
          setMsg(!data ? "Request failed" : data.ok ? (data.skipped ? "Another refresh is running" : `Updated ${data.products ?? 0} products`) : `Failed (${data.error ?? "error"})`);
          router.refresh();
        }}
        className="rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
      >
        {busy ? "Refreshing…" : "Refresh aggregates now"}
      </button>
      {msg && <span className="text-xs text-gray-500">{msg}</span>}
    </span>
  );
}
