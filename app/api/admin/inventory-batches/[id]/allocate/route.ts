import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { toCents } from "@/lib/inventory-investments/money";
import { allocateProportional } from "@/lib/inventory-investments/allocation";
import { auditInventory } from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/inventory-batches/[id]/allocate[?partial=1]
 *
 * Re-calculates and saves assigned_inventory_cost_usd for every unit with
 * allocation_method = "proportional" (see lib/inventory-investments/allocation.ts).
 *
 *   pool          = total batch cost − cost assigned to non-proportional units
 *   allocated     = pool × unit price ÷ Σ proportional unit prices
 *   unit price    = effective product price (sale price when on_sale), else
 *                   the unit's planned retail price
 *
 * Units with no price (unlinked and no planned retail) stop the calculation
 * with 409 + the list of units, unless ?partial=1 explicitly asks to allocate
 * across priced units only (unpriced units stay pending at $0).
 * Manual / equal / legacy costs are never changed.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const allowPartial = req.nextUrl.searchParams.get("partial") === "1";

  const { data: batch } = await supabaseAdmin
    .from("inventory_batches")
    .select("id, total_batch_cost_usd, sourcing_type")
    .eq("id", id)
    .single();

  if (!batch) return NextResponse.json({ error: "Batch not found" }, { status: 404 });
  if (batch.sourcing_type === "self_sourced_batch") {
    return NextResponse.json({ error: "Self-sourced items use their actual purchase cost — proportional allocation doesn't apply." }, { status: 400 });
  }

  const { data: units } = await supabaseAdmin
    .from("inventory_batch_items")
    .select("id, product_id, allocation_method, assigned_inventory_cost_usd, planned_retail_price_usd, item_name, certificate_id")
    .eq("batch_id", id)
    .is("archived_at", null);

  const productIds = (units ?? []).map((u) => u.product_id).filter((p): p is string => !!p);
  const { data: products } = productIds.length
    ? await supabaseAdmin.from("products").select("id, price_display_usd, sale_price_usd, status").in("id", productIds)
    : { data: [] as { id: string; price_display_usd: number | null; sale_price_usd: number | null; status: string }[] };
  const priceMap = new Map((products ?? []).map((p) => [
    p.id,
    toCents(p.status === "on_sale" && p.sale_price_usd ? p.sale_price_usd : p.price_display_usd),
  ]));

  const result = allocateProportional(
    toCents(batch.total_batch_cost_usd) ?? 0,
    (units ?? []).map((u) => ({
      id: u.id,
      method: u.allocation_method,
      assignedCents: toCents(u.assigned_inventory_cost_usd) ?? 0,
      priceCents: (u.product_id ? priceMap.get(u.product_id) ?? null : null) ?? toCents(u.planned_retail_price_usd),
      label: u.item_name ?? (u.certificate_id ? `Cert ${u.certificate_id}` : u.id.slice(0, 8)),
    })),
    allowPartial
  );

  if (!result.ok) {
    if (result.reason === "no_proportional") return NextResponse.json({ message: "No proportional items found.", items: [] });
    return NextResponse.json({
      error: result.reason === "no_prices"
        ? "No proportional item has a price yet. Link products or enter planned retail prices first. Allocation stays pending."
        : `${result.unpriced.length} proportional item${result.unpriced.length === 1 ? " has" : "s have"} no price (no linked product and no planned retail).`,
      code: result.reason,
      unpriced: result.unpriced,
      poolCents: result.poolCents,
    }, { status: 409 });
  }

  const { data: before } = await supabaseAdmin.from("inventory_batch_items").select("id, assigned_inventory_cost_usd").in("id", result.updates.map((u) => u.id));
  await Promise.all(
    result.updates.map(({ id: itemId, cents }) =>
      supabaseAdmin
        .from("inventory_batch_items")
        .update({ assigned_inventory_cost_usd: cents / 100 })
        .eq("id", itemId)
    )
  );
  await auditInventory("inventory_batch.allocation_calculated", "inventory_batch", id, before, result.updates, { partial: allowPartial, pending: result.pendingIds.length });

  return NextResponse.json({
    items: result.updates.map((u) => ({ id: u.id, assigned_inventory_cost_usd: u.cents / 100 })),
    pendingIds: result.pendingIds,
  });
}
