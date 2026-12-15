"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/** Shown when the page was opened without the order's view key. */
export function OrderViewAccessForm({ orderNumber }: { orderNumber: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderNumber)}/view-access`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = (await res.json().catch(() => ({}))) as { k?: string; error?: string };
      if (res.ok && data.k) {
        router.replace(`/orders/${encodeURIComponent(orderNumber)}?k=${encodeURIComponent(data.k)}`);
        return;
      }
      setError(data.error ?? "We couldn't confirm that email for this order.");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <p className="mt-3 text-sm text-gray-500 dark:text-gray-400">
        Tracking details are hidden for privacy.{" "}
        <button type="button" onClick={() => setOpen(true)} className="font-medium text-emerald-700 underline underline-offset-2 dark:text-emerald-400">
          Confirm your email to see them
        </button>
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="mt-3 flex flex-wrap items-end gap-2" noValidate>
      <label className="flex flex-col text-sm text-gray-600 dark:text-gray-300">
        Email used for this order
        <input
          type="email"
          required
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="mt-1 w-64 rounded-md border border-gray-300 px-3 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-900"
        />
      </label>
      <button type="submit" disabled={busy || !email} className="rounded-full bg-emerald-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
        {busy ? "Checking…" : "Show details"}
      </button>
      {error && <p role="alert" className="w-full text-sm text-red-600">{error}</p>}
    </form>
  );
}
