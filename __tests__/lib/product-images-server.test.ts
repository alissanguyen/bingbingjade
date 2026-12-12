import { describe, it, expect, vi, beforeEach } from "vitest";
import { createImageUploadsFake } from "../helpers/image-uploads-fake";

const fake = { current: createImageUploadsFake() };

vi.mock("@/lib/supabase-admin", () => ({
  get supabaseAdmin() { return fake.current.client; },
}));

// The watermark itself is covered by watermark tests + benchmarks; here we
// record what it was given so tests can assert it only ever sees clean sources.
const watermarkCalls: { input: string; placement?: string }[] = [];
let watermarkDelay: Promise<void> | null = null;
vi.mock("@/lib/watermark", () => ({
  applyWatermark: async (input: Buffer, _cat: string, _pos: unknown, opts: { placement?: string }) => {
    watermarkCalls.push({ input: input.toString(), placement: opts.placement });
    if (watermarkDelay) await watermarkDelay;
    return Buffer.from(`wm(${input.toString()}|${opts.placement})`);
  },
}));

import {
  requestUploadSlot,
  processImage,
  removeImages,
  verifySessionImages,
  finalizeSession,
  recordSessionOriginals,
  cleanupAbandonedUploads,
  markRawUploaded,
  getCleanSources,
} from "@/lib/product-images/server";
import type { SessionUser } from "@/lib/approved-auth";

const admin = { type: "admin" } as SessionUser;
const employee = { type: "approved", user: { id: "11111111-1111-4111-8111-111111111111", role: "catalog_contributor" } } as unknown as SessionUser;
const SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const IMG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const IMG2 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PRODUCT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

async function upload(imageId: string, revision: number, placement: "center" | "bottom_left" = "bottom_left", body = `src${revision}`) {
  const slot = await requestUploadSlot(admin, { sessionId: SESSION, imageId, context: "add", kind: "source", revision, logoPlacement: placement });
  if (!slot.ok) throw new Error(slot.error);
  fake.current.put(slot.bucket, slot.path, Buffer.from(body));
  return slot.path;
}

beforeEach(() => {
  fake.current = createImageUploadsFake();
  watermarkCalls.length = 0;
  watermarkDelay = null;
});

