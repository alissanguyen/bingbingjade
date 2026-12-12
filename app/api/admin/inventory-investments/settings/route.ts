/**
 * PATCH /api/admin/inventory-investments/settings
 *
 * Default exchange rates (foreign units per USD) and default selling-cost
 * assumptions for the pricing calculator. These only pre-fill NEW
 * purchases — every purchase stores its own rate, so changing a default
 * never changes a historical cost.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { validateExchangeRate } from "@/lib/inventory-investments/money";
import { auditInventory } from "@/lib/inventory-investments/service";
import { validateBuffers, type PricingBuffers } from "@/lib/pricing/engine";

/**
 * Pricing buffers (migration_139; contingency from migration_140) — used only
 * by Suggest Price for new prices. Changing them never re-prices the catalog.
 */
const BUFFER_FIELDS = {
  pricing_transaction_buffer_pct: "transactionPct",
  pricing_insurance_buffer_pct: "insurancePct",
  pricing_tax_processing_buffer_pct: "taxProcessingPct",
  pricing_contingency_buffer_pct: "contingencyPct",
} as const;

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const update: Record<string, number> = {};
  const errors: string[] = [];
  for (const k of ["cny_per_usd", "vnd_per_usd"] as const) {
    if (!(k in body)) continue;
    const err = validateExchangeRate(body[k]);
    if (err) errors.push(`${k === "cny_per_usd" ? "CNY" : "VND"}: ${err}`); else update[k] = Number(body[k]);
  }
  if ("default_variable_selling_pct" in body) {
    const n = Number(body.default_variable_selling_pct);
    if (!Number.isFinite(n) || n < 0 || n >= 100) errors.push("Variable selling expense must be 0–99.99%."); else update.default_variable_selling_pct = n;
  }
  if ("default_fixed_selling_usd" in body) {
    const n = Number(body.default_fixed_selling_usd);
    if (!Number.isFinite(n) || n < 0) errors.push("Fixed selling expense cannot be negative."); else update.default_fixed_selling_usd = Math.round(n * 100) / 100;
  }
  for (const k of Object.keys(BUFFER_FIELDS) as (keyof typeof BUFFER_FIELDS)[]) {
    if (!(k in body)) continue;
    const n = Number(body[k]);
    if (body[k] === "" || body[k] === null || !Number.isFinite(n)) errors.push("Pricing buffers must be numbers."); else update[k] = n;
  }
  if (errors.length) return NextResponse.json({ error: errors.join(" ") }, { status: 400 });
  if (Object.keys(update).length === 0) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });

  const { data: existing } = await supabaseAdmin.from("accounting_settings").select("*").limit(1).maybeSingle();
  if (!existing) return NextResponse.json({ error: "accounting_settings row missing — run migration_058." }, { status: 500 });

  const touchesBuffers = Object.keys(BUFFER_FIELDS).some((k) => k in update);
  if (touchesBuffers) {
    if (!("pricing_transaction_buffer_pct" in existing)) {
      return NextResponse.json({ error: "Pricing buffers need migration_139 — run it first." }, { status: 400 });
    }
    if ("pricing_contingency_buffer_pct" in update && !("pricing_contingency_buffer_pct" in existing)) {
      return NextResponse.json({ error: "The contingency buffer needs migration_140 — run it first." }, { status: 400 });
    }
    // Validate the combined result (each ≥ 0, total under 100%).
    const merged = Object.fromEntries(
      (Object.entries(BUFFER_FIELDS) as [keyof typeof BUFFER_FIELDS, string][]).map(([col, key]) => [key, update[col] ?? Number((existing as Record<string, unknown>)[col] ?? 0)])
    ) as unknown as PricingBuffers;
    const bufErrors = validateBuffers(merged);
    if (bufErrors.length) return NextResponse.json({ error: bufErrors.join(" ") }, { status: 400 });
  }
  const { data, error } = await supabaseAdmin
    .from("accounting_settings")
    .update({ ...update, updated_at: new Date().toISOString() })
    .eq("id", existing.id)
    .select("*")
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory(
    "inventory_settings.updated", "accounting_settings", String(existing.id),
    Object.fromEntries(Object.keys(update).map((k) => [k, (existing as Record<string, unknown>)[k]])), update
  );
  return NextResponse.json({ settings: data });
}
