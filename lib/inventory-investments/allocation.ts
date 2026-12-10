/**
 * Supplier-batch acquisition-cost allocation — hybrid (manual + equal +
 * proportional), deterministic, reconciled to the cent. Pure: the preview,
 * the apply route, the batch list and the analytics all run this same code.
 *
 * Calculation order
 *   1. Fixed costs are reserved first and never changed:
 *        • manual / legacy items (their entered cost)
 *        • locked items
 *        • sold items that already carry a cost (unless the admin explicitly
 *          chooses "recalculate sold items" — an audited correction)
 *      If fixed costs exceed the batch cost the plan is rejected.
 *   2. Pool = batch cost − fixed costs.
 *   3. The pool is split by weight (largest-remainder rounding, exact) across:
 *        • proportional items — weight = allocation reference price
 *        • equal items        — weight = the neutral weight (mean of the
 *                               proportional weights; 1 if there are none),
 *                               so equal items are equal to each other and
 *                               sized like a typical item in the batch
 *        • unrecorded units   — purchased (item_count) but not entered yet;
 *                               weighted like a missing-price item. Their
 *                               share is RESERVED at batch level, never
 *                               handed to recorded items.
 *      In an all-Equal batch this reduces to batch cost ÷ purchased units.
 *   4. Allocated + reserved (unrecorded) + reserved (missing inputs) = batch cost.
 *
 * Reference price hierarchy (proportional items)
 *   1 manual allocation reference → 2 preserved original retail (or the
 *   product's list price, never the sale price) → 3 planned retail →
 *   4 batch estimate per the missing-price strategy → 5 equal fallback when
 *   no item in the batch has any price.
 */

import { allocateCents, type Cents } from "./money";
import { median as medianOf } from "./recovery";

export type AllocationMethod = "proportional" | "equal" | "manual" | "legacy";
export type MissingPriceStrategy = "average" | "median" | "default_price" | "individual" | "equal" | "leave_unallocated";
export type AllocationStatus = "unallocated" | "provisional" | "finalized" | "locked";
export type ReferenceSource =
  | "manual_reference" | "original_retail" | "planned_retail" | "batch_average" | "batch_median"
  | "batch_default" | "equal_fallback" | "equal_method" | "fixed";

export const MISSING_PRICE_STRATEGIES: { value: MissingPriceStrategy; label: string }[] = [
  { value: "average", label: "Use average known reference price (default)" },
  { value: "median", label: "Use median known reference price" },
  { value: "default_price", label: "Use a default reference price I set" },
  { value: "individual", label: "I'll enter reference prices individually" },
  { value: "equal", label: "Equal split when the batch has no prices" },
  { value: "leave_unallocated", label: "Leave unpriced items unallocated" },
];

export const REFERENCE_SOURCE_LABEL: Record<ReferenceSource, string> = {
  manual_reference: "Manual reference",
  original_retail: "Original retail price",
  planned_retail: "Planned retail price",
  batch_average: "Estimated: batch average",
  batch_median: "Estimated: batch median",
  batch_default: "Estimated: default price",
  equal_fallback: "Equal fallback",
  equal_method: "Equal method",
  fixed: "Fixed cost",
};

const ESTIMATED: ReadonlySet<ReferenceSource> = new Set(["batch_average", "batch_median", "batch_default", "equal_fallback"]);

export interface AllocationUnit {
  id: string;
  label: string;
  certificateId: string | null;
  productName: string | null;
  method: string;
  assignedCents: Cents;
  locked: boolean;
  sold: boolean;
  manualReferenceCents: Cents | null;
  /** Preserved original retail (stored the first time an allocation used it). */
  originalReferenceCents: Cents | null;
  /** Product list price — NOT the sale price. */
  listPriceCents: Cents | null;
  plannedRetailCents: Cents | null;
  /** Current customer price (sale price if on sale) — display only, never a weight. */
  currentPriceCents: Cents | null;
  sellingExpenseCents: Cents;
}

export interface AllocationSettings {
  totalCents: Cents;
  /** inventory_batches.item_count — purchased units, recorded or not. */
  purchasedUnits: number;
  strategy: MissingPriceStrategy;
  defaultReferenceCents: Cents | null;
  recalculateSold: boolean;
}