describe("upload slot + process", () => {
  it("uploads to permanent revisioned paths and records the result", async () => {
    const src = await upload(IMG, 1);
    expect(src).toBe(`originals/${IMG}-r1`);
    const r = await processImage(admin, { imageId: IMG, revision: 1, sourcePath: src, logoPlacement: "bottom_left", category: "ring" });
    expect(r).toEqual({ ok: true, wmPath: `wm/${IMG}-r1.webp`, revision: 1 });
    expect(fake.current.row(IMG)).toMatchObject({ status: "uploaded", wm_path: `wm/${IMG}-r1.webp`, source_path: src, logo_placement: "bottom_left" });
    expect(fake.current.storage.get(`jade-images/wm/${IMG}-r1.webp`)?.toString()).toBe("wm(src1|bottom_left)");
  });

  it("refuses to watermark anything but this image's own clean source (no double watermark)", async () => {
    await upload(IMG, 1);
    for (const sourcePath of [`wm/${IMG}-r1.webp`, `originals/${IMG2}-r1`, "originals/../wm/x"]) {
      const r = await processImage(admin, { imageId: IMG, revision: 1, sourcePath, logoPlacement: "center" });
      expect(r.ok).toBe(false);
    }
    expect(watermarkCalls).toHaveLength(0);
  });

  it("a stale revision finishing late never overwrites the newer crop, and its file is cleaned up", async () => {
    const src1 = await upload(IMG, 1);
    let release!: () => void;
    watermarkDelay = new Promise((r) => { release = r; });
    const slow = processImage(admin, { imageId: IMG, revision: 1, sourcePath: src1, logoPlacement: "bottom_left" });
    await new Promise((r) => setTimeout(r, 0));
    watermarkDelay = null;
    // Re-crop arrives and finishes first
    const src2 = await upload(IMG, 2, "bottom_left", "recrop");
    const fast = await processImage(admin, { imageId: IMG, revision: 2, sourcePath: src2, logoPlacement: "bottom_left" });
    expect(fast.ok).toBe(true);
    release();
    const late = await slow;
    expect(late).toMatchObject({ ok: false, status: 409 });
    expect(fake.current.row(IMG)).toMatchObject({ revision: 2, wm_path: `wm/${IMG}-r2.webp`, source_path: src2 });
    expect(fake.current.storage.has(`jade-images/wm/${IMG}-r1.webp`)).toBe(false);
  });

  it("logo placement change re-watermarks from the same clean source with a new revision", async () => {
    const src = await upload(IMG, 1, "bottom_left", "clean");
    await processImage(admin, { imageId: IMG, revision: 1, sourcePath: src, logoPlacement: "bottom_left" });
    const r = await processImage(admin, { imageId: IMG, revision: 2, sourcePath: src, logoPlacement: "center" });
    expect(r).toMatchObject({ ok: true, wmPath: `wm/${IMG}-r2.webp` });
    // both runs watermarked the clean source, never a watermarked file
    expect(watermarkCalls.map((c) => c.input)).toEqual(["clean", "clean"]);
    expect(fake.current.storage.get(`jade-images/wm/${IMG}-r2.webp`)?.toString()).toBe("wm(clean|center)");
    // the superseded wm is deleted, the shared source is kept
    expect(fake.current.storage.has(`jade-images/wm/${IMG}-r1.webp`)).toBe(false);
    expect(fake.current.storage.has(`jade-images/${src}`)).toBe(true);
  });

  it("an older revision request is refused after a newer one exists", async () => {
    await upload(IMG, 3);
    const r = await requestUploadSlot(admin, { sessionId: SESSION, imageId: IMG, context: "add", kind: "source", revision: 2 });
    expect(r).toMatchObject({ ok: false, status: 409 });
  });

  it("catalog contributors write to the private drafts bucket and never get a raw-original slot", async () => {
    const slot = await requestUploadSlot(employee, { sessionId: SESSION, imageId: IMG, context: "add", kind: "source", revision: 1 });
    expect(slot).toMatchObject({ ok: true, bucket: "jade-employee-drafts" });
    const raw = await requestUploadSlot(employee, { sessionId: SESSION, imageId: IMG2, context: "add", kind: "raw", revision: 0 });
    expect(raw).toMatchObject({ ok: false, status: 403 });
  });

  it("another account can't touch someone else's session", async () => {
    await requestUploadSlot(employee, { sessionId: SESSION, imageId: IMG, context: "add", kind: "source", revision: 1 });
    const other = { type: "approved", user: { id: "22222222-2222-4222-8222-222222222222", role: "catalog_contributor" } } as unknown as SessionUser;
    const r = await requestUploadSlot(other, { sessionId: SESSION, imageId: IMG, context: "add", kind: "source", revision: 2 });
    expect(r).toMatchObject({ ok: false, status: 403 });
    const v = await verifySessionImages(SESSION, [], { requireAllFromSession: false, createdBy: "employee:22222222-2222-4222-8222-222222222222" });
    expect(v).toMatchObject({ ok: false, status: 403 });
  });
});

