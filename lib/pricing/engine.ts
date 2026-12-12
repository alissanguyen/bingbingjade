/**
 * Pricing & currency engine — the single source of truth for:
 *   - default business exchange rates (VND/USD, CNY/USD)
 *   - imported-cost conversion (VND or CNY → USD, CNY → VND equivalent)
 *   - markup tier selection
 *   - internal pricing buffers (transaction, insurance, tax processing, contingency)
 *   - upward psychological retail rounding (…25 / …49 / …75 / …99)
 *   - the full Suggest Price calculation
 *   - the one-time legacy migration price (base ÷ (1 − buffer), up to the next $5)
 *   - the base selling price behind a saved retail price (preserved or derived)
 *
 * Pure and dependency-free (no I/O, no server-only imports) so the /add and
 * /edit previews run the exact same code as the server actions that save a
 * product. The server stays authoritative: it re-runs these functions with
 * its own settings and never trusts a client-computed number.
 *
 * Arithmetic is exact. Every input is parsed into a scaled BigInt and the
 * whole chain (convert → tier → markup → reverse buffer → round up) is kept
 * as one exact fraction, so a cost of exactly $1,000.00 can never be read as
 * $999.9999999 and fall into the wrong tier, and the rounded price can never
 * land below the full-precision buffered price. Floats appear only in the
 * display-only `*Display` numbers.
 *
 * IMPORTANT — what this module is NOT used for:
 *   - Checkout. A saved Display Price is the final retail price; checkout
 *     charges it as-is and never re-applies these buffers.
 *   - Re-pricing existing listings. Nothing calls this automatically; an
 *     admin has to click Suggest Price and then save.
 */

// ── Versioning ──────────────────────────────────────────────────────────────

/**
 * Stored in products.pricing_model_version when a saved price came from the
 * current formula (markup tiers + the 4-part buffer, 10% by default).
 */
export const PRICING_MODEL_VERSION = "v3_2026_12";
/** The earlier formula (3-part 9% buffer). Recognized, never produced any more. */
export const PRICING_MODEL_VERSION_V2 = "v2_2026_12";
/**
 * A legacy listing whose old Display Price was kept as its base selling price
 * and re-priced once by the legacy price migration (÷ (1 − buffer), up to $5).
 */
export const LEGACY_MIGRATED_MODEL_VERSION = "legacy_buffered_v3";
export type PricingModelVersion =
  | typeof PRICING_MODEL_VERSION
  | typeof PRICING_MODEL_VERSION_V2
  | typeof LEGACY_MIGRATED_MODEL_VERSION
  | "manual"
  | "legacy";

/**
 * Where a saved base selling price came from:
 *   legacy_preserved — the listing's pre-buffer Display Price, kept by the migration
 *   formula          — acquisition cost × markup (Suggest Price was applied)
 *   explicit         — typed by the admin
 *   derived          — estimated as retail × (1 − buffer) for a manual price
 */
export type BasePriceSource = "legacy_preserved" | "formula" | "explicit" | "derived";
export const BASE_PRICE_SOURCES: readonly BasePriceSource[] = ["legacy_preserved", "formula", "explicit", "derived"] as const;

// ── Defaults ────────────────────────────────────────────────────────────────

export type ImportedCurrency = "VND" | "CNY";
export const IMPORTED_CURRENCIES: readonly ImportedCurrency[] = ["VND", "CNY"] as const;

export function isImportedCurrency(v: unknown): v is ImportedCurrency {
  return v === "VND" || v === "CNY";
}

export interface ExchangeRates {
  /** Vietnamese dong per 1 USD. */
  vndPerUsd: number;
  /** Chinese yuan (RMB) per 1 USD. */
  cnyPerUsd: number;
}

/** Business-configured defaults — manual rates, not live market rates. */
export const DEFAULT_EXCHANGE_RATES: Readonly<ExchangeRates> = Object.freeze({
  vndPerUsd: 25_200,
  cnyPerUsd: 6.45,
});

