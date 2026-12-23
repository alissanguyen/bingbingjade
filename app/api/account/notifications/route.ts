import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, phase2CustomerGuard, phase2WriteAllowed } from "@/lib/customer-platform/api";
import { parseNotificationInput } from "@/lib/customer-platform/customer-settings";
import { saveNotificationSettings } from "@/lib/customer-platform/customer-settings-server";

export const dynamic = "force-dynamic";

/**
 * Record notification consent choices (explicit opt-in per category; source +
 * timestamp stored). Nothing is sent in Phase 2. `withdraw_all` switches
 * every category off AND soft-unsubscribes the newsletter.
 */
export async function PUT(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "notifications", { mutation: true });
  if ("response" in g) return g.response;
  if (!(await phase2WriteAllowed(g.session.customer.id, "notify", 60))) return NextResponse.json({ error: "Please try again shortly." }, { status: 429, headers: NO_STORE });
  const parsed = parseNotificationInput(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  try {
    await saveNotificationSettings(g.session.customer.id, parsed.value, parsed.withdrawAll, g.session.customer.email);
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "We couldn't save your choices. Please try again." }, { status: 500, headers: NO_STORE });
  }
}
