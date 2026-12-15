import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, customerApiGuard } from "@/lib/customer-platform/api";
import { parseProfileInput } from "@/lib/customer-platform/validation";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

/**
 * Customers may edit ONLY first_name, last_name, profile_phone. The
 * business record's customer_name / customer_email / status / counters /
 * balances are never writable from here (parseProfileInput drops every
 * other key).
 */
export async function PATCH(req: NextRequest) {
  const g = await customerApiGuard(req, { mutation: true });
  if ("response" in g) return g.response;
  const parsed = parseProfileInput(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });

  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("customers")
    .update({ ...parsed.value, profile_updated_at: now })
    .eq("id", g.session.customer.id)
    .select("first_name, last_name, profile_phone, profile_updated_at")
    .single();
  if (error) return NextResponse.json({ error: "We couldn't save your profile. Please try again." }, { status: 500, headers: NO_STORE });
  return NextResponse.json({ profile: data }, { headers: NO_STORE });
}
