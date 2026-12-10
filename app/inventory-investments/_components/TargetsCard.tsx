"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { BusinessTargets } from "@/lib/inventory-investments/ai/snapshot";
import { Card, btnPrimary, inputCls, labelCls } from "./ui";

const FIELDS: [keyof BusinessTargets, string, string][] = [
  ["breakeven_days", "Target days to break even", "days"],
  ["gross_margin_pct", "Target gross margin", "%"],
  ["contribution_margin_pct", "Target contribution margin", "%"],
  ["listing_prep_days", "Target receipt → listing", "days"],
  ["sell_through_pct", "Target sell-through", "%"],
  ["max_unsold_age_days", "Max unsold inventory age", "days"],
  ["inventory_budget_usd", "Inventory budget", "$"],
];

/** Optional goals the analyst can compare against. Blank = no target (nothing is invented). */
export function TargetsCard({ initial }: { initial: BusinessTargets }) {
  const router = useRouter();
  const [form, setForm] = useState<Record<string, string>>(() => Object.fromEntries(FIELDS.map(([k]) => [k, initial[k] === null ? "" : String(initial[k])])));
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    setSaving(true);
    setMsg(null);
    try {
      const res = await fetch("/api/admin/inventory-investments/ai/targets", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Save failed." }); return; }
      setMsg({ ok: true, text: "Targets saved. The next analysis will compare against them." });
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="Business Targets (optional)">
      <div className="grid grid-cols-2 gap-3">
        {FIELDS.map(([k, label, unit]) => (
          <div key={k}>
            <label className={labelCls}>{label} ({unit})</label>
            <input type="number" min="0" step="any" value={form[k]} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} placeholder="not set" className={inputCls} />
          </div>
        ))}
      </div>
      <p className="text-xs text-gray-400 dark:text-gray-500 mt-3">Without targets, the analyst describes performance rather than grading it, and never uses made-up industry benchmarks.</p>
      <div className="flex items-center gap-3 mt-3">
        <button onClick={save} disabled={saving} className={btnPrimary}>{saving ? "Saving…" : "Save targets"}</button>
        {msg && <p className={`text-xs ${msg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{msg.text}</p>}
      </div>
    </Card>
  );
}
