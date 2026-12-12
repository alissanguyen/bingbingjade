/**
 * Server side of cross-device unsaved listings (migration_141).
 *
 * The browser keeps its own copy in IndexedDB (lib/product-images/draft-store);
 * this mirrors the snapshot (never image bytes) so the same login can pick
 * the listing up on another device. Every function tolerates the table not
 * existing yet: drafts then simply stay on the device, as before.
 *
 * A saved listing closes its draft in finalizeSession (lib/product-images/server).
 */
import { supabaseAdmin } from "../supabase-admin";
import { type SessionUser } from "../approved-auth";
import { isUuid, uploaderIdentity } from "../product-images/server";

export const DRAFTS_TABLE = "listing_drafts";
export const DRAFT_KEYS = ["add", "employee-add"] as const;
export type DraftKey = (typeof DRAFT_KEYS)[number];
export const isDraftKey = (v: unknown): v is DraftKey => DRAFT_KEYS.includes(v as DraftKey);

/** Same window the device copy uses (DRAFT_MAX_AGE_MS). */
export const SERVER_DRAFT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_META_BYTES = 256 * 1024;

export type ServerDraft = {
  session_id: string;
  draft_key: DraftKey;
  device: string | null;
  meta: Record<string, unknown>;
  saved_at: string;
};

type Fail = { ok: false; status: number; error: string };

function warn(what: string, message: string) {
  console.warn(`[listing-drafts] ${what}: ${message}`);
}

export async function listDrafts(
  session: SessionUser,
  key: unknown,
  now: Date = new Date(),
): Promise<{ ok: true; drafts: ServerDraft[] } | Fail> {
  if (!isDraftKey(key)) return { ok: false, status: 400, error: "Invalid draft key." };
  const { createdBy } = uploaderIdentity(session);
  const since = new Date(now.getTime() - SERVER_DRAFT_MAX_AGE_MS).toISOString();
  const { data, error } = await supabaseAdmin
    .from(DRAFTS_TABLE)
    .select("session_id, draft_key, device, meta, saved_at")
    .eq("created_by", createdBy)
    .eq("draft_key", key)
    .eq("status", "open")
    .gte("saved_at", since)
    .order("saved_at", { ascending: false })
    .limit(5);
  if (error) {
    warn("list failed", error.message);
    return { ok: true, drafts: [] };
  }
  return { ok: true, drafts: (data ?? []) as ServerDraft[] };
}

export type SaveDraftRequest = {
  key: unknown;
  sessionId: unknown;
  device?: unknown;
  meta: unknown;
};

/**
 * Upsert the snapshot for one listing session. A draft that was discarded or
 * finalized is never reopened (a stale tab on another device can't bring it
 * back), and another login's draft is never overwritten.
 */
export async function saveDraft(session: SessionUser, req: SaveDraftRequest): Promise<{ ok: true; saved: boolean } | Fail> {
  if (!isDraftKey(req.key)) return { ok: false, status: 400, error: "Invalid draft key." };
  if (!isUuid(req.sessionId)) return { ok: false, status: 400, error: "Invalid session." };
  if (!req.meta || typeof req.meta !== "object" || Array.isArray(req.meta)) return { ok: false, status: 400, error: "Invalid draft." };
  if (JSON.stringify(req.meta).length > MAX_META_BYTES) return { ok: false, status: 413, error: "Draft too large." };
  const device = typeof req.device === "string" ? req.device.slice(0, 40) : null;
  const { createdBy } = uploaderIdentity(session);

  const { data: existing, error: readErr } = await supabaseAdmin
    .from(DRAFTS_TABLE)
    .select("created_by, status")
    .eq("session_id", req.sessionId)
    .maybeSingle();
  if (readErr) {
    warn("read failed", readErr.message);
    return { ok: true, saved: false };
  }
  const row = existing as { created_by: string; status: string } | null;
  if (row && row.created_by !== createdBy) return { ok: false, status: 404, error: "Not found." };
  if (row && row.status !== "open") return { ok: false, status: 409, error: "This listing was already saved or discarded." };

  const values = { draft_key: req.key, device, meta: req.meta, saved_at: new Date().toISOString() };
  const { error } = row
    ? await supabaseAdmin.from(DRAFTS_TABLE).update(values).eq("session_id", req.sessionId).eq("status", "open")
    : await supabaseAdmin.from(DRAFTS_TABLE).insert({ session_id: req.sessionId, created_by: createdBy, status: "open", ...values });
  if (error) {
    warn("save failed", error.message);
    return { ok: true, saved: false };
  }
  return { ok: true, saved: true };
}

/**
 * Close a draft: "discarded" (Discard pressed) or "empty" (every photo was
 * removed, nothing left to restore — the row is deleted).
 */
export async function closeDraft(
  session: SessionUser,
  sessionId: unknown,
  reason: "discarded" | "empty",
): Promise<{ ok: true } | Fail> {
  if (!isUuid(sessionId)) return { ok: false, status: 400, error: "Invalid session." };
  const { createdBy } = uploaderIdentity(session);
  const q = reason === "empty"
    ? supabaseAdmin.from(DRAFTS_TABLE).delete()
    : supabaseAdmin.from(DRAFTS_TABLE).update({ status: "discarded" });
  const { error } = await q.eq("session_id", sessionId).eq("created_by", createdBy).eq("status", "open");
  if (error) warn("close failed", error.message);
  return { ok: true };
}
