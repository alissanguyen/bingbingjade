import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, customerApiGuard } from "@/lib/customer-platform/api";
import { parseSavedAddress } from "@/lib/customer-platform/validation";
import { createSavedAddress, listSavedAddresses, savePastOrderAddress } from "@/lib/customer-platform/addresses";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const g = await customerApiGuard(req, { mutation: false });
  if ("response" in g) return g.response;
  return NextResponse.json({ addresses: await listSavedAddresses(g.session.customer.id) }, { headers: NO_STORE });
}

export async function POST(req: NextRequest) {
  const g = await customerApiGuard(req, { mutation: true });
  if ("response" in g) return g.response;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;

  // Explicitly save an address from one of the customer's past orders.
  if (body && typeof body.from_order_address === "string") {
    const r = await savePastOrderAddress(g.session.customer.id, body.from_order_address);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status, headers: NO_STORE });
    return NextResponse.json({ address: r.address }, { headers: NO_STORE });
  }

  const parsed = parseSavedAddress(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  const r = await createSavedAddress(g.session.customer.id, parsed.value);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status, headers: NO_STORE });
  return NextResponse.json({ address: r.address }, { headers: NO_STORE });
}
