/**
 * The customer-facing price of a product, exactly as the storefront shows it.
 * Pure + browser-safe. Never modifies a price; only reads.
 *
 *   hidden (show_price false, or ≥ $25,000 "inquire")  → null
 *   otherwise min(sale_price_usd ?? price_display_usd,
 *                 active campaign event price when strictly lower)
 *
 * Products with variants (product_options) show the lowest available
 * variant's sale_price ?? price ("From $X"), matching the shop grid.
 */
import { requiresInquiry } from "@/lib/price";

export type PriceFields = {
  show_price: boolean | null;
  price_display_usd: number | string | null;
  sale_price_usd: number | string | null;
};

export type OptionPriceFields = {
  price_usd: number | string | null;
  sale_price_usd: number | string | null;
  status: string | null;
};

function num(v: number | string | null | undefined): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function effectivePublicPrice(
  p: PriceFields,
  options: OptionPriceFields[] = [],
  eventPrice: number | null = null,
): number | null {
  if (p.show_price === false) return null;
  let base: number | null = num(p.sale_price_usd) ?? num(p.price_display_usd);

  const available = options.filter((o) => o.status !== "sold" && o.status !== "archived");
  if (available.length > 0) {
    const variantPrices = available
      .map((o) => num(o.sale_price_usd) ?? num(o.price_usd) ?? base)
      .filter((v): v is number => v != null);
    if (variantPrices.length > 0) base = Math.min(...variantPrices);
  }
  if (base == null) return null;
  const ev = num(eventPrice);
  const price = ev != null && ev < base ? ev : base;
  if (requiresInquiry(price)) return null;
  return Math.round(price * 100) / 100;
}

/** The "compare-at" price a card may strike through (only for a genuine sale). */
export function compareAtPrice(p: PriceFields, effective: number | null): number | null {
  if (p.show_price === false || effective == null) return null;
  const display = num(p.price_display_usd);
  return display != null && display > effective ? display : null;
}

export type PriceChange =
  | { kind: "drop"; from: number; to: number }
  | { kind: "none" };

/**
 * Genuine price drop since the customer saved the piece. Increases, equal
 * prices, hidden prices and unknown saved prices are all "none" — never a
 * fabricated comparison.
 */
export function priceChangeSinceSaved(savedPrice: number | string | null, currentPrice: number | null): PriceChange {
  const saved = num(savedPrice);
  if (saved == null || currentPrice == null) return { kind: "none" };
  if (currentPrice < saved - 0.005) return { kind: "drop", from: saved, to: currentPrice };
  return { kind: "none" };
}

export function formatUsd(n: number): string {
  return n % 1 === 0 ? `$${n.toLocaleString("en-US")}` : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
