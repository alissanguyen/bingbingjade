/**
 * Engagement event ingestion — SERVER-ONLY. Never throws: analytics must
 * never break the action being measured.
 */

import { supabaseAdmin } from "../supabase-admin";
import { engagementTrackingEnabled } from "../customer-platform/flags";
import { dedupKey, type ServerEventType, type ValidEvent } from "./events";

export async function insertClientEvents(params: {
  events: ValidEvent[];
  sessionId: string;
  customerId: string | null;
  nowMs?: number;
}): Promise<number> {
  const nowMs = params.nowMs ?? Date.now();
  if (params.events.length === 0) return 0;

  // One query for the whole batch: drop events for products that don't exist.
  const productIds = [...new Set(params.events.map((e) => e.productId).filter((v): v is string => !!v))];
  let known = new Set<string>();
  if (productIds.length > 0) {
    const { data, error } = await supabaseAdmin.from("products").select("id").in("id", productIds);
    if (error) return 0;
    known = new Set((data ?? []).map((r) => r.id as string));
  }

  const rows = params.events
    .filter((e) => !e.productId || known.has(e.productId))
    .map((e) => ({
      event_type: e.eventType,
      product_id: e.productId,
      customer_id: params.customerId,
      anon_session_id: params.sessionId,
      source: "web",
      metadata: e.metadata,
      dedup_key: dedupKey(e, params.sessionId, nowMs),
    }));
  if (rows.length === 0) return 0;

  const { error } = await supabaseAdmin
    .from("engagement_events")
    .upsert(rows, { onConflict: "dedup_key", ignoreDuplicates: true });
  if (error) {
    console.error("[engagement] insert failed (ignored)", { code: error.code });
    return 0;
  }
  return rows.length;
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
    const { error } = await supabaseAdmin.from("engagement_events").upsert(
      [
        {
          event_type: params.eventType,
          customer_id: params.customerId,
          product_id: params.productId ?? null,
          source: "server",
          dedup_key: params.dedupKey,
        },
      ],
      { onConflict: "dedup_key", ignoreDuplicates: true },
    );
    if (error) console.error("[engagement] server event failed (ignored)", { code: error.code });
  } catch {
    /* never block */
  }
}
