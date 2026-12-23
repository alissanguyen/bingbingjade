/**
 * Catalog taxonomy shared by Phase 2 (preferences, recommendations).
 *
 * These are the EXACT values stored in products.category / products.color /
 * products.tier, as written by the product form (app/add/ProductForm.tsx).
 * A unit test asserts the lists stay identical to the form's, and migration
 * 151 enforces the same lists with CHECK constraints on
 * customer_jade_preferences — so a declared preference always matches the
 * catalog with a plain `= ANY(...)` / overlaps query. Browser-safe.
 */

export const CATALOG_CATEGORIES = ["bracelet", "bangle", "ring", "pendant", "necklace", "set", "earring", "raw_material", "other"] as const;
export type CatalogCategory = (typeof CATALOG_CATEGORIES)[number];

export const CATALOG_COLORS = ["white", "green", "blue", "red", "pink", "lavender", "orange", "yellow", "black", "gray", "clear", "marbling"] as const;
export type CatalogColor = (typeof CATALOG_COLORS)[number];

/** products.tier — texture / translucency, ordered coarse → fine. */
export const CATALOG_TEXTURES = ["Bean", "Glutinous", "Fine Glutinous", "Very Fine Glutinous", "Icy Glutinous", "Icy", "High Icy", "Glassy", "Longshi"] as const;
export type CatalogTexture = (typeof CATALOG_TEXTURES)[number];

export const CATEGORY_LABELS: Record<CatalogCategory, string> = {
  bracelet: "Bracelets",
  bangle: "Bangles",
  ring: "Rings",
  pendant: "Pendants",
  necklace: "Necklaces",
  set: "Sets",
  earring: "Earrings",
  raw_material: "Raw jadeite",
  other: "Other pieces",
};

export const COLOR_LABELS: Record<CatalogColor, string> = {
  white: "White",
  green: "Green",
  blue: "Blue",
  red: "Red",
  pink: "Pink",
  lavender: "Lavender",
  orange: "Orange / Honey",
  yellow: "Yellow",
  black: "Black",
  gray: "Gray",
  clear: "Clear / Colorless",
  marbling: "Marbling (multicolor)",
};

/** Tailwind swatch classes — same as the storefront cards. */
export const COLOR_SWATCHES: Record<string, string> = {
  white: "bg-white border border-gray-300",
  green: "bg-green-500",
  blue: "bg-blue-500",
  red: "bg-red-500",
  pink: "bg-pink-400",
  lavender: "bg-purple-300",
  orange: "bg-orange-500",
  yellow: "bg-yellow-400",
  black: "bg-gray-900",
  gray: "bg-gray-400",
  clear: "bg-gradient-to-br from-white via-gray-100 to-white border border-gray-300",
  marbling: "marbling-swatch border border-emerald-200/80",
};

/** Position on the coarse → fine scale (for "similar texture" scoring). */
export function textureRank(t: string): number {
  return (CATALOG_TEXTURES as readonly string[]).indexOf(t);
}

/** Sellable on the storefront right now (same rule as checkout + shop filters). */
export function isPurchasableStatus(status: string | null | undefined): boolean {
  return status === "available" || status === "on_sale";
}
