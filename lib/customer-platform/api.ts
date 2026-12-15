/**
 * Shared guard for customer API routes — SERVER-ONLY.
 * Every customer route resolves identity from the session cookie on the
 * server; no route accepts a customer id from the request body or URL.
 */

import { NextResponse } from "next/server";
import { customerAccountsEnabled } from "./flags";
import { isSameOrigin } from "./request-guard";
import { getCustomerSession, type CustomerSession } from "./session";

export const NO_STORE = { "Cache-Control": "private, no-store" };

export async function customerApiGuard(
  req: Request,
  opts: { mutation: boolean },
): Promise<{ session: CustomerSession } | { response: NextResponse }> {
  if (!customerAccountsEnabled()) return { response: NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE }) };
  if (opts.mutation && !isSameOrigin(req)) return { response: NextResponse.json({ error: "Invalid request." }, { status: 403, headers: NO_STORE }) };
  const session = await getCustomerSession();
  if (!session) return { response: NextResponse.json({ error: "Please sign in again." }, { status: 401, headers: NO_STORE }) };
  return { session };
}
