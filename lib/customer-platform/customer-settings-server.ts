/**
 * Server side of customer_settings / customer_jade_preferences — SERVER-ONLY.
 * Every function takes the customer id from a verified session (callers pass
 * session.customer.id); nothing here reads an id from the request.
 */
import { supabaseAdmin } from "../supabase-admin";
import { logAudit } from "../audit";
import {
  DEFAULT_SETTINGS, SETTINGS_COLUMNS,
  type CustomerSettingsRow, type NotificationSettings,
} from "./customer-settings";
import { PREFERENCE_COLUMNS, rowToPreferences, type JadePreferences } from "./preferences";

export async function getCustomerSettings(customerId: string): Promise<CustomerSettingsRow> {
  const { data, error } = await supabaseAdmin.from("customer_settings").select(SETTINGS_COLUMNS).eq("customer_id", customerId).maybeSingle();
  if (error) throw new Error("settings_read_failed");
  return (data as unknown as CustomerSettingsRow | null) ?? { ...DEFAULT_SETTINGS };
}

/** Cheap check used on every engagement batch / personalised request. */
export async function personalizationOptedOut(customerId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from("customer_settings").select("personalization_opt_out").eq("customer_id", customerId).maybeSingle();
  if (error) return true; // fail closed: no behavioural personalisation if unsure
  return !!data?.personalization_opt_out;
}

async function upsertSettings(customerId: string, patch: Record<string, unknown>): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin
    .from("customer_settings")
    .upsert([{ customer_id: customerId, ...patch, updated_at: now }], { onConflict: "customer_id" });
  if (error) throw new Error("settings_write_failed");
}

// ── Jade preferences ────────────────────────────────────────────────────────

export async function getJadePreferences(customerId: string): Promise<(JadePreferences & { updated_at: string | null; created_at: string | null }) | null> {
  const { data, error } = await supabaseAdmin.from("customer_jade_preferences").select(PREFERENCE_COLUMNS).eq("customer_id", customerId).maybeSingle();
  if (error) throw new Error("preferences_read_failed");
  if (!data) return null;
  const row = data as unknown as Record<string, unknown>;
  return { ...rowToPreferences(row)!, updated_at: (row.updated_at as string) ?? null, created_at: (row.created_at as string) ?? null };
}

export async function saveJadePreferences(customerId: string, prefs: JadePreferences): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin
    .from("customer_jade_preferences")
    .upsert([{ customer_id: customerId, ...prefs, updated_at: now }], { onConflict: "customer_id" });
  if (error) throw new Error("preferences_write_failed");
}

export async function clearJadePreferences(customerId: string): Promise<void> {
  const { error } = await supabaseAdmin.from("customer_jade_preferences").delete().eq("customer_id", customerId);
  if (error) throw new Error("preferences_clear_failed");
}

// Birthday saves: lib/customer-platform/birthday-rewards-server.ts (locked, migration_158).

// ── Notifications ───────────────────────────────────────────────────────────

export async function saveNotificationSettings(customerId: string, patch: Partial<NotificationSettings>, withdrawAll: boolean, email: string): Promise<void> {
  const now = new Date().toISOString();
  await upsertSettings(customerId, { ...patch, notify_consent_source: withdrawAll ? "withdraw_all" : "account_settings", notify_consent_updated_at: now });
  if (withdrawAll) {
    // Same soft unsubscribe as /api/unsubscribe and the Phase 1 settings toggle.
    await supabaseAdmin.from("email_subscribers").update({ unsubscribed_at: now }).eq("email", email).is("unsubscribed_at", null);
  }
  await logAudit({
    actorUserId: `customer:${customerId}`,
    action: withdrawAll ? "customer.marketing_consent_withdrawn" : "customer.notification_preferences_updated",
    entityType: "customer",
    entityId: customerId,
    newValue: patch,
  });
}

// ── Privacy: history + behavioural personalisation ─────────────────────────

/**
 * Clear personal browsing history: delete the account's Recently Viewed rows
 * and de-identify its raw engagement events (customer_id → NULL). Aggregate
 * counts that already include those views stay as anonymous totals; nothing
 * can link them back to the customer afterwards.
 */
export async function clearBrowsingHistory(customerId: string): Promise<void> {
  const now = new Date().toISOString();
  const { error: e1 } = await supabaseAdmin.from("customer_recent_views").delete().eq("customer_id", customerId);
  if (e1) throw new Error("history_clear_failed");
  await supabaseAdmin.from("engagement_events").update({ customer_id: null }).eq("customer_id", customerId);
  await upsertSettings(customerId, { browsing_history_cleared_at: now });
}

export async function setPersonalizationOptOut(customerId: string, optOut: boolean): Promise<void> {
  const now = new Date().toISOString();
  if (optOut) {
    await clearBrowsingHistory(customerId);
    // Stop counting this customer's current carts in public social proof.
    await supabaseAdmin.from("cart_interest").update({ removed_at: now }).eq("customer_id", customerId).is("removed_at", null);
  }
  await upsertSettings(customerId, { personalization_opt_out: optOut, personalization_opt_out_at: optOut ? now : null });
  await logAudit({ actorUserId: `customer:${customerId}`, action: optOut ? "customer.personalization_opt_out" : "customer.personalization_opt_in", entityType: "customer", entityId: customerId });
}
