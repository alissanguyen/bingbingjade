/**
 * Engagement event ingestion — SERVER-ONLY. Never throws: analytics must
 * never break the action being measured.
 */
import { supabaseAdmin } from "../supabase-admin";
import { engagementTrackingEnabled } from "../customer-platform/flags";
import { dedupKey, shopperKey, type ServerEventType, type ValidEvent } from "./events";
import { activityIsTest } from "./scope";

export async function insertClientEvents(params: {
  events: ValidEvent[];
  sessionId: string;
  visitorId?: string | null;
  customerId: string | null;
  nowMs?: number;
}): Promise<number> {
  const nowMs = params.nowMs ?? Date.now();
  if (params.events.length === 0) return 0;
  const visitorId = params.visitorId ?? null;
  const identity = visitorId ?? params.sessionId;

  // One query for the whole batch: drop events for products that don't exist.
  const productIds = [...new Set(params.events.map((e) => e.productId).filter((v): v is string => !!v))];
  let known = new Set<string>();
  if (productIds.length > 0) {
    const { data, error } = await supabaseAdmin.from("products").select("id").in("id", productIds);
    if (error) return 0;
    known = new Set((data ?? []).map((r) => r.id as string));
  }

  const valid = params.events.filter((e) => !e.productId || known.has(e.productId));
  // Test activity (test deployment or designated test account) is stored
  // flagged and never reaches public statistics. Undecidable → not recorded.
  const isTest = await activityIsTest(params.customerId);
  if (isTest === null) return 0;
  const rows = valid.map((e) => ({
    event_type: e.eventType,
    product_id: e.productId,
    customer_id: params.customerId,
    anon_session_id: params.sessionId,
    visitor_id: visitorId,
    source: "web",
    metadata: e.metadata,
    dedup_key: dedupKey(e, identity, nowMs),
    is_test: isTest,
  }));
  if (rows.length === 0) return 0;

  const { error } = await supabaseAdmin
    .from("engagement_events")
    .upsert(rows, { onConflict: "dedup_key", ignoreDuplicates: true });
  if (error) {
    console.error("[engagement] insert failed (ignored)", { code: error.code });
    return 0;
  }

  await applyCartInterest(valid, params.customerId, visitorId, nowMs, isTest).catch(() => undefined);
  return rows.length;
}

/**
 * Current cart presence for social proof. Only explicit cart actions change
 * it; nothing passive refreshes last_activity_at. This is NOT a reservation.
 */
export async function applyCartInterest(events: ValidEvent[], customerId: string | null, visitorId: string | null, nowMs: number, isTest = false): Promise<void> {
  const key = shopperKey(customerId, visitorId);
  if (!key) return;
  // When signed in, removals also close any presence recorded under this
  // browser before sign-in, so one person isn't counted twice for 24 h.
  const keys = [key, ...(customerId ? [shopperKey(null, visitorId)].filter((k): k is string => !!k) : [])];
  const now = new Date(nowMs).toISOString();

  for (const e of events) {
    if (e.eventType === "cart_add" && e.productId) {
      await supabaseAdmin.from("cart_interest").upsert(
        [{ shopper_key: key, product_id: e.productId, customer_id: customerId, last_activity_at: now, removed_at: null, is_test: isTest }],
        { onConflict: "shopper_key,product_id" },
      );
      // Signed in: an add recorded earlier from this browser as a guest is the
      // same person — close it so they are never counted twice.
      if (customerId && keys.length > 1) {
        await supabaseAdmin.from("cart_interest").update({ removed_at: now })
          .in("shopper_key", keys.slice(1)).eq("product_id", e.productId).is("removed_at", null);
      }
    } else if (e.eventType === "cart_remove" && e.productId) {
      await supabaseAdmin.from("cart_interest").update({ removed_at: now })
        .in("shopper_key", keys).eq("product_id", e.productId).is("removed_at", null);
    } else if (e.eventType === "cart_clear") {
      await supabaseAdmin.from("cart_interest").update({ removed_at: now })
        .in("shopper_key", keys).is("removed_at", null);
    } else if (e.eventType === "checkout_start") {
      await supabaseAdmin.from("cart_interest").update({ checkout_started_at: now })
        .in("shopper_key", keys).is("removed_at", null);
    }
  }
}

/** Server-originated events (e.g. account_activated). Flag-gated, never throws. */
export async function recordServerEngagementEvent(params: {
  eventType: ServerEventType;
  customerId: string;
  dedupKey: string;
  productId?: string | null;
}): Promise<void> {
  if (!engagementTrackingEnabled()) return;
  try {
    const isTest = await activityIsTest(params.customerId);
    if (isTest === null) return;
    const { error } = await supabaseAdmin.from("engagement_events").upsert(
      [
        {
          event_type: params.eventType,
          customer_id: params.customerId,
          product_id: params.productId ?? null,
          source: "server",
          dedup_key: params.dedupKey,
          is_test: isTest,
        },
      ],
      { onConflict: "dedup_key", ignoreDuplicates: true },
    );
    if (error) console.error("[engagement] server event failed (ignored)", { code: error.code });
  } catch {
    /* never block */
  }
}
