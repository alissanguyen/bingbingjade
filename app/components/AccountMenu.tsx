"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CUSTOMER_AVATAR_COOKIE, parseAvatarKey } from "@/lib/customer-platform/avatar";
import { CustomerAvatar } from "./JadeAvatar";

/**
 * Reads the non-httpOnly display hints set at sign-in: bbj_signed_in (which
 * links to SHOW) and bbj_avatar (which default avatar to draw). Every account
 * page and API verifies the real httpOnly session server-side. Costs the
 * public storefront zero requests.
 *
 * The hints are re-read whenever sign-in or sign-out happens in this tab
 * (AUTH_CHANGE_EVENT) and when the tab regains focus, so the navbar updates
 * without a reload.
 */
export const AUTH_CHANGE_EVENT = "bbj:auth-change";

export function notifyAuthChange() {
  window.dispatchEvent(new Event(AUTH_CHANGE_EVENT));
}

function subscribe(onChange: () => void) {
  window.addEventListener(AUTH_CHANGE_EVENT, onChange);
  window.addEventListener("focus", onChange);
  return () => {
    window.removeEventListener(AUTH_CHANGE_EVENT, onChange);
    window.removeEventListener("focus", onChange);
  };
}
const readHint = () => /(?:^|;\s*)bbj_signed_in=1(?:;|$)/.test(document.cookie);
const avatarRe = new RegExp(`(?:^|;\\s*)${CUSTOMER_AVATAR_COOKIE}=([a-z0-9-]{1,40})(?:;|$)`);
const readAvatar = () => parseAvatarKey(document.cookie.match(avatarRe)?.[1]);

export function useSignedInHint(): boolean {
  // Server render and hydration see "signed out"; the client then reads the cookie.
  return useSyncExternalStore(subscribe, readHint, () => false);
}

// The greeting name and (for sessions from before avatars existed) the
// bbj_avatar cookie come from the server once per tab, cached in
// sessionStorage. Read-only on the server. Saving the profile clears the
// cache (clearGreetingCache) so a new name shows at once.
const GREETING_KEY = "bbj_greeting";
type Greeting = { name: string | null; username?: string | null };
let greetingRequest: Promise<void> | null = null;

