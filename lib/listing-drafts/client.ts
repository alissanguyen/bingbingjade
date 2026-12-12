"use client";
/**
 * Browser side of cross-device unsaved listings (/api/listing-drafts).
 * Every call is best effort: if the server is unreachable the device copy
 * (lib/product-images/draft-store) still works exactly as before.
 */
import type { DraftMeta } from "@/lib/product-images/draft-store";

export type RemoteDraft = {
  sessionId: string;
  device: string | null;
  savedAt: number;
  meta: DraftMeta;
};

/** Coarse, human label for "Unsaved listing from your iPhone". */
export function deviceLabel(ua: string = typeof navigator === "undefined" ? "" : navigator.userAgent): string {
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1)) return "iPad";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  if (/Macintosh|Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Linux/.test(ua)) return "Linux computer";
  return "another device";
}

export async function fetchRemoteDrafts(key: string): Promise<RemoteDraft[]> {
  try {
    const res = await fetch(`/api/listing-drafts?key=${encodeURIComponent(key)}`, { cache: "no-store" });
    if (!res.ok) return [];
    const json = (await res.json()) as { drafts?: { session_id: string; device: string | null; meta: DraftMeta; saved_at: string }[] };
    return (json.drafts ?? []).flatMap((d) => {
      const meta = d.meta;
      if (!meta || typeof meta !== "object" || !Array.isArray(meta.images)) return [];
      return [{
        sessionId: d.session_id,
        device: d.device,
        savedAt: Date.parse(d.saved_at) || meta.savedAt || 0,
        meta: { ...meta, key, sessionId: d.session_id, pending: meta.pending ?? [], originals: meta.originals ?? [] },
      }];
    });
  } catch {
    return [];
  }
}

export async function pushRemoteDraft(key: string, meta: DraftMeta): Promise<void> {
  try {
    await fetch("/api/listing-drafts", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, sessionId: meta.sessionId, device: deviceLabel(), meta }),
      keepalive: JSON.stringify(meta).length < 60_000, // survives closing the tab when small enough
    });
  } catch { /* offline — the device copy still has it */ }
}

export async function closeRemoteDraft(sessionId: string, reason: "discarded" | "empty"): Promise<void> {
  try {
    await fetch("/api/listing-drafts", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, reason }),
    });
  } catch { /* ignore */ }
}

/** Download this session's untouched originals (signed URLs) as Files, by image id. */
export async function downloadSessionOriginals(sessionId: string, names: Map<string, string>): Promise<Map<string, File>> {
  const out = new Map<string, File>();
  try {
    const res = await fetch(`/api/product-images?session=${encodeURIComponent(sessionId)}&raw=1`, { cache: "no-store" });
    if (!res.ok) return out;
    const { files = [] } = (await res.json()) as { files?: { id: string; url: string }[] };
    await Promise.all(files.map(async (f) => {
      try {
        const r = await fetch(f.url);
        if (!r.ok) return;
        const blob = await r.blob();
        out.set(f.id, new File([blob], names.get(f.id) ?? `${f.id}.jpg`, { type: blob.type || "image/jpeg" }));
      } catch { /* that photo just isn't restored */ }
    }));
  } catch { /* ignore */ }
  return out;
}
