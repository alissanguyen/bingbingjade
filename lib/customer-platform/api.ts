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

/**
 * Phase 2 account routes: 404 unless the feature is listed in
 * CUSTOMER_PHASE2_FEATURES, then the normal customer guard (accounts flag,
 * same-origin for mutations, verified session).
 */
export async function phase2CustomerGuard(
  req: Request,
  feature: import("./flags").Phase2Feature,
  opts: { mutation: boolean },
): Promise<{ session: CustomerSession } | { response: NextResponse }> {
  const { phase2Enabled } = await import("./flags");
  if (!phase2Enabled(feature)) return { response: NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE }) };
  return customerApiGuard(req, opts);
}

/** Per-customer write cap for Phase 2 account mutations (fails open on limiter error). */
export async function phase2WriteAllowed(customerId: string, bucket: string, max = 120): Promise<boolean> {
  const { consumeRate, hashIdentifier } = await import("./rate-limit");
  const r = await consumeRate({ bucket: `p2_${bucket}_1h`, windowSeconds: 3600, max }, hashIdentifier("p2_customer", customerId));
  return r !== false;
}