export interface PricingBuffers {
  /** Card/BNPL processing, percent of retail (5 = 5%). */
  transactionPct: number;
  /** Shipping protection budget, percent of retail. */
  insurancePct: number;
  /** Extra processing cost of collecting sales tax (e.g. Stripe Tax), percent of retail. */
  taxProcessingPct: number;
  /** General contingency, percent of retail. */
  contingencyPct: number;
}

export const BUFFER_KEYS = ["transactionPct", "insurancePct", "taxProcessingPct", "contingencyPct"] as const;
export const BUFFER_LABELS: Record<(typeof BUFFER_KEYS)[number], string> = {
  transactionPct: "Transaction buffer",
  insurancePct: "Insurance buffer",
  taxProcessingPct: "Tax-related processing buffer",
  contingencyPct: "Contingency buffer",
};

/**
 * Internal pricing assumptions — NOT customer-facing fees and NOT recorded
 * expenses. Real processing / insurance costs are recorded separately from
 * Stripe balance transactions and order fulfillment costs.
 */
export const DEFAULT_PRICING_BUFFERS: Readonly<PricingBuffers> = Object.freeze({
  transactionPct: 5.0,
  insurancePct: 3.5,
  taxProcessingPct: 0.5,
  contingencyPct: 1.0,
});

export interface PricingSettings {
  rates: ExchangeRates;
  buffers: PricingBuffers;
}

export const DEFAULT_PRICING_SETTINGS: Readonly<PricingSettings> = Object.freeze({
  rates: DEFAULT_EXCHANGE_RATES,
  buffers: DEFAULT_PRICING_BUFFERS,
});

// ── Markup tiers ────────────────────────────────────────────────────────────

export interface MarkupTier {
  /** Inclusive lower bound, USD. */
  minUsd: number;
  /** Exclusive upper bound, USD (null = no upper bound). */
  maxUsd: number | null;
  /** Multiplier with at most 2 decimals. */
  multiplier: number;
}

/**
 * Lower bounds inclusive, upper bounds exclusive, evaluated on the UNROUNDED
 * USD acquisition cost. The schedule decreases with cost, so suggestions are
 * intentionally discontinuous at the boundaries (e.g. $999.99 → 3.00× but
 * $1,000 → 2.70×). The multiplier is shown in the UI so the admin can adjust
 * an unusual suggestion by hand.
 */
export const MARKUP_TIERS: readonly MarkupTier[] = Object.freeze([
  { minUsd: 0, maxUsd: 1_000, multiplier: 3.0 },
  { minUsd: 1_000, maxUsd: 2_000, multiplier: 2.7 },
  { minUsd: 2_000, maxUsd: 3_000, multiplier: 2.5 },
  { minUsd: 3_000, maxUsd: 4_000, multiplier: 2.3 },
  { minUsd: 4_000, maxUsd: 5_000, multiplier: 2.0 },
  { minUsd: 5_000, maxUsd: 6_000, multiplier: 1.9 },
  { minUsd: 6_000, maxUsd: 8_000, multiplier: 1.85 },
  { minUsd: 8_000, maxUsd: 15_000, multiplier: 1.7 },
  { minUsd: 15_000, maxUsd: 20_000, multiplier: 1.6 },
  { minUsd: 20_000, maxUsd: null, multiplier: 1.5 },
]) as readonly MarkupTier[];

/** Psychological price endings, ascending. */
export const RETAIL_PRICE_ENDINGS = [25, 49, 75, 99] as const;

// ── Exact decimal helpers ───────────────────────────────────────────────────

const TEN = BigInt(10);
const ZERO = BigInt(0);
const ONE = BigInt(1);
const HUNDRED = BigInt(100);

/** Scale used for parsed imported amounts (VND is integral; CNY allows up to 4 dp). */
const AMOUNT_SCALE = 4;
/** Scale used for exchange rates (matches numeric(14,6) in accounting_settings). */
const RATE_SCALE = 6;
/** Scale used for percentages (5.25% → 525 at scale 2). */
const PCT_SCALE = 4;

