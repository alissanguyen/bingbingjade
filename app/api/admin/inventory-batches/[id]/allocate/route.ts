import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { MISSING_PRICE_STRATEGIES, planAllocation, type MissingPriceStrategy } from "@/lib/inventory-investments/allocation";
import { AllocationSchemaMissingError, loadAllocationInputs, settingsFor } from "@/lib/inventory-investments/allocation-load";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/inventory-batches/[id]/allocate
 *   { mode: "preview" | "apply", strategy?, default_reference_price_usd?,
 *     recalculate_sold?, confirm_sold_changes?, reason? }
 *
 * "Calculate Allocated Cost". Supports every method (manual, equal,
 * proportional, mixed) — see lib/inventory-investments/allocation.ts.
 *
 * preview  computes the plan and returns the full item-level breakdown;
 *          nothing is saved.
 * apply    recomputes server-side (client numbers are never trusted) and
 *          writes all item costs + batch status + a history row in one
 *          database transaction (apply_inventory_allocation). Changing the
 *          cost of an already-sold item requires confirm_sold_changes and a
 *          reason. Finalized / locked allocations must be reopened first.
 *
 * Omitting mode keeps the old behaviour of applying directly (same checks).
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* empty body = apply with saved settings */ }
  const mode = body.mode === "preview" ? "preview" : "apply";

  let loaded;
  try {
    loaded = await loadAllocationInputs(id);
  } catch (e) {
    if (e instanceof AllocationSchemaMissingError) return NextResponse.json({ error: e.message }, { status: 503 });
    throw e;
  }
  if (!loaded) return NextResponse.json({ error: "Batch not found" }, { status: 404 });
  const { meta, units } = loaded;
  if (meta.sourcingType === "self_sourced_batch") {
    return NextResponse.json({ error: "Self-sourced items use their actual purchase cost — proportional allocation doesn't apply." }, { status: 400 });
  }

  const strategy = MISSING_PRICE_STRATEGIES.some((s) => s.value === body.strategy) ? (body.strategy as MissingPriceStrategy) : meta.strategy;
  const defRaw = body.default_reference_price_usd;
  const defaultReferenceCents = defRaw === undefined ? meta.defaultReferenceCents : defRaw === null || defRaw === "" ? null : Math.round(Number(defRaw) * 100);
  if (defaultReferenceCents !== null && (!Number.isFinite(defaultReferenceCents) || defaultReferenceCents <= 0)) {
    return NextResponse.json({ error: "Default reference price must be a positive amount." }, { status: 400 });
  }
  const settings = settingsFor(meta, units, { strategy, defaultReferenceCents, recalculateSold: body.recalculate_sold === true });
  const plan = planAllocation(units, settings);

  if (mode === "preview") return NextResponse.json({ plan, status: meta.status, settings: { strategy, default_reference_price_usd: defaultReferenceCents !== null ? defaultReferenceCents / 100 : null } });

  // ── apply ──
  if (meta.status === "finalized" || meta.status === "locked") {
    return NextResponse.json({ error: `This allocation is ${meta.status}. Reopen it (with a reason) before recalculating.`, code: meta.status }, { status: 409 });
  }
  if (!plan.ok) return NextResponse.json({ error: plan.errors.join(" "), plan }, { status: 400 });
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
  if (plan.soldImpact.items > 0 && (body.confirm_sold_changes !== true || !reason)) {
    return NextResponse.json({
      error: `This changes the cost of ${plan.soldImpact.items} sold item${plan.soldImpact.items === 1 ? "" : "s"}, which changes reported COGS and profit. Confirm and give a reason.`,
      code: "confirm_sold_changes", plan,
    }, { status: 409 });
  }

  // Save the chosen strategy with the allocation so later recalcs and the recalc-recommended check use it.
  if (strategy !== meta.strategy || defaultReferenceCents !== meta.defaultReferenceCents) {
    await supabaseAdmin.from("inventory_batches").update({ missing_price_strategy: strategy, default_reference_price_usd: defaultReferenceCents !== null ? defaultReferenceCents / 100 : null }).eq("id", id);
  }
  const changed = plan.items.filter((i) => i.role === "distributed" || i.role === "reserved_missing");
  const { data: runId, error } = await supabaseAdmin.rpc("apply_inventory_allocation", {
    p_batch_id: id,
    p_items: changed.map((i) => ({ id: i.id, assigned_usd: (i.afterCents / 100).toFixed(2), reference_source: i.referenceSource, original_reference_usd: i.persistOriginalCents !== null ? (i.persistOriginalCents / 100).toFixed(2) : "" })),
    p_status: plan.status,
    p_input_hash: plan.inputHash,
    p_run: {
      strategy, total_cost_cents: plan.totalCents, allocated_cents: plan.allocatedCents, reserved_unrecorded_cents: plan.reservedUnrecordedCents,
      reserved_missing_cents: plan.reservedMissingCents, rounding_cents: plan.roundingCents, affects_sold: plan.soldImpact.items > 0, reason: reason || null,
      items: plan.items.map((i) => ({ item_id: i.id, method: i.method, role: i.role, before_cents: i.beforeCents, after_cents: i.afterCents, reference_cents: i.referenceCents, reference_source: i.referenceSource, sold: i.sold })),
    },
  });
  if (error) {
    const status = /reopen it first/.test(error.message) ? 409 : 500;
    return NextResponse.json({ error: status === 409 ? "This allocation was finalized or locked meanwhile. Reopen it first." : error.message }, { status });
  }

  // Legacy response shape for older clients, plus the plan.
  return NextResponse.json({
    run_id: runId,
    plan,
    items: changed.map((i) => ({ id: i.id, assigned_inventory_cost_usd: i.afterCents / 100 })),
    pendingIds: plan.items.filter((i) => i.role === "reserved_missing").map((i) => i.id),
  });
}
