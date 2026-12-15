import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, customerApiGuard } from "@/lib/customer-platform/api";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

/**
 * Newsletter unsubscribe from the account. Same soft-delete semantics as
 * /api/unsubscribe (sets unsubscribed_at; coupon history is preserved).
 * Re-subscribing goes through the normal subscribe form. Sign-in codes are
 * transactional and are not affected by this preference.
 */
export async function POST(req: NextRequest) {
  const g = await customerApiGuard(req, { mutation: true });
  if ("response" in g) return g.response;
  const body = (await req.json().catch(() => null)) as { newsletter?: unknown } | null;
  if (body?.newsletter !== false) return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: NO_STORE });

  const now = new Date().toISOString();
  await supabaseAdmin.from("email_subscribers").update({ unsubscribed_at: now }).eq("email", g.session.customer.email).is("unsubscribed_at", null);
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
