/**
 * Order-page access keys — SERVER-ONLY.
 *
 * /orders/BBJ-#### is reachable by order number, and order numbers are
 * sequential, so the number alone must not reveal personal details. Personal
 * details (first name, carrier tracking numbers / links) are shown only with:
 *   - ?k=<key> — HMAC of the order number, included in order emails and the
 *     checkout success link (no schema change; nothing to store or rotate per order)
 *   - a staff session, or
 *   - a key obtained by confirming the order's email (/api/orders/[n]/view-access,
 *     rate limited) — so links in emails sent before this change keep working.
 * Without one, the page shows order status, items and totals only.
 */
import { createHmac, timingSafeEqual } from "crypto";

function secret(): string {
  const s = process.env.CUSTOMER_AUTH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!s) throw new Error("CUSTOMER_AUTH_SECRET (or SUPABASE_SERVICE_ROLE_KEY) must be set");
  return s;
}

export function orderViewKey(orderNumber: string): string {
  return createHmac("sha256", secret()).update(`order-view:v1:${orderNumber.trim().toUpperCase()}`).digest("base64url").slice(0, 24);
}

export function isValidOrderViewKey(orderNumber: string, key: string | null | undefined): boolean {
  if (!key || typeof key !== "string" || key.length !== 24) return false;
  let expected: string;
  try {
    expected = orderViewKey(orderNumber);
  } catch {
    return false;
  }
  const a = Buffer.from(expected);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Never throws: an email must still go out if the secret is missing (the link then shows the limited view). */
export function orderTrackUrl(siteUrl: string, orderNumber: string): string {
  try {
    return `${siteUrl}/orders/${orderNumber}?k=${orderViewKey(orderNumber)}`;
  } catch {
    return `${siteUrl}/orders/${orderNumber}`;
  }
}
