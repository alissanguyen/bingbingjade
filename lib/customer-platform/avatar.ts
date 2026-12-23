/**
 * Default customer avatars: jade Ping An Kou discs in eight colours.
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
  /** Soft backdrop disc. */
  bg: string;
  /** Ring gradient: highlight → body → deep edge. */
  light: string;
  mid: string;
  dark: string;
};

export const JADE_AVATARS: readonly JadeAvatarPalette[] = [
  { key: "imperial", label: "Imperial green", bg: "#dcebe0", light: "#7cc59a", mid: "#1f7a4a", dark: "#0d4429" },
  { key: "icy", label: "Icy white", bg: "#eef2f1", light: "#ffffff", mid: "#dde7e3", dark: "#a9bdb6" },
  { key: "lavender", label: "Lavender", bg: "#ece9f3", light: "#ece6f8", mid: "#b3a7d3", dark: "#76689f" },
  { key: "honey", label: "Honey yellow", bg: "#f5eedb", light: "#f8e8b5", mid: "#d6ad55", dark: "#9c7224" },
  { key: "pale", label: "Pale green", bg: "#e8f2e9", light: "#eef8ec", mid: "#b2d8b2", dark: "#76a97b" },
  { key: "sage", label: "Sage green", bg: "#e6ece6", light: "#dfe8dd", mid: "#9cb09a", dark: "#647b63" },
  { key: "pink", label: "Soft pink", bg: "#f5e9ea", light: "#f9e6e9", mid: "#dba8b0", dark: "#a8707a" },
  { key: "teal", label: "Deep teal", bg: "#dbe9e8", light: "#7fbfb8", mid: "#2b7c78", dark: "#134a48" },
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