const MAX_RATE = 100_000_000;
const MAX_AMOUNT = 1e15;

function pow10(n: number): bigint {
  // Not `TEN ** BigInt(n)`: the browser build lowers `**` to Math.pow, which
  // throws on BigInt ("Cannot convert a BigInt value to a number").
  return BigInt("1" + "0".repeat(n));
}

/**
 * Parse a finite, non-negative decimal (number or string) into an integer
 * scaled by 10^scale. Rejects (returns null) rather than rounds when the
 * input has more decimal places than `scale`, so a value is never silently
 * altered. Accepts "1,200.50".
 */
export function parseDecimal(value: unknown, scale: number, onExcess: "reject" | "ceil" | "floor" = "reject"): bigint | null {
  let s: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // Shortest round-trip representation, e.g. 6.45 → "6.45", 1e-7 → "1e-7".
    s = String(value);
    if (/e/i.test(s)) {
      s = value.toFixed(Math.min(20, scale));
    }
  } else if (typeof value === "string") {
    s = value.trim().replace(/,/g, "");
  } else {
    return null;
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [intPart, rawFrac = ""] = s.split(".");
  const frac = rawFrac.replace(/0+$/, "");
  if (frac.length > scale) {
    if (onExcess === "reject") return null;
    if (onExcess === "floor") return BigInt(intPart + frac.slice(0, scale));
    // Round UP at `scale` — used where understating would be wrong (retail rounding).
    return BigInt(intPart + frac.slice(0, scale)) + ONE;
  }
  return BigInt(intPart + frac.padEnd(scale, "0"));
}

/** An exact non-negative fraction num/den (den > 0). */
interface Fraction {
  num: bigint;
  den: bigint;
}

function fracToNumber(f: Fraction, decimals = 6): number {
  // Round half up at `decimals` for display only.
  const scale = pow10(decimals);
  const scaled = (f.num * scale * BigInt(2) + f.den) / (f.den * BigInt(2));
  return Number(scaled) / Number(scale);
}

function fracGte(f: Fraction, wholeDollars: bigint): boolean {
  return f.num >= wholeDollars * f.den;
}

function fracRoundCents(f: Fraction): bigint {
  const n = f.num * HUNDRED;
  return (n * BigInt(2) + f.den) / (f.den * BigInt(2));
}

// ── Validation ──────────────────────────────────────────────────────────────

/** Returns an error message, or null when the rate is usable. */
export function validateRate(rate: unknown, label = "Exchange rate"): string | null {
  const n = typeof rate === "string" ? Number(rate.replace(/,/g, "")) : rate;
  if (rate === "" || rate === null || rate === undefined) return `${label} is required.`;
  if (typeof n !== "number" || !Number.isFinite(n)) return `${label} must be a number.`;
  if (n <= 0) return `${label} must be greater than zero.`;
  if (n > MAX_RATE) return `${label} is unrealistically large.`;
  const scaled = parseDecimal(rate, RATE_SCALE);
  if (scaled === null) return `${label} can have at most ${RATE_SCALE} decimal places.`;
  if (scaled <= ZERO) return `${label} must be greater than zero.`;
  return null;
}

/** Returns an error message, or null when the imported amount is usable. */
export function validateImportedAmount(amount: unknown, currency: ImportedCurrency): string | null {
  if (amount === "" || amount === null || amount === undefined) return "Imported cost is required.";
  const n = typeof amount === "string" ? Number(amount.replace(/,/g, "")) : amount;
  if (typeof n !== "number" || !Number.isFinite(n)) return "Imported cost must be a number.";
  if (n < 0) return "Imported cost cannot be negative.";
  if (n === 0) return "Imported cost must be greater than zero.";
  if (n > MAX_AMOUNT) return "Imported cost is too large.";
  const maxDp = currency === "VND" ? 0 : 2;
  if (parseDecimal(amount, maxDp) === null) {
    return currency === "VND"
      ? "VND amounts must be whole dong."
      : "CNY amounts can have at most 2 decimal places.";
  }
  return null;
}

