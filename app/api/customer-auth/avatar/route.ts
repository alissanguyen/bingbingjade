import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { customerAccountsEnabled } from "@/lib/customer-platform/flags";
import { customerGreetingName, getCustomerSession, setCustomerAvatarCookie } from "@/lib/customer-platform/session";
import { getCustomerIdentity } from "@/lib/customer-platform/identity-server";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * What the navbar needs to greet a signed-in customer: their default avatar
 * (also written to the bbj_avatar display cookie, for sessions that started
 * before avatars existed), the greeting name (first name, else the first
 * word of their profile name, else null) and their private @username.
 * Called at most once per tab.
 * Read-only: no database write.
 */
export async function GET() {
  if (!customerAccountsEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  const session = await getCustomerSession();
  if (!session) return NextResponse.json({ signedIn: false }, { status: 401, headers: NO_STORE });
  const identity = await getCustomerIdentity(session.customer.id);
  const index = setCustomerAvatarCookie(await cookies(), identity.avatarIndex);
  return NextResponse.json(
    { signedIn: true, avatar: index, name: customerGreetingName(session.customer), username: identity.username },
    { headers: NO_STORE },
  );
}
