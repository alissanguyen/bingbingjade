import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, phase2CustomerGuard, phase2WriteAllowed } from "@/lib/customer-platform/api";
import { parseBirthday } from "@/lib/customer-platform/customer-settings";
import { BirthdayRulesUnavailable, getCustomerBirthdayView, saveCustomerBirthday } from "@/lib/customer-platform/birthday-rewards-server";

export const dynamic = "force-dynamic";

const LOCKED = "Your birthday is saved to personalize your rewards. Please contact us if you need to update this information.";

/**
 * Save the signed-in customer's birthday (month + day). It can be corrected
 * for 24 hours after it is first saved, never removed, and is locked after
 * that or once a birthday reward exists — enforced in the database
 * (customer_save_birthday, migration_158), not just on the page.
 */
export async function PUT(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "birthday", { mutation: true });
  if ("response" in g) return g.response;
  if (!(await phase2WriteAllowed(g.session.customer.id, "birthday", 10))) return NextResponse.json({ error: "Please try again later." }, { status: 429, headers: NO_STORE });
  const parsed = parseBirthday(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  if (parsed.value === null) return NextResponse.json({ error: LOCKED }, { status: 409, headers: NO_STORE });
  try {
    const outcome = await saveCustomerBirthday(g.session.customer.id, parsed.value.month, parsed.value.day);
    if (outcome === "locked") return NextResponse.json({ error: LOCKED, outcome }, { status: 409, headers: NO_STORE });
    const view = await getCustomerBirthdayView(g.session.customer.id);
    return NextResponse.json({ ok: true, outcome, lock: view.lock, startsNextYear: view.startsNextYear }, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof BirthdayRulesUnavailable) {
      return NextResponse.json({ error: "Birthday updates are briefly unavailable. Please try again later." }, { status: 503, headers: NO_STORE });
    }
    return NextResponse.json({ error: "We couldn't save your birthday. Please try again." }, { status: 500, headers: NO_STORE });
  }
}
