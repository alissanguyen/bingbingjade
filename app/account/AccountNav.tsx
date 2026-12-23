"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { SignOutButton } from "./SignOutButton";

import { ACCOUNT_NAV, type NavItem } from "./account-nav";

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
