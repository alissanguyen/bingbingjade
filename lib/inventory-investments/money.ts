/**
 * Inventory Investments — currency conversion, cost basis and allocation.
 *
 * Money is integer cents everywhere in this module (same convention as
 * lib/revenue.ts and lib/sales-report). Conversion runs on scaled BigInt
 * integers so a 2,500,000 VND purchase or a 6.45 CNY rate never picks up
 * floating-point drift: the only rounding step is the final half-up round
 * to a whole cent.
 *
 * Exchange rates are "foreign currency units per 1 USD" (CNY 6.45,
 * VND 25,000), the way the business quotes them.
 */

export type Cents = number;

import { DEFAULT_EXCHANGE_RATES } from "@/lib/pricing/engine";

export const CURRENCIES = ["CNY", "VND", "USD"] as const;
export type PurchaseCurrency = (typeof CURRENCIES)[number];

/**
 * Business defaults used when accounting_settings has no value yet — the
 * single source is lib/pricing/engine.ts (25,200 VND and 6.45 CNY per USD).
 */
export const DEFAULT_RATES: Record<PurchaseCurrency, number> = {
  CNY: DEFAULT_EXCHANGE_RATES.cnyPerUsd,
  VND: DEFAULT_EXCHANGE_RATES.vndPerUsd,
  USD: 1,
};

export const RATE_SCALE = 6; // numeric(14,6)
const MAX_RATE = 100_000_000;

export function isCurrency(v: unknown): v is PurchaseCurrency {
  return typeof v === "string" && (CURRENCIES as readonly string[]).includes(v);
}

/**
 * Parse a decimal (number or string) into an integer scaled by 10^scale,
 * rounding half away from zero at that scale. Returns null for anything
 * that isn't a finite decimal.
 */
export function toScaled(value: number | string | null | undefined, scale: number): bigint | null {
  if (value === null || value === undefined) return null;
  let s = typeof value === "number" ? (Number.isFinite(value) ? value.toFixed(Math.min(scale + 2, 20)) : "") : value.trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) {
    // Accept "1,200.50"-style input from spreadsheets.
    s = s.replace(/,/g, "");
    if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  }
  const negative = s.startsWith("-");
  if (negative) s = s.slice(1);
  const [intPart, frac = ""] = s.split(".");
  const kept = (frac + "0".repeat(scale + 1)).slice(0, scale + 1); // one guard digit
  let n = BigInt(intPart + kept);
  // half-up on the guard digit
  n = n % BigInt(10) >= BigInt(5) ? n / BigInt(10) + BigInt(1) : n / BigInt(10);
  return negative ? -n : n;
}

/** Dollars (number | numeric string) → integer cents, half-up. */
export function toCents(value: number | string | null | undefined): Cents | null {
  const n = toScaled(value, 2);
  return n === null ? null : Number(n);
}

export function centsToDollars(c: Cents): number {
  return Math.round(c) / 100;
}

/** Returns an error message, or null when the rate is usable. */
export function validateExchangeRate(rate: unknown, currency?: PurchaseCurrency): string | null {
  const n = typeof rate === "string" ? Number(rate) : rate;
  if (typeof n !== "number" || !Number.isFinite(n)) return "Exchange rate must be a number.";
  if (n <= 0) return "Exchange rate must be greater than zero.";
  if (n > MAX_RATE) return "Exchange rate is unrealistically large.";
  if (currency === "USD" && n !== 1) return "USD purchases must use an exchange rate of 1.";
  const scaled = toScaled(n, RATE_SCALE);
  if (scaled === null || scaled <= BigInt(0)) return "Exchange rate has too many decimal places.";
  return null;
}

/** Returns an error message, or null when the amount is a usable purchase price. */
export function validateAmount(amount: unknown, label = "Amount"): string | null {
  const n = typeof amount === "string" ? Number(amount.replace(/,/g, "")) : amount;
  if (typeof n !== "number" || !Number.isFinite(n)) return `${label} must be a number.`;
  if (n < 0) return `${label} cannot be negative.`;
  if (n > 1e13) return `${label} is too large.`;
  return null;
}

/**
 * Convert an original-currency amount to USD cents using a per-USD rate.
 *   CNY 1,000 @ 6.45   → 15504 ($155.04)
 *   VND 2,500,000 @ 25,000 → 10000 ($100.00)
 *   USD 100 @ 1         → 10000
 */
export function convertToUsdCents(
  amountOriginal: number | string,
  currency: PurchaseCurrency,
  ratePerUsd: number | string
): Cents {
  const a = toScaled(amountOriginal, 2);
  if (a === null) throw new Error("Invalid amount");
  if (currency === "USD") return Number(a);
  const r = toScaled(ratePerUsd, RATE_SCALE);
  if (r === null || r <= BigInt(0)) throw new Error("Invalid exchange rate");
  const num = a * BigInt(10 ** RATE_SCALE); // cents-of-foreign × 10^6
  const q = num / r;
  const rem = num % r;
  return Number(rem * BigInt(2) >= r ? q + BigInt(1) : q);
}

