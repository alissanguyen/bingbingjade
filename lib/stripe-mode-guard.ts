/**
 * Stripe event ↔ order mode guard — SERVER-ONLY.
 *
 * A Stripe test event must never change a real order, and a live event must
 * never change a test order. Orders carry their payment mode in the Stripe
 * Checkout Session id Stripe assigned at creation (cs_live_… / cs_test_…);
 * that is the same persisted classification the sales report uses
 * (lib/sales-report/build.ts → isTestOrder) and it never changes afterwards.
 * An order with no Stripe session (manual, zero-balance) is treated as REAL.
 */
import type Stripe from "stripe";
import { supabaseAdmin } from "./supabase-admin";
import { logAudit } from "./audit";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OrderModeRow = { id: string; stripe_session_id: string | null };

/** "test" only for orders created through a Stripe TEST checkout. */
export function orderPaymentMode(o: OrderModeRow): "test" | "live" {
  return o.stripe_session_id?.startsWith("cs_test_") ? "test" : "live";
}

/** Stripe ids and order ids an event could act on. */
export function eventReferences(event: Stripe.Event): { stripeIds: string[]; orderIds: string[] } {
  const obj = (event.data?.object ?? {}) as unknown as Record<string, unknown>;
  const stripeIds = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && /^(cs|pi|ch|re)_[A-Za-z0-9_]+$/.test(v)) stripeIds.add(v);
    else if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") add((v as { id: string }).id);
  };
  add(obj.id);
  add(obj.payment_intent);
  add(obj.charge);
  const meta = (obj.metadata ?? {}) as Record<string, unknown>;
  const orderIds = [meta.order_id, meta.orderId].filter((v): v is string => typeof v === "string" && UUID_RE.test(v));
  return { stripeIds: [...stripeIds], orderIds };
}

/** Orders whose mode differs from the event's (empty when consistent). */
export function crossModeOrders(event: Pick<Stripe.Event, "livemode">, orders: OrderModeRow[]): OrderModeRow[] {
  const eventMode = event.livemode ? "live" : "test";
  return orders.filter((o) => orderPaymentMode(o) !== eventMode);
}

/**
 * Null when the event may proceed; otherwise a reason (already audited).
 * `expectedLive` is this deployment's Stripe mode (lib/stripe.ts).
 */
export async function rejectCrossModeEvent(event: Stripe.Event, expectedLive: boolean): Promise<string | null> {
  if (event.livemode !== expectedLive) {
    await auditRejection(event, "event_mode_mismatch", []);
    return "Event mode does not match this deployment.";
  }
  const { stripeIds, orderIds } = eventReferences(event);
  if (stripeIds.length === 0 && orderIds.length === 0) return null;
  const list = stripeIds.map((s) => `"${s}"`).join(",");
  const filters = [
    ...(stripeIds.length ? [`stripe_session_id.in.(${list})`, `stripe_payment_intent_id.in.(${list})`] : []),
    ...(orderIds.length ? [`id.in.(${orderIds.join(",")})`] : []),
  ];
  let rows: OrderModeRow[] = [];
  try {
    const { data, error } = await supabaseAdmin.from("orders").select("id, stripe_session_id").or(filters.join(",")).limit(20);
    // A failed lookup doesn't block payment processing: the event's own mode
    // was already checked above, and every handler matches orders by ids
    // that exist only in the event's mode.
    if (error) return null;
    rows = (data ?? []) as OrderModeRow[];
  } catch {
    return null;
  }
  const bad = crossModeOrders(event, rows);
  if (bad.length === 0) return null;
  await auditRejection(event, "order_mode_mismatch", bad.map((o) => o.id));
  return "Event mode does not match the order it refers to.";
}

async function auditRejection(event: Stripe.Event, reason: string, orderIds: string[]): Promise<void> {
  try {
    await writeAudit(event, reason, orderIds);
  } catch {
    /* the rejection itself must still happen */
  }
}

async function writeAudit(event: Stripe.Event, reason: string, orderIds: string[]): Promise<void> {
  console.error("[stripe-webhook] security: rejected cross-mode event", { reason, type: event.type, livemode: event.livemode, orders: orderIds.length });
  await logAudit({
    actorUserId: "stripe-webhook",
    action: "stripe_webhook_rejected_cross_mode",
    entityType: "stripe_event",
    entityId: String(event.id ?? "unknown").slice(0, 120),
    metadata: { reason, type: event.type, livemode: event.livemode, order_ids: orderIds },
  });
}
