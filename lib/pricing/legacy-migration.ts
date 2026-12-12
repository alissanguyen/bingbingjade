/**
 * One-time legacy price migration — classification and price proposal.
 * Pure (no I/O): scripts/legacy-price-migration.ts loads the data, this
 * decides, and the database function apply_legacy_price_migration()
 * re-checks every safety condition under a row lock before writing.
 *
 * Policy: historical integrity beats coverage. A product is migrated
 * automatically only when it is clearly unsold, not held by anyone, has no
 * order history that could mean it sold, and carries no pricing metadata
 * that could mean a buffer is already built in. Anything uncertain is left
 * untouched and listed for manual review.
 *
 *   newPrice = ceil((originalPrice ÷ (1 − buffer)) / 5) × 5     (regular and sale, independently)
 *   base     = originalPrice                                     (preserved, never re-derived)
 */

import {
  LEGACY_MIGRATED_MODEL_VERSION,
  PRICING_MODEL_VERSION,
  PRICING_MODEL_VERSION_V2,
  legacyMigrationPrice,
  type PricingBuffers,
} from "./engine";

export type Eligibility = "eligible" | "excluded" | "deferred" | "review";

/** Which pricing model a product's current price represents (spec categories 1–4). */
export type PricingCategory = "legacy" | "v2_9pct" | "v3_10pct" | "legacy_migrated" | "manual_or_ambiguous";

export interface MigrationOrderRef {
  order_status: string | null;
  status: string | null;
  capture_status: string | null;
}

export interface MigrationProductInput {
  id: string;
  name: string | null;
  status: string | null;
  price_display_usd: number | string | null;
  sale_price_usd: number | string | null;
  pricing_model_version: string | null;
  base_price_usd?: number | string | null;
  sale_base_price_usd?: number | string | null;
  pricing_migrated_at?: string | null;
  reserved_until: string | null;
  reserved_livestream_item_id: string | null;
  pending_data: unknown;
  listing_status: string | null;
  quick_ship: boolean | null;
  inventory_type: string | null;
  is_published: boolean | null;
}

export interface MigrationOptionInput {
  id: string;
  label: string | null;
  status: string | null;
  price_usd: number | string | null;
  base_price_usd?: number | string | null;
  pricing_migrated_at?: string | null;
}

export interface MigrationContext {
  options: MigrationOptionInput[];
  /** Orders (any status) whose lines reference this product. */
  orders: MigrationOrderRef[];
  activeCheckoutHold: boolean;
  activeReservation: boolean;
  livestreamStatuses: string[];
  /** inventory_batch_items rows linked to this product. */
  batchItems: { batch_id: string | null; disposition: string | null; archived_at: string | null }[];
  now: Date;
}

export interface OptionProposal {
  optionId: string;
  label: string | null;
  originalPrice: number;
  newPrice: number;
  unroundedPrice: number;
  roundingAdjustment: number;
}

export interface MigrationDecision {
  productId: string;
  category: PricingCategory;
  eligibility: Eligibility;
  /** Machine reason for anything not eligible (also used for review notes). */
  reason: string | null;
  /** Human explanation for the CSV. */
  note: string | null;
  flags: string[];
  originalPrice: number | null;
  originalSalePrice: number | null;
  newPrice: number | null;
  newSalePrice: number | null;
  unroundedPrice: number | null;
  unroundedSalePrice: number | null;
  roundingAdjustment: number | null;
  embeddedBuffer: number | null;
  options: OptionProposal[];
}

const num = (v: unknown): number | null => (v == null || v === "" ? null : Number(v));
const LIVE_PENDING_CAPTURE = new Set(["authorization_pending", "authorized"]);
export const LARGE_INCREASE_PCT = 15;

export function pricingCategory(p: MigrationProductInput): PricingCategory {
  const v = p.pricing_model_version;
  if (v === LEGACY_MIGRATED_MODEL_VERSION || p.pricing_migrated_at) return "legacy_migrated";
  if (v === PRICING_MODEL_VERSION) return "v3_10pct";
  if (v === PRICING_MODEL_VERSION_V2) return "v2_9pct";
  if (v == null && num(p.base_price_usd) == null && num(p.sale_base_price_usd) == null) return "legacy";
  return "manual_or_ambiguous";
}

