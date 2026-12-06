/**
 * POST /api/admin/inventory-investments/trips — create a sourcing trip.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { auditInventory } from "@/lib/inventory-investments/service";
import { validateTripPayload } from "@/lib/inventory-investments/trip-validate";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const { data, errors } = validateTripPayload(body, "create");
  if (errors.length) return NextResponse.json({ error: errors.join(" ") }, { status: 400 });

  const { data: trip, error } = await supabaseAdmin.from("sourcing_trips").insert(data).select("*").single();
  if (error) {
    return NextResponse.json({ error: error.code === "23505" ? "Trip code already in use." : error.message }, { status: error.code === "23505" ? 409 : 500 });
  }
  await auditInventory("sourcing_trip.created", "sourcing_trip", trip.id, null, trip);
  return NextResponse.json({ trip }, { status: 201 });
}
