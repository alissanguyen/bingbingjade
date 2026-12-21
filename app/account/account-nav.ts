/**
 * Account navigation entries. A plain module (not "use client") so the
 * server layout can build the list: values and functions exported from a
 * client module are only client references on the server.
 */

export type NavItem = { href: string; label: string; exact?: boolean };

// Only implemented features appear here. Phase 2 entries are added by the
// layout only when their feature is enabled (CUSTOMER_PHASE2_FEATURES).
export const ACCOUNT_NAV: readonly NavItem[] = [
  { href: "/account", label: "Overview", exact: true },
  { href: "/account/orders", label: "My Orders" },
  { href: "/account/collection", label: "My Jade Collection" },
  { href: "/account/rewards", label: "Rewards & Offers" },
  { href: "/account/addresses", label: "My Addresses" },
  { href: "/account/settings", label: "Account Settings" },
];

export const PHASE2_NAV = {
  saved_pieces: { href: "/account/saved", label: "Saved Pieces" },
  jade_preferences: { href: "/account/preferences", label: "My Jade Preferences" },
  birthday: { href: "/account/birthday", label: "Birthday Surprise" },
  recently_viewed: { href: "/account/recently-viewed", label: "Recently Viewed" },
  notifications: { href: "/account/notifications", label: "Notification Preferences" },
} as const;

/** Phase 2 entries go after My Jade Collection, settings-type pages before Account Settings. */
export function buildAccountNav(enabled: (keyof typeof PHASE2_NAV)[]): NavItem[] {
  const on = (k: keyof typeof PHASE2_NAV) => (enabled.includes(k) ? [PHASE2_NAV[k]] : []);
  const [overview, orders, collection, rewards, addresses, settings] = ACCOUNT_NAV;
  return [
    overview, orders, collection, ...on("saved_pieces"), ...on("recently_viewed"), rewards,
    ...on("jade_preferences"), ...on("birthday"), addresses, ...on("notifications"), settings,
  ];
}