/** Returns error messages (empty when the buffers are usable). */
export function validateBuffers(b: PricingBuffers): string[] {
  const errors: string[] = [];
  const entries: [string, number][] = BUFFER_KEYS.map((k) => [BUFFER_LABELS[k], b[k]]);
  for (const [label, v] of entries) {
    if (typeof v !== "number" || !Number.isFinite(v)) errors.push(`${label} must be a number.`);
    else if (v < 0) errors.push(`${label} cannot be negative.`);
    else if (v >= 100) errors.push(`${label} must be below 100%.`);
    else if (parseDecimal(v, PCT_SCALE) === null) errors.push(`${label} has too many decimal places.`);
  }
  if (errors.length === 0 && totalBufferPct(b) >= 100) {
    errors.push("Total pricing buffer must be below 100%.");
  }
  return errors;
}

/** Sum of the buffers in units of 10^-PCT_SCALE percent (exact). */
function bufferUnits(b: PricingBuffers): bigint {
  return BUFFER_KEYS.reduce((t, k) => t + (parseDecimal(b[k], PCT_SCALE) ?? ZERO), ZERO);
}

export function totalBufferPct(b: PricingBuffers): number {
  return Number(bufferUnits(b)) / Number(pow10(PCT_SCALE));
}

/** The share of retail kept as base proceeds, 1 − total%, as an exact fraction (null when ≥ 100%). */
function keepFraction(b: PricingBuffers): Fraction | null {
  const den = HUNDRED * pow10(PCT_SCALE);
  const num = den - bufferUnits(b);
  return num > ZERO ? { num, den } : null;
}

/** Plain copy of the buffers (what gets stored in products.pricing_buffer_breakdown). */
export function bufferBreakdown(b: PricingBuffers): PricingBuffers {
  return { transactionPct: b.transactionPct, insurancePct: b.insurancePct, taxProcessingPct: b.taxProcessingPct, contingencyPct: b.contingencyPct };
}

// ── Conversion ──────────────────────────────────────────────────────────────

function rateFor(currency: ImportedCurrency, rates: ExchangeRates): number {
  return currency === "VND" ? rates.vndPerUsd : rates.cnyPerUsd;
}

function costUsdFraction(amount: unknown, currency: ImportedCurrency, rates: ExchangeRates): Fraction | null {
  const a = parseDecimal(amount, AMOUNT_SCALE);
  const r = parseDecimal(rateFor(currency, rates), RATE_SCALE);
  if (a === null || r === null || r <= ZERO) return null;
  // (a / 10^AMOUNT_SCALE) / (r / 10^RATE_SCALE)
  return { num: a * pow10(RATE_SCALE), den: r * pow10(AMOUNT_SCALE) };
}

export interface ConvertedCost {
  currency: ImportedCurrency;
  /** Applied rate for the selected currency (units per USD). */
  appliedRate: number;
  /** Full-precision USD cost (display only — 6 dp). */
  costUsd: number;
  /** USD cost rounded half-up to cents — what gets stored/snapshotted. */
  costUsdCents: number;
  /**
   * Equivalent VND (whole dong, half-up) — kept for products.imported_price_vnd
   * backward compatibility. For VND input this is the amount itself. For CNY
   * it is amount / cnyPerUsd × vndPerUsd (implied ≈3,906.98 ₫/¥ at defaults);
   * there is deliberately no separate CNY→VND rate.
   */
  equivalentVnd: number;
}

