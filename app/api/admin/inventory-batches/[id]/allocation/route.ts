/**
 * Allocation status & settings for a supplier batch.
 *
 * GET   → current status, what a recalculation would do, recent history.
 * PATCH { action: "finalize" | "lock" | "unlock" | "reopen", reason? }
 *       { strategy?, default_reference_price_usd? }   (settings)
 *
 *   finalize  provisional → finalized; requires the full cost allocated
 *             (nothing reserved for unrecorded items or missing prices)
 *   lock      finalized → locked (frozen for historical reporting)
 *   unlock    locked → finalized (reason required)
 *   reopen    finalized/locked → provisional (reason required)
 * Every change writes an inventory_allocation_runs row.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { MISSING_PRICE_STRATEGIES } from "@/lib/inventory-investments/allocation";
import { AllocationSchemaMissingError, allocationSummary, loadAllocationInputs } from "@/lib/inventory-investments/allocation-load";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  try {
    const summary = await allocationSummary(id);
    if (!summary) return NextResponse.json({ error: "Not found." }, { status: 404 });
    const { data: history } = await supabaseAdmin.from("inventory_allocation_runs")
      .select("id, action, status_before, status_after, strategy, allocated_cents, affects_sold, reason, created_at")
      .eq("batch_id", id).order("created_at", { ascending: false }).limit(20);
    return NextResponse.json({ ...summary, history: history ?? [] });
  } catch (e) {
    if (e instanceof AllocationSchemaMissingError) return NextResponse.json({ error: e.message }, { status: 503 });
    throw e;
  }
}

const TRANSITIONS: Record<string, { from: string[]; to: string; needsReason: boolean }> = {
  finalize: { from: ["provisional"], to: "finalized", needsReason: false },
  lock: { from: ["finalized"], to: "locked", needsReason: false },
  unlock: { from: ["locked"], to: "finalized", needsReason: true },
  reopen: { from: ["finalized", "locked"], to: "provisional", needsReason: true },
};

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  let loaded;
  try { loaded = await loadAllocationInputs(id); } catch (e) {
    if (e instanceof AllocationSchemaMissingError) return NextResponse.json({ error: e.message }, { status: 503 });
    throw e;
  }
  if (!loaded) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const { meta } = loaded;
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";

  if (typeof body.action === "string") {
    const t = TRANSITIONS[body.action];
    if (!t) return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    if (!t.from.includes(meta.status)) return NextResponse.json({ error: `Can't ${body.action} an allocation that is ${meta.status}.` }, { status: 409 });
    if (t.needsReason && !reason) return NextResponse.json({ error: "A reason is required." }, { status: 400 });
    if (body.action === "finalize") {
      const summary = await allocationSummary(id);
      const allocated = summary?.currentAllocatedCents ?? 0;
      if (allocated !== meta.totalCents) {
        return NextResponse.json({ error: `Only ${(allocated / 100).toFixed(2)} of ${(meta.totalCents / 100).toFixed(2)} is allocated. Record missing items and give unpriced items a reference price first.` }, { status: 409 });
      }
    }
    const patch: Record<string, unknown> = { allocation_status: t.to, updated_at: new Date().toISOString() };
    if (t.to === "finalized" && body.action === "finalize") patch.allocation_finalized_at = new Date().toISOString();
    const { error } = await supabaseAdmin.from("inventory_batches").update(patch).eq("id", id).eq("allocation_status", meta.status);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    await supabaseAdmin.from("inventory_allocation_runs").insert({ batch_id: id, action: body.action, status_before: meta.status, status_after: t.to, reason: reason || null, total_cost_cents: meta.totalCents });
    return NextResponse.json({ ok: true, status: t.to });
  }

  const update: Record<string, unknown> = {};
  if ("strategy" in body) {
    if (!MISSING_PRICE_STRATEGIES.some((s) => s.value === body.strategy)) return NextResponse.json({ error: "Unknown strategy." }, { status: 400 });
    update.missing_price_strategy = body.strategy;
  }
  if ("default_reference_price_usd" in body) {
    const v = body.default_reference_price_usd;
    if (v === null || v === "") update.default_reference_price_usd = null;
    else {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return NextResponse.json({ error: "Default reference price must be positive." }, { status: 400 });
      update.default_reference_price_usd = Math.round(n * 100) / 100;
    }
  }
  if (Object.keys(update).length === 0) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
  const { error } = await supabaseAdmin.from("inventory_batches").update(update).eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await supabaseAdmin.from("inventory_allocation_runs").insert({ batch_id: id, action: "settings", status_before: meta.status, status_after: meta.status, strategy: (update.missing_price_strategy as string) ?? meta.strategy, reason: reason || null });
  return NextResponse.json({ ok: true });
}
