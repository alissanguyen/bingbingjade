import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, phase2CustomerGuard, phase2WriteAllowed } from "@/lib/customer-platform/api";
import { listSavedProductIds, removeSavedProduct, removeSavedRow, saveProduct } from "@/lib/customer-platform/saved";

export const dynamic = "force-dynamic";

const TOO_MANY = () => NextResponse.json({ error: "You're doing that a little too often. Please try again shortly." }, { status: 429, headers: NO_STORE });

/** The signed-in customer's saved product ids (one request per page load; used to fill every heart). */
export async function GET(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "saved_pieces", { mutation: false });
  if ("response" in g) return g.response;
  try {
    return NextResponse.json({ ids: await listSavedProductIds(g.session.customer.id) }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: "We couldn't load your Saved Pieces." }, { status: 500, headers: NO_STORE });
  }
}

export async function POST(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "saved_pieces", { mutation: true });
  if ("response" in g) return g.response;
  if (!(await phase2WriteAllowed(g.session.customer.id, "saved", 200))) return TOO_MANY();
  const body = (await req.json().catch(() => null)) as { product_id?: unknown } | null;
  const r = await saveProduct(g.session.customer.id, String(body?.product_id ?? ""));
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status, headers: NO_STORE });
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}

export async function DELETE(req: NextRequest) {
  const g = await phase2CustomerGuard(req, "saved_pieces", { mutation: true });
  if ("response" in g) return g.response;
  if (!(await phase2WriteAllowed(g.session.customer.id, "saved", 200))) return TOO_MANY();
  const body = (await req.json().catch(() => null)) as { product_id?: unknown; saved_id?: unknown } | null;
  const r = typeof body?.saved_id === "string"
    ? await removeSavedRow(g.session.customer.id, body.saved_id)
    : await removeSavedProduct(g.session.customer.id, String(body?.product_id ?? ""));
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status, headers: NO_STORE });
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
