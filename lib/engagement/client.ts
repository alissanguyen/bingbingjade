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
 */

import type { ClientEventType } from "./events";

type QueuedEvent = { type: ClientEventType; product_id?: string; metadata?: Record<string, unknown> };

const SESSION_KEY = "bbj_eng_sid";
const OPT_OUT_KEY = "bbj_eng_optout";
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

export function optOutOfEngagement(): void {
  try {
    localStorage.setItem(OPT_OUT_KEY, "1");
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

function flush(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (queue.length === 0) return;
  const sid = sessionId();
  const events = queue.splice(0, MAX_QUEUE);
  if (!sid) return;
  const payload = JSON.stringify({ session_id: sid, events });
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
