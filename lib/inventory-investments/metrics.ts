/**
 * Inventory Investments — the shared financial engine.
 *
 * Pure functions that turn raw rows (units, batches, products, expenses,
 * attributed sales events) into every number shown on the Inventory
 * Investments pages and CSV exports. Pages never re-derive these numbers
 * on their own, so the same scope always reconciles everywhere.
 *
 * Unit of investment:
 *   supplier_batch       one inventory_batches row (existing system)
 *   self_sourced_batch   one inventory_batches row, per-item costs known
 *   individual           one inventory_batch_items row with no batch
 *
 * Cost vocabulary (all integer cents):
 *   goods        purchase cost of the unit in USD (see money.goodsCost)
 *   shared       allocated share of batch-level shared acquisition costs
 *                (self-sourced batches only; supplier batch allocations
 *                already include it in assigned_inventory_cost_usd)
 *   directCap    item-level expenses classified 'capitalized'
 *   landed       goods + shared + directCap → becomes COGS when sold
 *   selling      item-level 'selling' expenses + legacy item_expense_usd
 *                (the existing "per-product expense, e.g. absorbed free
 *                shipping"); reduces contribution, never COGS
 *
 * Realized vs projected is kept strictly apart: realized numbers come only
 * from attributed money events; projected numbers come from current or
 * planned prices of unsold units.
 */

import { allocateCents, allocateSharedExpenses, goodsCost, toCents, type Cents, type CostBasis, type SharedAllocationMethod } from "./money";
import {
  computeRecovery, daysBetween, median, mean, toYmd, agingBucket, AGING_BUCKETS, breakEvenStats, durationStats, BREAK_EVEN_BASES,
  type RecoveryEvent, type RecoveryResult, type AgingBucketKey, type BreakEvenBasis, type DurationStats,
} from "./recovery";
import type { ProductAttribution, ProductMoneyEvent } from "./attribution";

export type SourcingMethod = "supplier_batch" | "self_sourced_batch" | "individual";

export const SOURCING_METHOD_LABEL: Record<SourcingMethod, string> = {
  supplier_batch: "Supplier Batches",
  self_sourced_batch: "Self-Sourced Batches",
  individual: "Self-Sourced Individual Items",
};

export type ItemStatus =
  | "purchased" | "in_transit" | "unlisted" | "listed" | "reserved" | "sold"
  | "archived" | "damaged" | "lost" | "written_off" | "returned_to_supplier";

export const ITEM_STATUS_LABEL: Record<ItemStatus, string> = {
  purchased: "Purchased",
  in_transit: "In Transit",
  unlisted: "Unlisted",
  listed: "Listed",
  reserved: "Reserved",
  sold: "Sold",
  archived: "Archived",
  damaged: "Damaged",
  lost: "Lost",
  written_off: "Written Off",
  returned_to_supplier: "Returned to Supplier",
};

const DISPOSED: ReadonlySet<ItemStatus> = new Set(["damaged", "lost", "written_off", "returned_to_supplier"]);
const UNLISTED: ReadonlySet<ItemStatus> = new Set(["purchased", "in_transit", "unlisted"]);

// ── Raw input shapes (DB rows) ──────────────────────────────────────────────

export interface RawInvItem {
  id: string;
  batch_id: string | null;
  product_id: string | null;
  inventory_code: string | null;
  item_name: string | null;
  category: string | null;
  sourcing_trip_id: string | null;
  purchase_date: string | null;
  received_date: string | null;
  country: string | null;
  vendor: string | null;
  purchase_currency: string | null;
  purchase_price_original: number | string | null;
  exchange_rate: number | string | null;
  actual_usd_cost: number | string | null;
  assigned_inventory_cost_usd: number | string | null;
  item_expense_usd: number | string | null;
  manual_shared_allocation_usd: number | string | null;
  planned_retail_price_usd: number | string | null;
  target_margin_pct: number | string | null;
  disposition: string | null;
  disposition_date: string | null;
  disposition_recovery_usd: number | string | null;
  certificate_id: string | null;
  notes: string | null;
  archived_at: string | null;
  created_at: string;
}

export interface RawInvBatch {
  id: string;
  name: string;
  batch_code: string | null;
  vendor: string | null;
  country: string | null;
  sourcing_type: string | null;
  sourcing_trip_id: string | null;
  status: string;
  purchase_date: string | null;
  received_date: string | null;
  goods_cost_usd: number | string | null;
  freight_cost_usd: number | string | null;
  insurance_cost_usd: number | string | null;
  duties_cost_usd: number | string | null;
  certification_cost_usd: number | string | null;
  misc_cost_usd: number | string | null;
  total_batch_cost_usd: number | string | null;
  partner_payment_usd: number | string | null;
  payment_to_partner_usd: number | string | null;
  item_count: number | null;
  shared_expense_allocation_method: string | null;
  archived_at: string | null;
  created_at: string;
  default_currency?: string | null;
  default_exchange_rate?: number | string | null;
  /** Supplier-batch cost-allocation state (migration_136), attached by the loader. */
  allocation?: BatchAllocationInfo | null;
  description?: string | null;
  notes?: string | null;
  purchase_date_end?: string | null;
}

export interface RawProduct {
  id: string;
  name: string | null;
  public_id: string | null;
  slug: string | null;
  status: string | null;
  category: string | null;
  price_display_usd: number | string | null;
  sale_price_usd: number | string | null;
  /** migration_140 — preserved base selling prices (absent before it). */
  base_price_usd?: number | string | null;
  sale_base_price_usd?: number | string | null;
  created_at: string | null;
  published_at: string | null;
  is_published: boolean | null;
}

export interface RawItemExpense {
  item_id: string;
  classification: string;
  amount_usd: number | string;
}

export interface RawTrip {
  id: string;
  name: string;
  trip_code: string | null;
  start_date: string | null;
  end_date: string | null;
  countries: string[] | null;
  status: string;
  archived_at: string | null;
  cities?: string | null;
  description?: string | null;
  notes?: string | null;
}

export interface RawTripExpense {
  id: string;
  sourcing_trip_id: string | null;
  expense_date: string | null;
  amount_usd: number | string | null;
  deductible_amount_usd: number | string | null;
  trip_expense_type: string | null;
  vendor?: string | null;
  notes?: string | null;
  business_use_percent?: number | string | null;
  category?: string | null;
}

export interface PricingAssumptions {
  variableSellingPct: number;
  fixedSellingCents: Cents;
}

// ── Computed shapes ─────────────────────────────────────────────────────────

