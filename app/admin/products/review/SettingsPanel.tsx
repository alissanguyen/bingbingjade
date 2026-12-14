"use client";

import { useState } from "react";
import { btnPrimary, btnSecondary, Card, inputCls, labelCls } from "@/app/inventory-investments/_components/ui";
import type { ReviewSettings } from "@/lib/listings/types";

export function SettingsPanel({ settings, onSaved, onClose }: { settings: ReviewSettings; onSaved: (s: ReviewSettings) => void; onClose: () => void }) {
  const [s, setS] = useState(settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setTier = (i: number, patch: Partial<ReviewSettings["price_tiers"][number]>) =>
    setS({ ...s, price_tiers: s.price_tiers.map((t, k) => (k === i ? { ...t, ...patch } : t)) });

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/listing-health/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(s) });
      const data = await res.json();
      if (!res.ok) setError(data.error ?? "Couldn't save.");
      else onSaved(data);
    } catch {
      setError("Couldn't save. Check your connection.");
    } finally {
      setBusy(false);
    }
  }

  const field = (label: string, value: number, onChange: (n: number) => void) => (
    <label className="block">
      <span className={labelCls}>{label}</span>
      <input type="number" min={0} value={value} onChange={(e) => onChange(Number(e.target.value))} className={inputCls} />
    </label>
  );
  const small = inputCls.replace("w-full", "w-24");

  return (
    <Card title="Review settings" className="mb-6">
      <div className="grid gap-4 sm:grid-cols-3">
        {field("Review Sourced For You every (days)", s.default_interval_days, (n) => setS({ ...s, default_interval_days: n }))}
        {field("Refresh Ship Now every (days)", s.refresh_interval_days, (n) => setS({ ...s, refresh_interval_days: n }))}
        {field("Premium starts at ($)", s.premium_min_usd, (n) => setS({ ...s, premium_min_usd: n }))}
      </div>
      <label className="mt-4 flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
        <input type="checkbox" checked={s.price_tiers_enabled} onChange={(e) => setS({ ...s, price_tiers_enabled: e.target.checked })} className="accent-emerald-600" />
        Use different review intervals by price
      </label>
      {s.price_tiers_enabled && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-gray-500 dark:text-gray-400">Based on the regular price, even when a piece is on sale. Ship Now pieces are never reviewed.</p>
          {s.price_tiers.map((t, i) => (
            <div key={i} className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
              <span>From $</span>
              <input type="number" aria-label="Tier starts at, in dollars" min={0} value={t.min_usd} disabled={i === 0} onChange={(e) => setTier(i, { min_usd: Number(e.target.value) })} className={small} />
              <span>every</span>
              <input type="number" aria-label="Tier interval in days" min={1} value={t.days} onChange={(e) => setTier(i, { days: Number(e.target.value) })} className={small} />
              <span>days</span>
              {i > 0 && <button type="button" className="ml-1 text-xs text-gray-400 hover:text-red-500" onClick={() => setS({ ...s, price_tiers: s.price_tiers.filter((_, k) => k !== i) })}>Remove</button>}
            </div>
          ))}
          <button type="button" className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline"
            onClick={() => setS({ ...s, price_tiers: [...s.price_tiers, { min_usd: (s.price_tiers.at(-1)?.min_usd ?? 0) + 5000, days: s.default_interval_days }] })}>Add a tier</button>
        </div>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className={btnSecondary} onClick={onClose}>Cancel</button>
        <button type="button" className={btnPrimary} disabled={busy} onClick={save}>{busy ? "Saving…" : "Save settings"}</button>
      </div>
    </Card>
  );
}
