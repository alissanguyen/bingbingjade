"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Card, btnPrimary, inputCls, labelCls } from "./ui";
import type { InvestmentSettings } from "@/lib/inventory-investments/load";

export function SettingsCard({ initial }: { initial: InvestmentSettings }) {
  const router = useRouter();
  const [form, setForm] = useState({
    cny_per_usd: String(initial.cnyPerUsd),
    vnd_per_usd: String(initial.vndPerUsd),
    default_variable_selling_pct: String(initial.variableSellingPct),
    default_fixed_selling_usd: String(initial.fixedSellingUsd),
  });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    setSaving(true);
    setMsg(null);
    try {
      const res = await fetch("/api/admin/inventory-investments/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) { setMsg({ ok: false, text: data.error ?? "Save failed." }); return; }
      setMsg({ ok: true, text: "Saved. New purchases will use these defaults; existing purchases keep the rate they were recorded with." });
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <Card title="Defaults — Exchange Rates & Selling Costs">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div>
          <label className={labelCls}>CNY per 1 USD</label>
          <input type="number" min="0" step="0.0001" value={form.cny_per_usd} onChange={set("cny_per_usd")} className={inputCls} />
        </div>
        <div>
          <label className={labelCls}>VND per 1 USD</label>
          <input type="number" min="0" step="1" value={form.vnd_per_usd} onChange={set("vnd_per_usd")} className={inputCls} />
        </div>
        <div>
          <label className={labelCls}>Unrecovered selling cost %</label>
          <input type="number" min="0" max="99" step="0.1" value={form.default_variable_selling_pct} onChange={set("default_variable_selling_pct")} className={inputCls} />
        </div>
        <div>
          <label className={labelCls} title="Pre-filled on every new inventory item as its estimated shipping + packaging cost when sold. Each item can override it ($0 allowed). Also the calculator's fixed selling cost.">Default item selling expense ($)</label>
          <input type="number" min="0" step="0.01" value={form.default_fixed_selling_usd} onChange={set("default_fixed_selling_usd")} className={inputCls} />
        </div>
      </div>
      <p className="text-xs text-gray-400 dark:text-gray-500 mt-3">
        These are internal business rates, not live market rates. Each purchase stores the rate it was recorded with, so changing a default never rewrites historical costs.
        Customers pay a transaction fee, so card processing isn&apos;t assumed to be a cost. Set the % to the share of the sale price you actually absorb, if any. The default item selling expense is only pre-filled on new items. Existing items keep their own values.
      </p>
      <div className="flex items-center gap-3 mt-3">
        <button onClick={save} disabled={saving} className={btnPrimary}>{saving ? "Saving…" : "Save defaults"}</button>
        {msg && <p className={`text-xs ${msg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{msg.text}</p>}
      </div>
    </Card>
  );
}