describe("remove", () => {
  it("removing an image deletes its files and a late completion can't restore it", async () => {
    const src = await upload(IMG, 1);
    let release!: () => void;
    watermarkDelay = new Promise((r) => { release = r; });
    const inflight = processImage(admin, { imageId: IMG, revision: 1, sourcePath: src, logoPlacement: "bottom_left" });
    await new Promise((r) => setTimeout(r, 0));
    await removeImages(admin, { imageId: IMG });
    release();
    expect(await inflight).toMatchObject({ ok: false, status: 409 });
    expect(fake.current.row(IMG)?.status).toBe("removed");
    expect([...fake.current.storage.keys()].filter((k) => k.includes(IMG))).toEqual([]);
    const again = await requestUploadSlot(admin, { sessionId: SESSION, imageId: IMG, context: "add", kind: "source", revision: 2 });
    expect(again.ok).toBe(false);
  });

  it("never deletes a file a product references (e.g. published image on /edit)", async () => {
    const src = await upload(IMG, 1);
    await processImage(admin, { imageId: IMG, revision: 1, sourcePath: src, logoPlacement: "bottom_left" });
    fake.current.referenced.add(`wm/${IMG}-r1.webp`);
    await removeImages(admin, { imageId: IMG });
    expect(fake.current.storage.has(`jade-images/wm/${IMG}-r1.webp`)).toBe(true);
    expect(fake.current.row(IMG)?.superseded_paths).toContain(`wm/${IMG}-r1.webp`);
  });
});

describe("finalize", () => {
  async function ready(id: string, rev = 1) {
    const src = await upload(id, rev);
    const r = await processImage(admin, { imageId: id, revision: rev, sourcePath: src, logoPlacement: "bottom_left" });
    if (!r.ok) throw new Error(r.error);
    return r.wmPath;
  }

  it("verifies every path is the latest finished upload of the session", async () => {
    const a = await ready(IMG);
    expect((await verifySessionImages(SESSION, [a], { requireAllFromSession: true })).ok).toBe(true);
    // a foreign path on /add is refused
    expect(await verifySessionImages(SESSION, [a, "wm/someone-else.webp"], { requireAllFromSession: true })).toMatchObject({ ok: false });
    // …but allowed on /edit (unchanged published images)
    expect((await verifySessionImages(SESSION, [a, "wm/published.webp"], { requireAllFromSession: false })).ok).toBe(true);
    // a re-crop still in flight: the old revision's path is refused
    await upload(IMG, 2);
    expect(await verifySessionImages(SESSION, [a], { requireAllFromSession: true })).toMatchObject({ ok: false, status: 409 });
  });

  it("finalizes kept images, drops unused ones, and is idempotent", async () => {
    const a = await ready(IMG);
    const b = await ready(IMG2);
    await finalizeSession(SESSION, PRODUCT, [a]);
    expect(fake.current.row(IMG)).toMatchObject({ status: "finalized", product_id: PRODUCT });
    expect(fake.current.row(IMG2)?.status).toBe("removed");
    expect(fake.current.storage.has(`jade-images/${b}`)).toBe(false);
    const snapshot = JSON.stringify(fake.current.tables.product_image_uploads);
    await finalizeSession(SESSION, PRODUCT, [a]);
    expect(JSON.stringify(fake.current.tables.product_image_uploads.map((r) => ({ ...r, updated_at: 0 }))))
      .toBe(JSON.stringify(JSON.parse(snapshot).map((r: Record<string, unknown>) => ({ ...r, updated_at: 0 }))));
    expect(fake.current.storage.has(`jade-images/${a}`)).toBe(true);
  });

  it("links every uploaded original (used or not) to the SKU once", async () => {
    const a = await ready(IMG);
    for (const id of [IMG, IMG2]) {
      const raw = await requestUploadSlot(admin, { sessionId: SESSION, imageId: id, context: "add", kind: "raw", revision: 0 });
      expect(raw.ok).toBe(true);
      await markRawUploaded(admin, id);
    }
    const rows = await finalizeSession(SESSION, PRODUCT, [a]);
    await recordSessionOriginals(rows, "00001234", "vendor-1");
    await recordSessionOriginals(rows, "00001234", "vendor-1");
    expect(fake.current.tables.product_original_images.map((r) => r.original_storage_path).sort())
      .toEqual([`originals/${IMG}-raw`, `originals/${IMG2}-raw`]);
    // the raw original of the unused image is kept for provenance
    expect(fake.current.row(IMG2)?.status).toBe("removed");
  });
});

