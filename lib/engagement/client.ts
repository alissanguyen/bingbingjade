/**
 * Browser-side engagement queue. Fire-and-forget, batched, never blocks UI.
 *
 * Privacy:
 *  - Does nothing unless the server rendered <EngagementConfig enabled />
 *    (ENGAGEMENT_TRACKING_ENABLED) — see setEngagementEnabled().
 *  - Does nothing when the browser sends Global Privacy Control or Do Not
 *    Track, or after optOutOfEngagement() (localStorage flag).
 *  - The session id is random and lives in sessionStorage: it ends when the
 *    tab closes, is not a cookie, is never linked to a device fingerprint,
 *    and is not proof of identity.
 *  - Phase 2 adds a random VISITOR id in localStorage so one browser counts
 *    once across tabs/visits (distinct-shopper counts, cart presence). It is
 *    created only while tracking is enabled and not opted out, is rotated
 *    every 30 days, is deleted on opt-out, and is never a fingerprint.
 */

import type { ClientEventType } from "./events";

type QueuedEvent = { type: ClientEventType; product_id?: string; metadata?: Record<string, unknown> };

const SESSION_KEY = "bbj_eng_sid";
const OPT_OUT_KEY = "bbj_eng_optout";
const VISITOR_KEY = "bbj_vid";
const VISITOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FLUSH_DELAY_MS = 2000;
const MAX_QUEUE = 20;

let enabled = false;
let queue: QueuedEvent[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let listenersBound = false;

export function setEngagementEnabled(v: boolean): void {
  enabled = v;
}

function privacySignalsBlock(): boolean {
  if (typeof navigator === "undefined") return true;
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean; doNotTrack?: string | null };
  if (nav.globalPrivacyControl === true) return true;
  if (nav.doNotTrack === "1") return true;
  try {
    if (localStorage.getItem(OPT_OUT_KEY) === "1") return true;
  } catch {
    /* storage blocked → treat as opted out */
    return true;
  }
  return false;
}

/**
 * The single device-level analytics choice. It covers BingBing Jade's own
 * browsing statistics AND Google Analytics AND Vercel Web Analytics / Speed
 * Insights (see app/components/analytics/ConsentAwareAnalytics.tsx and the GA
 * init script in app/layout.tsx). A Global Privacy Control or Do Not Track
 * signal, or blocked storage, counts as opted out.
 */
export function analyticsOptedOut(): boolean {
  return privacySignalsBlock();
}

/** True when the browser itself sends GPC / DNT (the switch can't override it). */
export function browserPrivacySignal(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean; doNotTrack?: string | null };
  return nav.globalPrivacyControl === true || nav.doNotTrack === "1";
}

function setGaDisabled(disabled: boolean): void {
  const id = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID;
  if (!id || typeof window === "undefined") return;
  (window as unknown as Record<string, unknown>)[`ga-disable-${id}`] = disabled;
}

export function optOutOfEngagement(): void {
  setGaDisabled(true);
  try {
    localStorage.setItem(OPT_OUT_KEY, "1");
    localStorage.removeItem(VISITOR_KEY);
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
  queue = [];
}

/** Whether this browser has opted out (true when storage is unavailable). */
export function engagementOptedOut(): boolean {
  try {
    return localStorage.getItem(OPT_OUT_KEY) === "1";
  } catch {
    return true;
  }
}

export function optInToEngagement(): void {
  if (!browserPrivacySignal()) setGaDisabled(false);
  try {
    localStorage.removeItem(OPT_OUT_KEY);
  } catch {
    /* ignore */
  }
}

function sessionId(): string | null {
  try {
    let id = sessionStorage.getItem(SESSION_KEY);
    if (!id) {
      const bytes = new Uint8Array(18);
      crypto.getRandomValues(bytes);
      id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      sessionStorage.setItem(SESSION_KEY, id);
    }
    return id;
  } catch {
    return null;
  }
}

function randomId(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function visitorIdInternal(): string | null {
  try {
    const raw = localStorage.getItem(VISITOR_KEY);
    if (raw) {
      const v = JSON.parse(raw) as { id?: unknown; created?: unknown };
      if (typeof v.id === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(v.id) && typeof v.created === "number" && Date.now() - v.created < VISITOR_TTL_MS) {
        return v.id;
      }
    }
    const id = randomId();
    localStorage.setItem(VISITOR_KEY, JSON.stringify({ id, created: Date.now() }));
    return id;
  } catch {
    return null;
  }
}

/** Tracking is on for this browser right now (server flag + no opt-out / GPC / DNT). */
export function engagementActive(): boolean {
  try {
    return enabled && typeof window !== "undefined" && !privacySignalsBlock();
  } catch {
    return false;
  }
}

/**
 * The pseudonymous visitor id — only while tracking is active. Used by the
 * social-proof request so the current shopper can be excluded from counts.
 */
export function currentVisitorId(): string | null {
  return engagementActive() ? visitorIdInternal() : null;
}

function flush(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (queue.length === 0) return;
  const sid = sessionId();
  const events = queue.splice(0, MAX_QUEUE);
  if (!sid) return;
  const payload = JSON.stringify({ session_id: sid, visitor_id: visitorIdInternal(), events });
  try {
    const blob = new Blob([payload], { type: "application/json" });
    if (navigator.sendBeacon && navigator.sendBeacon("/api/engagement", blob)) return;
  } catch {
    /* fall through */
  }
  fetch("/api/engagement", { method: "POST", body: payload, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(() => undefined);
}

function bindListeners(): void {
  if (listenersBound || typeof window === "undefined") return;
  listenersBound = true;
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
}

export function trackEngagement(event: QueuedEvent): void {
  try {
    if (!enabled || typeof window === "undefined" || privacySignalsBlock()) return;
    bindListeners();
    queue.push(event);
    if (queue.length >= MAX_QUEUE) flush();
    else if (!timer) timer = setTimeout(flush, FLUSH_DELAY_MS);
  } catch {
    /* never break the storefront */
  }
}
