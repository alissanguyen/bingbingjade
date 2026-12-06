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
  if (errors.length) return NextResponse.json({ error: errors.join(" ") }, { status: 400 });
  if (Object.keys(update).length === 0) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });

  const { data: existing } = await supabaseAdmin.from("accounting_settings").select("*").limit(1).maybeSingle();
  if (!existing) return NextResponse.json({ error: "accounting_settings row missing — run migration_058." }, { status: 500 });
  const { data, error } = await supabaseAdmin
    .from("accounting_settings")
    .update({ ...update, updated_at: new Date().toISOString() })
    .eq("id", existing.id)
    .select("cny_per_usd, vnd_per_usd, default_variable_selling_pct, default_fixed_selling_usd")
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory(
    "inventory_settings.updated", "accounting_settings", String(existing.id),
    Object.fromEntries(Object.keys(update).map((k) => [k, (existing as Record<string, unknown>)[k]])), update
  );
  return NextResponse.json({ settings: data });
}
