import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, phase2CustomerGuard, phase2WriteAllowed } from "@/lib/customer-platform/api";
import { MAX_MERGE_ITEMS, mergeGuestSaved, type LocalSaved } from "@/lib/customer-platform/saved";

export const dynamic = "force-dynamic";

/**
 * Add this browser's guest Saved Pieces to the signed-in account — only when
 * the customer clicks "Add them". Existing account items are never
 * overwritten and pieces removed on the account after the guest saved them
 * are not resurrected (see planGuestMerge).
 */
export async function POST(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "saved_pieces", { mutation: true });
  if ("response" in g) return g.response;
  if (Number(req.headers.get("content-length") ?? "0") > 16_384) return NextResponse.json({ error: "Too many pieces." }, { status: 413, headers: NO_STORE });
  if (!(await phase2WriteAllowed(g.session.customer.id, "saved_merge", 20))) {
    return NextResponse.json({ error: "Please try again shortly." }, { status: 429, headers: NO_STORE });
  }
  const body = (await req.json().catch(() => null)) as { items?: unknown } | null;
  if (!Array.isArray(body?.items)) return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: NO_STORE });
  const items: LocalSaved[] = body.items.slice(0, MAX_MERGE_ITEMS).map((i) => {
    const o = (i ?? {}) as { id?: unknown; savedAt?: unknown };
    return { id: typeof o.id === "string" ? o.id : "", savedAt: typeof o.savedAt === "number" ? o.savedAt : 0 };
  });
  try {
    const result = await mergeGuestSaved(g.session.customer.id, items);
    return NextResponse.json(result, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "We couldn't add those pieces. Please try again." }, { status: 500, headers: NO_STORE });
  }
}
