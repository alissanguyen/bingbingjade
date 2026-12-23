"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { usePhase2 } from "./SavedProvider";

/**
 * Offered (never automatic) when this browser holds guest Saved Pieces that
 * aren't on the signed-in account. "Not now" keeps them on the device and
 * stops asking until something new is saved as a guest.
 */
export function MergePrompt() {
  const { mode, mergeable, merge, dismissMerge } = usePhase2();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (mode !== "account" || (mergeable.length === 0 && !msg)) return null;

  if (msg) return <p role="status" className="mb-6 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-300">{msg}</p>;

  return (
    <div className="mb-6 rounded-xl border border-emerald-100 dark:border-emerald-900 bg-emerald-50/60 dark:bg-emerald-950/30 px-4 py-3 text-sm">
      <p className="text-gray-700 dark:text-gray-200">
        You saved {mergeable.length} piece{mergeable.length === 1 ? "" : "s"} on this device before signing in. Add {mergeable.length === 1 ? "it" : "them"} to your Saved Pieces?
      </p>
      <div className="mt-2 flex gap-4">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const r = await merge();
            setBusy(false);
            setMsg(r ? (r.added > 0 ? `Added ${r.added} piece${r.added === 1 ? "" : "s"} to your Saved Pieces.` : "Those pieces were already in your Saved Pieces.") : "We couldn't add those pieces. Please try again.");
            router.refresh();
          }}
          className="font-medium text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50"
        >
          {busy ? "Adding…" : mergeable.length === 1 ? "Add it" : "Add them"}
        </button>
        <button type="button" onClick={dismissMerge} className="text-gray-500 hover:underline">Not now</button>
      </div>
    </div>
  );
}