// The raw JSON string is the useSyncExternalStore snapshot (strings compare by value).
function readGreetingRaw(): string | null {
  try { return sessionStorage.getItem(GREETING_KEY); } catch { return null; }
}
let avatarRefetched = false;
/** needAvatar: the avatar cookie is missing or stale, so fetch even if the greeting is cached (once per page). */
function ensureGreeting(needAvatar: boolean) {
  if (greetingRequest) return;
  if (needAvatar) {
    if (avatarRefetched) return;
    avatarRefetched = true;
  } else if (readGreetingRaw()) {
    return;
  }
  greetingRequest = fetch("/api/customer-auth/avatar", { credentials: "same-origin", cache: "no-store" })
    .then(async (res) => {
      if (res.status === 401) {
        // No real session behind the hint: show signed out. The response also
        // expires the cookies; clearing them here covers a blocked Set-Cookie.
        document.cookie = "bbj_signed_in=; Max-Age=0; Path=/";
        document.cookie = `${CUSTOMER_AVATAR_COOKIE}=; Max-Age=0; Path=/`;
        try { sessionStorage.removeItem(GREETING_KEY); } catch { /* private mode */ }
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as { name?: string | null; username?: string | null };
      try { sessionStorage.setItem(GREETING_KEY, JSON.stringify({ name: data.name ?? null, username: data.username ?? null } satisfies Greeting)); } catch { /* private mode */ }
    })
    .catch(() => undefined)
    .finally(() => { greetingRequest = null; notifyAuthChange(); });
}

/** Call after the profile name changes, or on sign-in / sign-out. */
export function clearGreetingCache() {
  try { sessionStorage.removeItem(GREETING_KEY); } catch { /* ignore */ }
  notifyAuthChange();
}

export function useCustomerAvatar(): { signedIn: boolean; avatar: string | null; greeting: Greeting | null } {
  const signedIn = useSignedInHint();
  const avatar = useSyncExternalStore(subscribe, readAvatar, () => null);
  const raw = useSyncExternalStore(subscribe, readGreetingRaw, () => null);
  useEffect(() => {
    if (signedIn && (avatar === null || raw === null)) ensureGreeting(avatar === null);
  }, [signedIn, avatar, raw]);
  let greeting: Greeting | null = null;
  if (raw) { try { greeting = JSON.parse(raw) as Greeting; } catch { greeting = null; } }
  return { signedIn, avatar, greeting };
}

/**
 * The signed-in mark: the customer's default avatar. Until it is known (it
 * loads, or the sign-in turns out to be stale) a person icon, never an
 * empty circle, which read as an avatar for nobody.
 */
export function SignedInAvatar({ avatar, size = 26 }: { avatar: string | null; size?: number }) {
  if (avatar === null) {
    const icon = Math.round(size * 0.62);
    return (
      <span aria-hidden="true" style={{ width: size, height: size }} className="inline-flex items-center justify-center rounded-full text-gray-600 dark:text-gray-300">
        <svg xmlns="http://www.w3.org/2000/svg" width={icon} height={icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
        </svg>
      </span>
    );
  }
  return <CustomerAvatar avatarKey={avatar} size={size} />;
}

async function signOut() {
  try {
    await fetch("/api/customer-auth/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  } finally {
    clearGreetingCache();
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
  const { signedIn, avatar, greeting } = useCustomerAvatar();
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
        title="My account"
        className={`p-0.5 inline-flex rounded-full transition-shadow ring-offset-2 ring-offset-white dark:ring-offset-gray-950 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 ${pathname.startsWith("/account") || open ? "ring-2 ring-emerald-600/70 dark:ring-emerald-400/70" : "ring-1 ring-emerald-700/20 dark:ring-emerald-300/25 hover:ring-2 hover:ring-emerald-600/50"}`}
      >
        <SignedInAvatar avatar={avatar} size={26} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full mt-2 w-56 rounded-xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-lg py-2 z-50">
          <div className="flex items-center gap-3 px-4 pt-1 pb-3 mb-1 border-b border-gray-100 dark:border-gray-800">
            <SignedInAvatar avatar={avatar} size={34} />
            <div className="min-w-0">
              {/* Blank until the name is known, so "Hi there" never flashes before "Hi Tam". */}
              <p className={`text-sm font-medium text-gray-900 dark:text-gray-100 truncate ${greeting ? "" : "invisible"}`}>
                {greeting?.name ? `Hi ${greeting.name},` : "Hi there,"}
              </p>
              {greeting?.username && <p className="text-xs text-emerald-700 dark:text-emerald-400 truncate">@{greeting.username}</p>}
              <p className="text-xs text-gray-500 dark:text-gray-400">Glad you&rsquo;re back <span className="text-emerald-600 dark:text-emerald-400">♡</span></p>
            </div>
          </div>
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
  const { signedIn, avatar } = useCustomerAvatar();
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
      <li>
        <Link href="/account" onClick={onNavigate} className={`${link} flex items-center gap-2.5 ${pathname === "/account" ? "text-emerald-700 dark:text-emerald-400 font-semibold" : ""}`}>
          <SignedInAvatar avatar={avatar} size={24} />
          My Account
        </Link>
      </li>
      <li><Link href="/account/orders" onClick={onNavigate} className={link}>My Orders</Link></li>
      <li><Link href="/account/rewards" onClick={onNavigate} className={link}>Rewards &amp; Offers</Link></li>
      <li><button type="button" onClick={signOut} className={`${link} text-left w-full`}>Sign out</button></li>
    </>
  );
}

/**
 * Mobile top bar: shown only when signed in (visitors keep the existing bar).
 * Tapping it opens the menu, where the account links live.
 */
export function AccountAvatarMobile({ onOpenMenu, menuOpen }: { onOpenMenu: () => void; menuOpen: boolean }) {
  const { signedIn, avatar } = useCustomerAvatar();
  if (!signedIn) return null;
  return (
    <button
      type="button"
      onClick={onOpenMenu}
      aria-label="My account"
      aria-expanded={menuOpen}
      className={`inline-flex rounded-full p-px ${menuOpen ? "ring-2 ring-emerald-600/70" : "ring-1 ring-emerald-700/20 dark:ring-emerald-300/25"}`}
    >
      <SignedInAvatar avatar={avatar} size={22} />
    </button>
  );
}
