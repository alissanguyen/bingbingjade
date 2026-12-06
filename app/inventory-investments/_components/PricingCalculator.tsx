"use client";

import { useState } from "react";
import { calculatePricing } from "@/lib/inventory-investments/pricing";
import { btnSecondary, fmtCents, fmtNumber, fmtPct, inputCls, labelCls } from "./ui";

/**
 * Retail pricing calculator. Uses the same formula module as server-side
 * reporting. It never changes a live price — "Use as planned retail" only
 * saves the planned price on the inventory record when clicked.
 */
export function PricingCalculator({ landedCents, initialRetailCents, initialTargetMargin, defaults, onSavePlanned, saving }: {
  landedCents: number;
  initialRetailCents: number | null;
  initialTargetMargin: number | null;
  defaults: { variableSellingPct: number; fixedSellingUsd: number };
  onSavePlanned?: (retailUsd: number, targetMarginPct: number | null) => void;
  saving?: boolean;
}) {
  const [retail, setRetail] = useState(initialRetailCents !== null ? String(initialRetailCents / 100) : "");
  const [target, setTarget] = useState(initialTargetMargin !== null ? String(initialTargetMargin) : "60");
  const [variable, setVariable] = useState(String(defaults.variableSellingPct));
  const [fixed, setFixed] = useState(String(defaults.fixedSellingUsd));

  const retailCents = retail.trim() === "" ? null : Math.round(Number(retail) * 100);
  const r = calculatePricing({
    landedCostCents: landedCents,
    retailPriceCents: retailCents !== null && Number.isFinite(retailCents) ? retailCents : null,
    targetMarginPct: target.trim() === "" ? null : Number(target),
    variableSellingPct: Number(variable) || 0,
    fixedSellingCents: Math.round((Number(fixed) || 0) * 100),
  });

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div><label className={labelCls}>Retail price ($)</label><input type="number" min="0" step="1" value={retail} onChange={(e) => setRetail(e.target.value)} className={inputCls} placeholder="e.g. 599" /></div>
        <div><label className={labelCls}>Target margin %</label><input type="number" min="0" max="99" step="1" value={target} onChange={(e) => setTarget(e.target.value)} className={inputCls} /></div>
        <div><label className={labelCls} title="Share of the sale price you absorb (e.g. processing not covered by the customer fee)">Unrecovered selling %</label><input type="number" min="0" max="99" step="0.1" value={variable} onChange={(e) => setVariable(e.target.value)} className={inputCls} /></div>
        <div><label className={labelCls} title="Per-sale costs you absorb: packaging, free shipping…">Fixed selling cost ($)</label><input type="number" min="0" step="0.01" value={fixed} onChange={(e) => setFixed(e.target.value)} className={inputCls} /></div>
      </div>
      {r.errors.length > 0 && <p className="text-xs text-red-500">{r.errors.join(" ")}</p>}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-3 text-sm">
        <Out label="Landed cost" value={fmtCents(landedCents)} />
        <Out label="Selling expenses" value={fmtCents(r.sellingExpenseCents)} />
        <Out label="Contribution profit" value={fmtCents(r.contributionProfitCents)} tone={r.contributionProfitCents === null ? undefined : r.contributionProfitCents >= 0 ? "good" : "bad"} />
        <Out label="Contribution margin" value={fmtPct(r.contributionMarginPct)} />
        <Out label="ROI on cost" value={fmtPct(r.roiPct, 0)} />
        <Out label="Retail ÷ cost" value={r.multiplier !== null ? `${fmtNumber(r.multiplier, 2)}×` : "—"} />
        <Out label="Break-even price" value={fmtCents(r.breakEvenPriceCents)} />
        <Out label={`Suggested @ ${target || 0}%`} value={fmtCents(r.suggestedPriceCents)} tone="good" />
      </div>
      <div className="flex flex-wrap gap-2">
        {r.suggestedPriceCents !== null && (
          <button className={btnSecondary} onClick={() => setRetail(String(Math.ceil((r.suggestedPriceCents as number) / 100)))}>Use suggested price in calculator</button>
        )}
        {onSavePlanned && retailCents !== null && Number.isFinite(retailCents) && retailCents >= 0 && (
          <button className={btnSecondary} disabled={saving} onClick={() => onSavePlanned(retailCents / 100, target.trim() === "" ? null : Number(target))}>
            Save {fmtCents(retailCents)} as planned retail
          </button>
        )}
      </div>
      <p className="text-xs text-gray-400 dark:text-gray-500">Suggestions are recommendations only. Saving sets the planned price on this inventory record and doesn&apos;t change the live product price.</p>
    </div>
  );
}

function Out({ label, value, tone }: { label: string; value: string; tone?: "good" | "bad" }) {
  return (
    <div>
      <p className="text-[11px] text-gray-400 uppercase tracking-wide">{label}</p>
      <p className={`font-semibold tabular-nums ${tone === "good" ? "text-emerald-600 dark:text-emerald-400" : tone === "bad" ? "text-red-500" : "text-gray-900 dark:text-gray-100"}`}>{value}</p>
    </div>
  );
}
