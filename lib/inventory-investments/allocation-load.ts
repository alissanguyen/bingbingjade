/**
 * Server-side inputs for supplier-batch allocation (admin callers only).
 * Reads units + product list prices; the pure planner does the math.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { toCents } from "./money";
import { planAllocation, type AllocationPlan, type AllocationSettings, type AllocationStatus, type AllocationUnit, type MissingPriceStrategy } from "./allocation";

export interface BatchAllocationMeta {
  id: string;
  name: string;
  sourcingType: string;
  totalCents: number;
  itemCount: number | null;
  status: AllocationStatus;
  strategy: MissingPriceStrategy;
  defaultReferenceCents: number | null;
  calculatedAt: string | null;
  finalizedAt: string | null;
  inputHash: string | null;
  purchaseDate: string | null;
  receivedDate: string | null;
}

export class AllocationSchemaMissingError extends Error {}

export async function loadAllocationInputs(batchId: string): Promise<{ meta: BatchAllocationMeta; units: AllocationUnit[] } | null> {
  const { data: b, error } = await supabaseAdmin
    .from("inventory_batches")
    .select("id, name, sourcing_type, total_batch_cost_usd, item_count, allocation_status, missing_price_strategy, default_reference_price_usd, allocation_calculated_at, allocation_finalized_at, allocation_input_hash, purchase_date, received_date")
    .eq("id", batchId)
    .maybeSingle();
  if (error) {
    if (error.code === "42703") throw new AllocationSchemaMissingError("Run supabase/migration_136.sql to enable allocation previews.");
    throw new Error(error.message);
  }
  if (!b) return null;
  const { data: rows, error: e2 } = await supabaseAdmin
    .from("inventory_batch_items")
    .select("id, product_id, item_name, certificate_id, allocation_method, assigned_inventory_cost_usd, item_expense_usd, planned_retail_price_usd, allocation_reference_price_usd, original_reference_price_usd, allocation_locked, created_at")
    .eq("batch_id", batchId)
    .is("archived_at", null)
    .order("created_at");
  if (e2) throw new Error(e2.message);
  const pids = (rows ?? []).map((r) => r.product_id).filter((p): p is string => !!p);
  type ProdRow = { id: string; name: string; status: string; price_display_usd: number | null; sale_price_usd: number | null; base_price_usd?: number | null; sale_base_price_usd?: number | null };
  let prods: ProdRow[] = [];
  if (pids.length) {
    const withBase = await supabaseAdmin.from("products").select("id, name, status, price_display_usd, sale_price_usd, base_price_usd, sale_base_price_usd").in("id", pids);
    prods = (withBase.error
      ? (await supabaseAdmin.from("products").select("id, name, status, price_display_usd, sale_price_usd").in("id", pids)).data
      : withBase.data) as ProdRow[] ?? [];
  }
  const byId = new Map((prods ?? []).map((p) => [p.id, p]));
  const units: AllocationUnit[] = (rows ?? []).map((r, i) => {
    const p = r.product_id ? byId.get(r.product_id) : undefined;
    return {
      id: r.id,
      label: r.item_name ?? p?.name ?? (r.certificate_id ? `Cert ${r.certificate_id}` : `Item ${i + 1}`),
      certificateId: r.certificate_id,
      productName: p?.name ?? null,
      method: r.allocation_method,
      assignedCents: toCents(r.assigned_inventory_cost_usd) ?? 0,
      locked: !!r.allocation_locked,
      sold: p?.status === "sold",
      manualReferenceCents: toCents(r.allocation_reference_price_usd),
      originalReferenceCents: toCents(r.original_reference_price_usd),
      // Allocation weight: preserved base selling price (excludes the embedded
      // pricing buffer and rounding); legacy listings have no base → retail.
      listPriceCents: toCents(p?.base_price_usd ?? p?.price_display_usd),
      plannedRetailCents: toCents(r.planned_retail_price_usd),
      currentPriceCents: p ? toCents(p.status === "on_sale" && p.sale_price_usd ? p.sale_price_usd : p.price_display_usd) : null,
      sellingExpenseCents: toCents(r.item_expense_usd) ?? 0,
    };
  });
  return {
    meta: {
      id: b.id, name: b.name, sourcingType: b.sourcing_type, totalCents: toCents(b.total_batch_cost_usd) ?? 0, itemCount: b.item_count,
      status: b.allocation_status, strategy: b.missing_price_strategy, defaultReferenceCents: toCents(b.default_reference_price_usd),
      calculatedAt: b.allocation_calculated_at, finalizedAt: b.allocation_finalized_at, inputHash: b.allocation_input_hash,
      purchaseDate: b.purchase_date, receivedDate: b.received_date,
    },
    units,
  };
}

export function settingsFor(meta: BatchAllocationMeta, units: AllocationUnit[], overrides: Partial<AllocationSettings> = {}): AllocationSettings {
  return {
    totalCents: meta.totalCents,
    purchasedUnits: Math.max(meta.itemCount ?? 0, units.length),
    strategy: meta.strategy,
    defaultReferenceCents: meta.defaultReferenceCents,
    recalculateSold: false,
    ...overrides,
  };
}

export interface AllocationSummary {
  status: AllocationStatus;
  plan: AllocationPlan;
  /** Allocation as saved now (not the proposal). */
  currentAllocatedCents: number;
  recalcRecommended: boolean;
  calculatedAt: string | null;
}

/** Current state + what a recalculation would do now. */
export async function allocationSummary(batchId: string): Promise<AllocationSummary | null> {
  const loaded = await loadAllocationInputs(batchId);
  if (!loaded) return null;
  const { meta, units } = loaded;
  const plan = planAllocation(units, settingsFor(meta, units));
  return {
    status: meta.status,
    plan,
    currentAllocatedCents: units.reduce((t, u) => t + u.assignedCents, 0),
    // Same rule as the engine (load.ts attachAllocationInfo).
    recalcRecommended: meta.status !== "locked" && meta.status !== "finalized" && (meta.inputHash
      ? meta.inputHash !== plan.inputHash
      : units.length > 0 && units.reduce((t, u) => t + u.assignedCents, 0) !== meta.totalCents),
    calculatedAt: meta.calculatedAt,
  };
}
