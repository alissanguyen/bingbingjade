import { NextRequest, NextResponse } from "next/server";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { endCurrentCustomerSession, getCustomerSession, revokeAllCustomerSessions } from "@/lib/customer-platform/session";

export const dynamic = "force-dynamic";

// Works even when the accounts flag is off, so a customer can always sign out.
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Invalid request." }, { status: 403 });
  const body = (await req.json().catch(() => ({}))) as { everywhere?: unknown };

  if (body.everywhere === true) {
    const session = await getCustomerSession();
    if (session) await revokeAllCustomerSessions(session.customer.id, "sign_out_everywhere");
  }
  await endCurrentCustomerSession("sign_out");
  return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
