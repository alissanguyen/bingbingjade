"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

/**
 * Reads the non-httpOnly display hint (bbj_signed_in) set at sign-in. It only
 * decides which links to SHOW; every account page and API verifies the real
 * httpOnly session server-side. Costs the public storefront zero requests.
 */
const noSubscribe = () => () => {};
const readHint = () => /(?:^|;\s*)bbj_signed_in=1(?:;|$)/.test(document.cookie);

export function useSignedInHint(): boolean {
  // Server render and hydration see "signed out"; the client then reads the cookie.
  return useSyncExternalStore(noSubscribe, readHint, () => false);
}

async function signOut() {
  try {
    await fetch("/api/customer-auth/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  } finally {
    window.location.assign("/");
  }
}

function loginHref(pathname: string): string {
  if (pathname.startsWith("/login") || pathname.startsWith("/account")) return "/login";
  return `/login?next=${encodeURIComponent(pathname)}`;
}

const ICON = (
  <svg xmlns="http://www.w3.org/2000/svg" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
  </svg>
);

export function AccountMenuDesktop() {
  const signedIn = useSignedInHint();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [open]);

  // Close the menu after navigation (state adjusted during render, not in an effect).
  const [menuPath, setMenuPath] = useState(pathname);
  if (menuPath !== pathname) {
    setMenuPath(pathname);
    setOpen(false);
  }

  if (!signedIn) {
    return (
      <Link href={loginHref(pathname)} aria-label="Sign in" title="Sign in" className="p-1.5 inline-flex text-gray-600 dark:text-gray-300 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors">
        {ICON}
      </Link>
    );
  }

  const item = "block px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 hover:text-emerald-700 dark:hover:text-emerald-400";
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="My account"
        className={`p-1.5 inline-flex transition-colors ${pathname.startsWith("/account") ? "text-emerald-700 dark:text-emerald-400" : "text-gray-600 dark:text-gray-300 hover:text-emerald-700 dark:hover:text-emerald-400"}`}
      >
        {ICON}
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full mt-2 w-52 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-lg py-2 z-50">
          <Link role="menuitem" href="/account" className={item}>My Account</Link>
          <Link role="menuitem" href="/account/orders" className={item}>My Orders</Link>
          <Link role="menuitem" href="/account/collection" className={item}>My Jade Collection</Link>
          <Link role="menuitem" href="/account/rewards" className={item}>Rewards &amp; Offers</Link>
          <div className="my-1 border-t border-gray-100 dark:border-gray-800" />
          <button role="menuitem" type="button" onClick={signOut} className={`${item} w-full text-left`}>Sign out</button>
        </div>
      )}
    </div>
  );
}

export function AccountMenuMobile({ onNavigate }: { onNavigate: () => void }) {
  const signedIn = useSignedInHint();
  const pathname = usePathname();
  const link = "block py-2 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors";
  if (!signedIn) {
    return (
      <li>
        <Link href={loginHref(pathname)} onClick={onNavigate} className={link}>Sign in</Link>
      </li>
    );
  }
  return (
    <>
      <li><Link href="/account" onClick={onNavigate} className={`${link} ${pathname === "/account" ? "text-emerald-700 dark:text-emerald-400 font-semibold" : ""}`}>My Account</Link></li>
      <li><Link href="/account/orders" onClick={onNavigate} className={link}>My Orders</Link></li>
      <li><Link href="/account/rewards" onClick={onNavigate} className={link}>Rewards &amp; Offers</Link></li>
      <li><button type="button" onClick={signOut} className={`${link} text-left w-full`}>Sign out</button></li>
    </>
  );
}
