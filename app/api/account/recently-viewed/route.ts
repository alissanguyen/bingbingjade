import { NextRequest, NextResponse } from "next/server";
import { ALL_STAFF_COOKIE_NAMES } from "@/lib/staff-session";
import { NO_STORE, phase2CustomerGuard } from "@/lib/customer-platform/api";
import { isUuid } from "@/lib/customer-platform/saved";
import { clearBrowsingHistory, personalizationOptedOut } from "@/lib/customer-platform/customer-settings-server";
import { engagementConfig } from "@/lib/engagement/config";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

const DONE = () => new NextResponse(null, { status: 204, headers: NO_STORE });

/**
 * Record a product view in the signed-in customer's personal history.
 * Skipped (still 204) when opted out, for staff, or for non-public products.
 */
export async function POST(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "recently_viewed", { mutation: true });
  if ("response" in g) return g.response;
  if (ALL_STAFF_COOKIE_NAMES.some((n) => req.cookies.get(n))) return DONE();
  const body = (await req.json().catch(() => null)) as { product_id?: unknown } | null;
  if (!isUuid(body?.product_id)) return NextResponse.json({ error: "Invalid piece." }, { status: 400, headers: NO_STORE });
  try {
    if (await personalizationOptedOut(g.session.customer.id)) return DONE();
    const { data: p } = await supabaseAdmin.from("products").select("id, is_published").eq("id", body.product_id).maybeSingle();
    if (!p?.is_published) return DONE();
    await supabaseAdmin.rpc("record_customer_recent_view", { p_customer: g.session.customer.id, p_product: p.id, p_keep: engagementConfig().recent_keep });
  } catch {
    /* history is best-effort */
  }
  return DONE();
}

/** Clear personal browsing history (and de-identify past events). */
export async function DELETE(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "recently_viewed", { mutation: true });
  if ("response" in g) return g.response;
  try {
    await clearBrowsingHistory(g.session.customer.id);
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "We couldn't clear your history. Please try again." }, { status: 500, headers: NO_STORE });
  }
}
