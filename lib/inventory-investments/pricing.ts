/**
 * Retail pricing calculator — shared by the item/batch-item detail UI
 * (client-side preview) and server-side reporting so both use one formula.
 *
 * Selling expenses here are the business's UNRECOVERED selling cost per
 * sale. BingBing Jade passes a transaction fee to customers, so the Stripe
 * fee is not assumed to be absorbed: the variable % defaults to 0 and is
 * admin-configurable (accounting_settings.default_variable_selling_pct).
 *
 * Nothing here writes a price. A suggested price is a recommendation until
 * the admin explicitly saves it as the planned retail price.
 */

import type { Cents } from "./money";

export interface PricingInput {
  landedCostCents: Cents;
  /** Price being evaluated (planned or current listing). */
  retailPriceCents: Cents | null;
  /** Desired contribution margin, percent (e.g. 60 for 60%). */
  targetMarginPct: number | null;
  /** Unrecovered selling cost as % of retail price. */
  variableSellingPct: number;
  /** Fixed unrecovered selling cost per sale (packaging, absorbed shipping…). */
  fixedSellingCents: Cents;
}

export interface PricingResult {
  sellingExpenseCents: Cents | null;
  contributionProfitCents: Cents | null;
  contributionMarginPct: number | null;
  roiPct: number | null;
  multiplier: number | null;
  breakEvenPriceCents: Cents | null;
  suggestedPriceCents: Cents | null;
  errors: string[];
}

function pct(n: number, d: number): number | null {
  return d === 0 ? null : (n / d) * 100;
}

export function validatePricingInput(i: PricingInput): string[] {
  const errors: string[] = [];
  if (!Number.isFinite(i.variableSellingPct) || i.variableSellingPct < 0 || i.variableSellingPct >= 100) {
    errors.push("Variable selling expense must be between 0% and 99.99%.");
  }
  if (i.fixedSellingCents < 0) errors.push("Fixed selling expense cannot be negative.");
  if (i.landedCostCents < 0) errors.push("Landed cost cannot be negative.");
  if (i.retailPriceCents !== null && i.retailPriceCents < 0) errors.push("Retail price cannot be negative.");
  if (i.targetMarginPct !== null) {
    if (!Number.isFinite(i.targetMarginPct) || i.targetMarginPct < 0) {
      errors.push("Target margin must be zero or positive.");
    } else if (i.targetMarginPct + i.variableSellingPct >= 100) {
      errors.push("Target margin plus variable selling expense must be below 100% — no price can achieve that.");
    }
  }
  return errors;
}

/**
 *   selling expense   = retail × variable% + fixed
 *   contribution      = retail − landed − selling expense
 *   margin            = contribution / retail
 *   ROI               = contribution / landed
 *   multiplier        = retail / landed
 *   break-even price  = (landed + fixed) / (1 − variable%)
 *   suggested price   = (landed + fixed) / (1 − target% − variable%)
 */
export function calculatePricing(i: PricingInput): PricingResult {
  const errors = validatePricingInput(i);
  const v = Number.isFinite(i.variableSellingPct) ? i.variableSellingPct / 100 : 0;
  const base = i.landedCostCents + Math.max(0, i.fixedSellingCents);

  const breakEvenPriceCents = v < 1 ? Math.ceil(base / (1 - v)) : null;

  let suggestedPriceCents: Cents | null = null;
  if (i.targetMarginPct !== null && Number.isFinite(i.targetMarginPct) && i.targetMarginPct >= 0) {
    const denom = 1 - i.targetMarginPct / 100 - v;
    if (denom > 0) suggestedPriceCents = Math.ceil(base / denom);
  }

  if (i.retailPriceCents === null) {
    return {
      sellingExpenseCents: null, contributionProfitCents: null, contributionMarginPct: null,
      roiPct: null, multiplier: null, breakEvenPriceCents, suggestedPriceCents, errors,
    };
  }

  const r = i.retailPriceCents;
  const sellingExpenseCents = Math.round(r * v) + Math.max(0, i.fixedSellingCents);
  const contributionProfitCents = r - i.landedCostCents - sellingExpenseCents;
  return {
    sellingExpenseCents,
    contributionProfitCents,
    contributionMarginPct: pct(contributionProfitCents, r),
    roiPct: pct(contributionProfitCents, i.landedCostCents),
    multiplier: i.landedCostCents > 0 ? r / i.landedCostCents : null,
    breakEvenPriceCents,
    suggestedPriceCents,
    errors,
  };
}