/** Convert an imported cost to USD. Returns null when any input is invalid. */
export function convertImportedCost(
  amount: unknown,
  currency: ImportedCurrency,
  rates: ExchangeRates
): ConvertedCost | null {
  if (!isImportedCurrency(currency)) return null;
  if (validateImportedAmount(amount, currency) !== null) return null;
  if (validateRate(rates.vndPerUsd) !== null || validateRate(rates.cnyPerUsd) !== null) return null;
  const f = costUsdFraction(amount, currency, rates);
  if (!f) return null;

  let equivalentVnd: number;
  if (currency === "VND") {
    equivalentVnd = Number(parseDecimal(amount, 0));
  } else {
    const v = parseDecimal(rates.vndPerUsd, RATE_SCALE)!;
    // costUsd × vndPerUsd, half-up to whole dong
    const num = f.num * v;
    const den = f.den * pow10(RATE_SCALE);
    equivalentVnd = Number((num * BigInt(2) + den) / (den * BigInt(2)));
  }

  return {
    currency,
    appliedRate: rateFor(currency, rates),
    costUsd: fracToNumber(f),
    costUsdCents: Number(fracRoundCents(f)),
    equivalentVnd,
  };
}

/** The implied CNY→VND rate (vndPerUsd / cnyPerUsd), display only. */
export function impliedVndPerCny(rates: ExchangeRates): number | null {
  if (validateRate(rates.vndPerUsd) || validateRate(rates.cnyPerUsd)) return null;
  return Math.round((rates.vndPerUsd / rates.cnyPerUsd) * 100) / 100;
}

// ── Markup ──────────────────────────────────────────────────────────────────

function tierForFraction(f: Fraction): MarkupTier {
  for (let i = MARKUP_TIERS.length - 1; i >= 0; i--) {
    if (fracGte(f, BigInt(MARKUP_TIERS[i].minUsd))) return MARKUP_TIERS[i];
  }
  return MARKUP_TIERS[0];
}

/**
 * Markup multiplier for an unrounded USD cost. Accepts a number or decimal
 * string; exact at every boundary (999.99 → 3.00×, 1000 → 2.70×).
 */
export function getMarkupMultiplier(costUsd: number | string): number {
  // Truncate excess precision: never pushes a cost up across a tier boundary.
  const c = parseDecimal(costUsd, 12, "floor");
  if (c === null) throw new Error("Invalid USD cost");
  return tierForFraction({ num: c, den: pow10(12) }).multiplier;
}

// ── Retail rounding ─────────────────────────────────────────────────────────

/**
 * Round UP to the smallest whole-dollar price ending in 25, 49, 75 or 99 that
 * is ≥ the input (exact endings are preserved; never rounds down).
 *   42 → 49, 67 → 75, 138 → 149, 149 → 149, 149.01 → 175, 150 → 175,
 *   99.01 → 125, 100 → 125.
 */
function roundRetailFraction(f: Fraction): bigint {
  const hundreds = (f.num / (f.den * HUNDRED)) * HUNDRED;
  for (const ending of RETAIL_PRICE_ENDINGS) {
    const candidate = hundreds + BigInt(ending);
    if (candidate * f.den >= f.num) return candidate;
  }
  return hundreds + BigInt(125);
}

export function roundRetailPriceUp(price: number | string): number {
  const p = parseDecimal(price, 12, "ceil");
  if (p === null || p <= ZERO) throw new Error("Retail price must be a positive, finite number.");
  return Number(roundRetailFraction({ num: p, den: pow10(12) }));
}

// ── Suggested retail price ──────────────────────────────────────────────────

export interface PriceSuggestion {
  currency: ImportedCurrency;
  importedAmount: number;
  appliedRate: number;
  rates: ExchangeRates;
  costUsd: number;          // display (6 dp)
  costUsdCents: number;     // stored
  equivalentVnd: number;
  multiplier: number;
  baseSellingPrice: number; // stored as products.base_price_usd (cents, half-up)
  buffers: PricingBuffers;
  totalBufferPct: number;
  unroundedRetailPrice: number; // display only (half-up to the cent); rounding uses full precision
  /** suggestedPrice − exact unrounded retail, to the cent (≥ 0). */
  roundingAdjustment: number;
  /** suggestedPrice − baseSellingPrice: the buffer embedded in the price, rounding included. */
  embeddedBuffer: number;
  suggestedPrice: number;   // whole dollars, final
  modelVersion: typeof PRICING_MODEL_VERSION;
}

