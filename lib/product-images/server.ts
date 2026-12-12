/**
 * Server side of background product-image uploads (migration_138).
 *
 * Flow per image (driven by lib/product-images/queue.ts in the browser):
 *   1. requestUploadSlot  → signed URL for a direct browser → Storage PUT
 *   2. processImage       → watermark the uploaded source with the existing
 *                           sharp pipeline (lib/watermark) and store wm/…
 *   3. finalize*          → Add Product / Save only verifies + links paths
 *
 * Invariants
 *   - Paths are permanent from the start: wm/<id>-r<rev>.webp and
 *     originals/<id>-r<rev> (same wm ↔ originals naming the rest of the app
 *     uses), so finalizing never moves or re-uploads anything.
 *   - A result is only recorded if its revision is still the image's latest
 *     (conditional UPDATE), so a stale crop/placement finishing late can't
 *     overwrite a newer one; its file is deleted instead.
 *   - Files are only ever deleted through deleteIfUnreferenced, which refuses
 *     any path a product or product option references.
 *   - The bucket is chosen from the login exactly as /api/upload-image does:
 *     catalog contributors write only to the private drafts bucket.
 */

import { supabaseAdmin } from "../supabase-admin";
import { applyWatermark } from "../watermark";
import { EMPLOYEE_DRAFT_BUCKET, IMAGE_BUCKET } from "../storage";
import { isAdmin, isCatalogContributor, type SessionUser } from "../approved-auth";
import { isLogoPlacement, type LogoPlacement } from "./placement";

export const UPLOADS_TABLE = "product_image_uploads";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

export type UploadRow = {
  id: string;
  session_id: string;
  context: "add" | "edit";
  product_id: string | null;
  bucket: string;
  created_by: string;
  raw_path: string | null;
  source_path: string | null;
  wm_path: string | null;
  revision: number;
  display_order: number;
  crop: Record<string, unknown> | null;
  logo_placement: LogoPlacement | null;
  status: "queued" | "processing" | "uploaded" | "failed" | "removed" | "finalized" | "expired";
  error: string | null;
  superseded_paths: string[];
  created_at: string;
  updated_at: string;
};

export type Fail = { ok: false; status: number; error: string };

// ── Identity / bucket ─────────────────────────────────────────────────────────

export function uploaderIdentity(session: SessionUser): { createdBy: string; bucket: string; isEmployee: boolean } {
  const isEmployee = isCatalogContributor(session);
  const createdBy = isAdmin(session)
    ? "admin"
    : `${isEmployee ? "employee" : "approved"}:${(session as Extract<SessionUser, { type: "approved" }>).user.id}`;
  return { createdBy, bucket: isEmployee ? EMPLOYEE_DRAFT_BUCKET : IMAGE_BUCKET, isEmployee };
}

/** Admin can act on any session; others only on rows they created. */
function canTouch(row: Pick<UploadRow, "created_by">, createdBy: string): boolean {
  return createdBy === "admin" || row.created_by === createdBy;
}

// ── Paths ─────────────────────────────────────────────────────────────────────

export const sourcePathFor = (imageId: string, revision: number) => `originals/${imageId}-r${revision}`;
export const rawPathFor = (imageId: string) => `originals/${imageId}-raw`;
export const wmPathFor = (imageId: string, revision: number) => `wm/${imageId}-r${revision}.webp`;

/** wm/<stem>.<ext> → originals/<stem>: the long-standing pairing (see /api/image/record-original). */
export function originalPathForWm(wmPath: string): string | null {
  const m = /^wm\/(.+)\.[^./]+$/.exec(wmPath);
  return m ? `originals/${m[1]}` : null;
}

// ── Safe delete ───────────────────────────────────────────────────────────────

/**
 * Delete storage objects that no product or product option references.
 * Returns the paths actually removed (or already gone). Never throws.
 */
