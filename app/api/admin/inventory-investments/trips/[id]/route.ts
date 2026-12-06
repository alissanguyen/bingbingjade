/**
 * PATCH  /api/admin/inventory-investments/trips/[id] — edit / archive a trip.
 * DELETE /api/admin/inventory-investments/trips/[id] — only when nothing is
 *        linked to it; otherwise archive (status: "archived").
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { auditInventory } from "@/lib/inventory-investments/service";
import { validateTripPayload } from "@/lib/inventory-investments/trip-validate";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const { data, errors } = validateTripPayload(body, "update");
  if (errors.length) return NextResponse.json({ error: errors.join(" ") }, { status: 400 });
  if (Object.keys(data).length === 0) return NextResponse.json({ error: "No fields to update." }, { status: 400 });

  const { data: before } = await supabaseAdmin.from("sourcing_trips").select("*").eq("id", id).maybeSingle();
  if (!before) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const { data: trip, error } = await supabaseAdmin
    .from("sourcing_trips")
    .update({ ...data, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("sourcing_trip.updated", "sourcing_trip", id, before, data);
  return NextResponse.json({ trip });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const [b, i, e] = await Promise.all([
    supabaseAdmin.from("inventory_batches").select("id", { count: "exact", head: true }).eq("sourcing_trip_id", id),
    supabaseAdmin.from("inventory_batch_items").select("id", { count: "exact", head: true }).eq("sourcing_trip_id", id),
    supabaseAdmin.from("business_expenses").select("id", { count: "exact", head: true }).eq("sourcing_trip_id", id),
  ]);
  if ((b.count ?? 0) + (i.count ?? 0) + (e.count ?? 0) > 0) {
    return NextResponse.json({ error: "This trip has linked purchases or expenses — archive it instead." }, { status: 409 });
  }
  const { data: before } = await supabaseAdmin.from("sourcing_trips").select("*").eq("id", id).maybeSingle();
  const { error } = await supabaseAdmin.from("sourcing_trips").delete().eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("sourcing_trip.deleted", "sourcing_trip", id, before, null);
  return NextResponse.json({ ok: true });
}
