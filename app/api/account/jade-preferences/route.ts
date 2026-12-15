import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, phase2CustomerGuard, phase2WriteAllowed } from "@/lib/customer-platform/api";
import { parsePreferencesInput } from "@/lib/customer-platform/preferences";
import { clearJadePreferences, saveJadePreferences } from "@/lib/customer-platform/customer-settings-server";

export const dynamic = "force-dynamic";

/** Replace the customer's declared preferences (partial answers allowed). */
export async function PUT(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "jade_preferences", { mutation: true });
  if ("response" in g) return g.response;
  if (Number(req.headers.get("content-length") ?? "0") > 8192) return NextResponse.json({ error: "Invalid request." }, { status: 413, headers: NO_STORE });
  if (!(await phase2WriteAllowed(g.session.customer.id, "prefs", 60))) return NextResponse.json({ error: "Please try again shortly." }, { status: 429, headers: NO_STORE });
  const parsed = parsePreferencesInput(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  try {
    await saveJadePreferences(g.session.customer.id, parsed.value);
    return NextResponse.json({ ok: true, preferences: parsed.value }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "We couldn't save your preferences. Please try again." }, { status: 500, headers: NO_STORE });
  }
}

/** Clear the whole preference profile. */
export async function DELETE(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "jade_preferences", { mutation: true });
  if ("response" in g) return g.response;
  try {
    await clearJadePreferences(g.session.customer.id);
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "We couldn't clear your preferences. Please try again." }, { status: 500, headers: NO_STORE });
  }
}
