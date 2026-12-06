/**
 * Supplier-batch proportional cost allocation (the existing "Calculate
 * Allocated Cost" workflow), made reconcilable.
 *
 *   pool = batch total − cost already assigned to non-proportional units
 *          (manual / equal / legacy keep their own numbers)
 *   each proportional unit's share = pool × its price ÷ Σ prices
 *
 * Price = linked product's effective price (sale price when on sale), or
 * the unit's planned retail price when it isn't listed yet. A unit with
 * neither has no allocation input: by default the calculation stops and
 * reports those units rather than quietly loading the whole pool onto the
 * priced ones. `allowPartial` is the explicit opt-in to the old behaviour
 * (priced units share the pool, unpriced units stay pending at $0).
 *
 * Largest-remainder rounding: shares always sum to the pool exactly.
 */

import { allocateCents, type Cents } from "./money";

export interface AllocationUnit {
  id: string;
  method: string;
  assignedCents: Cents;
  priceCents: Cents | null;
  label: string;
}

export type AllocationResult =
  | { ok: true; poolCents: Cents; updates: { id: string; cents: Cents }[]; pendingIds: string[] }
  | { ok: false; reason: "no_proportional" | "unpriced" | "no_prices"; poolCents: Cents; unpriced: { id: string; label: string }[] };

export function allocateProportional(totalCents: Cents, units: AllocationUnit[], allowPartial = false): AllocationResult {
  const proportional = units.filter((u) => u.method === "proportional");
  const fixedAssigned = units.filter((u) => u.method !== "proportional").reduce((s, u) => s + Math.max(0, u.assignedCents), 0);
  const poolCents = Math.max(0, totalCents - fixedAssigned);
  if (proportional.length === 0) return { ok: false, reason: "no_proportional", poolCents, unpriced: [] };

  const priced = proportional.filter((u) => u.priceCents !== null && u.priceCents > 0);
  const unpriced = proportional.filter((u) => !(u.priceCents !== null && u.priceCents > 0));
  if (priced.length === 0) return { ok: false, reason: "no_prices", poolCents, unpriced: unpriced.map((u) => ({ id: u.id, label: u.label })) };
  if (unpriced.length > 0 && !allowPartial) return { ok: false, reason: "unpriced", poolCents, unpriced: unpriced.map((u) => ({ id: u.id, label: u.label })) };

  const shares = allocateCents(poolCents, priced.map((u) => u.priceCents as number));
  return {
    ok: true,
    poolCents,
    updates: [
      ...priced.map((u, i) => ({ id: u.id, cents: shares[i] })),
      // Explicit partial: unpriced units are set to $0 = still pending.
      ...unpriced.map((u) => ({ id: u.id, cents: 0 })),
    ],
    pendingIds: unpriced.map((u) => u.id),
  };
}