/** Non-throwing variant for UI previews — null while inputs are invalid. */
export function tryConvertToUsdCents(
  amountOriginal: number | string | null | undefined,
  currency: string | null | undefined,
  ratePerUsd: number | string | null | undefined
): Cents | null {
  if (amountOriginal === null || amountOriginal === undefined || amountOriginal === "") return null;
  if (!isCurrency(currency)) return null;
  if (validateAmount(amountOriginal) !== null) return null;
  const rate = currency === "USD" ? 1 : ratePerUsd;
  if (validateExchangeRate(rate, currency) !== null) return null;
  return convertToUsdCents(amountOriginal, currency, rate as number | string);
}

// ── Cost basis ──────────────────────────────────────────────────────────────

export type CostBasis = "actual_usd" | "converted_estimate" | "assigned" | "none";

export interface GoodsCostInput {
  purchase_price_original: number | string | null;
  purchase_currency: string | null;
  exchange_rate: number | string | null;
  actual_usd_cost: number | string | null;
  /** Legacy supplier-batch allocation — used only when no purchase detail exists. */
  assigned_inventory_cost_usd: number | string | null;
}

export interface GoodsCost {
  cents: Cents;
  basis: CostBasis;
  /** Rate-converted estimate, kept even when an actual USD override wins. */
  convertedCents: Cents | null;
}

/**
 * The USD goods cost of one unit and where it came from. Precedence:
 *   1. actual_usd_cost  — what was really paid in USD (authoritative)
 *   2. original × historical rate — estimate using the rate stored on the row
 *   3. assigned_inventory_cost_usd — existing supplier-batch allocation
 */
export function goodsCost(row: GoodsCostInput): GoodsCost {
  const converted = tryConvertToUsdCents(row.purchase_price_original, row.purchase_currency, row.exchange_rate);
  const actual = row.actual_usd_cost === null || row.actual_usd_cost === undefined || row.actual_usd_cost === ""
    ? null
    : toCents(row.actual_usd_cost);
  if (actual !== null) return { cents: actual, basis: "actual_usd", convertedCents: converted };
  if (converted !== null) return { cents: converted, basis: "converted_estimate", convertedCents: converted };
  const assigned = toCents(row.assigned_inventory_cost_usd);
  if (assigned !== null && row.purchase_price_original === null) {
    return { cents: assigned, basis: "assigned", convertedCents: null };
  }
  return { cents: 0, basis: "none", convertedCents: null };
}

// ── Allocation ──────────────────────────────────────────────────────────────

/**
 * Split `total` cents across `weights` so the parts sum to exactly `total`
 * (largest-remainder method). Zero / empty weights fall back to an equal
 * split. Ties on the remainder go to the earlier index, so the result is
 * deterministic.
 */
export function allocateCents(total: Cents, weights: number[]): Cents[] {
  const n = weights.length;
  if (n === 0) return [];
  const t = Math.round(total);
  const w = weights.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  const sumW = w.reduce((s, x) => s + x, 0);
  const effective = sumW > 0 ? w : w.map(() => 1);
  const effSum = sumW > 0 ? sumW : n;

  const raw = effective.map((x) => (t * x) / effSum);
  const parts = raw.map((x) => (t >= 0 ? Math.floor(x) : Math.ceil(x)));
  let remainder = t - parts.reduce((s, x) => s + x, 0);
  const order = raw
    .map((x, i) => ({ i, frac: Math.abs(x - parts[i]) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  const step = remainder >= 0 ? 1 : -1;
  for (let k = 0; remainder !== 0; k = (k + 1) % n) {
    parts[order[k].i] += step;
    remainder -= step;
  }
  return parts;
}

export type SharedAllocationMethod = "equal" | "proportional" | "manual";

export interface SharedAllocationResult {
  /** Per-item allocated shared cost, same order as the input. */
  perItem: Cents[];
  totalShared: Cents;
  allocated: Cents;
  unallocated: Cents;
  method: SharedAllocationMethod;
  /** Manual allocations that exceed the shared total (over-allocated). */
  overAllocated: boolean;
}

/**
 * Spread a batch's shared acquisition costs over its items.
 *   equal        — same share per item
 *   proportional — by each item's own goods cost
 *   manual       — whatever was entered per item; the rest is reported as
 *                  unallocated (never silently dropped or double counted)
 */
export function allocateSharedExpenses(
  totalShared: Cents,
  items: Array<{ goodsCents: Cents; manualCents: Cents | null }>,
  method: SharedAllocationMethod
): SharedAllocationResult {
  if (items.length === 0) {
    return { perItem: [], totalShared, allocated: 0, unallocated: totalShared, method, overAllocated: false };
  }
  let perItem: Cents[];
  if (method === "manual") {
    perItem = items.map((i) => Math.max(0, i.manualCents ?? 0));
  } else if (method === "equal") {
    perItem = allocateCents(totalShared, items.map(() => 1));
  } else {
    perItem = allocateCents(totalShared, items.map((i) => i.goodsCents));
  }
  const allocated = perItem.reduce((s, x) => s + x, 0);
  return {
    perItem,
    totalShared,
    allocated,
    unallocated: totalShared - allocated,
    method,
    overAllocated: allocated > totalShared,
  };
}
