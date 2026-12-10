/**
 * PATCH /api/admin/inventory-investments/ai/targets
 * Optional business targets used to judge performance. Empty → not configured.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { TARGET_COLUMNS } from "@/lib/inventory-investments/ai/store";
import { auditInventory } from "@/lib/inventory-investments/service";
import type { BusinessTargets } from "@/lib/inventory-investments/ai/snapshot";

export const dynamic = "force-dynamic";

const BOUNDS: Record<keyof BusinessTargets, [number, number, boolean]> = {
  breakeven_days: [1, 3650, true],
  gross_margin_pct: [0, 99.99, false],
  contribution_margin_pct: [-99.99, 99.99, false],
  listing_prep_days: [1, 3650, true],
  sell_through_pct: [0.01, 100, false],
  max_unsold_age_days: [1, 3650, true],
  inventory_budget_usd: [0.01, 100_000_000, false],
};

export async function PATCH(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const update: Record<string, number | null> = {};
  for (const key of Object.keys(BOUNDS) as (keyof BusinessTargets)[]) {
    if (!(key in body)) continue;
    const raw = body[key];
    if (raw === null || raw === "") { update[TARGET_COLUMNS[key]] = null; continue; }
    const n = Number(raw);
    const [min, max, integer] = BOUNDS[key];
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
      return NextResponse.json({ error: `${key.replace(/_/g, " ")} must be between ${min} and ${max}${integer ? " (whole number)" : ""}.` }, { status: 400 });
    }
    update[TARGET_COLUMNS[key]] = n;
  }
  if (Object.keys(update).length === 0) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });

  const { data: existing } = await supabaseAdmin.from("accounting_settings").select("id").limit(1).maybeSingle();
  if (!existing) return NextResponse.json({ error: "accounting_settings row missing." }, { status: 500 });
  const { error } = await supabaseAdmin.from("accounting_settings").update({ ...update, updated_at: new Date().toISOString() }).eq("id", existing.id);
  if (error) return NextResponse.json({ error: error.code === "42703" ? "Run supabase/migration_135.sql to enable targets." : error.message }, { status: 500 });
  await auditInventory("inventory_targets.updated", "accounting_settings", String(existing.id), null, update);
  return NextResponse.json({ ok: true });
}
