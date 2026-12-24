import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, customerApiGuard } from "@/lib/customer-platform/api";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { setPersonalizationOptOut } from "@/lib/customer-platform/customer-settings-server";

export const dynamic = "force-dynamic";

/**
 * Account-level opt-out of browsing-based personalisation. Opting out also
 * clears Recently Viewed and de-identifies past engagement events. Saved
 * Pieces, orders and declared preferences keep working either way.
 */
export async function PUT(req: NextRequest) {
  if (!phase2Enabled("recently_viewed") && !phase2Enabled("personalized")) {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  }
  const g = await customerApiGuard(req, { mutation: true });
  if ("response" in g) return g.response;
  const body = (await req.json().catch(() => null)) as { personalization_opt_out?: unknown } | null;
  if (typeof body?.personalization_opt_out !== "boolean") return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: NO_STORE });
  try {
    await setPersonalizationOptOut(g.session.customer.id, body.personalization_opt_out);
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "We couldn't update your privacy choice. Please try again." }, { status: 500, headers: NO_STORE });
  }
}