export type SuggestResult = { ok: true; suggestion: PriceSuggestion } | { ok: false; error: string };

/**
 *   1. costUSD            = importedAmount / ratePerUsd(currency)
 *   2. multiplier         = getMarkupMultiplier(costUSD)          (unrounded cost)
 *   3. baseSellingPrice   = costUSD × multiplier
 *   4. unroundedRetail    = baseSellingPrice / (1 − totalBuffer)  (reverse calc: ÷0.90, not ×1.10)
 *   5. suggestedPrice     = roundRetailPriceUp(unroundedRetail)   (once, full precision)
 */
export function suggestRetailPrice(input: {
  amount: unknown;
  currency: ImportedCurrency;
  rates: ExchangeRates;
  buffers?: PricingBuffers;
}): SuggestResult {
  const buffers = input.buffers ?? DEFAULT_PRICING_BUFFERS;
  if (!isImportedCurrency(input.currency)) return { ok: false, error: "Select VND or CNY." };
  const amountErr = validateImportedAmount(input.amount, input.currency);
  if (amountErr) return { ok: false, error: amountErr };
  const vErr = validateRate(input.rates.vndPerUsd, "USD/VND rate");
  if (vErr) return { ok: false, error: vErr };
  const cErr = validateRate(input.rates.cnyPerUsd, "USD/CNY rate");
  if (cErr) return { ok: false, error: cErr };
  const bErr = validateBuffers(buffers);
  if (bErr.length) return { ok: false, error: bErr.join(" ") };

  const converted = convertImportedCost(input.amount, input.currency, input.rates);
  const cost = costUsdFraction(input.amount, input.currency, input.rates);
  if (!converted || !cost) return { ok: false, error: "Could not convert the imported cost." };

  const tier = tierForFraction(cost);
  const m = parseDecimal(tier.multiplier, 2)!; // e.g. 300
  const base: Fraction = { num: cost.num * m, den: cost.den * HUNDRED };

  const keep = keepFraction(buffers);
  if (!keep) return { ok: false, error: "Total pricing buffer must be below 100%." };
  const unrounded: Fraction = { num: base.num * keep.den, den: base.den * keep.num };

  if (unrounded.num <= ZERO) return { ok: false, error: "Calculated price must be greater than zero." };
  const suggested = Number(roundRetailFraction(unrounded));
  if (!Number.isFinite(suggested) || suggested <= 0) {
    return { ok: false, error: "Calculated price must be a positive, finite number." };
  }

  return {
    ok: true,
    suggestion: {
      currency: input.currency,
      importedAmount: Number(String(input.amount).replace(/,/g, "")),
      appliedRate: converted.appliedRate,
      rates: { ...input.rates },
      costUsd: converted.costUsd,
      costUsdCents: converted.costUsdCents,
      equivalentVnd: converted.equivalentVnd,
      multiplier: tier.multiplier,
      baseSellingPrice: Number(fracRoundCents(base)) / 100,
      buffers: { ...buffers },
      totalBufferPct: totalBufferPct(buffers),
      unroundedRetailPrice: Number(fracRoundCents(unrounded)) / 100,
      roundingAdjustment: Number(fracRoundCents({ num: BigInt(suggested) * unrounded.den - unrounded.num, den: unrounded.den })) / 100,
      embeddedBuffer: (suggested * 100 - Number(fracRoundCents(base))) / 100,
      suggestedPrice: suggested,
      modelVersion: PRICING_MODEL_VERSION,
    },
  };
}

/**
 * Decide which pricing version a saved Display Price represents. Server-side
 * callers pass the price the admin is saving and a fresh suggestion computed
 * with the server's own settings; the price only counts as formula-priced
 * when it exactly equals that suggestion.
 */
