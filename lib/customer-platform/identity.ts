/**
 * Customer @username and avatar colour (migration_156). Pure and client-safe:
 * validation shared by the settings form and the API.
 *
 * The username is private: shown only to the customer (account menu,
 * dashboard, settings), never on reviews or anywhere public.
 */

import { JADE_AVATARS, PORTRAIT_AVATARS, avatarKeyFor, type AvatarKey } from "./avatar";

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 20;

/** Names that would read as the shop or staff. Compared after normalization. */
const RESERVED = new Set([
  "admin", "administrator", "root", "support", "help", "staff", "team", "official",
  "bingbing", "bingbingjade", "bingbing_jade", "bingbing.jade", "bbj", "jade", "shop", "store",
  "moderator", "mod", "owner", "system", "null", "undefined", "account", "accounts", "me",
]);

/** "@Tam.Nguyen " → "tam.nguyen" (no validation). */
export function normalizeUsername(input: string): string {
  return input.trim().replace(/^@+/, "").toLowerCase();
}

/**
 * Validate a submitted username. "" / null clears it. Mirrors the
 * customers_username_format constraint exactly.
 */
export function parseUsername(input: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (input === null) return { ok: true, value: null };
  if (typeof input !== "string") return { ok: false, error: "Please enter a valid username." };
  const u = normalizeUsername(input);
  if (u === "") return { ok: true, value: null };
  if (u.length < USERNAME_MIN || u.length > USERNAME_MAX) {
    return { ok: false, error: `Usernames are ${USERNAME_MIN}–${USERNAME_MAX} characters.` };
  }
  if (!/^[a-z0-9._]+$/.test(u)) return { ok: false, error: "Use only letters, numbers, periods and underscores." };
  if (!/^[a-z0-9]/.test(u) || !/[a-z0-9]$/.test(u)) return { ok: false, error: "Start and end with a letter or number." };
  if (/[._]{2}/.test(u)) return { ok: false, error: "Periods and underscores can't be next to each other." };
  if (RESERVED.has(u)) return { ok: false, error: "That username isn't available." };
  return { ok: true, value: u };
}

export const AVATAR_COLOR_KEYS: readonly string[] = JADE_AVATARS.map((a) => a.key);

export function parseAvatarColor(input: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (input === null || input === "") return { ok: true, value: null };
  if (typeof input === "string" && AVATAR_COLOR_KEYS.includes(input)) return { ok: true, value: input };
  return { ok: false, error: "Please choose one of the colours shown." };
}

export const AVATAR_IMAGE_KEYS: readonly string[] = PORTRAIT_AVATARS.map((a) => a.key);

export function parseAvatarImage(input: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (input === null || input === "") return { ok: true, value: null };
  if (typeof input === "string" && AVATAR_IMAGE_KEYS.includes(input)) return { ok: true, value: input };
  return { ok: false, error: "Please choose one of the avatars shown." };
}

/**
 * The avatar a customer sees: their chosen portrait, else their chosen
 * colour, else the colour derived from their id. Unknown stored keys
 * (e.g. a removed portrait) fall through.
 */
export function avatarKeyForCustomer(customerId: string, avatarColor: string | null | undefined, avatarImage?: string | null): AvatarKey {
  if (avatarImage && AVATAR_IMAGE_KEYS.includes(avatarImage)) return avatarImage;
  if (avatarColor && AVATAR_COLOR_KEYS.includes(avatarColor)) return avatarColor;
  return avatarKeyFor(customerId);
}
