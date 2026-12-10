/**
 * POST /api/admin/inventory-batches/[id]/placeholders  { count? }
 *
 * "Create Missing Inventory Items": creates placeholder rows for purchased
 * units (inventory_batches.item_count) that haven't been entered yet, so
 * their share of the batch cost can be allocated to real records.
 *
 * Idempotent: each placeholder's key is "<batch>:slot:<n>" for the n-th
 * purchased unit, unique in the database — a repeated or concurrent submit
 * can't create extra rows. No product listings are created.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { loadSettings } from "@/lib/inventory-investments/load";
import { auditInventory } from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* default: all missing */ }

  const { data: batch } = await supabaseAdmin.from("inventory_batches").select("id, sourcing_type, item_count, allocation_status").eq("id", id).maybeSingle();
  if (!batch) return NextResponse.json({ error: "Batch not found." }, { status: 404 });
  if (batch.sourcing_type === "self_sourced_batch") return NextResponse.json({ error: "Add self-sourced items with their actual prices instead." }, { status: 400 });
  if (batch.allocation_status === "locked") return NextResponse.json({ error: "This batch's allocation is locked." }, { status: 409 });

  const { count: recorded } = await supabaseAdmin.from("inventory_batch_items").select("id", { count: "exact", head: true }).eq("batch_id", id).is("archived_at", null);
  const missing = Math.max(0, (batch.item_count ?? 0) - (recorded ?? 0));
  const requested = body.count === undefined ? missing : Math.max(0, Math.min(missing, Math.floor(Number(body.count) || 0)));
  if (requested === 0) return NextResponse.json({ created: 0, missing, message: "Nothing to create: every purchased item is recorded." });

  const settings = await loadSettings();
  const start = recorded ?? 0;
  const rows = Array.from({ length: requested }, (_, k) => ({
    batch_id: id,
    item_name: `Unrecorded item ${start + k + 1}`,
    allocation_method: "proportional",
    item_expense_usd: settings.fixedSellingUsd,
    assigned_inventory_cost_usd: 0,
    is_placeholder: true,
    placeholder_key: `${id}:slot:${start + k + 1}`,
  }));
  const { data, error } = await supabaseAdmin.from("inventory_batch_items").insert(rows).select("id, inventory_code, item_name");
  if (error) {
    if (error.code === "23505") return NextResponse.json({ error: "These placeholders were just created by another request. Refresh the page.", code: "duplicate" }, { status: 409 });
    if (error.code === "42703") return NextResponse.json({ error: "Run supabase/migration_136.sql first." }, { status: 503 });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  await auditInventory("inventory_batch.placeholders_created", "inventory_batch", id, null, { count: data?.length ?? 0 });
  return NextResponse.json({ created: data?.length ?? 0, items: data ?? [], missing: missing - (data?.length ?? 0) }, { status: 201 });
}
