import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { customerAccountsEnabled } from "@/lib/customer-platform/flags";
import { getCustomerSession, setCustomerAvatarCookie } from "@/lib/customer-platform/session";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * For sessions that started before avatars existed: the navbar sees the
 * signed-in hint but no bbj_avatar cookie, calls this once, and gets the
 * avatar derived from the verified session's customer id. Read-only: no
 * database write, only the display cookie.
 */
export async function GET() {
  if (!customerAccountsEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  const session = await getCustomerSession();
  if (!session) return NextResponse.json({ signedIn: false }, { status: 401, headers: NO_STORE });
  const index = setCustomerAvatarCookie(await cookies(), session.customer.id);
  return NextResponse.json({ signedIn: true, avatar: index }, { headers: NO_STORE });
}
