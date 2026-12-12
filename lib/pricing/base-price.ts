/**
 * Base selling price bookkeeping — which base selling price stands behind a
 * product's (or option's) saved retail price. Pure, shared by the add/edit
 * forms (preview) and their server actions (authoritative).
 *
 *   regular price   base_price_usd       / base_price_source
 *   sale price      sale_base_price_usd  / sale_base_price_source
 *
 * Rules, per price, in order:
 *   1. The admin typed a base explicitly         → 'explicit' (0 < base ≤ price)
 *   2. The price is unchanged since the last save → nothing changes (a
 *      legacy, migrated or formula base is never touched by unrelated edits)
 *   3. The price was cleared                      → base cleared
 *   4. The price equals the Suggest Price result  → 'formula' (cost × markup)
 *   5. Any other price                            → 'derived' = price × (1 − buffer)
 *
 * A base is never reconstructed from a rounded legacy price after the fact:
 * the legacy migration stores the original price as 'legacy_preserved'.
 */

import { bufferBreakdown, deriveBasePrice, type BasePriceSource, type PricingBuffers } from "./engine";

export interface SavedBasePrices {
  price: number | null;
  salePrice: number | null;
  base: number | null;
  baseSource: BasePriceSource | null;
  saleBase: number | null;
  saleBaseSource: BasePriceSource | null;
}

export interface BasePriceColumns {
  base_price_usd: number | null;
  base_price_source: BasePriceSource | null;
  sale_base_price_usd: number | null;
  sale_base_price_source: BasePriceSource | null;
  pricing_buffer_breakdown: PricingBuffers | null;
  pricing_rounding_adjustment_usd: number | null;
}

export interface ResolvedBase {
  base: number | null;
  source: BasePriceSource | null;
  /** False when rule 2 applied (the stored value stays). */
  changed: boolean;
}

export interface BasePriceInput {
  price: number | null;
  salePrice: number | null;
  previous?: SavedBasePrices | null;
  explicitBase?: number | null;
  explicitSaleBase?: number | null;
  /** Set when `price` equals a fresh server-side Suggest Price result. */
  formula?: { baseSellingPrice: number; roundingAdjustment: number } | null;
  buffers: PricingBuffers;
}

const samePrice = (a: number | null | undefined, b: number | null | undefined) =>
  a == null || b == null ? a == null && b == null : Math.abs(a - b) < 0.005;

function validExplicit(base: number | null | undefined, price: number | null, label: string): string | null {
  if (base == null) return null;
  if (!Number.isFinite(base) || base <= 0) return `${label} base selling price must be greater than zero.`;
  if (price == null) return `${label} base selling price needs a ${label.toLowerCase()} price.`;
  if (base > price + 0.005) return `${label} base selling price cannot be above the ${label.toLowerCase()} price.`;
  if (Math.round(base * 100) / 100 !== base) return `${label} base selling price can have at most 2 decimals.`;
  return null;
}

function resolveOne(
  price: number | null,
  previousPrice: number | null | undefined,
  previous: { base: number | null; source: BasePriceSource | null } | null,
  explicit: number | null | undefined,
  formula: { baseSellingPrice: number } | null | undefined,
  buffers: PricingBuffers
): ResolvedBase {
  if (explicit != null) return { base: explicit, source: "explicit", changed: true };
  if (previous && samePrice(price, previousPrice)) return { base: previous.base, source: previous.source, changed: false };
  if (price == null || !(price > 0)) return { base: null, source: null, changed: true };
  if (formula) return { base: formula.baseSellingPrice, source: "formula", changed: true };
  return { base: deriveBasePrice(price, buffers), source: "derived", changed: true };
}

export function resolveBasePrices(input: BasePriceInput): {
  regular: ResolvedBase;
  sale: ResolvedBase;
  columns: Partial<BasePriceColumns>;
  errors: string[];
} {
  const errors = [
    validExplicit(input.explicitBase, input.price, "Regular"),
    validExplicit(input.explicitSaleBase, input.salePrice, "Sale"),
  ].filter((e): e is string => !!e);

  const prev = input.previous ?? null;
  const regular = resolveOne(
    input.price, prev?.price, prev ? { base: prev.base, source: prev.baseSource } : null,
    input.explicitBase, input.formula, input.buffers
  );
  const sale = resolveOne(
    input.salePrice, prev?.salePrice, prev ? { base: prev.saleBase, source: prev.saleBaseSource } : null,
    input.explicitSaleBase, null, input.buffers
  );

  const columns: Partial<BasePriceColumns> = {};
  if (regular.changed) {
    columns.base_price_usd = regular.base;
    columns.base_price_source = regular.source;
    columns.pricing_rounding_adjustment_usd = regular.source === "formula" && input.formula ? input.formula.roundingAdjustment : null;
  }
  if (sale.changed) {
    columns.sale_base_price_usd = sale.base;
    columns.sale_base_price_source = sale.source;
  }
  if ((regular.changed && (regular.source === "formula" || regular.source === "derived")) || (sale.changed && sale.source === "derived")) {
    columns.pricing_buffer_breakdown = bufferBreakdown(input.buffers);
  }
  return { regular, sale, columns, errors };
}

/** Parse an optional explicit base from a form field ("" / missing → null; invalid → NaN so validation reports it). */
export function parseExplicitBase(raw: FormDataEntryValue | null): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const n = Number(raw.replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : Number.NaN;
}

export function savedBasePricesFrom(row: Record<string, unknown> | null | undefined): SavedBasePrices | null {
  if (!row) return null;
  const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
  return {
    price: num(row.price_display_usd ?? row.price_usd),
    salePrice: num(row.sale_price_usd),
    base: num(row.base_price_usd),
    baseSource: (row.base_price_source as BasePriceSource | null) ?? null,
    saleBase: num(row.sale_base_price_usd),
    saleBaseSource: (row.sale_base_price_source as BasePriceSource | null) ?? null,
  };
}

// ── Options ────────────────────────────────────────────────────────────────

export interface SavedOptionBase {
  label: string | null;
  size: number | null;
  price_usd: number | null;
  base_price_usd: number | null;
  base_price_source: BasePriceSource | null;
  sale_base_price_usd?: number | null;
  pricing_migrated_at?: string | null;
  pricing_migration_run_id?: string | null;
}

/**
 * Edit saves delete and re-insert product_options. Carry each option's base
 * metadata over when the same option (label + size) comes back with the same
 * own price; otherwise derive it from the new own price. Options without an
 * own price inherit the product's price and its base, so they store none.
 */
export function optionBaseColumns(
  next: { label: string | null; size: number | null; price_usd: number | null },
  previous: SavedOptionBase[],
  buffers: PricingBuffers
): Pick<SavedOptionBase, "base_price_usd" | "base_price_source" | "pricing_migrated_at" | "pricing_migration_run_id"> {
  if (next.price_usd == null) return { base_price_usd: null, base_price_source: null };
  const sameSize = (a: number | null, b: number | null) => (a == null || b == null ? a == null && b == null : Number(a) === Number(b));
  const match = previous.find((p) => (p.label ?? null) === (next.label ?? null) && sameSize(p.size, next.size));
  if (match && samePrice(match.price_usd == null ? null : Number(match.price_usd), next.price_usd)) {
    return {
      base_price_usd: match.base_price_usd == null ? null : Number(match.base_price_usd),
      base_price_source: match.base_price_source,
      pricing_migrated_at: match.pricing_migrated_at ?? null,
      pricing_migration_run_id: match.pricing_migration_run_id ?? null,
    };
  }
  return { base_price_usd: deriveBasePrice(next.price_usd, buffers), base_price_source: "derived" };
}