export async function deleteIfUnreferenced(bucket: string, paths: (string | null | undefined)[]): Promise<string[]> {
  const unique = [...new Set(paths.filter((p): p is string => !!p))];
  const deletable: string[] = [];
  for (const p of unique) {
    const { data, error } = await supabaseAdmin.rpc("image_path_is_referenced", { p_path: p });
    if (error) {
      console.warn("[product-images] reference check failed — keeping", p, error.message);
      continue;
    }
    if (data === false) deletable.push(p);
  }
  if (deletable.length === 0) return [];
  const { error } = await supabaseAdmin.storage.from(bucket).remove(deletable);
  if (error) {
    console.warn("[product-images] delete failed — will retry in cleanup", error.message);
    return [];
  }
  return deletable;
}

// ── 1. Upload slot ────────────────────────────────────────────────────────────

export type SlotRequest = {
  sessionId: string;
  imageId: string;
  context: "add" | "edit";
  productId?: string | null;
  kind: "source" | "raw";
  revision: number;
  displayOrder?: number;
  crop?: Record<string, unknown> | null;
  logoPlacement?: LogoPlacement;
};

export async function requestUploadSlot(
  session: SessionUser,
  req: SlotRequest,
): Promise<{ ok: true; signedUrl: string; token: string; path: string; bucket: string } | Fail> {
  if (!isUuid(req.sessionId) || !isUuid(req.imageId)) return { ok: false, status: 400, error: "Invalid ids." };
  if (req.context !== "add" && req.context !== "edit") return { ok: false, status: 400, error: "Invalid context." };
  if (req.productId != null && !isUuid(req.productId)) return { ok: false, status: 400, error: "Invalid product id." };
  if (!Number.isInteger(req.revision) || req.revision < 0) return { ok: false, status: 400, error: "Invalid revision." };
  if (req.logoPlacement !== undefined && !isLogoPlacement(req.logoPlacement)) {
    return { ok: false, status: 400, error: "Invalid logo placement." };
  }

  const { createdBy, bucket, isEmployee } = uploaderIdentity(session);
  if (req.kind === "raw" && isEmployee) {
    // Same as /api/upload-image: employees never get a separate originals copy.
    return { ok: false, status: 403, error: "Not available for this account." };
  }

  const { data: existing } = await supabaseAdmin.from(UPLOADS_TABLE).select("*").eq("id", req.imageId).maybeSingle();
  const row = existing as UploadRow | null;
  if (row) {
    if (row.session_id !== req.sessionId || !canTouch(row, createdBy)) {
      return { ok: false, status: 403, error: "Image belongs to another session." };
    }
    if (row.status === "removed" || row.status === "finalized" || row.status === "expired") {
      return { ok: false, status: 409, error: `Image is ${row.status}.` };
    }
    if (req.kind === "source" && req.revision < row.revision) {
      return { ok: false, status: 409, error: "A newer version of this image exists." };
    }
  }

  const path = req.kind === "raw" ? rawPathFor(req.imageId) : sourcePathFor(req.imageId, req.revision);

  const fields: Record<string, unknown> = {};
  if (req.kind === "source") {
    fields.revision = req.revision;
    fields.status = "processing";
    fields.error = null;
    // Track the file from the moment it may exist, so remove/cleanup can always
    // find it — the previous revision's source becomes garbage.
    fields.source_path = path;
    if (row?.source_path && row.source_path !== path) {
      fields.superseded_paths = [...new Set([...(row.superseded_paths ?? []), row.source_path])];
    }
    if (req.crop !== undefined) fields.crop = req.crop;
    if (req.logoPlacement) fields.logo_placement = req.logoPlacement;
  }
  if (req.displayOrder !== undefined) fields.display_order = req.displayOrder;

  if (!row) {
    const { error } = await supabaseAdmin.from(UPLOADS_TABLE).insert({
      id: req.imageId,
      session_id: req.sessionId,
      context: req.context,
      product_id: req.productId ?? null,
      bucket,
      created_by: createdBy,
      status: "queued",
      ...fields,
    });
    if (error) return { ok: false, status: 500, error: error.message };
  } else if (Object.keys(fields).length) {
    const { error } = await supabaseAdmin.from(UPLOADS_TABLE).update(fields).eq("id", req.imageId);
    if (error) return { ok: false, status: 500, error: error.message };
  }

  // upsert: a retry of the same revision may overwrite its own partial upload.
  const { data, error } = await supabaseAdmin.storage.from(bucket).createSignedUploadUrl(path, { upsert: true });
  if (error || !data) return { ok: false, status: 500, error: error?.message ?? "Could not create upload URL." };
  return { ok: true, signedUrl: data.signedUrl, token: data.token, path, bucket };
}

