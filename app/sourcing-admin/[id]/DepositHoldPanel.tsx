"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Admin panel for a custom sourcing deposit that is authorized (held on the
 * card) but not captured. Capturing takes the request on; releasing declines
 * it. Card holds lapse after about 7 days, after which nothing can be collected.
 */
export function DepositHoldPanel({
  requestId,
  depositCents,
  authorizedAt,
  expiresAt,
}: {
  requestId: string;
  depositCents: number;
  authorizedAt: string | null;
  expiresAt: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<"capture" | "release" | null>(null);
  const [confirmRelease, setConfirmRelease] = useState(false);
  const [notify, setNotify] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const hoursLeft = expiresAt ? (Date.parse(expiresAt) - Date.now()) / 3_600_000 : null;
  const tone = hoursLeft == null ? "text-gray-500" : hoursLeft <= 0 ? "text-red-600" : hoursLeft < 48 ? "text-amber-600" : "text-gray-500";
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

  async function act(kind: "capture" | "release") {
    setBusy(kind);
    setError(null);
    try {
      const res = await fetch(`/api/admin/sourcing/${requestId}/deposit/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(kind === "release" ? { notifyCustomer: notify } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `${kind} failed`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
      setConfirmRelease(false);
    }
  }

  return (
    <div className="rounded-xl border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/20 px-5 py-4 mb-6">
      <p className="text-sm font-semibold text-sky-800 dark:text-sky-300">
        Deposit authorized: ${(depositCents / 100).toFixed(2)} held, not charged
      </p>
      <p className="text-xs text-sky-700 dark:text-sky-400 mt-1 leading-relaxed">
        Capture to take this request on: the deposit is charged, the sourcing credit is created and the customer gets the
        &ldquo;request confirmed&rdquo; email. Release to decline: the hold is cancelled and nothing is charged.
        Sourcing can&apos;t start until the deposit is captured.
      </p>
      <p className={`text-xs mt-2 ${tone}`}>
        {authorizedAt && <>Authorized {fmt(authorizedAt)} · </>}
        {expiresAt ? (hoursLeft! <= 0 ? <strong>Hold past its deadline ({fmt(expiresAt)}): check Stripe</strong> : <>Hold expires {fmt(expiresAt)}</>) : "No expiry recorded"}
      </p>
      <div className="flex flex-wrap items-center gap-2 mt-3">
        <button
          onClick={() => act("capture")}
          disabled={!!busy}
          className="rounded-lg bg-emerald-700 hover:bg-emerald-800 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
        >
          {busy === "capture" ? "Capturing…" : "Take On & Capture Deposit"}
        </button>
        {!confirmRelease ? (
          <button
            onClick={() => setConfirmRelease(true)}
            disabled={!!busy}
            className="rounded-lg border border-red-300 dark:border-red-800 px-4 py-2 text-xs font-semibold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50"
          >
            Decline & Release Hold
          </button>
        ) : (
          <span className="flex flex-wrap items-center gap-2 text-xs">
            <label className="flex items-center gap-1 text-gray-600 dark:text-gray-300">
              <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Email the customer
            </label>
            <button
              onClick={() => act("release")}
              disabled={!!busy}
              className="rounded-lg bg-red-600 hover:bg-red-700 px-3 py-2 font-semibold text-white disabled:opacity-50"
            >
              {busy === "release" ? "Releasing…" : "Confirm release"}
            </button>
            <button onClick={() => setConfirmRelease(false)} className="text-gray-500 hover:underline">Cancel</button>
          </span>
        )}
      </div>
      {error && <p className="text-xs text-red-600 dark:text-red-400 mt-2">{error}</p>}
    </div>
  );
}
