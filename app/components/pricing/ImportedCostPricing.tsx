"use client";

/**
 * Imported cost + Suggest Price, shared by the Add and Edit product forms.
 *
 * - Currency (VND / CNY) is chosen per product. On the Add form the last
 *   choice is remembered in localStorage across additions and refreshes; the
 *   Edit form always starts from the product's own saved currency.
 * - Exchange rates default to the server settings; a per-product override is
 *   allowed, with Reset to Defaults and an optional "remember for this
 *   session" (sessionStorage, Add form only).
 * - Nothing here ever changes the Display Price on its own: the suggestion is
 *   shown, and only "Apply suggested price" copies it into the field. Sale
 *   price is never touched. Changing the currency clears the amount rather
 *   than reinterpreting it in the other currency.
 *
 * The math is the same module the server uses (lib/pricing/engine.ts), and
 * the server recomputes everything on save.
 */

import { useEffect, useMemo, useState } from "react";
import { resolveBasePrices, type SavedBasePrices } from "@/lib/pricing/base-price";
import {
  convertImportedCost,
  formatUsd,
  impliedVndPerCny,
  suggestRetailPrice,
  validateRate,
  type ImportedCurrency,
  type PricingSettings,
} from "@/lib/pricing/engine";

export interface CostFormState {
  currency: ImportedCurrency;
  amount: string;
  vndPerUsd: string;
  cnyPerUsd: string;
}

const CURRENCY_KEY = "bbj_pricing_currency";
const SESSION_RATES_KEY = "bbj_pricing_rates_session";

export function initialCostState(settings: PricingSettings, saved?: {
  currency?: string | null;
  amount?: number | null;
  vndPerUsd?: number | null;
  cnyPerUsd?: number | null;
} | null): CostFormState {
  return {
    currency: saved?.currency === "CNY" ? "CNY" : "VND",
    amount: saved?.amount != null && saved.amount > 0 ? String(saved.amount) : "",
    vndPerUsd: String(saved?.vndPerUsd ?? settings.rates.vndPerUsd),
    cnyPerUsd: String(saved?.cnyPerUsd ?? settings.rates.cnyPerUsd),
  };
}

export interface ExplicitBaseState {
  regular: string;
  sale: string;
}

/** Optional explicit base selling prices — sent only when the admin typed one. */
export function appendExplicitBaseFields(fd: FormData, base: ExplicitBaseState) {
  if (base.regular.trim()) fd.set("base_price_explicit", base.regular.replace(/,/g, "").trim());
  if (base.sale.trim()) fd.set("sale_base_price_explicit", base.sale.replace(/,/g, "").trim());
}

const SOURCE_LABEL: Record<string, string> = {
  legacy_preserved: "original price, preserved",
  formula: "cost × markup",
  explicit: "entered by you",
  derived: "estimated: price × (1 − buffer)",
};

/** Form fields the server action reads (lib/pricing/product-cost.ts). */
export function appendCostFields(fd: FormData, cost: CostFormState) {
  fd.set("imported_currency", cost.currency);
  fd.set("imported_amount", cost.amount.replace(/,/g, "").trim());
  fd.set("exchange_rate_vnd_per_usd", cost.vndPerUsd.trim());
  fd.set("exchange_rate_cny_per_usd", cost.cnyPerUsd.trim());
}

const fmtNum = (n: number, dp = 0) => n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });

export function ImportedCostPricing({
  settings,
  value,
  onChange,
  displayPrice,
  onApplyPrice,
  persistPreferences,
  inputClass,
  labelClass,
  notice,
  salePrice,
  savedBase,
  explicitBase,
  onExplicitBaseChange,
}: {
  settings: PricingSettings;
  value: CostFormState;
  onChange: (next: CostFormState) => void;
  displayPrice: string;
  /** Current Sale Price field. */
  salePrice?: string;
  /** Edit form: the product's saved prices and base selling prices. */
  savedBase?: SavedBasePrices | null;
  explicitBase?: ExplicitBaseState;
  onExplicitBaseChange?: (next: ExplicitBaseState) => void;
  onApplyPrice: (price: number) => void;
  /** Add form: remember currency (localStorage) and allow session-remembered rates. */
  persistPreferences: boolean;
  inputClass: string;
  labelClass: string;
  notice?: React.ReactNode;
}) {
  const [showRates, setShowRates] = useState(false);
  const [showBreakdown, setShowBreakdown] = useState(false);
  const [rememberRates, setRememberRates] = useState(false);
  const [currencyNote, setCurrencyNote] = useState<string | null>(null);

  // Add form: restore the remembered currency and any session rates once.
  useEffect(() => {
    if (!persistPreferences) return;
    try {
      const c = localStorage.getItem(CURRENCY_KEY);
      const session = sessionStorage.getItem(SESSION_RATES_KEY);
      const rates = session ? (JSON.parse(session) as { vndPerUsd?: string; cnyPerUsd?: string }) : null;
      if (rates) setRememberRates(true);
      onChange({
        ...value,
        currency: c === "CNY" || c === "VND" ? c : value.currency,
        vndPerUsd: rates?.vndPerUsd ?? value.vndPerUsd,
        cnyPerUsd: rates?.cnyPerUsd ?? value.cnyPerUsd,
      });
    } catch { /* storage unavailable */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep session-remembered rates in sync while the box is ticked.
  useEffect(() => {
    if (!persistPreferences) return;
    try {
      if (rememberRates) sessionStorage.setItem(SESSION_RATES_KEY, JSON.stringify({ vndPerUsd: value.vndPerUsd, cnyPerUsd: value.cnyPerUsd }));
      else sessionStorage.removeItem(SESSION_RATES_KEY);
    } catch { /* ignore */ }
  }, [persistPreferences, rememberRates, value.vndPerUsd, value.cnyPerUsd]);

  function setCurrency(c: ImportedCurrency) {
    if (c === value.currency) return;
    // Never reinterpret ₫12,600,000 as ¥12,600,000 (or the reverse).
    setCurrencyNote(value.amount ? `Amount cleared. Enter the cost in ${c}.` : null);
    onChange({ ...value, currency: c, amount: "" });
    if (persistPreferences) {
      try { localStorage.setItem(CURRENCY_KEY, c); } catch { /* ignore */ }
    }
  }

  const rates = { vndPerUsd: Number(value.vndPerUsd), cnyPerUsd: Number(value.cnyPerUsd) };
  const rateErrors = [validateRate(value.vndPerUsd, "USD/VND rate"), validateRate(value.cnyPerUsd, "USD/CNY rate")].filter(Boolean) as string[];
  const isDefaultRates = rates.vndPerUsd === settings.rates.vndPerUsd && rates.cnyPerUsd === settings.rates.cnyPerUsd;
  const amount = value.amount.replace(/,/g, "").trim();

  const result = useMemo(() => {
    if (!amount || rateErrors.length) return null;
    return suggestRetailPrice({ amount, currency: value.currency, rates, buffers: settings.buffers });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, value.currency, value.vndPerUsd, value.cnyPerUsd, settings.buffers]);
  const converted = amount && !rateErrors.length ? convertImportedCost(amount, value.currency, rates) : null;
  const s = result?.ok ? result.suggestion : null;
  const currentPrice = displayPrice.trim() ? Number(displayPrice) : null;
  const priceMatches = s && currentPrice != null && Math.abs(currentPrice - s.suggestedPrice) < 0.005;
  const symbol = value.currency === "VND" ? "₫" : "¥";
  const [showBase, setShowBase] = useState(false);
  const saleNum = salePrice?.trim() ? Number(salePrice) : null;
  const baseNum = (v: string | undefined) => (v && v.trim() ? Number(v.replace(/,/g, "")) : null);
  // Same rules the server applies on save (lib/pricing/base-price.ts).
  const basePreview = resolveBasePrices({
    price: currentPrice,
    salePrice: saleNum,
    previous: savedBase ?? null,
    explicitBase: baseNum(explicitBase?.regular),
    explicitSaleBase: baseNum(explicitBase?.sale),
    formula: priceMatches && s ? { baseSellingPrice: s.baseSellingPrice, roundingAdjustment: s.roundingAdjustment } : null,
    buffers: settings.buffers,
  });
  const implied = impliedVndPerCny(rates);

  return (
    <div className="col-span-full space-y-3 rounded-xl border border-gray-200 dark:border-gray-800 p-3 sm:p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className={labelClass}>Imported cost currency</label>
          <div className="mt-1 flex gap-2" role="radiogroup" aria-label="Imported cost currency">
            {(["VND", "CNY"] as const).map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={value.currency === c}
                onClick={() => setCurrency(c)}
                className={`px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${value.currency === c
                  ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300"
                  : "border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-400"}`}
              >
                {c === "VND" ? "VND (₫)" : "CNY (¥)"}
              </button>
            ))}
          </div>
        </div>
        <div className="min-w-[180px] flex-1">
          <label className={labelClass}>Imported cost ({value.currency}) <span className="text-xs text-gray-400 font-normal">(optional)</span></label>
          <div className="relative">
            <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-sm text-gray-400">{symbol}</span>
            <input
              type="text"
              inputMode="decimal"
              value={value.amount}
              onChange={(e) => { setCurrencyNote(null); onChange({ ...value, amount: e.target.value }); }}
              placeholder={value.currency === "VND" ? "12,600,000" : "3,225.00"}
              className={`${inputClass} pl-7`}
            />
          </div>
        </div>
      </div>
      {currencyNote && <p className="text-xs text-amber-600 dark:text-amber-400">{currencyNote}</p>}
      {result && !result.ok && <p className="text-xs text-red-500">{result.error}</p>}
      {notice}

      <div className="text-xs text-gray-500 dark:text-gray-400">
        <span>
          Rates: ₫{fmtNum(rates.vndPerUsd || 0)} / $1 · ¥{fmtNum(rates.cnyPerUsd || 0, 2)} / $1{" "}
          <span className={isDefaultRates ? "text-gray-400" : "text-amber-600 dark:text-amber-400 font-medium"}>{isDefaultRates ? "(defaults)" : "(custom for this product)"}</span>
        </span>{" "}
        <button type="button" onClick={() => setShowRates((v) => !v)} className="ml-1 underline underline-offset-2">{showRates ? "Hide" : "Edit rates"}</button>
      </div>
      {showRates && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-lg bg-gray-50 dark:bg-gray-800/40 p-3">
          <div>
            <label className={labelClass}>VND per 1 USD</label>
            <input type="text" inputMode="decimal" value={value.vndPerUsd} onChange={(e) => onChange({ ...value, vndPerUsd: e.target.value })} className={inputClass} />
          </div>
          <div>
            <label className={labelClass}>CNY per 1 USD</label>
            <input type="text" inputMode="decimal" value={value.cnyPerUsd} onChange={(e) => onChange({ ...value, cnyPerUsd: e.target.value })} className={inputClass} />
          </div>
          {rateErrors.length > 0 && <p className="col-span-full text-xs text-red-500">{rateErrors.join(" ")}</p>}
          {implied && <p className="col-span-full text-[11px] text-gray-400">Implied: ¥1 ≈ ₫{fmtNum(implied, 2)} (derived from the two USD rates)</p>}
          <div className="col-span-full flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={() => onChange({ ...value, vndPerUsd: String(settings.rates.vndPerUsd), cnyPerUsd: String(settings.rates.cnyPerUsd) })}
              className="text-xs font-medium text-emerald-700 dark:text-emerald-400 underline underline-offset-2"
            >
              Reset to defaults
            </button>
            {persistPreferences && (
              <label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
                <input type="checkbox" checked={rememberRates} onChange={(e) => setRememberRates(e.target.checked)} />
                Remember these rates for this session
              </label>
            )}
          </div>
        </div>
      )}

      {converted && (
        <p className="text-sm text-gray-700 dark:text-gray-300">
          ≈ <span className="font-semibold">{formatUsd(converted.costUsdCents / 100)}</span> USD cost
          {value.currency === "CNY" && <span className="text-gray-400"> · ≈ ₫{fmtNum(converted.equivalentVnd)} equivalent</span>}
        </p>
      )}

      {s && (
        <div className="rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50/60 dark:bg-emerald-950/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs text-emerald-700 dark:text-emerald-400">Suggested price</p>
              <p className="text-xl font-semibold text-gray-900 dark:text-gray-100">{formatUsd(s.suggestedPrice)}</p>
            </div>
            <button
              type="button"
              onClick={() => onApplyPrice(s.suggestedPrice)}
              disabled={!!priceMatches}
              className="rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 px-3 py-2 text-xs font-medium text-white"
            >
              {priceMatches ? "Applied" : "Apply suggested price"}
            </button>
          </div>
          {currentPrice != null && !priceMatches && (
            <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">Current Display Price {formatUsd(currentPrice)} stays as entered unless you apply the suggestion.</p>
          )}
          <button type="button" onClick={() => setShowBreakdown((v) => !v)} aria-expanded={showBreakdown} className="mt-2 text-xs text-gray-600 dark:text-gray-300 underline underline-offset-2">
            {showBreakdown ? "Hide pricing breakdown" : "Show pricing breakdown"}
          </button>
          {showBreakdown && (
            <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-300">
              <dt>Imported cost</dt><dd className="text-right">{symbol}{fmtNum(s.importedAmount, value.currency === "CNY" ? 2 : 0)}</dd>
              <dt>Exchange rate</dt><dd className="text-right">{fmtNum(s.appliedRate, value.currency === "CNY" ? 2 : 0)} {value.currency} / USD</dd>
              <dt>USD cost</dt><dd className="text-right">{formatUsd(s.costUsdCents / 100)}</dd>
              <dt>Markup tier</dt><dd className="text-right">{s.multiplier.toFixed(2)}×</dd>
              <dt>Base selling price</dt><dd className="text-right">{formatUsd(s.baseSellingPrice)}</dd>
              <dt>Transaction buffer</dt><dd className="text-right">{s.buffers.transactionPct}%</dd>
              <dt>Insurance buffer</dt><dd className="text-right">{s.buffers.insurancePct}%</dd>
              <dt>Tax-related processing buffer</dt><dd className="text-right">{s.buffers.taxProcessingPct}%</dd>
              <dt>Contingency buffer</dt><dd className="text-right">{s.buffers.contingencyPct}%</dd>
              <dt>Total buffer</dt><dd className="text-right">{s.totalBufferPct}%</dd>
              <dt>Retail price before rounding</dt><dd className="text-right">{formatUsd(s.unroundedRetailPrice)}</dd>
              <dt>Rounding adjustment</dt><dd className="text-right">{formatUsd(s.roundingAdjustment)}</dd>
              <dt className="font-semibold">Suggested Display Price</dt><dd className="text-right font-semibold">{formatUsd(s.suggestedPrice)}</dd>
              <dt>Embedded pricing buffer (incl. rounding)</dt><dd className="text-right">{formatUsd(s.embeddedBuffer)}</dd>
              <dd className="col-span-2 text-[11px] text-gray-400 dark:text-gray-500">Internal pricing assumptions only — not charged to the customer as separate fees.</dd>
            </dl>
          )}
        </div>
      )}

      {onExplicitBaseChange && explicitBase && (currentPrice != null || saleNum != null) && (
        <div className="rounded-lg border border-gray-200 dark:border-gray-800 p-3 text-xs text-gray-600 dark:text-gray-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p>
              Base selling price:{" "}
              {basePreview.regular.base != null
                ? <span className="font-medium text-gray-900 dark:text-gray-100">{formatUsd(basePreview.regular.base)}</span>
                : <span className="text-gray-400">none (legacy price, no buffer built in)</span>}
              {basePreview.regular.source && <span className="text-gray-400"> · {SOURCE_LABEL[basePreview.regular.source]}</span>}
              {saleNum != null && (
                <>
                  {" "}· Sale base:{" "}
                  {basePreview.sale.base != null
                    ? <span className="font-medium text-gray-900 dark:text-gray-100">{formatUsd(basePreview.sale.base)}</span>
                    : <span className="text-gray-400">none</span>}
                  {basePreview.sale.source && <span className="text-gray-400"> · {SOURCE_LABEL[basePreview.sale.source]}</span>}
                </>
              )}
            </p>
            <button type="button" onClick={() => setShowBase((v) => !v)} className="underline underline-offset-2">{showBase ? "Hide" : "Set base price"}</button>
          </div>
          {showBase && (
            <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={labelClass}>Regular base selling price ($)</label>
                <input type="text" inputMode="decimal" value={explicitBase.regular} onChange={(e) => onExplicitBaseChange({ ...explicitBase, regular: e.target.value })} placeholder="leave blank to keep / estimate" className={inputClass} />
              </div>
              <div>
                <label className={labelClass}>Sale base selling price ($)</label>
                <input type="text" inputMode="decimal" value={explicitBase.sale} onChange={(e) => onExplicitBaseChange({ ...explicitBase, sale: e.target.value })} placeholder="leave blank to keep / estimate" className={inputClass} disabled={saleNum == null} />
              </div>
              {basePreview.errors.length > 0 && <p className="col-span-full text-red-500">{basePreview.errors.join(" ")}</p>}
              <p className="col-span-full text-[11px] text-gray-400">The intended merchandise proceeds before internal buffers. Used for inventory performance only; the customer always pays the Display / Sale Price.</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
