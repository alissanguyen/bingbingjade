/**
 * POST /api/orders/[orderNumber]/view-access  { email }
 * Returns the order's view key when the email matches the order's email.
 * Same-origin, rate limited per IP and per order; one generic error for
 * every failure (no hint whether the order or the email was wrong).
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { orderViewKey } from "@/lib/order-view-access";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { clientIp, consumeRate, hashIdentifier } from "@/lib/customer-platform/rate-limit";

const GENERIC = "We couldn't confirm that email for this order.";
const RULES = {
  perIp: { bucket: "order_view_ip_1h", windowSeconds: 3600, max: 20 },
  perOrder: { bucket: "order_view_order_1h", windowSeconds: 3600, max: 8 },
};

export async function POST(req: NextRequest, { params }: { params: Promise<{ orderNumber: string }> }) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  const { orderNumber } = await params;
  const number = String(orderNumber ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9-]{3,32}$/.test(number)) return NextResponse.json({ error: GENERIC }, { status: 400 });

  let email = "";
  try {
    const body = (await req.json()) as { email?: unknown };
    email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  } catch {
    return NextResponse.json({ error: GENERIC }, { status: 400 });
  }
  if (!email) return NextResponse.json({ error: GENERIC }, { status: 400 });

  const ipOk = await consumeRate(RULES.perIp, hashIdentifier("order_view_ip", clientIp(req.headers)));
  const orderOk = ipOk === true ? await consumeRate(RULES.perOrder, hashIdentifier("order_view_order", number)) : false;
  if (ipOk !== true || orderOk !== true) {
    return NextResponse.json({ error: "Too many attempts. Please try again later." }, { status: 429 });
  }

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("order_number, customer_email")
    .eq("order_number", number)
    .maybeSingle();
  if (!order?.customer_email || order.customer_email.trim().toLowerCase() !== email) {
    return NextResponse.json({ error: GENERIC }, { status: 403 });
  }
  const res = NextResponse.json({ k: orderViewKey(order.order_number) });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
