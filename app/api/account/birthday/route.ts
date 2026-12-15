import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, phase2CustomerGuard, phase2WriteAllowed } from "@/lib/customer-platform/api";
import { parseBirthday } from "@/lib/customer-platform/customer-settings";
import { saveBirthday } from "@/lib/customer-platform/customer-settings-server";

export const dynamic = "force-dynamic";

/**
 * Set / change / clear birthday month + day. Issues nothing, sends nothing —
 * birthday benefits are a Phase 3 feature with their own eligibility rules.
 */
export async function PUT(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "birthday", { mutation: true });
  if ("response" in g) return g.response;
  if (!(await phase2WriteAllowed(g.session.customer.id, "birthday", 10))) return NextResponse.json({ error: "Please try again later." }, { status: 429, headers: NO_STORE });
  const parsed = parseBirthday(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  try {
    const r = await saveBirthday(g.session.customer.id, parsed.value);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status, headers: NO_STORE });
    return NextResponse.json({ ok: true, outcome: r.outcome }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "We couldn't save your birthday. Please try again." }, { status: 500, headers: NO_STORE });
  }
}
