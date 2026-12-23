/**
 * Lightweight, public-safe product cards for Phase 2 surfaces (Saved Pieces,
 * Recently Viewed, recommendations). SERVER-ONLY.
 *
 * Only an explicit column list is read and only display fields leave this
 * module — never costs, vendors, reservation handles, notes or pending data.
 * Every list is resolved with ONE products query + ONE options query + ONE
 * event-price lookup, however many cards (no N+1).
 */
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getActiveEventPrices } from "@/lib/active-event-prices";
import { productSlug } from "@/lib/slug";
import { compareAtPrice, effectivePublicPrice, type OptionPriceFields } from "./effective-price";
import { isPurchasableStatus } from "./taxonomy";

/** Columns a public card may be built from. Keep in sync with PublicProductRow. */
export const PUBLIC_PRODUCT_COLUMNS =
  "id, name, slug, public_id, category, origin, color, tier, size, size_mm, is_oval, price_display_usd, sale_price_usd, show_price, is_clearance, status, quick_ship, is_published, reserved_until, images, effective_date";

export type PublicProductRow = {
  id: string;
  name: string;
  slug: string | null;
  public_id: string | null;
  category: string;
  origin: string | null;
  color: string[] | null;
  tier: string[] | null;
  size: string | number | null;
  size_mm: number | string | null;
  is_oval: boolean | null;
  price_display_usd: number | string | null;
  sale_price_usd: number | string | null;
  show_price: boolean | null;
  is_clearance: boolean | null;
  status: string;
  quick_ship: boolean | null;
  is_published: boolean | null;
  reserved_until: string | null;
  images: string[] | null;
  effective_date: string | null;
};

export type PublicCard = {
  id: string;
  name: string;
  href: string;
  publicId: string | null;
  slug: string | null;
  category: string;
  origin: string | null;
  colors: string[];
  textures: string[];
  size: string | null;
  sizeMm: number | null;
  isOval: boolean;
  price: number | null;
  compareAt: number | null;
  onSale: boolean;
  isClearance: boolean;
  quickShip: boolean;
  /** "available" | "reserved" | "sold" | "unavailable" */
  availability: "available" | "reserved" | "sold" | "unavailable";
  images: string[];
  listedAt: string | null;
  /**
   * True only for a plain, available piece (no variants, no campaign price,
   * visible price) that may be added to the cart without visiting its page.
   */
  simplePurchase: boolean;
};

export function isReserved(row: Pick<PublicProductRow, "reserved_until">, nowMs = Date.now()): boolean {
  return !!row.reserved_until && Date.parse(row.reserved_until) > nowMs;
}

/** Public + purchasable right now: published, available/on_sale, not on hold. */
export function isPubliclyPurchasable(row: Pick<PublicProductRow, "is_published" | "status" | "reserved_until">, nowMs = Date.now()): boolean {
  return !!row.is_published && isPurchasableStatus(row.status) && !isReserved(row, nowMs);
}

export function availabilityOf(row: PublicProductRow, nowMs = Date.now()): PublicCard["availability"] {
  if (!row.is_published || row.status === "archived") return "unavailable";
  if (row.status === "sold") return "sold";
  if (isReserved(row, nowMs) || row.status === "reserved") return "reserved";
  return isPurchasableStatus(row.status) ? "available" : "unavailable";
}

function numOrNull(v: number | string | null): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function toPublicCard(
  row: PublicProductRow,
  options: OptionPriceFields[] = [],
  eventPrice: number | null = null,
  nowMs = Date.now(),
): PublicCard {
  const price = effectivePublicPrice(row, options, eventPrice);
  const compareAt = compareAtPrice(row, price);
  const availability = availabilityOf(row, nowMs);
  const eventApplied = eventPrice != null && price != null && Math.abs(Number(eventPrice) - price) < 0.005;
  return {
    id: row.id,
    name: row.name,
    href: `/products/${productSlug({ slug: row.slug ?? "", public_id: row.public_id ?? "" })}`,
    publicId: row.public_id,
    slug: row.slug,
    category: row.category,
    origin: row.origin,
    colors: (row.color ?? []).filter(Boolean),
    textures: (row.tier ?? []).filter(Boolean),
    size: row.size == null || row.size === "" ? null : String(row.size),
    sizeMm: numOrNull(row.size_mm),
    isOval: !!row.is_oval,
    price,
    compareAt,
    onSale: row.status === "on_sale" || compareAt != null,
    isClearance: !!row.is_clearance,
    quickShip: !!row.quick_ship,
    availability,
    images: (row.images ?? []).slice(0, 2).filter(Boolean),
    listedAt: row.effective_date,
    simplePurchase: availability === "available" && price != null && options.length === 0 && !eventApplied,
  };
}

/** Raw rows by id (any state), explicit public column list. */
export async function fetchPublicRows(ids: string[]): Promise<PublicProductRow[]> {
  const unique = [...new Set(ids)].slice(0, 200);
  if (unique.length === 0) return [];
  const { data, error } = await supabaseAdmin.from("products").select(PUBLIC_PRODUCT_COLUMNS).in("id", unique);
  if (error) {
    console.error("[public-cards] products query failed", { code: error.code });
    return [];
  }
  return (data ?? []) as unknown as PublicProductRow[];
}

/** Resolve rows to cards with variant + campaign pricing (2 extra queries total). */
export async function rowsToCards(rows: PublicProductRow[]): Promise<Map<string, PublicCard>> {
  const out = new Map<string, PublicCard>();
  if (rows.length === 0) return out;
  const ids = rows.map((r) => r.id);
  const [optRes, events] = await Promise.all([
    supabaseAdmin.from("product_options").select("product_id, price_usd, sale_price_usd, status").in("product_id", ids),
    getActiveEventPrices(ids).catch(() => new Map()),
  ]);
  const opts = new Map<string, OptionPriceFields[]>();
  for (const o of (optRes.data ?? []) as (OptionPriceFields & { product_id: string })[]) {
    const arr = opts.get(o.product_id) ?? [];
    arr.push(o);
    opts.set(o.product_id, arr);
  }
  const nowMs = Date.now();
  for (const r of rows) {
    out.set(r.id, toPublicCard(r, opts.get(r.id) ?? [], events.get(r.id)?.computedBasePrice ?? null, nowMs));
  }
  return out;
}

/**
 * Cards for ids supplied by a browser (guest Saved Pieces / Recently Viewed).
 * Only PUBLISHED products are ever returned — an id never grants access to a
 * draft or delisted listing. Order follows `ids`.
 */
export async function publicCardsForIds(ids: string[], opts: { purchasableOnly?: boolean } = {}): Promise<PublicCard[]> {
  const rows = (await fetchPublicRows(ids)).filter((r) => r.is_published && r.status !== "archived");
  const nowMs = Date.now();
  const eligible = opts.purchasableOnly ? rows.filter((r) => isPubliclyPurchasable(r, nowMs)) : rows;
  const cards = await rowsToCards(eligible);
  return ids.map((id) => cards.get(id)).filter((c): c is PublicCard => !!c);
}