/** Record that the raw original finished uploading (provenance, linked at finalize). */
export async function markRawUploaded(session: SessionUser, imageId: string): Promise<{ ok: true } | Fail> {
  if (!isUuid(imageId)) return { ok: false, status: 400, error: "Invalid id." };
  const { createdBy } = uploaderIdentity(session);
  const { data } = await supabaseAdmin.from(UPLOADS_TABLE).select("id, created_by, status").eq("id", imageId).maybeSingle();
  if (!data || !canTouch(data as UploadRow, createdBy)) return { ok: false, status: 404, error: "Not found." };
  const { error } = await supabaseAdmin.from(UPLOADS_TABLE).update({ raw_path: rawPathFor(imageId) }).eq("id", imageId);
  return error ? { ok: false, status: 500, error: error.message } : { ok: true };
}

// ── 2. Process (watermark) ────────────────────────────────────────────────────

export type ProcessRequest = {
  imageId: string;
  revision: number;
  /** Which uploaded source to watermark. Must belong to this image. */
  sourcePath: string;
  logoPlacement: LogoPlacement;
  category?: string;
};

export async function processImage(
  session: SessionUser,
  req: ProcessRequest,
): Promise<{ ok: true; wmPath: string; revision: number } | Fail> {
  if (!isUuid(req.imageId)) return { ok: false, status: 400, error: "Invalid id." };
  if (!Number.isInteger(req.revision) || req.revision < 0) return { ok: false, status: 400, error: "Invalid revision." };
  if (!isLogoPlacement(req.logoPlacement)) return { ok: false, status: 400, error: "Invalid logo placement." };
  // Only this image's own uploads may be used as a source — never an arbitrary
  // path, and never a wm/ (already watermarked) file.
  if (!req.sourcePath.startsWith(`originals/${req.imageId}-`)) {
    return { ok: false, status: 400, error: "Invalid source path." };
  }

  const { createdBy } = uploaderIdentity(session);
  const { data: rowData } = await supabaseAdmin.from(UPLOADS_TABLE).select("*").eq("id", req.imageId).maybeSingle();
  const row = rowData as UploadRow | null;
  if (!row || !canTouch(row, createdBy)) return { ok: false, status: 404, error: "Image not found." };
  if (row.status === "removed" || row.status === "expired") return { ok: false, status: 409, error: "Image was removed." };
  if (req.revision < row.revision) return { ok: false, status: 409, error: "Superseded by a newer version." };

  // Claim the revision (a placement change reuses the existing source with a new revision).
  if (req.revision > row.revision) {
    const { data: claimed } = await supabaseAdmin
      .from(UPLOADS_TABLE)
      .update({ revision: req.revision, status: "processing", error: null })
      .eq("id", req.imageId)
      .lt("revision", req.revision)
      .neq("status", "removed")
      .select("id");
    if (!claimed || claimed.length === 0) return { ok: false, status: 409, error: "Superseded by a newer version." };
  }

  const { data: blob, error: dlErr } = await supabaseAdmin.storage.from(row.bucket).download(req.sourcePath);
  if (dlErr || !blob) {
    await supabaseAdmin.from(UPLOADS_TABLE).update({ status: "failed", error: "Source upload not found." })
      .eq("id", req.imageId).eq("revision", req.revision);
    return { ok: false, status: 422, error: "Source upload not found — retry the upload." };
  }

  let watermarked: Buffer;
  try {
    watermarked = await applyWatermark(Buffer.from(await blob.arrayBuffer()), req.category ?? "", undefined, {
      placement: req.logoPlacement,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Processing failed";
    await supabaseAdmin.from(UPLOADS_TABLE).update({ status: "failed", error: msg })
      .eq("id", req.imageId).eq("revision", req.revision);
    return { ok: false, status: 422, error: "This image couldn't be processed. Try re-cropping or a different file." };
  }

  const wmPath = wmPathFor(req.imageId, req.revision);
  const { error: upErr } = await supabaseAdmin.storage.from(row.bucket).upload(wmPath, watermarked, {
    contentType: "image/webp",
    cacheControl: "31536000",
    upsert: true,
  });
  if (upErr) {
    await supabaseAdmin.from(UPLOADS_TABLE).update({ status: "failed", error: upErr.message })
      .eq("id", req.imageId).eq("revision", req.revision);
    return { ok: false, status: 502, error: "Upload to storage failed." };
  }

  // Record the result only if this is still the latest revision and the image
  // wasn't removed meanwhile.
  const { data: latest } = await supabaseAdmin.from(UPLOADS_TABLE).select("*").eq("id", req.imageId).maybeSingle();
  const cur = latest as UploadRow | null;
  const superseded = cur
    ? [cur.wm_path, cur.source_path].filter((p): p is string => !!p && p !== wmPath && p !== req.sourcePath)
    : [];
  const { data: won } = await supabaseAdmin
    .from(UPLOADS_TABLE)
    .update({
      wm_path: wmPath,
      source_path: req.sourcePath,
      logo_placement: req.logoPlacement,
      status: "uploaded",
      error: null,
      superseded_paths: [...new Set([...(cur?.superseded_paths ?? []), ...superseded])],
    })
    .eq("id", req.imageId)
    .eq("revision", req.revision)
    .not("status", "in", "(removed,expired)")
    .select("id");

  if (!won || won.length === 0) {
    // Lost the race (newer revision or removed): our file is orphaned.
    await deleteIfUnreferenced(row.bucket, [wmPath]);
    return { ok: false, status: 409, error: "Superseded by a newer version." };
  }

  // Old revisions' files are garbage now — unless a product still uses them
  // (e.g. the published image on /edit until the edit is saved).
  if (superseded.length) {
    const gone = await deleteIfUnreferenced(row.bucket, superseded);
    if (gone.length) {
      const remaining = [...new Set([...(cur?.superseded_paths ?? []), ...superseded])].filter((p) => !gone.includes(p));
      await supabaseAdmin.from(UPLOADS_TABLE).update({ superseded_paths: remaining }).eq("id", req.imageId);
    }
  }

  return { ok: true, wmPath, revision: req.revision };
}

// ── Remove / discard ──────────────────────────────────────────────────────────

/** Remove one image: late completions are refused, its unreferenced files deleted. Raw original kept (provenance) unless discarding. */
export async function removeImages(
  session: SessionUser,
  filter: { imageId?: string; sessionId?: string },
  opts: { includeRaw?: boolean } = {},
): Promise<{ ok: true; removed: number } | Fail> {
  if (filter.imageId !== undefined && !isUuid(filter.imageId)) return { ok: false, status: 400, error: "Invalid id." };
  if (filter.sessionId !== undefined && !isUuid(filter.sessionId)) return { ok: false, status: 400, error: "Invalid id." };
  if (!filter.imageId && !filter.sessionId) return { ok: false, status: 400, error: "Nothing to remove." };
  const { createdBy } = uploaderIdentity(session);

  let q = supabaseAdmin.from(UPLOADS_TABLE).select("*");
  q = filter.imageId ? q.eq("id", filter.imageId) : q.eq("session_id", filter.sessionId!);
  const { data } = await q;
  const rows = ((data ?? []) as UploadRow[]).filter(
    (r) => canTouch(r, createdBy) && r.status !== "finalized" && r.status !== "expired",
  );

  for (const r of rows) {
    await supabaseAdmin.from(UPLOADS_TABLE).update({ status: "removed" }).eq("id", r.id);
    const paths = [r.wm_path, r.source_path, ...r.superseded_paths, ...(opts.includeRaw ? [r.raw_path] : [])];
    const gone = await deleteIfUnreferenced(r.bucket, paths);
    const left = paths.filter((p): p is string => !!p && !gone.includes(p) && (opts.includeRaw || p !== r.raw_path));
    await supabaseAdmin.from(UPLOADS_TABLE).update({ superseded_paths: left }).eq("id", r.id);
  }
  return { ok: true, removed: rows.length };
}

// ── Recovery ──────────────────────────────────────────────────────────────────

export async function getSessionRows(session: SessionUser, sessionId: string): Promise<{ ok: true; rows: UploadRow[] } | Fail> {
  if (!isUuid(sessionId)) return { ok: false, status: 400, error: "Invalid id." };
  const { createdBy } = uploaderIdentity(session);
  const { data, error } = await supabaseAdmin.from(UPLOADS_TABLE).select("*").eq("session_id", sessionId);
  if (error) return { ok: false, status: 500, error: error.message };
  return { ok: true, rows: ((data ?? []) as UploadRow[]).filter((r) => canTouch(r, createdBy)) };
}

/**
 * Short-lived download links for a session's untouched originals, so a
 * listing started on another device can be restored with its photos
 * (re-cropping needs the full image, which only exists as the raw upload).
 */
export async function getRawDownloadUrls(
  session: SessionUser,
  sessionId: string,
): Promise<{ ok: true; files: { id: string; url: string }[] } | Fail> {
  const res = await getSessionRows(session, sessionId);
  if (!res.ok) return res;
  const files: { id: string; url: string }[] = [];
  for (const r of res.rows) {
    if (!r.raw_path || r.status === "removed" || r.status === "expired") continue;
    const { data } = await supabaseAdmin.storage.from(r.bucket).createSignedUrl(r.raw_path, 600);
    if (data?.signedUrl) files.push({ id: r.id, url: data.signedUrl });
  }
  return { ok: true, files };
}

/**
 * The clean (un-watermarked) source behind each published wm/ path.
 *
 * Not derivable from the wm/ name: a logo-placement change re-watermarks
 * from the same source under a new revision (wm/<id>-r2.webp is made from
 * originals/<id>-r1), so the recorded source_path is the truth. Paths with no
 * upload record (older listings) are simply left out; callers fall back to
 * the long-standing wm/<stem> ↔ originals/<stem> pairing.
 */
export async function getCleanSources(
  session: SessionUser,
  wmPaths: unknown,
): Promise<{ ok: true; sources: Record<string, string> } | Fail> {
  if (!Array.isArray(wmPaths) || wmPaths.length > 200 || !wmPaths.every((p) => typeof p === "string" && p.startsWith("wm/"))) {
    return { ok: false, status: 400, error: "Invalid paths." };
  }
  if (!wmPaths.length) return { ok: true, sources: {} };
  const { createdBy } = uploaderIdentity(session);
  const { data, error } = await supabaseAdmin
    .from(UPLOADS_TABLE)
    .select("wm_path, source_path, bucket, created_by, status")
    .in("wm_path", wmPaths as string[]);
  if (error) return { ok: false, status: 500, error: error.message };
  const sources: Record<string, string> = {};
  for (const r of (data ?? []) as Pick<UploadRow, "wm_path" | "source_path" | "bucket" | "created_by" | "status">[]) {
    if (!r.wm_path || !r.source_path || r.bucket !== IMAGE_BUCKET || !canTouch(r, createdBy)) continue;
    if (r.status === "removed" || r.status === "expired") continue;
    sources[r.wm_path] = r.source_path;
  }
  return { ok: true, sources };
}

// ── 3. Finalize ───────────────────────────────────────────────────────────────

/**
 * Verify that every wm/ path a save is about to store that claims to come
 * from this session is that image's latest, successfully processed result.
 * Paths not in the session (existing published images on /edit) pass through.
 */
export async function verifySessionImages(
  sessionId: string,
  imagePaths: string[],
  opts: { requireAllFromSession: boolean; createdBy?: string },
): Promise<{ ok: true; rows: UploadRow[] } | Fail> {
  if (!isUuid(sessionId)) return { ok: false, status: 400, error: "Invalid upload session." };
  const { data, error } = await supabaseAdmin.from(UPLOADS_TABLE).select("*").eq("session_id", sessionId);
  if (error) return { ok: false, status: 500, error: error.message };
  const rows = (data ?? []) as UploadRow[];
  if (opts.createdBy && rows.some((r) => !canTouch(r, opts.createdBy!))) {
    return { ok: false, status: 403, error: "Upload session belongs to another account." };
  }
  const byWm = new Map(rows.filter((r) => r.wm_path).map((r) => [r.wm_path!, r]));
  const sessionIds = new Set(rows.map((r) => r.id));

  for (const p of imagePaths) {
    const r = byWm.get(p);
    if (r) {
      if (r.status !== "uploaded" && r.status !== "finalized") {
        return { ok: false, status: 409, error: "An image is still processing. Wait for all uploads to finish." };
      }
      continue;
    }
    // A wm path that looks like one of this session's images but isn't its latest result.
    const m = /^wm\/([0-9a-f-]{36})-r\d+\.webp$/i.exec(p);
    if (m && sessionIds.has(m[1])) {
      return { ok: false, status: 409, error: "An image was re-cropped and its newest version hasn't finished uploading." };
    }
    if (opts.requireAllFromSession) {
      return { ok: false, status: 400, error: "An image wasn't uploaded through this listing. Remove it and add it again." };
    }
  }
  return { ok: true, rows };
}

/** Mark a session's images finalized and link them to the product. Idempotent. */
export async function finalizeSession(sessionId: string, productId: string, keptPaths: string[]): Promise<UploadRow[]> {
  const { data } = await supabaseAdmin.from(UPLOADS_TABLE).select("*").eq("session_id", sessionId);
  const rows = (data ?? []) as UploadRow[];
  const kept = new Set(keptPaths);
  const now = new Date().toISOString();
  for (const r of rows) {
    if (r.status === "finalized" || r.status === "expired") continue;
    const isKept = !!r.wm_path && kept.has(r.wm_path) && r.status === "uploaded";
    if (isKept) {
      await supabaseAdmin.from(UPLOADS_TABLE)
        .update({ status: "finalized", product_id: productId, finalized_at: now })
        .eq("id", r.id);
    } else if (r.status !== "removed") {
      // Uploaded but not used in the saved listing → no longer needed.
      await supabaseAdmin.from(UPLOADS_TABLE).update({ status: "removed", product_id: productId }).eq("id", r.id);
      await deleteIfUnreferenced(r.bucket, [r.wm_path, r.source_path]);
    }
  }
  // Superseded files across the session (re-crops, placement changes) are dead now.
  for (const r of rows) {
    if (r.superseded_paths.length) {
      const gone = await deleteIfUnreferenced(r.bucket, r.superseded_paths);
      if (gone.length) {
        await supabaseAdmin.from(UPLOADS_TABLE)
          .update({ superseded_paths: r.superseded_paths.filter((p) => !gone.includes(p)) })
          .eq("id", r.id);
      }
    }
  }
  // Close the cross-device draft (migration_141) so no device offers it again.
  // Best effort: the table may not exist yet, and this must never fail a save.
  try {
    const { error } = await supabaseAdmin.from("listing_drafts").update({ status: "finalized" })
      .eq("session_id", sessionId).eq("status", "open");
    if (error) console.warn("[product-images] closing listing draft failed:", error.message);
  } catch { /* ignore */ }
  return rows;
}

/**
 * Provenance: link every untouched original uploaded in this session to the
 * SKU — every file the admin added, used or not, exactly like the old
 * per-file /api/image/record-original loop (now without re-uploading).
 */
export async function recordSessionOriginals(rows: UploadRow[], sku: string | null, vendorId: string | null): Promise<void> {
  if (!sku) return;
  const paths = [...new Set(rows.filter((r) => r.bucket === IMAGE_BUCKET).map((r) => r.raw_path).filter((p): p is string => !!p))];
  if (!paths.length) return;
  const { data: existing } = await supabaseAdmin
    .from("product_original_images")
    .select("original_storage_path")
    .eq("sku", sku)
    .in("original_storage_path", paths);
  const have = new Set(((existing ?? []) as { original_storage_path: string }[]).map((e) => e.original_storage_path));
  const fresh = paths.filter((p) => !have.has(p));
  if (!fresh.length) return;
  const { error } = await supabaseAdmin
    .from("product_original_images")
    .insert(fresh.map((p) => ({ sku, original_storage_path: p, vendor_id: vendorId })));
  if (error) console.warn("[product-images] product_original_images insert failed:", error.message);
}

// ── Cleanup (cron) ────────────────────────────────────────────────────────────

/** An unsaved listing (migration_141) still within its 7-day restore window keeps its photos. */
async function hasOpenListingDraft(sessionId: string, now: Date): Promise<boolean> {
  try {
    const since = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString();
    const { data, error } = await supabaseAdmin
      .from("listing_drafts")
      .select("session_id")
      .eq("session_id", sessionId)
      .eq("status", "open")
      .gte("saved_at", since)
      .limit(1);
    if (error) return false; // table not there yet: behave as before
    return (data ?? []).length > 0;
  } catch {
    return false;
  }
}

/**
 * Expire sessions untouched for `ttlHours` and delete their files — but only
 * files no product references. Finalized rows are never touched except for
 * their superseded leftovers. Idempotent: safe to run repeatedly.
 */
export async function cleanupAbandonedUploads(ttlHours: number, now: Date = new Date()) {
  const cutoff = new Date(now.getTime() - ttlHours * 3600 * 1000).toISOString();
  const result = { expired: 0, filesDeleted: 0, removedRetried: 0 };

  // Sessions: a session is abandoned only if NONE of its rows were touched recently.
  const { data: stale } = await supabaseAdmin
    .from(UPLOADS_TABLE)
    .select("*")
    .in("status", ["queued", "processing", "uploaded", "failed"])
    .lt("updated_at", cutoff)
    .limit(500);
  const sessions = new Set(((stale ?? []) as UploadRow[]).map((r) => r.session_id));

  for (const sessionId of sessions) {
    const { data } = await supabaseAdmin.from(UPLOADS_TABLE).select("*").eq("session_id", sessionId);
    const rows = (data ?? []) as UploadRow[];
    if (rows.some((r) => r.updated_at >= cutoff)) continue; // still active
    if (await hasOpenListingDraft(sessionId, now)) continue; // unsaved listing still offered on other devices
    if (rows.some((r) => r.status === "finalized")) {
      // Saved listing: only unsaved leftovers go; provenance originals stay.
      for (const r of rows.filter((x) => x.status !== "finalized" && x.status !== "expired")) {
        const gone = await deleteIfUnreferenced(r.bucket, [r.wm_path, r.source_path, ...r.superseded_paths]);
        result.filesDeleted += gone.length;
        await supabaseAdmin.from(UPLOADS_TABLE).update({ status: "expired" }).eq("id", r.id);
        result.expired++;
      }
      continue;
    }
    for (const r of rows.filter((x) => x.status !== "expired")) {
      const gone = await deleteIfUnreferenced(r.bucket, [r.wm_path, r.source_path, r.raw_path, ...r.superseded_paths]);
      result.filesDeleted += gone.length;
      await supabaseAdmin.from(UPLOADS_TABLE).update({ status: "expired" }).eq("id", r.id);
      result.expired++;
    }
  }

  // Retry deletions that failed earlier (removed rows and finalized rows' superseded files).
  const { data: leftovers } = await supabaseAdmin
    .from(UPLOADS_TABLE)
    .select("*")
    .in("status", ["removed", "finalized"])
    .neq("superseded_paths", "{}")
    .limit(500);
  for (const r of (leftovers ?? []) as UploadRow[]) {
    const gone = await deleteIfUnreferenced(r.bucket, r.superseded_paths);
    if (gone.length) {
      result.filesDeleted += gone.length;
      result.removedRetried++;
      await supabaseAdmin.from(UPLOADS_TABLE)
        .update({ superseded_paths: r.superseded_paths.filter((p) => !gone.includes(p)) })
        .eq("id", r.id);
    }
  }
  return result;
}