export interface ComputedItem {
  id: string;
  code: string | null;
  name: string;
  category: string | null;
  method: SourcingMethod;
  batchId: string | null;
  tripId: string | null;
  purchaseDate: string | null;
  receivedDate: string | null;
  country: string | null;
  vendor: string | null;
  currency: string | null;
  originalAmount: number | null;
  exchangeRate: number | null;
  goodsCents: Cents;
  costBasis: CostBasis;
  convertedCents: Cents | null;
  sharedCents: Cents;
  directCapCents: Cents;
  landedCents: Cents;
  /**
   * Supplier-batch unit whose share of the batch cost hasn't been allocated
   * yet (assigned cost is $0 while the batch has cost). Its $0 landed cost
   * means "not allocated", never "free".
   */
  costPending: boolean;
  /**
   * For cost-pending units: an equal share of the batch's unallocated cost,
   * used ONLY to value capital still held (aging, held capital). Never
   * written back as an allocation and never used for COGS.
   */
  pendingCostShareCents: Cents;
  /** landed + pending share — the unit's capital, for inventory-held figures. */
  capitalCents: Cents;
  /** Estimated selling/fulfillment expense (item_expense_usd + 'selling' expenses). Not capitalized. */
  sellingExpenseCents: Cents;
  productId: string | null;
  productName: string | null;
  productPublicId: string | null;
  productSlug: string | null;
  status: ItemStatus;
  /**
   * First date the product was published for sale. Preserved across
   * renewals (renewal only touches renewed_at). Not the draft creation date.
   */
  listedDate: string | null;
  /**
   * True when listedDate is a fallback rather than a recorded first-publish
   * time: either published_at was never recorded (creation date used for a
   * product that is/was published), or it equals created_at exactly, which
   * is how migration_073 backfilled products that predate publish tracking.
   */
  listedDateEstimated: boolean;
  /** Was ever published / made available, even if unpublished or sold now. */
  historicallyListed: boolean;
  /** Sold through a channel that never had a public listing (DM, livestream draft). */
  soldWithoutListing: boolean;
  receivedDateSource: "item" | "batch" | null;
  /** Date of the sale that currently stands (the resale, for a returned-then-resold unit). */
  saleDate: string | null;
  daysPurchaseToReceived: number | null;
  daysReceivedToListed: number | null;
  daysListedToSold: number | null;
  daysReceivedToSold: number | null;
  daysSinceReceived: number | null;
  plannedRetailCents: Cents | null;
  currentPriceCents: Cents | null;
  /** current listing price if listed, otherwise planned retail. */
  projectedPriceCents: Cents | null;
  grossMerchandiseCents: Cents;
  realizedMerchandiseCents: Cents;
  /** Realized merchandise attributable to the preserved base selling price (management metric, not accounting revenue). */
  adjustedMerchandiseCents: Cents;
  /** realized − adjusted: pricing buffer embedded in what was actually collected. */
  realizedBufferCents: Cents;
  /** Actual processing fees on this unit's share of its orders. */
  processingFeeCents: Cents;
  feeAdjustmentCents: Cents;
  dispositionRecoveryCents: Cents;
  netProceedsCents: Cents;
  realizedCogsCents: Cents;
  realizedGrossProfitCents: Cents;
  realizedContributionCents: Cents;
  firstSaleDate: string | null;
  saleCount: number;
  hadRefund: boolean;
  daysSincePurchase: number | null;
  daysSinceListing: number | null;
  daysToSell: number | null;
  incomplete: boolean;
  events: ProductMoneyEvent[];
  certificateId: string | null;
  notes: string | null;
  disposition: string | null;
  dispositionDate: string | null;
  archived: boolean;
}

export interface InvestmentSummary {
  key: string;
  id: string;
  method: SourcingMethod;
  name: string;
  code: string | null;
  vendor: string | null;
  country: string | null;
  tripId: string | null;
  purchaseDate: string | null;
  /** Batch received date, or (batch blank) the earliest unit-level received date. */
  receivedDate: string | null;
  receivedDateSource: "batch" | "items" | "item" | null;
  availableDate: string | null;
  availableDateEstimated: boolean;
  batchStatus: string | null;
  archived: boolean;
  itemsPurchased: number;
  itemsRecorded: number;
  itemsLinked: number;
  /** Recorded units with no website product yet (still owned inventory). */
  itemsUnlinked: number;
  /** Linked ÷ purchased. Linking is not publishing. */
  linkingCompletionPct: number | null;
  /** Recorded units whose acquisition cost hasn't been allocated yet. */
  itemsCostPending: number;
  /**
   * Capital still tied up in owned, unsold inventory: allocated cost of held
   * units + the held share of unallocated cost (held pending units and units
   * not yet recorded). Never double counts sold units' share.
   */
  heldCapitalCents: Cents;
  /** Total investment ÷ purchased units. */
  avgAcquisitionCostCents: Cents | null;
  /** Estimated selling expenses of unsold units — projected, not yet incurred. */
  pendingSellingExpenseCents: Cents;
  itemsSold: number;
  itemsUnlisted: number;
  itemsDisposed: number;
  missingItems: number;
  /** Total inventory sell-through: net sold units ÷ purchased units. */
  sellThroughPct: number | null;
  /** Units ever published / made available for sale. */
  itemsHistoricallyListed: number;
  /** Sold units that were listed (numerator of listed sell-through). */
  itemsSoldListed: number;
  /** Sold units that never had a public listing — excluded from listed sell-through, shown separately. */
  itemsSoldWithoutListing: number;
  /** Historically listed ÷ purchased. */
  listingCompletionPct: number | null;
  /** Sold listed units ÷ historically listed units. */
  listedSellThroughPct: number | null;
  unlistedCostCents: Cents;
  listedUnsoldCostCents: Cents;
  /** Days since purchase of each unsold, unlisted unit. */
  unlistedAges: number[];
  /** Days since first listing of each listed, unsold unit. */
  listingAges: number[];
  milestones: InvestmentMilestones;
  /** Per-unit lifecycle durations (number, or why it's excluded). */
  unitDurations: {
    receivedToListed: UnitDuration[];
    listedToSold: UnitDuration[];
    purchaseToSold: UnitDuration[];
    receivedToSold: UnitDuration[];
  };
  investmentCents: Cents;
  sharedTotalCents: Cents;
  unallocatedCents: Cents;
  allocationMethod: SharedAllocationMethod | null;
  grossMerchandiseCents: Cents;
  realizedMerchandiseCents: Cents;
  /** Management metric: realized merchandise attributable to preserved base prices. */
  adjustedMerchandiseCents: Cents;
  realizedBufferCents: Cents;
  processingFeeCents: Cents;
  /** adjusted realized merchandise ÷ total investment, percent — NOT a financial return. */
  adjustedInvestmentRecoveryPct: number | null;
  netProceedsCents: Cents;
  realizedCogsCents: Cents;
  realizedGrossProfitCents: Cents;
  realizedGrossMarginPct: number | null;
  sellingExpenseCents: Cents;
  realizedContributionCents: Cents;
  realizedContributionMarginPct: number | null;
  realizedRoiPct: number | null;
  remainingCostCents: Cents;
  writtenOffCents: Cents;
  projectedRetailCents: Cents;
  projectedContributionCents: Cents;
  partnerPaymentInCents: Cents;
  partnerPaymentOutCents: Cents;
  daysToSell: number[];
  recovery: RecoveryResult;
  incomplete: boolean;
  /**
   * Units have sold while part of the batch cost is still unallocated, so
   * realized COGS (and therefore gross profit / margin) is understated
   * until the cost is allocated to items. Capital recovery is unaffected.
   */
  cogsUnderstated: boolean;
  /** Supplier batches only. */
  allocation: BatchAllocationInfo | null;
  /**
   * Realized COGS / margins rest on a provisional or incomplete allocation
   * (estimated reference prices, unrecorded units, unallocated cost) and
   * may change when more pricing information arrives.
   */
  costProvisional: boolean;
  itemIds: string[];
}

