import { ALL_STAFF_COOKIE_NAMES } from "@/lib/staff-session";
import { NextRequest, NextResponse } from "next/server";
import { engagementTrackingEnabled } from "@/lib/customer-platform/flags";
import { isLikelyBot, isValidSessionId, validateClientEvents } from "@/lib/engagement/events";
import { insertClientEvents } from "@/lib/engagement/server";
import { getCustomerSession } from "@/lib/customer-platform/session";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { personalizationOptedOut } from "@/lib/customer-platform/customer-settings-server";
import { clientIp, consumeRate, hashIdentifier, type RateRule } from "@/lib/customer-platform/rate-limit";

export const dynamic = "force-dynamic";

// Always 204: the browser never learns anything from this endpoint, and a
// failure here can never surface to a shopper.
const DONE = () => new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });

// Coarse per-instance flood guard (dedup keys handle normal repeats).
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 120;
const hits = new Map<string, { n: number; reset: number }>();

// Cross-instance cap per IP (batches, not events): generous for real
// shoppers, a hard ceiling for scripted score inflation.
const IP_RULE: RateRule = { bucket: "engagement_ip_1h", windowSeconds: 3600, max: 600 };

function flooded(key: string): boolean {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || h.reset < now) {
    if (hits.size > 5000) hits.clear();
    hits.set(key, { n: 1, reset: now + WINDOW_MS });
    return false;
  }
  h.n += 1;
  return h.n > MAX_REQUESTS_PER_WINDOW;
}

export async function POST(req: NextRequest) {
  if (!engagementTrackingEnabled()) return DONE();
  if (!isSameOrigin(req)) return DONE();
  if (isLikelyBot(req.headers.get("user-agent"))) return DONE();
  // Staff browsing must not contaminate storefront metrics.
  if (ALL_STAFF_COOKIE_NAMES.some((n) => req.cookies.get(n))) return DONE();
  // Respect browser privacy signals server-side too.
  if (req.headers.get("sec-gpc") === "1" || req.headers.get("dnt") === "1") return DONE();
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > 8192) return DONE();

  try {
    const body = (await req.json().catch(() => null)) as { session_id?: unknown; visitor_id?: unknown; events?: unknown } | null;
    if (!body || !isValidSessionId(body.session_id)) return DONE();
    const visitorId = isValidSessionId(body.visitor_id) ? body.visitor_id : null;
    if (flooded(visitorId ?? body.session_id)) return DONE();
    const events = validateClientEvents(body.events);
    if (events.length === 0) return DONE();
    if ((await consumeRate(IP_RULE, hashIdentifier("engagement_ip", clientIp(req.headers)))) !== true) return DONE();

    const session = await getCustomerSession();
    // A signed-in customer who opted out of browsing personalisation is not
    // recorded at all (not even anonymously from this request).
    if (session && (await personalizationOptedOut(session.customer.id))) return DONE();
    await insertClientEvents({ events, sessionId: body.session_id, visitorId, customerId: session?.customer.id ?? null });
  } catch {
    /* swallow — analytics is best-effort */
  }
  return DONE();
}
