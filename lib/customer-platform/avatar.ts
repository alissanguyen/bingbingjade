/**
 * Default customer avatars: a person silhouette on eight muted jade tones.
 *
 * Pure and client-safe. The avatar is derived from the customer's id, never
 * from their name or email, so it needs no database column or migration:
 * every existing and future customer has one, and it is the same on every
 * session and device.
 *
 * The navbar cannot see the customer id (the session cookie is httpOnly), so
 * the server also writes the derived index into a display-only cookie
 * (CUSTOMER_AVATAR_COOKIE). Like bbj_signed_in it is a hint for what to draw,
 * never used for authorization.
 */

export const CUSTOMER_AVATAR_COOKIE = "bbj_avatar";

export type JadeAvatarPalette = {
  key: string;
  label: string;
  /** Disc colour, muted jade-inspired tones. */
  bg: string;
  /** Slightly lighter top tone for a soft gradient. */
  light: string;
};

/** Plain person silhouette on a muted jade-toned disc. */
export const JADE_AVATARS: readonly JadeAvatarPalette[] = [
  { key: "jade", label: "Jade green", bg: "#2f5d45", light: "#3d7257" },
  { key: "sage", label: "Sage", bg: "#93a995", light: "#a5b9a6" },
  { key: "rose", label: "Dusty rose", bg: "#c09ba1", light: "#cdadb2" },
  { key: "champagne", label: "Champagne", bg: "#bfae86", light: "#ccbe9a" },
  { key: "lavender", label: "Lavender", bg: "#a39dc0", light: "#b3aecd" },
  { key: "teal", label: "Deep teal", bg: "#3b6b6a", light: "#4b7f7e" },
  { key: "honey", label: "Honey", bg: "#c39a5b", light: "#cfab72" },
  { key: "celadon", label: "Celadon", bg: "#7fa392", light: "#92b4a4" },
];

export const AVATAR_COUNT = JADE_AVATARS.length;

/** FNV-1a 32-bit: stable across runtimes, spreads UUIDs evenly. */
function fnv1a(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The avatar for a customer id: looks random, never changes. */
export function avatarIndexFor(customerId: string): number {
  return fnv1a(`bbj-avatar:v1:${customerId.trim().toLowerCase()}`) % AVATAR_COUNT;
}

/** Parse the display cookie's value; null for anything that isn't a valid index. */
export function parseAvatarIndex(value: string | null | undefined): number | null {
  if (!value || !/^\d{1,2}$/.test(value)) return null;
  const n = Number(value);
  return n >= 0 && n < AVATAR_COUNT ? n : null;
}
