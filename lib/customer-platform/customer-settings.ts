/**
 * Birthday, notification consent and privacy settings (customer_settings,
 * migration_151). Pure validation at the top (browser-safe types), server
 * functions below take the customer id ONLY from a verified session.
 *
 * Nothing here issues coupons, changes rewards or sends email. Notification
 * switches record consent for Phase 3; no notification is sent in Phase 2.
 */

// ── Birthday ────────────────────────────────────────────────────────────────

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;

export function daysInMonth(month: number): number {
  // February allows 29: a birthday has no year, and Feb 29 is a real birthday.
  if (month === 2) return 29;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function parseBirthday(body: unknown): { ok: true; value: { month: number; day: number } | null } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Invalid request." };
  const b = body as Record<string, unknown>;
  if (b.clear === true) return { ok: true, value: null };
  const month = typeof b.month === "number" ? b.month : Number(b.month);
  const day = typeof b.day === "number" ? b.day : Number(b.day);
  if (!Number.isInteger(month) || month < 1 || month > 12) return { ok: false, error: "Please choose a month." };
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(month)) return { ok: false, error: "Please choose a valid day for that month." };
  if ("year" in b && b.year != null && b.year !== "") return { ok: false, error: "We only need the month and day." };
  return { ok: true, value: { month, day } };
}

export type BirthdayState = { month: number | null; day: number | null; lockedAt: string | null };

/**
 * Change policy. While no birthday benefit has been issued (birthday_locked_at
 * is NULL — always the case in Phase 2) customers edit freely. Once Phase 3
 * locks it, a different date goes through an admin-reviewed correction
 * request instead. Phase 3 must ALSO key issuance on (customer, year), so a
 * changed date can never earn a second benefit in the same year.
 */
export function birthdayChangeDecision(current: BirthdayState, next: { month: number; day: number } | null): "noop" | "update" | "clear" | "request" {
  if (next === null) return current.month == null ? "noop" : "clear";
  if (current.month === next.month && current.day === next.day) return "noop";
  if (current.lockedAt) return "request";
  return "update";
}

export function formatBirthday(month: number | null, day: number | null): string | null {
  if (!month || !day) return null;
  return `${MONTHS[month - 1]} ${day}`;
}

// ── Notifications ───────────────────────────────────────────────────────────

export const NOTIFICATION_CATEGORIES = [
  { key: "notify_new_arrivals", label: "New arrivals matching my jade preferences", alert: true },
  { key: "notify_bangle_size", label: "New bangles in my preferred sizes", alert: true },
  { key: "notify_price_drops", label: "Price reductions on my saved pieces", alert: true },
  { key: "notify_availability", label: "Availability updates for my saved pieces", alert: true },
  { key: "notify_birthday", label: "Birthday surprises", alert: false },
  { key: "notify_exclusive_offers", label: "Exclusive offers", alert: false },
] as const;
export type NotificationKey = (typeof NOTIFICATION_CATEGORIES)[number]["key"];
export const NOTIFICATION_FREQUENCIES = [
  { value: "immediate", label: "As it happens" },
  { value: "daily", label: "Daily digest" },
  { value: "weekly", label: "Weekly digest" },
] as const;
export type NotificationFrequency = (typeof NOTIFICATION_FREQUENCIES)[number]["value"];

export type NotificationSettings = Record<NotificationKey, boolean> & { notify_frequency: NotificationFrequency };

export function parseNotificationInput(body: unknown): { ok: true; value: Partial<NotificationSettings>; withdrawAll: boolean } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Invalid request." };
  const b = body as Record<string, unknown>;
  if (b.withdraw_all === true) {
    const value: Partial<NotificationSettings> = {};
    for (const c of NOTIFICATION_CATEGORIES) value[c.key] = false;
    return { ok: true, value, withdrawAll: true };
  }
  const value: Partial<NotificationSettings> = {};
  for (const c of NOTIFICATION_CATEGORIES) {
    if (c.key in b) {
      if (typeof b[c.key] !== "boolean") return { ok: false, error: "Invalid request." };
      value[c.key] = b[c.key] as boolean;
    }
  }
  if ("notify_frequency" in b) {
    if (!NOTIFICATION_FREQUENCIES.some((f) => f.value === b.notify_frequency)) return { ok: false, error: "Please choose a valid frequency." };
    value.notify_frequency = b.notify_frequency as NotificationFrequency;
  }
  if (Object.keys(value).length === 0) return { ok: false, error: "Nothing to update." };
  return { ok: true, value, withdrawAll: false };
}

export const SETTINGS_COLUMNS =
  "birth_month, birth_day, birthday_first_provided_at, birthday_updated_at, birthday_change_count, birthday_locked_at, notify_new_arrivals, notify_bangle_size, notify_price_drops, notify_availability, notify_birthday, notify_exclusive_offers, notify_frequency, notify_consent_source, notify_consent_updated_at, personalization_opt_out, personalization_opt_out_at, browsing_history_cleared_at, updated_at";

export type CustomerSettingsRow = {
  birth_month: number | null;
  birth_day: number | null;
  birthday_first_provided_at: string | null;
  birthday_updated_at: string | null;
  birthday_change_count: number;
  birthday_locked_at: string | null;
  notify_new_arrivals: boolean;
  notify_bangle_size: boolean;
  notify_price_drops: boolean;
  notify_availability: boolean;
  notify_birthday: boolean;
  notify_exclusive_offers: boolean;
  notify_frequency: NotificationFrequency;
  notify_consent_source: string | null;
  notify_consent_updated_at: string | null;
  personalization_opt_out: boolean;
  personalization_opt_out_at: string | null;
  browsing_history_cleared_at: string | null;
  updated_at: string | null;
};

export const DEFAULT_SETTINGS: CustomerSettingsRow = {
  birth_month: null, birth_day: null, birthday_first_provided_at: null, birthday_updated_at: null,
  birthday_change_count: 0, birthday_locked_at: null,
  notify_new_arrivals: false, notify_bangle_size: false, notify_price_drops: false, notify_availability: false,
  notify_birthday: false, notify_exclusive_offers: false, notify_frequency: "weekly",
  notify_consent_source: null, notify_consent_updated_at: null,
  personalization_opt_out: false, personalization_opt_out_at: null, browsing_history_cleared_at: null, updated_at: null,
};