export function classifySavedPrice(
  displayPrice: number | null,
  suggestion: PriceSuggestion | null
): PricingModelVersion | null {
  if (displayPrice == null || !Number.isFinite(displayPrice)) return null;
  if (suggestion && Math.abs(displayPrice - suggestion.suggestedPrice) < 0.005) return PRICING_MODEL_VERSION;
  return "manual";
}

// ── Base selling price & legacy migration ──────────────────────────────────

/** Prices are numeric(10,2); 4 dp tolerated on input. */
const PRICE_SCALE = 4;

function priceFraction(price: unknown): Fraction | null {
  const p = parseDecimal(price, PRICE_SCALE);
  if (p === null || p <= ZERO) return null;
  return { num: p, den: pow10(PRICE_SCALE) };
}

/**
 * Estimated base selling price behind a manually entered retail price:
 * retail × (1 − totalBuffer), half-up to the cent. Callers mark it 'derived'.
 * Null when the price or the buffers are unusable.
 */
export function deriveBasePrice(retailPrice: unknown, buffers: PricingBuffers = DEFAULT_PRICING_BUFFERS): number | null {
  const r = priceFraction(retailPrice);
  const keep = keepFraction(buffers);
  if (!r || !keep || validateBuffers(buffers).length) return null;
  return Number(fracRoundCents({ num: r.num * keep.num, den: r.den * keep.den })) / 100;
}

export interface LegacyMigrationPrice {
  /** The preserved base selling price (= the original Display Price). */
  basePrice: number;
  /** base ÷ (1 − buffer), to the cent (display only). */
  unroundedPrice: number;
  /** Rounded UP to the next multiple of $5 (exact multiples stay). */
  newPrice: number;
  /** newPrice − exact unrounded price, to the cent. */
  roundingAdjustment: number;
  /** newPrice − basePrice. */
  embeddedBuffer: number;
}

/**
 * ONE-TIME legacy migration price: newPrice = ceil((base ÷ (1 − buffer)) / 5) × 5.
 * Exact arithmetic, so $99 ÷ 0.90 = $110.00 stays $110 (never $115) and a
 * price is never rounded down. Not the regular …25/49/75/99 rounding.
 */
export function legacyMigrationPrice(originalPrice: unknown, buffers: PricingBuffers = DEFAULT_PRICING_BUFFERS): LegacyMigrationPrice | null {
  const base = priceFraction(originalPrice);
  const keep = keepFraction(buffers);
  if (!base || !keep || validateBuffers(buffers).length) return null;
  const u: Fraction = { num: base.num * keep.den, den: base.den * keep.num };
  const FIVE = BigInt(5);
  const step = u.den * FIVE;
  const fives = (u.num + step - ONE) / step; // ceil
  const newPrice = Number(fives * FIVE);
  const baseCents = Number(fracRoundCents(base));
  return {
    basePrice: baseCents / 100,
    unroundedPrice: Number(fracRoundCents(u)) / 100,
    newPrice,
    roundingAdjustment: Number(fracRoundCents({ num: fives * FIVE * u.den - u.num, den: u.den })) / 100,
    embeddedBuffer: (newPrice * 100 - baseCents) / 100,
  };
}

/** Round a dollar amount UP to the next multiple of $5 (exact; for tests and previews). */
export function roundUpToFive(price: unknown): number {
  const f = priceFraction(price);
  if (!f) throw new Error("Price must be a positive, finite number.");
  const step = f.den * BigInt(5);
  return Number(((f.num + step - ONE) / step) * BigInt(5));
}

// ── Formatting helpers (UI) ─────────────────────────────────────────────────

export function formatUsd(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatImported(amount: number, currency: ImportedCurrency): string {
  return currency === "VND"
    ? `₫${Math.round(amount).toLocaleString("en-US")}`
    : `¥${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} CNY`;
}