export type UnitRole = "manual" | "locked" | "preserved_sold" | "distributed" | "reserved_missing";

export interface PlannedItem {
  id: string;
  label: string;
  certificateId: string | null;
  productName: string | null;
  method: AllocationMethod;
  role: UnitRole;
  referenceCents: Cents | null;
  referenceSource: ReferenceSource;
  /** List price to persist as the preserved original reference, when first used. */
  persistOriginalCents: Cents | null;
  currentPriceCents: Cents | null;
  beforeCents: Cents;
  afterCents: Cents;
  diffCents: Cents;
  sold: boolean;
  sellingExpenseCents: Cents;
  estimated: boolean;
}

export interface AllocationPlan {
  ok: boolean;
  errors: string[];
  warnings: string[];
  totalCents: Cents;
  manualCents: Cents;
  lockedCents: Cents;
  preservedSoldCents: Cents;
  poolCents: Cents;
  equalCents: Cents;
  proportionalCents: Cents;
  reservedUnrecordedCents: Cents;
  reservedMissingCents: Cents;
  allocatedCents: Cents;
  unallocatedCents: Cents;
  roundingCents: Cents;
  unrecordedUnits: number;
  knownReferenceCount: number;
  estimatedReferenceCount: number;
  manualCount: number;
  items: PlannedItem[];
  status: Exclude<AllocationStatus, "finalized" | "locked">;
  provisionalReasons: string[];
  soldImpact: { items: number; cogsBeforeCents: Cents; cogsAfterCents: Cents; deltaCents: Cents };
  inputHash: string;
}

const normMethod = (m: string): AllocationMethod => (m === "equal" || m === "manual" || m === "legacy" ? m : "proportional");

