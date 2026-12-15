/**
 * CSRF guard for customer state-changing routes.
 *
 * Customer cookies are SameSite=Lax, which already blocks cross-site POSTs
 * from carrying them; this adds an explicit same-origin check on the Origin
 * (or Referer) header as a second layer. Requests with neither header are
 * refused — browsers always send Origin on fetch POST/PATCH/DELETE.
 */

export function isSameOrigin(req: Request): boolean {
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!host) return false;
  const origin = req.headers.get("origin") ?? req.headers.get("referer");
  if (!origin) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
