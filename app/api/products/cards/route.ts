import { NextRequest, NextResponse } from "next/server";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { clientIp, consumeRate, hashIdentifier } from "@/lib/customer-platform/rate-limit";
import { publicCardsForIds } from "@/lib/catalog/public-cards";
import { isUuid } from "@/lib/customer-platform/saved";

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * Public cards for product ids held in THIS browser (guest Saved Pieces /
 * Recently Viewed). Returns only published listings and only display fields;
 * the ids are not stored.
 */
export async function POST(req: NextRequest) {
  if (!phase2Enabled("saved_pieces") && !phase2Enabled("recently_viewed")) return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Invalid request." }, { status: 403, headers: NO_STORE });
  if (Number(req.headers.get("content-length") ?? "0") > 8192) return NextResponse.json({ error: "Too many pieces." }, { status: 413, headers: NO_STORE });
  const allowed = await consumeRate({ bucket: "p2_cards_ip_1h", windowSeconds: 3600, max: 300 }, hashIdentifier("p2_ip", clientIp(req.headers)));
  if (allowed === false) return NextResponse.json({ error: "Please try again shortly." }, { status: 429, headers: NO_STORE });
  const body = (await req.json().catch(() => null)) as { ids?: unknown; purchasable_only?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? body.ids.filter(isUuid).map((s) => s.toLowerCase()).slice(0, 60) : [];
  if (ids.length === 0) return NextResponse.json({ cards: [] }, { headers: NO_STORE });
  const cards = await publicCardsForIds(ids, { purchasableOnly: body?.purchasable_only === true });
  return NextResponse.json({ cards }, { headers: NO_STORE });
}
