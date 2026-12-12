"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Card, btnPrimary, inputCls, labelCls } from "./ui";
import type { InvestmentSettings } from "@/lib/inventory-investments/load";
import type { PricingBuffers } from "@/lib/pricing/engine";

export function SettingsCard({ initial, buffers }: { initial: InvestmentSettings; buffers: PricingBuffers }) {
  const router = useRouter();
  const [form, setForm] = useState({
    cny_per_usd: String(initial.cnyPerUsd),
    vnd_per_usd: String(initial.vndPerUsd),
    default_variable_selling_pct: String(initial.variableSellingPct),
    default_fixed_selling_usd: String(initial.fixedSellingUsd),
    pricing_transaction_buffer_pct: String(buffers.transactionPct),
    pricing_insurance_buffer_pct: String(buffers.insurancePct),
    pricing_tax_processing_buffer_pct: String(buffers.taxProcessingPct),
    pricing_contingency_buffer_pct: String(buffers.contingencyPct),
  });
  const bufferTotal = ["pricing_transaction_buffer_pct", "pricing_insurance_buffer_pct", "pricing_tax_processing_buffer_pct", "pricing_contingency_buffer_pct"]
    .reduce((s, k) => s + (Number(form[k as keyof typeof form]) || 0), 0);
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
      <div className="mt-5 border-t border-gray-100 dark:border-gray-800 pt-4">
        <p className="text-xs font-semibold text-gray-600 dark:text-gray-300 mb-2">Suggested-price buffers (built into new prices, not charged separately)</p>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-4">
          <div>
            <label className={labelCls}>Transaction buffer %</label>
            <input type="number" min="0" max="49" step="0.01" value={form.pricing_transaction_buffer_pct} onChange={set("pricing_transaction_buffer_pct")} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Insurance buffer %</label>
            <input type="number" min="0" max="49" step="0.01" value={form.pricing_insurance_buffer_pct} onChange={set("pricing_insurance_buffer_pct")} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Tax-related processing %</label>
            <input type="number" min="0" max="49" step="0.01" value={form.pricing_tax_processing_buffer_pct} onChange={set("pricing_tax_processing_buffer_pct")} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Contingency buffer %</label>
            <input type="number" min="0" max="49" step="0.01" value={form.pricing_contingency_buffer_pct} onChange={set("pricing_contingency_buffer_pct")} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Total buffer</label>
            <p className={`py-2 text-sm font-medium ${bufferTotal >= 100 ? "text-red-500" : bufferTotal >= 25 ? "text-amber-600" : "text-gray-800 dark:text-gray-200"}`}>{Number(bufferTotal.toFixed(4))}%</p>
          </div>
        </div>
      </div>
      <p className="text-xs text-gray-400 dark:text-gray-500 mt-3">
        These are internal business rates, not live market rates. Each purchase stores the rate it was recorded with, so changing a default never rewrites historical costs.
        The pricing buffers only affect Suggest Price for new or re-priced products; existing prices never change automatically (a catalog re-price needs a separate, explicit migration). They are estimates. Actual Stripe fees and insurance expenses are still recorded separately in accounting.
        Set the unrecovered selling cost % to the share of the sale price you actually absorb, if any. The default item selling expense is only pre-filled on new items. Existing items keep their own values.
      </p>
      <div className="flex items-center gap-3 mt-3">
        <button onClick={save} disabled={saving} className={btnPrimary}>{saving ? "Saving…" : "Save defaults"}</button>
        {msg && <p className={`text-xs ${msg.ok ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>{msg.text}</p>}
      </div>
    </Card>
  );
}
