/**
 * Browser-local lists for GUESTS — Saved Pieces and Recently Viewed.
 * Browser-only; every call tolerates blocked storage.
 *
 * Stored: product ids + timestamps only (never names, prices, images or
 * anything personal). A signed-in customer's lists live on the server and
 * are never written here, so signing out cannot leave an account's private
 * list behind for the next person on a shared browser.
 */

const SAVED_KEY = "bbj_saved_v1";
const RECENT_KEY = "bbj_recent_v1";
const MAX_SAVED = 100;
const MAX_RECENT = 30;
const RECENT_TTL_MS = 30 * 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LocalItem = { id: string; savedAt: number };
type SavedDoc = { v: 1; items: LocalItem[]; mergePromptDismissedAt?: number };
type RecentDoc = { v: 1; items: { id: string; at: number }[] };

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full / blocked */
  }
}

function sanitizeItems(items: unknown): LocalItem[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: LocalItem[] = [];
  for (const i of items) {
    const o = (i ?? {}) as { id?: unknown; savedAt?: unknown };
    if (typeof o.id !== "string" || !UUID_RE.test(o.id)) continue;
    const id = o.id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, savedAt: typeof o.savedAt === "number" && Number.isFinite(o.savedAt) ? o.savedAt : 0 });
  }
  return out.slice(0, MAX_SAVED);
}

// ── Saved ───────────────────────────────────────────────────────────────────

export function getLocalSaved(): LocalItem[] {
  return sanitizeItems(read<SavedDoc>(SAVED_KEY)?.items);
}

function saveDoc(items: LocalItem[], dismissedAt?: number): void {
  const prev = read<SavedDoc>(SAVED_KEY);
  write(SAVED_KEY, { v: 1, items: items.slice(0, MAX_SAVED), mergePromptDismissedAt: dismissedAt ?? prev?.mergePromptDismissedAt });
}

export function addLocalSaved(id: string, nowMs = Date.now()): LocalItem[] {
  const items = getLocalSaved().filter((i) => i.id !== id.toLowerCase());
  const next = [{ id: id.toLowerCase(), savedAt: nowMs }, ...items];
  saveDoc(next);
  return next;
}

export function removeLocalSaved(id: string): LocalItem[] {
  const next = getLocalSaved().filter((i) => i.id !== id.toLowerCase());
  saveDoc(next);
  return next;
}

/** After a merge: drop the guest list entirely (the account now owns it). */
export function clearLocalSaved(): void {
  try {
    localStorage.removeItem(SAVED_KEY);
  } catch {
    /* ignore */
  }
}

/** "Not now": keep the device list but stop prompting for items saved before now. */
export function dismissMergePrompt(nowMs = Date.now()): void {
  saveDoc(getLocalSaved(), nowMs);
}

/** Guest items that should be offered for merging into the account. */
export function mergeCandidates(accountIds: Set<string>): LocalItem[] {
  const doc = read<SavedDoc>(SAVED_KEY);
  const dismissed = doc?.mergePromptDismissedAt ?? 0;
  return sanitizeItems(doc?.items).filter((i) => !accountIds.has(i.id) && i.savedAt > dismissed);
}

export const SAVED_STORAGE_KEY = SAVED_KEY;

// ── Recently viewed ─────────────────────────────────────────────────────────

export function getLocalRecent(nowMs = Date.now()): string[] {
  const doc = read<RecentDoc>(RECENT_KEY);
  if (!doc || !Array.isArray(doc.items)) return [];
  return doc.items
    .filter((i) => i && typeof i.id === "string" && UUID_RE.test(i.id) && typeof i.at === "number" && nowMs - i.at < RECENT_TTL_MS)
    .sort((a, b) => b.at - a.at)
    .map((i) => i.id.toLowerCase())
    .slice(0, MAX_RECENT);
}

export function recordLocalRecent(id: string, nowMs = Date.now()): void {
  if (!UUID_RE.test(id)) return;
  const doc = read<RecentDoc>(RECENT_KEY);
  const items = (doc?.items ?? []).filter((i) => i && i.id !== id.toLowerCase() && nowMs - i.at < RECENT_TTL_MS);
  write(RECENT_KEY, { v: 1, items: [{ id: id.toLowerCase(), at: nowMs }, ...items].slice(0, MAX_RECENT) });
}

export function clearLocalRecent(): void {
  try {
    localStorage.removeItem(RECENT_KEY);
  } catch {
    /* ignore */
  }
}

/** Display-only hint cookie set at sign-in (never used for authorization). */
export function signedInHint(): boolean {
  try {
    return document.cookie.split(";").some((c) => c.trim() === "bbj_signed_in=1");
  } catch {
    return false;
  }
}