/** Deterministic allocation quality for a supplier batch (from the allocation planner). */
export interface BatchAllocationInfo {
  status: "unallocated" | "provisional" | "finalized" | "locked";
  /** Saved allocated cost ÷ batch cost. Completeness — separate from reliability (status). */
  completionPct: number | null;
  /** Items whose current proposal relies on an estimated reference price. */
  estimatedReferenceCount: number;
  knownReferenceCount: number;
  manualCount: number;
  unrecordedUnits: number;
  /** Inputs changed since the last applied allocation. */
  recalcRecommended: boolean;
  calculatedAt: string | null;
}

/** A duration in days, or why it's not available. Negative = event before start (presale). */
export type UnitDuration = number | "missing" | "pending";

export interface InvestmentMilestones {
  purchased: string | null;
  received: string | null;
  firstListed: string | null;
  firstListedEstimated: boolean;
  /** Date at least half the purchased units had been listed. */
  listed50: string | null;
  /** Date every purchased unit had been listed. */
  listed100: string | null;
  firstSale: string | null;
  breakEven: string | null;
  /** Date the last purchased unit (that wasn't written off) sold. */
  soldOut: string | null;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const c = (v: number | string | null | undefined): Cents => toCents(v) ?? 0;
const pctOf = (n: number, d: number): number | null => (d === 0 ? null : (n / d) * 100);

function num(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function batchSharedCents(b: RawInvBatch): Cents {
  return c(b.freight_cost_usd) + c(b.insurance_cost_usd) + c(b.duties_cost_usd) + c(b.certification_cost_usd) + c(b.misc_cost_usd);
}

export function productPriceCents(p: RawProduct | undefined): Cents | null {
  if (!p) return null;
  const sale = toCents(p.sale_price_usd);
  if (p.status === "on_sale" && sale !== null && sale > 0) return sale;
  return toCents(p.price_display_usd);
}

/**
 * First listing date of a product. published_at is written once, on first
 * publish, and never on renewal, so it is the authoritative "first listed"
 * date. Fallbacks are flagged as estimates rather than presented as fact.
 */
export function firstListing(p: RawProduct | undefined): { date: string | null; estimated: boolean } {
  if (!p) return { date: null, estimated: false };
  if (p.published_at) {
    // migration_073 backfilled published_at = created_at for products listed before publish tracking existed.
    const backfilled = !!p.created_at && p.published_at === p.created_at;
    return { date: toYmd(p.published_at), estimated: backfilled };
  }
  // Published (now or historically — sold products stay is_published) but
  // no recorded publish time: creation date is the only evidence. Estimate.
  if (p.is_published && p.created_at) return { date: toYmd(p.created_at), estimated: true };
  return { date: null, estimated: false };
}

export function deriveStatus(item: RawInvItem, product: RawProduct | undefined, batch: RawInvBatch | undefined): ItemStatus {
  if (item.archived_at) return "archived";
  if (item.disposition && DISPOSED.has(item.disposition as ItemStatus)) return item.disposition as ItemStatus;
  if (!product) {
    if (item.received_date || batch?.received_date || batch?.status === "received" || batch?.status === "closed") return "unlisted";
    if (batch?.status === "in_transit") return "in_transit";
    return "purchased";
  }
  // The product system stays authoritative for availability.
  switch (product.status) {
    case "sold": return "sold";
    case "reserved": return "reserved";
    case "archived": return "unlisted";
    default: return product.is_published === false ? "unlisted" : "listed";
  }
}

export function isUnsoldHeld(s: ItemStatus): boolean {
  return s !== "sold" && s !== "archived" && !DISPOSED.has(s);
}

// ── Items ──────────────────────────────────────────────────────────────────

export interface EngineInput {
  items: RawInvItem[];
  batches: RawInvBatch[];
  products: RawProduct[];
  expenses: RawItemExpense[];
  attribution: Map<string, ProductAttribution>;
  pricing: PricingAssumptions;
  today: string;
}

export function computeItems(input: EngineInput): ComputedItem[] {
  const batchById = new Map(input.batches.map((b) => [b.id, b]));
  const productById = new Map(input.products.map((p) => [p.id, p]));
  const capByItem = new Map<string, Cents>();
  const sellByItem = new Map<string, Cents>();
  for (const e of input.expenses) {
    const m = e.classification === "capitalized" ? capByItem : e.classification === "selling" ? sellByItem : null;
    if (m) m.set(e.item_id, (m.get(e.item_id) ?? 0) + c(e.amount_usd));
  }

  // Shared-cost allocation per self-sourced batch.
  const sharedByItem = new Map<string, Cents>();
  const itemsByBatch = new Map<string, RawInvItem[]>();
  for (const it of input.items) {
    if (!it.batch_id || it.archived_at) continue;
    const l = itemsByBatch.get(it.batch_id);
    if (l) l.push(it); else itemsByBatch.set(it.batch_id, [it]);
  }
  for (const [batchId, list] of itemsByBatch) {
    const b = batchById.get(batchId);
    if (!b || b.sourcing_type !== "self_sourced_batch") continue;
    const alloc = allocateSharedExpenses(
      batchSharedCents(b),
      list.map((i) => ({ goodsCents: goodsCost(i).cents, manualCents: toCents(i.manual_shared_allocation_usd) })),
      (b.shared_expense_allocation_method as SharedAllocationMethod) ?? "proportional"
    );
    list.forEach((i, idx) => sharedByItem.set(i.id, alloc.perItem[idx]));
  }

  // Supplier batches: units still waiting for cost allocation each carry an
  // equal share of the unallocated cost for capital-held reporting only.
  // Units the batch says were purchased but that aren't recorded yet share
  // the same pool, so recorded units never absorb their portion.
  const pendingShareByItem = new Map<string, Cents>();
  const pendingIds = new Set<string>();
  for (const [batchId, list] of itemsByBatch) {
    const b = batchById.get(batchId);
    if (!b || b.sourcing_type === "self_sourced_batch") continue;
    const total = c(b.total_batch_cost_usd);
    if (total <= 0) continue;
    const pending = list.filter((i) => { const g = goodsCost(i); return g.basis === "assigned" && g.cents === 0; });
    for (const i of pending) pendingIds.add(i.id);
    const unallocated = total - list.reduce((sum, i) => sum + goodsCost(i).cents, 0);
    const missing = Math.max(0, (b.item_count ?? 0) - list.length);
    if (unallocated <= 0 || pending.length + missing === 0) continue;
    const shares = allocateCents(unallocated, Array.from({ length: pending.length + missing }, () => 1));
    pending.forEach((i, k) => pendingShareByItem.set(i.id, shares[k]));
  }

  return input.items.map((it) => {
    const batch = it.batch_id ? batchById.get(it.batch_id) : undefined;
    const product = it.product_id ? productById.get(it.product_id) : undefined;
    const method: SourcingMethod = !it.batch_id
      ? "individual"
      : batch?.sourcing_type === "self_sourced_batch" ? "self_sourced_batch" : "supplier_batch";
    const g = goodsCost(it);
    const shared = sharedByItem.get(it.id) ?? 0;
    const directCap = capByItem.get(it.id) ?? 0;
    const landed = g.cents + shared + directCap;
    const selling = (sellByItem.get(it.id) ?? 0) + c(it.item_expense_usd);
    const status = deriveStatus(it, product, batch);
    const attr = it.product_id ? input.attribution.get(it.product_id) : undefined;
    const dispositionRecovery = c(it.disposition_recovery_usd);
    const sold = status === "sold";
    const realizedMerch = attr?.realizedMerchandiseCents ?? 0;
    const feeAdj = attr?.feeAdjustmentCents ?? 0;
    const netProceeds = (attr?.netProceedsCents ?? 0) + dispositionRecovery;
    const cogs = sold ? landed : 0;
    const purchaseDate = it.purchase_date ?? batch?.purchase_date ?? null;
    const receivedDate = it.received_date ?? batch?.received_date ?? null;
    const { date: listedDate, estimated: listedDateEstimated } = firstListing(product);
    const lastSale = attr?.lastSaleDate ?? attr?.firstSaleDate ?? null;
    const saleDate = sold && lastSale ? toYmd(lastSale) : null;
    const currentPrice = product && status !== "sold" ? productPriceCents(product) : null;
    const planned = toCents(it.planned_retail_price_usd);
    const firstSale = attr?.firstSaleDate ? toYmd(attr.firstSaleDate) : null;

    return {
      id: it.id,
      code: it.inventory_code,
      name: it.item_name ?? product?.name ?? "Untitled item",
      category: it.category ?? product?.category ?? null,
      method,
      batchId: it.batch_id,
      tripId: method === "individual" ? it.sourcing_trip_id : batch?.sourcing_trip_id ?? null,
      purchaseDate,
      receivedDate,
      receivedDateSource: it.received_date ? "item" : batch?.received_date ? "batch" : null,
      country: it.country ?? batch?.country ?? null,
      vendor: it.vendor ?? batch?.vendor ?? null,
      currency: it.purchase_currency,
      originalAmount: num(it.purchase_price_original),
      exchangeRate: num(it.exchange_rate),
      goodsCents: g.cents,
      costBasis: g.basis,
      convertedCents: g.convertedCents,
      sharedCents: shared,
      directCapCents: directCap,
      landedCents: landed,
      costPending: pendingIds.has(it.id),
      pendingCostShareCents: pendingShareByItem.get(it.id) ?? 0,
      capitalCents: landed + (pendingShareByItem.get(it.id) ?? 0),
      sellingExpenseCents: selling,
      productId: it.product_id,
      productName: product?.name ?? null,
      productPublicId: product?.public_id ?? null,
      productSlug: product?.slug ?? null,
      status,
      listedDate,
      listedDateEstimated,
      historicallyListed: listedDate !== null,
      soldWithoutListing: sold && listedDate === null,
      saleDate,
      daysPurchaseToReceived: daysBetween(purchaseDate, receivedDate),
      daysReceivedToListed: daysBetween(receivedDate, listedDate),
      daysListedToSold: daysBetween(listedDate, saleDate),
      daysReceivedToSold: daysBetween(receivedDate, saleDate),
      daysSinceReceived: receivedDate && receivedDate <= input.today ? daysBetween(receivedDate, input.today) : null,
      plannedRetailCents: planned,
      currentPriceCents: currentPrice,
      projectedPriceCents: currentPrice ?? planned,
      grossMerchandiseCents: attr?.grossMerchandiseCents ?? 0,
      realizedMerchandiseCents: realizedMerch,
      adjustedMerchandiseCents: attr?.adjustedMerchandiseCents ?? realizedMerch,
      realizedBufferCents: attr?.realizedBufferCents ?? 0,
      processingFeeCents: attr?.processingFeeCents ?? 0,
      feeAdjustmentCents: feeAdj,
      dispositionRecoveryCents: dispositionRecovery,
      netProceedsCents: netProceeds,
      realizedCogsCents: cogs,
      realizedGrossProfitCents: sold ? realizedMerch - cogs : realizedMerch,
      realizedContributionCents: netProceeds - cogs - (sold ? selling : 0) - (DISPOSED.has(status) ? landed : 0),
      firstSaleDate: firstSale,
      saleCount: attr?.saleCount ?? 0,
      hadRefund: !!attr?.events.some((e) => e.kind === "refund"),
      daysSincePurchase: daysBetween(purchaseDate, input.today),
      daysSinceListing: listedDate && isUnsoldHeld(status) ? daysBetween(listedDate, input.today) : null,
      // Purchase → the sale that stands (a returned-then-resold unit counts once, at its resale).
      daysToSell: sold ? daysBetween(purchaseDate, saleDate ?? firstSale) : null,
      incomplete: !!attr?.incomplete || g.basis === "none",
      events: attr?.events ?? [],
      certificateId: it.certificate_id,
      notes: it.notes,
      disposition: it.disposition,
      dispositionDate: it.disposition_date,
      archived: !!it.archived_at,
    };
  });
}

function recoveryEventsFor(items: ComputedItem[]): RecoveryEvent[] {
  const events: RecoveryEvent[] = [];
  for (const i of items) {
    for (const e of i.events) {
      events.push({ date: e.date, amountCents: e.proceedsCents, kind: e.kind, label: `${e.label} — ${i.name}`, orderNumber: e.orderNumber });
    }
    if (i.dispositionRecoveryCents > 0) {
      events.push({ date: i.dispositionDate, amountCents: i.dispositionRecoveryCents, kind: "disposition", label: `Recovery (${i.disposition?.replace(/_/g, " ")}) — ${i.name}` });
    }
  }
  return events;
}

// ── Investments ────────────────────────────────────────────────────────────

function summarizeInvestment(
  base: Pick<InvestmentSummary, "key" | "id" | "method" | "name" | "code" | "vendor" | "country" | "tripId" | "purchaseDate" | "batchStatus" | "archived"> & { batchReceivedDate: string | null },
  items: ComputedItem[],
  extra: { investmentCents: Cents; sharedTotalCents: Cents; unallocatedCents: Cents; allocationMethod: SharedAllocationMethod | null; itemsPurchased: number; partnerIn: Cents; partnerOut: Cents },
  pricing: PricingAssumptions,
  today: string
): InvestmentSummary {
  const active = items.filter((i) => !i.archived);
  const sold = active.filter((i) => i.status === "sold");
  const held = active.filter((i) => isUnsoldHeld(i.status));
  const disposed = active.filter((i) => DISPOSED.has(i.status));
  const sum = (list: ComputedItem[], f: (i: ComputedItem) => number) => list.reduce((s, i) => s + f(i), 0);

  const realizedMerch = sum(items, (i) => i.realizedMerchandiseCents);
  const cogs = sum(sold, (i) => i.realizedCogsCents);
  const grossProfit = realizedMerch - cogs;
  const sellingExp = sum(sold, (i) => i.sellingExpenseCents);
  const netProceeds = sum(items, (i) => i.netProceedsCents);
  const writtenOff = sum(disposed, (i) => i.landedCents);
  const contribution = netProceeds - cogs - sellingExp - writtenOff;
  const remaining = sum(held, (i) => i.landedCents);
  const projectedRetail = sum(held, (i) => i.projectedPriceCents ?? 0);
  // Each priced unsold unit's own estimated selling expense (default $20,
  // admin-overridable, $0 allowed) plus any variable % — not a global guess.
  const projectedSelling = sum(held, (i) => (i.projectedPriceCents !== null ? Math.round(((i.projectedPriceCents ?? 0) * pricing.variableSellingPct) / 100) + i.sellingExpenseCents : 0));
  const pricedHeldCost = sum(held.filter((i) => i.projectedPriceCents !== null), (i) => i.landedCents);
  const listedUnits = active.filter((i) => i.listedDate).sort((a, b) => (a.listedDate as string).localeCompare(b.listedDate as string));
  const listedDates = listedUnits.map((i) => i.listedDate as string);

  // Received date: the batch's own date wins; if the batch has none, the
  // earliest unit-level date (first stock physically on hand). Never the
  // purchase date.
  const itemReceived = active.map((i) => i.receivedDate).filter((d): d is string => !!d).sort();
  const receivedDate = base.batchReceivedDate ?? itemReceived[0] ?? null;
  const receivedDateSource: InvestmentSummary["receivedDateSource"] =
    base.method === "individual" ? (receivedDate ? "item" : null) : base.batchReceivedDate ? "batch" : itemReceived.length ? "items" : null;

  const recovery = computeRecovery({
    investmentCents: extra.investmentCents,
    purchaseDate: base.purchaseDate,
    receivedDate,
    availableDate: listedDates[0] ?? null,
    events: recoveryEventsFor(items),
    unitFirstSaleDates: Array.from({ length: Math.max(extra.itemsPurchased, active.length) }, (_, k) => active[k]?.firstSaleDate ?? null),
    today,
  });

  const purchased = extra.itemsPurchased;
  const historicallyListed = active.filter((i) => i.historicallyListed);
  const soldListed = sold.filter((i) => i.historicallyListed);
  const unlisted = held.filter((i) => UNLISTED.has(i.status));
  const listedHeld = held.filter((i) => !UNLISTED.has(i.status));
  const nth = (k: number) => (k > 0 && listedDates.length >= k ? listedDates[k - 1] : null);
  const sellable = purchased - disposed.length;
  const saleDates = sold.map((i) => i.saleDate).filter((d): d is string => !!d).sort();
  const dur = (pick: (i: ComputedItem) => number | null, applicable: (i: ComputedItem) => boolean, hasStart: (i: ComputedItem) => boolean, whenNull: "pending" | "missing" = "pending"): UnitDuration[] =>
    active.filter(applicable).map((i) => (!hasStart(i) ? "missing" : pick(i) ?? whenNull));
  const { batchReceivedDate: _omit, ...baseOut } = base;
  void _omit;
  return {
    ...baseOut,
    receivedDate,
    receivedDateSource,
    availableDate: listedDates[0] ?? null,
    availableDateEstimated: listedUnits[0]?.listedDateEstimated ?? false,
    itemsHistoricallyListed: historicallyListed.length,
    itemsSoldListed: soldListed.length,
    itemsSoldWithoutListing: sold.length - soldListed.length,
    listingCompletionPct: purchased > 0 ? (historicallyListed.length / purchased) * 100 : null,
    listedSellThroughPct: historicallyListed.length > 0 ? (soldListed.length / historicallyListed.length) * 100 : null,
    unlistedCostCents: sum(unlisted, (i) => i.capitalCents),
    listedUnsoldCostCents: sum(listedHeld, (i) => i.capitalCents),
    unlistedAges: unlisted.map((i) => i.daysSincePurchase).filter((d): d is number => d !== null),
    listingAges: listedHeld.map((i) => i.daysSinceListing).filter((d): d is number => d !== null),
    milestones: {
      purchased: base.purchaseDate,
      received: receivedDate,
      firstListed: listedDates[0] ?? null,
      firstListedEstimated: listedUnits[0]?.listedDateEstimated ?? false,
      listed50: nth(Math.ceil(purchased / 2)),
      listed100: purchased > 0 ? nth(purchased) : null,
      firstSale: recovery.firstSaleDate,
      breakEven: recovery.firstBreakEvenDate,
      soldOut: sellable > 0 && sold.length >= sellable && saleDates.length === sold.length ? saleDates[saleDates.length - 1] : null,
    },
    unitDurations: {
      // Listing prep: only units that have been received.
      receivedToListed: dur((i) => i.daysReceivedToListed, (i) => !!i.receivedDate || i.historicallyListed, (i) => !!i.receivedDate),
      // Selling time: only listed units (sold → days, unsold → pending).
      listedToSold: dur((i) => i.daysListedToSold, (i) => i.historicallyListed && (i.status === "sold" || isUnsoldHeld(i.status)), () => true),
      purchaseToSold: dur((i) => i.daysToSell, (i) => i.status === "sold", (i) => !!i.purchaseDate, "missing"),
      receivedToSold: dur((i) => i.daysReceivedToSold, (i) => i.status === "sold", (i) => !!i.receivedDate, "missing"),
    },
    itemsPurchased: purchased,
    itemsRecorded: active.length,
    itemsLinked: active.filter((i) => i.productId).length,
    itemsUnlinked: active.filter((i) => !i.productId).length,
    linkingCompletionPct: purchased > 0 ? (active.filter((i) => i.productId).length / purchased) * 100 : null,
    itemsCostPending: active.filter((i) => i.costPending).length,
    heldCapitalCents: (() => {
      // Held allocated cost + held units' pending shares + the share of units
      // not yet recorded (they're owned and unsold by definition).
      const assignedShares = sum(active, (i) => i.pendingCostShareCents);
      const missingShare = Math.max(0, extra.unallocatedCents - assignedShares);
      const pool = active.filter((i) => i.costPending).length + Math.max(0, purchased - active.length);
      const recordedUnallocatedRemainder = pool === 0 ? Math.max(0, extra.unallocatedCents) : 0;
      return sum(held, (i) => i.capitalCents) + (pool > 0 ? missingShare : 0) + (held.length > 0 ? recordedUnallocatedRemainder : 0);
    })(),
    avgAcquisitionCostCents: purchased > 0 ? Math.round(extra.investmentCents / purchased) : null,
    pendingSellingExpenseCents: sum(held, (i) => i.sellingExpenseCents),
    itemsSold: sold.length,
    itemsUnlisted: active.filter((i) => UNLISTED.has(i.status)).length,
    itemsDisposed: disposed.length,
    missingItems: Math.max(0, purchased - active.length),
    sellThroughPct: purchased > 0 ? (sold.length / purchased) * 100 : null,
    investmentCents: extra.investmentCents,
    sharedTotalCents: extra.sharedTotalCents,
    unallocatedCents: extra.unallocatedCents,
    allocationMethod: extra.allocationMethod,
    grossMerchandiseCents: sum(items, (i) => i.grossMerchandiseCents),
    realizedMerchandiseCents: realizedMerch,
    adjustedMerchandiseCents: sum(items, (i) => i.adjustedMerchandiseCents),
    realizedBufferCents: sum(items, (i) => i.realizedBufferCents),
    processingFeeCents: sum(items, (i) => i.processingFeeCents),
    adjustedInvestmentRecoveryPct: pctOf(sum(items, (i) => i.adjustedMerchandiseCents), extra.investmentCents),
    netProceedsCents: netProceeds,
    realizedCogsCents: cogs,
    realizedGrossProfitCents: grossProfit,
    realizedGrossMarginPct: pctOf(grossProfit, realizedMerch),
    sellingExpenseCents: sellingExp,
    realizedContributionCents: contribution,
    realizedContributionMarginPct: pctOf(contribution, realizedMerch),
    realizedRoiPct: pctOf(contribution, cogs + writtenOff),
    remainingCostCents: remaining,
    writtenOffCents: writtenOff,
    projectedRetailCents: projectedRetail,
    projectedContributionCents: projectedRetail - pricedHeldCost - projectedSelling,
    partnerPaymentInCents: extra.partnerIn,
    partnerPaymentOutCents: extra.partnerOut,
    daysToSell: sold.map((i) => i.daysToSell).filter((d): d is number => d !== null),
    recovery,
    incomplete: items.some((i) => i.incomplete) || recovery.incomplete,
    cogsUnderstated: sold.length > 0 && extra.unallocatedCents > Math.max(100, extra.investmentCents * 0.01),
    allocation: null,
    costProvisional: false,
    itemIds: items.map((i) => i.id),
  };
}

export function computeInvestments(
  batches: RawInvBatch[],
  items: ComputedItem[],
  pricing: PricingAssumptions,
  today: string
): InvestmentSummary[] {
  const itemsByBatch = new Map<string, ComputedItem[]>();
  for (const i of items) {
    if (!i.batchId) continue;
    const l = itemsByBatch.get(i.batchId);
    if (l) l.push(i); else itemsByBatch.set(i.batchId, [i]);
  }

  const out: InvestmentSummary[] = [];
  for (const b of batches) {
    const list = itemsByBatch.get(b.id) ?? [];
    const active = list.filter((i) => !i.archived);
    const selfSourced = b.sourcing_type === "self_sourced_batch";
    const directCap = active.reduce((s, i) => s + i.directCapCents, 0);
    let investment: Cents;
    let shared: Cents;
    let unallocated: Cents;
    if (selfSourced) {
      shared = batchSharedCents(b);
      const allocated = active.reduce((s, i) => s + i.sharedCents, 0);
      unallocated = shared - allocated;
      investment = active.reduce((s, i) => s + i.goodsCents, 0) + shared + directCap;
    } else {
      // Supplier batch: the batch total is the investment (existing
      // definition). Anything not yet assigned to a unit is unallocated.
      shared = 0;
      const total = c(b.total_batch_cost_usd);
      unallocated = total - active.reduce((s, i) => s + i.goodsCents, 0);
      investment = total + directCap;
    }
    const summary = summarizeInvestment(
      {
        key: `batch:${b.id}`, id: b.id, method: selfSourced ? "self_sourced_batch" : "supplier_batch",
        name: b.name, code: b.batch_code, vendor: b.vendor, country: b.country, tripId: b.sourcing_trip_id,
        purchaseDate: b.purchase_date, batchStatus: b.status, archived: !!b.archived_at, batchReceivedDate: b.received_date,
      },
      list,
      {
        investmentCents: investment, sharedTotalCents: shared, unallocatedCents: unallocated,
        allocationMethod: selfSourced ? ((b.shared_expense_allocation_method as SharedAllocationMethod) ?? "proportional") : null,
        itemsPurchased: Math.max(b.item_count ?? 0, active.length),
        partnerIn: c(b.partner_payment_usd), partnerOut: c(b.payment_to_partner_usd),
      },
      pricing,
      today
    );
    const alloc = selfSourced ? null : b.allocation ?? null;
    summary.allocation = alloc;
    summary.costProvisional = !selfSourced && summary.itemsSold > 0 && (
      summary.cogsUnderstated ||
      (!!alloc && (alloc.status === "unallocated" || alloc.status === "provisional") && (alloc.estimatedReferenceCount > 0 || alloc.unrecordedUnits > 0 || Math.abs(unallocated) > 100))
    );
    out.push(summary);
  }

  for (const i of items) {
    if (i.batchId) continue;
    out.push(summarizeInvestment(
      {
        key: `item:${i.id}`, id: i.id, method: "individual", name: i.name, code: i.code, vendor: i.vendor,
        country: i.country, tripId: i.tripId, purchaseDate: i.purchaseDate, batchStatus: null, archived: i.archived, batchReceivedDate: null,
      },
      [i],
      {
        investmentCents: i.archived ? 0 : i.landedCents, sharedTotalCents: 0, unallocatedCents: 0, allocationMethod: null,
        itemsPurchased: i.archived ? 0 : 1, partnerIn: 0, partnerOut: 0,
      },
      pricing,
      today
    ));
  }
  return out;
}

// ── Aggregates ─────────────────────────────────────────────────────────────

export interface AggregateMetrics {
  investments: number;
  capitalInvestedCents: Cents;
  itemsPurchased: number;
  itemsLinked: number;
  itemsUnlisted: number;
  itemsSold: number;
  sellThroughPct: number | null;
  grossMerchandiseCents: Cents;
  realizedMerchandiseCents: Cents;
  /** Management metric (not accounting revenue): realized merchandise attributable to preserved base prices. */
  adjustedMerchandiseCents: Cents;
  realizedBufferCents: Cents;
  /** adjusted realized merchandise ÷ capital invested, percent. */
  adjustedInvestmentRecoveryPct: number | null;
  netProceedsCents: Cents;
  realizedCogsCents: Cents;
  realizedGrossProfitCents: Cents;
  /** Revenue-weighted (aggregate profit / aggregate revenue), not an average of percentages. */
  realizedGrossMarginPct: number | null;
  realizedContributionCents: Cents;
  realizedContributionMarginPct: number | null;
  realizedRoiPct: number | null;
  remainingCostCents: Cents;
  /** Owned, unsold capital including the held share of unallocated cost. */
  heldCapitalCents: Cents;
  pendingSellingExpenseCents: Cents;
  itemsUnlinked: number;
  linkingCompletionPct: number | null;
  itemsCostPending: number;
  remainingToRecoverCents: Cents;
  capitalRecoveryPct: number | null;
  recoveredCount: number;
  unrecoveredCount: number;
  reversedCount: number;
  avgDaysToBreakEven: number | null;
  medianDaysToBreakEven: number | null;
  /** Ages (days) of investments not yet recovered — shown so they aren't silently excluded. */
  unrecoveredAges: number[];
  avgDaysToSell: number | null;
  medianDaysToSell: number | null;
  medianInvestmentMarginPct: number | null;
  projectedRetailCents: Cents;
  projectedContributionCents: Cents;
  writtenOffCents: Cents;
  unallocatedCents: Cents;
  /** Investments whose realized COGS is understated by unallocated cost. */
  cogsUnderstatedCount: number;
  /** Investments whose realized profit rests on a provisional allocation. */
  costProvisionalCount: number;
  /** Supplier batches by allocation status. */
  allocationStatusCounts: Record<"unallocated" | "provisional" | "finalized" | "locked", number>;
  /** Break-even duration stats per basis (recovered investments with a valid start date only). */
  breakEven: Record<BreakEvenBasis, DurationStats>;
  /** Investments with no received date recorded. */
  missingReceivedCount: number;
  purchaseToReceived: DurationStats;
  /** Listing preparation: received → listed, per unit. */
  receivedToListed: DurationStats;
  /** Selling time: listed → sold, per unit. */
  listedToSold: DurationStats;
  purchaseToSold: DurationStats;
  receivedToSold: DurationStats;
  itemsHistoricallyListed: number;
  itemsSoldListed: number;
  itemsSoldWithoutListing: number;
  listingCompletionPct: number | null;
  listedSellThroughPct: number | null;
  unlistedCostCents: Cents;
  listedUnsoldCostCents: Cents;
  unlistedAge: DurationStats;
  listingAge: DurationStats;
}

export function aggregate(list: InvestmentSummary[]): AggregateMetrics {
  const live = list.filter((i) => !i.archived && i.investmentCents > 0);
  const sum = (f: (i: InvestmentSummary) => number) => live.reduce((s, i) => s + f(i), 0);
  const invested = sum((i) => i.investmentCents);
  const proceeds = sum((i) => i.netProceedsCents);
  const realizedMerch = sum((i) => i.realizedMerchandiseCents);
  const grossProfit = sum((i) => i.realizedGrossProfitCents);
  const contribution = sum((i) => i.realizedContributionCents);
  const cogs = sum((i) => i.realizedCogsCents);
  const written = sum((i) => i.writtenOffCents);
  const purchased = sum((i) => i.itemsPurchased);
  const sold = sum((i) => i.itemsSold);
  const recovered = live.filter((i) => i.recovery.firstBreakEvenDate);
  const be = recovered.map((i) => i.recovery.daysPurchaseToBreakEven).filter((d): d is number => d !== null);
  const dts = live.flatMap((i) => i.daysToSell);
  const margins = live.map((i) => i.realizedGrossMarginPct).filter((m): m is number => m !== null);
  return {
    investments: live.length,
    capitalInvestedCents: invested,
    itemsPurchased: purchased,
    itemsLinked: sum((i) => i.itemsLinked),
    itemsUnlisted: sum((i) => i.itemsUnlisted),
    itemsSold: sold,
    sellThroughPct: purchased > 0 ? (sold / purchased) * 100 : null,
    grossMerchandiseCents: sum((i) => i.grossMerchandiseCents),
    realizedMerchandiseCents: realizedMerch,
    adjustedMerchandiseCents: sum((i) => i.adjustedMerchandiseCents),
    realizedBufferCents: sum((i) => i.realizedBufferCents),
    adjustedInvestmentRecoveryPct: invested > 0 ? (sum((i) => i.adjustedMerchandiseCents) / invested) * 100 : null,
    netProceedsCents: proceeds,
    realizedCogsCents: cogs,
    realizedGrossProfitCents: grossProfit,
    realizedGrossMarginPct: pctOf(grossProfit, realizedMerch),
    realizedContributionCents: contribution,
    realizedContributionMarginPct: pctOf(contribution, realizedMerch),
    realizedRoiPct: pctOf(contribution, cogs + written),
    remainingCostCents: sum((i) => i.remainingCostCents),
    heldCapitalCents: sum((i) => i.heldCapitalCents),
    pendingSellingExpenseCents: sum((i) => i.pendingSellingExpenseCents),
    itemsUnlinked: sum((i) => i.itemsUnlinked),
    linkingCompletionPct: purchased > 0 ? (sum((i) => i.itemsLinked) / purchased) * 100 : null,
    itemsCostPending: sum((i) => i.itemsCostPending),
    remainingToRecoverCents: sum((i) => i.recovery.remainingCents),
    capitalRecoveryPct: pctOf(proceeds, invested),
    recoveredCount: live.filter((i) => i.recovery.recovered).length,
    unrecoveredCount: live.filter((i) => !i.recovery.recovered).length,
    reversedCount: live.filter((i) => i.recovery.status === "reversed").length,
    avgDaysToBreakEven: mean(be),
    medianDaysToBreakEven: median(be),
    unrecoveredAges: live.filter((i) => !i.recovery.recovered).map((i) => i.recovery.ageDays).filter((d): d is number => d !== null),
    avgDaysToSell: mean(dts),
    medianDaysToSell: median(dts),
    medianInvestmentMarginPct: median(margins),
    projectedRetailCents: sum((i) => i.projectedRetailCents),
    projectedContributionCents: sum((i) => i.projectedContributionCents),
    writtenOffCents: written,
    unallocatedCents: sum((i) => i.unallocatedCents),
    cogsUnderstatedCount: live.filter((i) => i.cogsUnderstated).length,
    costProvisionalCount: live.filter((i) => i.costProvisional).length,
    allocationStatusCounts: (["unallocated", "provisional", "finalized", "locked"] as const).reduce(
      (acc, k) => ({ ...acc, [k]: live.filter((i) => i.allocation?.status === k).length }),
      { unallocated: 0, provisional: 0, finalized: 0, locked: 0 }
    ),
    breakEven: Object.fromEntries(BREAK_EVEN_BASES.map((b) => [b, breakEvenStats(live.map((i) => i.recovery), b)])) as Record<BreakEvenBasis, DurationStats>,
    missingReceivedCount: live.filter((i) => !i.receivedDate).length,
    purchaseToReceived: durationStats(live.map((i) => (i.receivedDate && i.purchaseDate ? daysBetween(i.purchaseDate, i.receivedDate) : "missing"))),
    receivedToListed: durationStats(live.flatMap((i) => i.unitDurations.receivedToListed)),
    listedToSold: durationStats(live.flatMap((i) => i.unitDurations.listedToSold)),
    purchaseToSold: durationStats(live.flatMap((i) => i.unitDurations.purchaseToSold)),
    receivedToSold: durationStats(live.flatMap((i) => i.unitDurations.receivedToSold)),
    itemsHistoricallyListed: sum((i) => i.itemsHistoricallyListed),
    itemsSoldListed: sum((i) => i.itemsSoldListed),
    itemsSoldWithoutListing: sum((i) => i.itemsSoldWithoutListing),
    listingCompletionPct: purchased > 0 ? (sum((i) => i.itemsHistoricallyListed) / purchased) * 100 : null,
    listedSellThroughPct: sum((i) => i.itemsHistoricallyListed) > 0 ? (sum((i) => i.itemsSoldListed) / sum((i) => i.itemsHistoricallyListed)) * 100 : null,
    unlistedCostCents: sum((i) => i.unlistedCostCents),
    listedUnsoldCostCents: sum((i) => i.listedUnsoldCostCents),
    unlistedAge: durationStats(live.flatMap((i) => i.unlistedAges)),
    listingAge: durationStats(live.flatMap((i) => i.listingAges)),
  };
}

export interface CategoryMetrics {
  category: string;
  items: number;
  sold: number;
  sellThroughPct: number | null;
  costCents: Cents;
  realizedMerchandiseCents: Cents;
  realizedGrossProfitCents: Cents;
  realizedGrossMarginPct: number | null;
  medianDaysToSell: number | null;
  remainingCostCents: Cents;
}

/** Per-item comparison by product category (units, not investments). */
export function byCategory(items: ComputedItem[]): CategoryMetrics[] {
  const groups = new Map<string, ComputedItem[]>();
  for (const i of items) {
    if (i.archived) continue;
    const k = i.category ?? "uncategorized";
    const l = groups.get(k);
    if (l) l.push(i); else groups.set(k, [i]);
  }
  return [...groups.entries()].map(([category, list]) => {
    const sold = list.filter((i) => i.status === "sold");
    const merch = list.reduce((s, i) => s + i.realizedMerchandiseCents, 0);
    const gp = list.reduce((s, i) => s + i.realizedGrossProfitCents, 0);
    return {
      category,
      items: list.length,
      sold: sold.length,
      sellThroughPct: (sold.length / list.length) * 100,
      costCents: list.reduce((s, i) => s + i.landedCents, 0),
      realizedMerchandiseCents: merch,
      realizedGrossProfitCents: gp,
      realizedGrossMarginPct: pctOf(gp, merch),
      medianDaysToSell: median(sold.map((i) => i.daysToSell).filter((d): d is number => d !== null)),
      remainingCostCents: list.filter((i) => isUnsoldHeld(i.status)).reduce((s, i) => s + i.landedCents, 0),
    };
  }).sort((a, b) => b.costCents - a.costCents);
}

export interface AgingReport {
  unsoldItems: number;
  unsoldCostCents: Cents;
  unlistedCostCents: Cents;
  listedUnsoldCostCents: Cents;
  unlistedCount: number;
  listedUnsoldCount: number;
  avgAgeDays: number | null;
  medianAgeDays: number | null;
  byPurchaseAge: Array<{ key: AgingBucketKey; label: string; count: number; costCents: Cents; itemIds: string[] }>;
  byListingAge: Array<{ key: AgingBucketKey; label: string; count: number; costCents: Cents; itemIds: string[] }>;
  /** Listed > 90 days without a sale, highest cost first. */
  stagnantItemIds: string[];
  /** Purchased > 30 days ago and still not listed. */
  unlistedAgingItemIds: string[];
}

export function agingReport(items: ComputedItem[]): AgingReport {
  const held = items.filter((i) => !i.archived && isUnsoldHeld(i.status));
  const bucketize = (pick: (i: ComputedItem) => number | null) =>
    AGING_BUCKETS.map((b) => {
      const inB = held.filter((i) => agingBucket(pick(i)) === b.key);
      return { key: b.key, label: b.label, count: inB.length, costCents: inB.reduce((s, i) => s + i.capitalCents, 0), itemIds: inB.map((i) => i.id) };
    });
  const unlisted = held.filter((i) => UNLISTED.has(i.status));
  const listed = held.filter((i) => !UNLISTED.has(i.status));
  const ages = held.map((i) => i.daysSincePurchase).filter((d): d is number => d !== null);
  return {
    unsoldItems: held.length,
    // Capital basis: allocated cost + share of unallocated cost for units still pending allocation.
    unsoldCostCents: held.reduce((s, i) => s + i.capitalCents, 0),
    unlistedCostCents: unlisted.reduce((s, i) => s + i.capitalCents, 0),
    listedUnsoldCostCents: listed.reduce((s, i) => s + i.capitalCents, 0),
    unlistedCount: unlisted.length,
    listedUnsoldCount: listed.length,
    avgAgeDays: mean(ages),
    medianAgeDays: median(ages),
    byPurchaseAge: bucketize((i) => i.daysSincePurchase),
    byListingAge: bucketize((i) => i.daysSinceListing),
    stagnantItemIds: listed.filter((i) => (i.daysSinceListing ?? 0) > 90).sort((a, b) => b.capitalCents - a.capitalCents).map((i) => i.id),
    unlistedAgingItemIds: unlisted.filter((i) => (i.daysSincePurchase ?? 0) > 30).sort((a, b) => b.capitalCents - a.capitalCents).map((i) => i.id),
  };
}

// ── Trips ──────────────────────────────────────────────────────────────────

export interface TripSummary {
  trip: RawTrip;
  investmentIds: string[];
  individualInvestmentCents: Cents;
  batchInvestmentCents: Cents;
  directAcquisitionCents: Cents;
  inventoryInvestmentCents: Cents;
  /** business_expenses linked to the trip, business-use portion only. */
  travelExpenseCents: Cents;
  personalPortionCents: Cents;
  totalTripInvestmentCents: Cents;
  metrics: AggregateMetrics;
  inventoryRecovery: RecoveryResult;
  fullTripRecovery: RecoveryResult;
  /** Contribution after trip expenses ÷ total trip investment. */
  tripRoiPct: number | null;
  expenseTypes: Record<string, Cents>;
}

export function computeTrips(
  trips: RawTrip[],
  investments: InvestmentSummary[],
  items: ComputedItem[],
  tripExpenses: RawTripExpense[],
  today: string
): TripSummary[] {
  const itemById = new Map(items.map((i) => [i.id, i]));
  return trips.map((trip) => {
    const inv = investments.filter((i) => i.tripId === trip.id && !i.archived);
    const exps = tripExpenses.filter((e) => e.sourcing_trip_id === trip.id);
    const travel = exps.reduce((s, e) => s + c(e.deductible_amount_usd ?? e.amount_usd), 0);
    const personal = exps.reduce((s, e) => s + c(e.amount_usd), 0) - travel;
    const expenseTypes: Record<string, Cents> = {};
    for (const e of exps) {
      const k = e.trip_expense_type ?? "other";
      expenseTypes[k] = (expenseTypes[k] ?? 0) + c(e.deductible_amount_usd ?? e.amount_usd);
    }
    const inventoryCents = inv.reduce((s, i) => s + i.investmentCents, 0);
    const tripItems = inv.flatMap((i) => i.itemIds.map((id) => itemById.get(id)).filter((x): x is ComputedItem => !!x));
    const events = recoveryEventsFor(tripItems);
    const units = tripItems.filter((i) => !i.archived).map((i) => i.firstSaleDate);
    const metrics = aggregate(inv);
    const purchaseDate = trip.start_date ?? inv.map((i) => i.purchaseDate).filter((d): d is string => !!d).sort()[0] ?? null;
    const available = inv.map((i) => i.availableDate).filter((d): d is string => !!d).sort()[0] ?? null;
    const base = { purchaseDate, availableDate: available, events, unitFirstSaleDates: units, today };
    return {
      trip,
      investmentIds: inv.map((i) => i.key),
      individualInvestmentCents: inv.filter((i) => i.method === "individual").reduce((s, i) => s + i.investmentCents, 0),
      batchInvestmentCents: inv.filter((i) => i.method !== "individual").reduce((s, i) => s + i.investmentCents, 0),
      directAcquisitionCents: tripItems.reduce((s, i) => s + i.directCapCents + i.sharedCents, 0),
      inventoryInvestmentCents: inventoryCents,
      travelExpenseCents: travel,
      personalPortionCents: personal,
      totalTripInvestmentCents: inventoryCents + travel,
      metrics,
      inventoryRecovery: computeRecovery({ ...base, investmentCents: inventoryCents }),
      fullTripRecovery: computeRecovery({ ...base, investmentCents: inventoryCents + travel }),
      tripRoiPct: pctOf(metrics.realizedContributionCents - travel, inventoryCents + travel),
      expenseTypes,
    };
  });
}

// ── Reconciliation ─────────────────────────────────────────────────────────

export interface CostReconciliation {
  investmentCents: Cents;
  soldCents: Cents;
  heldCents: Cents;
  disposedCents: Cents;
  unallocatedCents: Cents;
  /** investment − (sold + held + disposed + unallocated). 0 when everything is accounted for. */
  differenceCents: Cents;
}

/** Every acquisition dollar must land in exactly one bucket. */
export function reconcileCosts(inv: InvestmentSummary, items: ComputedItem[]): CostReconciliation {
  const active = items.filter((i) => !i.archived && inv.itemIds.includes(i.id));
  const sold = active.filter((i) => i.status === "sold").reduce((s, i) => s + i.landedCents, 0);
  const held = active.filter((i) => isUnsoldHeld(i.status)).reduce((s, i) => s + i.landedCents, 0);
  const disposed = active.filter((i) => DISPOSED.has(i.status)).reduce((s, i) => s + i.landedCents, 0);
  return {
    investmentCents: inv.investmentCents,
    soldCents: sold,
    heldCents: held,
    disposedCents: disposed,
    unallocatedCents: inv.unallocatedCents,
    differenceCents: inv.investmentCents - sold - held - disposed - inv.unallocatedCents,
  };
}
