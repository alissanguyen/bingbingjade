/**
 * Stripe webhook event log (migration_139.stripe_webhook_events) — lets the
 * webhook skip an event that was already fully processed, so a redelivery
 * can't repeat side effects such as customer emails.
 *
 * Failure-tolerant by design: if the table is missing or a write fails, the
 * event is processed anyway (each handler is independently idempotent), so
 * this layer can only ever prevent duplicates, never drop an event.
 * A failed or still-'processing' event is processed again on redelivery.
 */

import type Stripe from "stripe";
import { supabaseAdmin } from "./supabase-admin";

export async function beginWebhookEvent(event: Pick<Stripe.Event, "id" | "type">): Promise<"process" | "already_processed"> {
  if (!event.id || event.id.startsWith("evt_test_local_")) return "process";
  try {
    const { data: existing, error } = await supabaseAdmin
      .from("stripe_webhook_events")
      .select("status, attempts")
      .eq("id", event.id)
      .maybeSingle();
    if (error) return "process";
    if (existing?.status === "processed") return "already_processed";
    if (existing) {
      await supabaseAdmin.from("stripe_webhook_events").update({ status: "processing", attempts: (existing.attempts ?? 1) + 1 }).eq("id", event.id);
    } else {
      await supabaseAdmin.from("stripe_webhook_events").insert({ id: event.id, type: event.type, status: "processing" });
    }
  } catch {
    /* table missing / transient — process anyway */
  }
  return "process";
}

export async function finishWebhookEvent(eventId: string, status: "processed" | "failed", error: string | null = null): Promise<void> {
  if (!eventId || eventId.startsWith("evt_test_local_")) return;
  try {
    await supabaseAdmin
      .from("stripe_webhook_events")
      .update({ status, last_error: error ? error.slice(0, 500) : null, processed_at: status === "processed" ? new Date().toISOString() : null })
      .eq("id", eventId);
  } catch {
    /* non-fatal */
  }
}
