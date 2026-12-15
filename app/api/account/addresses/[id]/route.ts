import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, customerApiGuard } from "@/lib/customer-platform/api";
import { parseSavedAddress } from "@/lib/customer-platform/validation";
import { deleteSavedAddress, updateSavedAddress } from "@/lib/customer-platform/addresses";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await customerApiGuard(req, { mutation: true });
  if ("response" in g) return g.response;
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: "Address not found." }, { status: 404, headers: NO_STORE });
  const parsed = parseSavedAddress(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  const r = await updateSavedAddress(g.session.customer.id, id, parsed.value);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status, headers: NO_STORE });
  return NextResponse.json({ address: r.address }, { headers: NO_STORE });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await customerApiGuard(req, { mutation: true });
  if ("response" in g) return g.response;
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: "Address not found." }, { status: 404, headers: NO_STORE });
  const ok = await deleteSavedAddress(g.session.customer.id, id);
  return ok
    ? NextResponse.json({ ok: true }, { headers: NO_STORE })
    : NextResponse.json({ error: "Address not found." }, { status: 404, headers: NO_STORE });
}