describe("cleanup of abandoned sessions", () => {
  it("expires old unsaved sessions and deletes their files, idempotently", async () => {
    await upload(IMG, 1);
    await requestUploadSlot(admin, { sessionId: SESSION, imageId: IMG2, context: "add", kind: "raw", revision: 0 });
    fake.current.put("jade-images", `originals/${IMG2}-raw`);
    await markRawUploaded(admin, IMG2);
    fake.current.age(100);
    const r1 = await cleanupAbandonedUploads(72);
    expect(r1.expired).toBe(2);
    expect([...fake.current.storage.keys()]).toEqual([]);
    const r2 = await cleanupAbandonedUploads(72);
    expect(r2).toEqual({ expired: 0, filesDeleted: 0, removedRetried: 0 });
  });

  it("leaves recent sessions alone", async () => {
    await upload(IMG, 1);
    fake.current.age(10);
    expect((await cleanupAbandonedUploads(72)).expired).toBe(0);
    expect(fake.current.storage.size).toBe(1);
  });

  it("never touches finalized images or anything a product references", async () => {
    const src = await upload(IMG, 1);
    const p = await processImage(admin, { imageId: IMG, revision: 1, sourcePath: src, logoPlacement: "bottom_left" });
    if (!p.ok) throw new Error();
    await finalizeSession(SESSION, PRODUCT, [p.wmPath]);
    // A second, abandoned session whose file somehow ended up referenced
    const S2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const slot = await requestUploadSlot(admin, { sessionId: S2, imageId: IMG2, context: "edit", kind: "source", revision: 1 });
    if (!slot.ok) throw new Error();
    fake.current.put("jade-images", slot.path);
    fake.current.referenced.add(slot.path);
    fake.current.age(1000);
    await cleanupAbandonedUploads(72);
    expect(fake.current.row(IMG)?.status).toBe("finalized");
    expect(fake.current.storage.has(`jade-images/${p.wmPath}`)).toBe(true);
    expect(fake.current.storage.has(`jade-images/${src}`)).toBe(true);
    expect(fake.current.storage.has(`jade-images/${slot.path}`)).toBe(true);
  });
});

describe("clean sources for /edit", () => {
  it("finds the real source after a logo-placement change (wm r2 made from originals r1)", async () => {
    const src = await upload(IMG, 1);
    const r1 = await processImage(admin, { imageId: IMG, revision: 1, sourcePath: src, logoPlacement: "bottom_left" });
    if (!r1.ok) throw new Error(r1.error);
    // placement changed: same clean source, new revision
    const r2 = await processImage(admin, { imageId: IMG, revision: 2, sourcePath: src, logoPlacement: "center" });
    if (!r2.ok) throw new Error(r2.error);
    expect(r2.wmPath).toBe(`wm/${IMG}-r2.webp`);
    await finalizeSession(SESSION, PRODUCT, [r2.wmPath]);

    const res = await getCleanSources(admin, [r2.wmPath, "wm/legacy-photo.webp"]);
    expect(res).toEqual({ ok: true, sources: { [r2.wmPath]: `originals/${IMG}-r1` } });
    // the source the published photo came from is still in Storage
    expect(fake.current.storage.has(`jade-images/originals/${IMG}-r1`)).toBe(true);
  });

  it("only answers for the caller's own uploads and rejects bad input", async () => {
    const src = await upload(IMG, 1);
    const r = await processImage(admin, { imageId: IMG, revision: 1, sourcePath: src, logoPlacement: "bottom_left" });
    if (!r.ok) throw new Error(r.error);
    expect(await getCleanSources(employee, [r.wmPath])).toEqual({ ok: true, sources: {} });
    expect(await getCleanSources(admin, ["originals/x"])).toMatchObject({ ok: false, status: 400 });
    expect(await getCleanSources(admin, "wm/x")).toMatchObject({ ok: false, status: 400 });
  });
});
