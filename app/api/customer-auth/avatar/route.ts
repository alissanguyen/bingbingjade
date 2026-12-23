import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { customerAccountsEnabled } from "@/lib/customer-platform/flags";
import { customerGreetingName, getCustomerSession, setCustomerAvatarCookie } from "@/lib/customer-platform/session";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * What the navbar needs to greet a signed-in customer: their default avatar
 * (also written to the bbj_avatar display cookie, for sessions that started
 * before avatars existed) and the greeting name (first name, else the first
 * word of their profile name, else null). Called at most once per tab.
 * Read-only: no database write.
 */
export async function GET() {
  if (!customerAccountsEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  const session = await getCustomerSession();
  if (!session) return NextResponse.json({ signedIn: false }, { status: 401, headers: NO_STORE });
  const index = setCustomerAvatarCookie(await cookies(), session.customer.id);
  return NextResponse.json({ signedIn: true, avatar: index, name: customerGreetingName(session.customer) }, { headers: NO_STORE });
}
