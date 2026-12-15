"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { SignOutButton } from "./SignOutButton";

type NavItem = { href: string; label: string; exact?: boolean };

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

export function AccountNav({ items = ACCOUNT_NAV }: { items?: readonly NavItem[] }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Account">
      <p className="hidden lg:block text-[10px] font-semibold uppercase tracking-[0.2em] text-emerald-700 dark:text-emerald-400 mb-4">My Account</p>
      <ul className="flex lg:flex-col gap-1 overflow-x-auto -mx-4 px-4 lg:mx-0 lg:px-0 pb-1 lg:pb-0 [scrollbar-width:none]">
        {items.map((item) => {
          const active = item.exact ? pathname === item.href : pathname === item.href || pathname.startsWith(item.href + "/");
          return (
            <li key={item.href} className="shrink-0">
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`block whitespace-nowrap rounded-lg px-3 py-2 text-sm transition-colors ${
                  active
                    ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 font-semibold"
                    : "text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-900 hover:text-emerald-700 dark:hover:text-emerald-400"
                }`}
              >
                {item.label}
              </Link>
            </li>
          );
        })}
        <li className="shrink-0 lg:mt-4 lg:pt-4 lg:border-t lg:border-gray-100 lg:dark:border-gray-800">
          <SignOutButton className="block whitespace-nowrap rounded-lg px-3 py-2 text-sm text-gray-500 dark:text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors text-left w-full" />
        </li>
      </ul>
    </nav>
  );
}