export function classifyForMigration(p: MigrationProductInput, ctx: MigrationContext, buffers: PricingBuffers): MigrationDecision {
  const price = num(p.price_display_usd);
  const sale = num(p.sale_price_usd);
  const category = pricingCategory(p);
  const d: MigrationDecision = {
    productId: p.id, category, eligibility: "eligible", reason: null, note: null, flags: [],
    originalPrice: price, originalSalePrice: sale, newPrice: null, newSalePrice: null,
    unroundedPrice: null, unroundedSalePrice: null, roundingAdjustment: null, embeddedBuffer: null, options: [],
  };
  const stop = (eligibility: Exclude<Eligibility, "eligible">, reason: string, note: string) => {
    d.eligibility = eligibility;
    d.reason = reason;
    d.note = note;
    return d;
  };

  // ── 1. Sold: never touched, by any signal ──────────────────────────────
  const liveOrders = ctx.orders.filter((o) => o.order_status !== "order_cancelled");
  const pendingOrders = liveOrders.filter((o) => LIVE_PENDING_CAPTURE.has(o.capture_status ?? "") || (!o.capture_status && o.status === "unpaid"));
  const completedOrders = liveOrders.filter((o) => !pendingOrders.includes(o));
  if (p.status === "sold") return stop("excluded", "sold", "Product status is sold.");
  if (ctx.livestreamStatuses.includes("paid")) return stop("excluded", "sold_livestream", "Paid in a livestream.");
  if (ctx.batchItems.some((b) => b.disposition)) return stop("excluded", "inventory_disposed", "Inventory record is disposed (damaged / lost / written off / returned).");

  // ── 2. Held for a customer: deferred to a later run ────────────────────
  if (pendingOrders.length) return stop("deferred", "pending_order", "An authorized or unpaid order is waiting on this piece; its agreed price must not change.");
  if (p.status === "reserved" || (p.reserved_until && new Date(p.reserved_until) > ctx.now)) return stop("deferred", "reserved", "Reserved for a customer.");
  if (ctx.activeReservation) return stop("deferred", "reservation", "Active reservation (deposit) on this piece.");
  if (p.reserved_livestream_item_id || ctx.livestreamStatuses.includes("checkout_sent")) return stop("deferred", "livestream", "Held in a livestream checkout.");
  if (ctx.activeCheckoutHold) return stop("deferred", "checkout_hold", "A customer is in checkout with this piece right now.");

  // ── 3. Uncertain: manual review, never automatic ───────────────────────
  if (completedOrders.length) return stop("review", "has_completed_order", "A paid or refunded order references this product but its status isn't sold. It may have sold, or been returned and relisted. Confirm before re-pricing.");
  if (ctx.options.some((o) => o.status === "sold")) return stop("review", "has_sold_option", "Part of this listing (an option) is sold.");

  if (category === "legacy_migrated") return stop("excluded", "already_migrated", "Already re-priced by the legacy migration.");
  if (category === "v3_10pct") return stop("excluded", "already_10pct", "Priced with the current 10% formula; no further increase.");
  if (category === "v2_9pct") return stop("review", "already_9pct", "Priced with the earlier 9% formula. Re-price from its cost with Suggest Price instead of adding a buffer on top.");
  if (category === "manual_or_ambiguous") return stop("review", p.pricing_model_version === "manual" ? "manual_price" : "ambiguous_metadata", "Manually entered price, or pricing metadata that doesn't establish the base price. It may already include a buffer.");

  if (p.pending_data != null) return stop("review", "pending_partner_edit", "A partner edit is waiting for approval and could overwrite the new price.");
  if (p.listing_status && p.listing_status !== "PUBLISHED") return stop("review", `employee_listing_${p.listing_status.toLowerCase()}`, "Employee listing still in review; its price is set when it is approved.");
  if (!["available", "on_sale", "archived"].includes(p.status ?? "")) return stop("review", `status_${p.status}`, "Unexpected product status.");
  if (price == null || price <= 0) return stop("excluded", "no_price", "No Display Price to migrate.");
  if (ctx.options.some((o) => o.pricing_migrated_at || num(o.base_price_usd) != null)) return stop("review", "option_already_priced", "An option already carries pricing metadata.");

  // ── 4. Proposal ────────────────────────────────────────────────────────
  const reg = legacyMigrationPrice(price, buffers);
  if (!reg) return stop("review", "price_unusable", "The current price can't be migrated (invalid amount).");
  d.newPrice = reg.newPrice;
  d.unroundedPrice = reg.unroundedPrice;
  d.roundingAdjustment = reg.roundingAdjustment;
  d.embeddedBuffer = reg.embeddedBuffer;
  if (sale != null) {
    const s = sale > 0 ? legacyMigrationPrice(sale, buffers) : null;
    if (!s) return stop("review", "sale_price_unusable", "The sale price can't be migrated (invalid amount).");
    d.newSalePrice = s.newPrice;
    d.unroundedSalePrice = s.unroundedPrice;
    if (sale >= price) d.flags.push("sale_not_below_regular_before_migration");
    if (s.newPrice >= reg.newPrice) {
      return stop("review", "sale_not_below_regular", "After rounding, the sale price would equal or exceed the regular price.");
    }
  }
  for (const o of ctx.options) {
    const op = num(o.price_usd);
    if (op == null) continue; // inherits the product price
    const m = op > 0 ? legacyMigrationPrice(op, buffers) : null;
    if (!m) return stop("review", "option_price_unusable", `Option "${o.label ?? o.id}" has an unusable price.`);
    d.options.push({ optionId: o.id, label: o.label, originalPrice: op, newPrice: m.newPrice, unroundedPrice: m.unroundedPrice, roundingAdjustment: m.roundingAdjustment });
  }
  const pctUp = ((reg.newPrice - price) / price) * 100;
  if (pctUp > LARGE_INCREASE_PCT) d.flags.push(`large_increase_${pctUp.toFixed(1)}pct`);
  return d;
}

export function increasePct(d: Pick<MigrationDecision, "originalPrice" | "newPrice">): number | null {
  return d.originalPrice && d.newPrice != null ? ((d.newPrice - d.originalPrice) / d.originalPrice) * 100 : null;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** The JSON payload apply_legacy_price_migration() expects for one product. */
export function toApplyItem(d: MigrationDecision) {
  return {
    product_id: d.productId,
    original_price: d.originalPrice,
    original_sale_price: d.originalSalePrice,
    new_price: d.newPrice,
    new_sale_price: d.newSalePrice,
    rounding_adjustment: d.roundingAdjustment,
    options: d.options.map((o) => ({ option_id: o.optionId, original_price: o.originalPrice, new_price: o.newPrice })),
  };
}
