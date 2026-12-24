/**
 * Default customer avatars: a person silhouette on eight muted jade tones.
 *
 * Pure and client-safe. The avatar is derived from the customer's id, never
 * from their name or email, so it needs no database column or migration:
 * every existing and future customer has one, and it is the same on every
 * session and device.
 *
 * The navbar cannot see the customer id (the session cookie is httpOnly), so
 * the server also writes the avatar key into a display-only cookie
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

/**
 * Illustrated portraits a customer can choose (public/avatars/<key>.webp,
 * 256px, cropped round the face; public/avatars/full/<key>.webp, 1024px,
 * uncropped). Never assigned automatically.
 */
/** src: 256px round-cropped (avatars); full: 1024px uncropped (settings preview, served as is). */
/** row: which line of the picker the portrait sits on (1 = women, 2 = men, 3 = animals). */
export type PortraitAvatar = { key: string; label: string; src: string; full: string; row: 1 | 2 | 3 };

export const PORTRAIT_AVATARS: readonly PortraitAvatar[] = [
  { key: "blonde", label: "Blonde waves", src: "/avatars/blonde.webp", full: "/avatars/full/blonde.webp", row: 1 },
  { key: "brunette", label: "Brunette waves", src: "/avatars/brunette.webp", full: "/avatars/full/brunette.webp", row: 1 },
  { key: "pink", label: "Dark hair, pink backdrop", src: "/avatars/pink.webp", full: "/avatars/full/pink.webp", row: 1 },
  { key: "redhair", label: "Red hair", src: "/avatars/redhair.webp", full: "/avatars/full/redhair.webp", row: 1 },
  { key: "curly", label: "Curly hair", src: "/avatars/curly.webp", full: "/avatars/full/curly.webp", row: 1 },
  { key: "glamour", label: "Long dark hair", src: "/avatars/glamour.webp", full: "/avatars/full/glamour.webp", row: 1 },
  { key: "jhumka", label: "Dark waves, jhumka earrings", src: "/avatars/jhumka.webp", full: "/avatars/full/jhumka.webp", row: 1 },
  { key: "jade-pendant", label: "Short curls, jade pendant", src: "/avatars/jade-pendant.webp", full: "/avatars/full/jade-pendant.webp", row: 2 },
  { key: "tousled", label: "Tousled brown hair", src: "/avatars/tousled.webp", full: "/avatars/full/tousled.webp", row: 2 },
  { key: "sandy-waves", label: "Sandy blond waves", src: "/avatars/sandy-waves.webp", full: "/avatars/full/sandy-waves.webp", row: 2 },
  { key: "soft-curls", label: "Soft dark curls", src: "/avatars/soft-curls.webp", full: "/avatars/full/soft-curls.webp", row: 2 },
  { key: "wavy-dark", label: "Wavy dark hair", src: "/avatars/wavy-dark.webp", full: "/avatars/full/wavy-dark.webp", row: 2 },
  { key: "cat", label: "Kitten", src: "/avatars/cat.webp", full: "/avatars/full/cat.webp", row: 3 },
  { key: "dog", label: "Puppy", src: "/avatars/dog.webp", full: "/avatars/full/dog.webp", row: 3 },
  { key: "bunny", label: "Bunny", src: "/avatars/bunny.webp", full: "/avatars/full/bunny.webp", row: 3 },
  { key: "bear", label: "Bear cub", src: "/avatars/bear.webp", full: "/avatars/full/bear.webp", row: 3 },
  { key: "tiger", label: "Tiger cub", src: "/avatars/tiger.webp", full: "/avatars/full/tiger.webp", row: 3 },
  { key: "snake", label: "Jade snake", src: "/avatars/snake.webp", full: "/avatars/full/snake.webp", row: 3 },
  { key: "dragon", label: "Jade dragon", src: "/avatars/dragon.webp", full: "/avatars/full/dragon.webp", row: 3 },
];

/**
 * An avatar is named by a stable key: a colour key (silhouette) or a
 * portrait key. The display cookie carries the key, so adding or reordering
 * avatars never repoints anyone's.
 */
export type AvatarKey = string;

export type ResolvedAvatar = { kind: "color"; index: number; palette: JadeAvatarPalette } | { kind: "portrait"; portrait: PortraitAvatar };

export function isColorKey(key: string): boolean {
  return JADE_AVATARS.some((a) => a.key === key);
}

export function isPortraitKey(key: string): boolean {
  return PORTRAIT_AVATARS.some((a) => a.key === key);
}

/** The id-derived colour key (the default when nothing was chosen). */
export function avatarKeyFor(customerId: string): AvatarKey {
  return JADE_AVATARS[avatarIndexFor(customerId)].key;
}

/** Resolve a key; anything unknown draws the first colour rather than nothing. */
export function resolveAvatar(key: AvatarKey | null | undefined): ResolvedAvatar {
  const portrait = key ? PORTRAIT_AVATARS.find((a) => a.key === key) : undefined;
  if (portrait) return { kind: "portrait", portrait };
  const i = key ? JADE_AVATARS.findIndex((a) => a.key === key) : -1;
  const index = i >= 0 ? i : 0;
  return { kind: "color", index, palette: JADE_AVATARS[index] };
}

/** Parse the display cookie's value; null for anything that isn't a known key. */
export function parseAvatarKey(value: string | null | undefined): AvatarKey | null {
  if (!value || !/^[a-z0-9-]{1,40}$/.test(value)) return null;
  return isColorKey(value) || isPortraitKey(value) ? value : null;
}