/** Order-independent fingerprint of everything that feeds the allocation. */
export function allocationInputHash(units: AllocationUnit[], s: AllocationSettings): string {
  const parts = [...units].sort((a, b) => a.id.localeCompare(b.id)).map((u) =>
    [u.id, normMethod(u.method), u.locked ? 1 : 0, u.sold ? 1 : 0, u.manualReferenceCents, u.originalReferenceCents ?? u.listPriceCents, u.plannedRetailCents,
      normMethod(u.method) === "manual" || normMethod(u.method) === "legacy" ? u.assignedCents : ""].join(","));
  const text = `${s.totalCents}|${s.purchasedUnits}|${s.strategy}|${s.defaultReferenceCents}|${parts.join(";")}`;
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function planAllocation(units: AllocationUnit[], s: AllocationSettings): AllocationPlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const total = Math.max(0, Math.round(s.totalCents));

  // ── 1. Fixed costs ─────────────────────────────────────────────────────
  const role = (u: AllocationUnit): UnitRole => {
    const m = normMethod(u.method);
    if (u.locked) return "locked";
    if (m === "manual" || m === "legacy") return "manual";
    if (u.sold && u.assignedCents > 0 && !s.recalculateSold) return "preserved_sold";
    return "distributed";
  };
  const roles = new Map(units.map((u) => [u.id, role(u)]));
  const sumRole = (r: UnitRole) => units.filter((u) => roles.get(u.id) === r).reduce((t, u) => t + u.assignedCents, 0);
  const manualCents = sumRole("manual");
  const lockedCents = sumRole("locked");
  const preservedSoldCents = sumRole("preserved_sold");
  const fixed = manualCents + lockedCents + preservedSoldCents;

  const zeroManual = units.filter((u) => roles.get(u.id) === "manual" && u.assignedCents <= 0);
  if (zeroManual.length) errors.push(`${zeroManual.length} manual item${zeroManual.length === 1 ? " has" : "s have"} no cost entered. Enter a cost or switch the method.`);
  if (fixed > total) errors.push(`Manual, locked and kept costs total ${(fixed / 100).toFixed(2)}, which is more than the batch cost of ${(total / 100).toFixed(2)}.`);
  const pool = Math.max(0, total - fixed);

  // ── 2. Reference prices ────────────────────────────────────────────────
  const distributed = units.filter((u) => roles.get(u.id) === "distributed");
  const proportional = distributed.filter((u) => normMethod(u.method) === "proportional");
  const known = new Map<string, { cents: Cents; source: ReferenceSource; persist: Cents | null }>();
  for (const u of proportional) {
    if (u.manualReferenceCents && u.manualReferenceCents > 0) known.set(u.id, { cents: u.manualReferenceCents, source: "manual_reference", persist: null });
    else if (u.originalReferenceCents && u.originalReferenceCents > 0) known.set(u.id, { cents: u.originalReferenceCents, source: "original_retail", persist: null });
    else if (u.listPriceCents && u.listPriceCents > 0) known.set(u.id, { cents: u.listPriceCents, source: "original_retail", persist: u.listPriceCents });
    else if (u.plannedRetailCents && u.plannedRetailCents > 0) known.set(u.id, { cents: u.plannedRetailCents, source: "planned_retail", persist: null });
  }
  const knownValues = [...known.values()].map((k) => k.cents);
  const unrecorded = Math.max(0, s.purchasedUnits - units.length);
  const noPrices = knownValues.length === 0;

  // Estimate used for items (and unrecorded units) with no reference price.
  let estimate: { cents: Cents; source: ReferenceSource; reserve: boolean };
  const avg = knownValues.length ? Math.round(knownValues.reduce((a, b) => a + b, 0) / knownValues.length) : 0;
  switch (s.strategy) {
    case "median":
      estimate = noPrices ? { cents: 1, source: "equal_fallback", reserve: false } : { cents: Math.round(medianOf(knownValues) ?? avg), source: "batch_median", reserve: false };
      break;
    case "default_price":
      if (!s.defaultReferenceCents) errors.push("Set a default reference price for items without a price.");
      estimate = { cents: s.defaultReferenceCents ?? 1, source: "batch_default", reserve: false };
      break;
    case "individual":
    case "leave_unallocated":
      // Still sized (so priced items get the share they'd get anyway), but held back.
      estimate = { cents: noPrices ? 1 : avg, source: noPrices ? "equal_fallback" : "batch_average", reserve: true };
      break;
    case "equal":
    case "average":
    default:
      estimate = noPrices ? { cents: 1, source: "equal_fallback", reserve: false } : { cents: avg, source: "batch_average", reserve: false };
  }
  // With no prices at all, proportional items fall back to equal weights.
  if (noPrices && !estimate.reserve) estimate = { cents: 1, source: "equal_fallback", reserve: false };

  const propWeights = proportional.map((u) => known.get(u.id)?.cents ?? estimate.cents);
  const neutral = propWeights.length ? Math.max(1, Math.round(propWeights.reduce((a, b) => a + b, 0) / propWeights.length)) : (noPrices ? 1 : avg || 1);

  // ── 3. Weighted split ──────────────────────────────────────────────────
  interface Slot { unit: AllocationUnit | null; weight: number; source: ReferenceSource; persist: Cents | null; reserve: boolean }
  const slots: Slot[] = distributed.map((u) => {
    if (normMethod(u.method) === "equal") return { unit: u, weight: noPrices ? 1 : neutral, source: "equal_method", persist: null, reserve: false };
    const k = known.get(u.id);
    if (k) return { unit: u, weight: noPrices ? 1 : k.cents, source: k.source, persist: k.persist, reserve: false };
    return { unit: u, weight: estimate.cents, source: estimate.source, persist: null, reserve: estimate.reserve };
  });
  for (let i = 0; i < unrecorded; i++) slots.push({ unit: null, weight: noPrices ? 1 : estimate.cents, source: estimate.source, persist: null, reserve: true });

  const shares = slots.length ? allocateCents(pool, slots.map((x) => x.weight)) : [];
  const sumW = slots.reduce((t, x) => t + x.weight, 0);
  const floors = sumW > 0 ? slots.reduce((t, x) => t + Math.floor((pool * x.weight) / sumW), 0) : 0;
  const rounding = slots.length ? pool - floors : 0;
  if (!slots.length && pool > 0) warnings.push("No items are open for allocation; the remaining cost stays unallocated.");

  // ── 4. Assemble ────────────────────────────────────────────────────────
  const shareById = new Map<string, { cents: Cents; slot: Slot }>();
  let reservedUnrecorded = 0, reservedMissing = 0, equalCents = 0, proportionalCents = 0;
  slots.forEach((slot, i) => {
    if (!slot.unit) { reservedUnrecorded += shares[i]; return; }
    shareById.set(slot.unit.id, { cents: shares[i], slot });
    if (slot.reserve) reservedMissing += shares[i];
    else if (slot.source === "equal_method") equalCents += shares[i];
    else proportionalCents += shares[i];
  });

  const items: PlannedItem[] = units.map((u) => {
    const r = roles.get(u.id) as UnitRole;
    const share = shareById.get(u.id);
    const reserve = !!share?.slot.reserve;
    const after = r === "distributed" ? (reserve ? 0 : share?.cents ?? 0) : u.assignedCents;
    const src: ReferenceSource = r === "distributed" ? (share?.slot.source ?? "fixed") : "fixed";
    return {
      id: u.id, label: u.label, certificateId: u.certificateId, productName: u.productName,
      method: normMethod(u.method), role: reserve ? "reserved_missing" : r,
      referenceCents: r === "distributed" ? (src === "equal_method" ? null : share?.slot.weight ?? null) : (known.get(u.id)?.cents ?? u.manualReferenceCents ?? u.originalReferenceCents ?? u.listPriceCents ?? u.plannedRetailCents),
      referenceSource: src, persistOriginalCents: r === "distributed" && !reserve ? share?.slot.persist ?? null : null,
      currentPriceCents: u.currentPriceCents, beforeCents: u.assignedCents, afterCents: after, diffCents: after - u.assignedCents,
      sold: u.sold, sellingExpenseCents: u.sellingExpenseCents, estimated: ESTIMATED.has(src),
    };
  });

  if (noPrices && proportional.length && !estimate.reserve) warnings.push("No item in this batch has a price yet, so proportional items are split equally for now (equal fallback).");
  if (unrecorded) warnings.push(`${unrecorded} purchased item${unrecorded === 1 ? " isn't" : "s aren't"} recorded yet. Their share is held back at batch level. Create the missing items to allocate it.`);
  if (reservedMissing) warnings.push("Some items have no reference price and the strategy holds their share back until you enter one.");

  const allocated = items.reduce((t, i) => t + i.afterCents, 0);
  const estimatedCount = items.filter((i) => i.estimated && i.role === "distributed").length;
  const provisionalReasons = [
    estimatedCount ? `${estimatedCount} item${estimatedCount === 1 ? " uses" : "s use"} an estimated reference price` : null,
    unrecorded ? `${unrecorded} purchased item${unrecorded === 1 ? " is" : "s are"} not recorded yet` : null,
    reservedMissing ? "some items are waiting for a reference price" : null,
  ].filter((x): x is string => !!x);

  const soldChanged = items.filter((i) => i.sold && i.diffCents !== 0);
  const cogsBefore = soldChanged.reduce((t, i) => t + i.beforeCents, 0);
  const cogsAfter = soldChanged.reduce((t, i) => t + i.afterCents, 0);

  return {
    ok: errors.length === 0,
    errors, warnings,
    totalCents: total, manualCents, lockedCents, preservedSoldCents, poolCents: pool, equalCents, proportionalCents,
    reservedUnrecordedCents: reservedUnrecorded, reservedMissingCents: reservedMissing,
    allocatedCents: allocated, unallocatedCents: total - allocated, roundingCents: rounding,
    unrecordedUnits: unrecorded, knownReferenceCount: known.size,
    estimatedReferenceCount: estimatedCount, manualCount: units.filter((u) => roles.get(u.id) === "manual").length,
    items,
    status: allocated > 0 ? "provisional" : "unallocated",
    provisionalReasons,
    soldImpact: { items: soldChanged.length, cogsBeforeCents: cogsBefore, cogsAfterCents: cogsAfter, deltaCents: cogsAfter - cogsBefore },
    inputHash: allocationInputHash(units, s),
  };
}
