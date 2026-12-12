import { describe, it, expect } from "vitest";
import { ImageUploadQueue, ApiError, type QueueApi } from "@/lib/product-images/queue";
import type { CropSpec } from "@/lib/product-images/crop-render";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** A fake server + storage with latency, recording what happened. */
function harness(opts: { latency?: number; renderMs?: number; failProcess?: (imageId: string, attempt: number) => boolean; uploadOriginals?: boolean } = {}) {
  const latency = opts.latency ?? 2;
  const calls = { slot: [] as { imageId: string; kind: string; revision: number }[], put: [] as string[], process: [] as { imageId: string; revision: number; sourcePath: string; logoPlacement: string }[], remove: [] as string[], discard: [] as string[], rawDone: [] as string[], render: 0 };
  const active = { render: 0, upload: 0, maxRender: 0, maxUpload: 0, raw: 0, maxRaw: 0 };
  const attempts = new Map<string, number>();
  const removed = new Set<string>();
  const latest = new Map<string, number>();

  const api: QueueApi = {
    async slot(b) {
      calls.slot.push({ imageId: b.imageId, kind: b.kind, revision: b.revision });
      if (removed.has(b.imageId)) throw new ApiError("Image is removed.", 409);
      if (b.kind === "raw") { active.raw++; active.maxRaw = Math.max(active.maxRaw, active.raw); }
      else latest.set(b.imageId, Math.max(latest.get(b.imageId) ?? 0, b.revision));
      await tick(latency);
      return { signedUrl: `put://${b.imageId}/${b.kind}/${b.revision}`, path: b.kind === "raw" ? `originals/${b.imageId}-raw` : `originals/${b.imageId}-r${b.revision}` };
    },
    async put(url, _blob, signal) {
      if (!url.includes("/raw/")) { active.upload++; active.maxUpload = Math.max(active.maxUpload, active.upload); }
      try {
        await tick(latency * 3);
        if (signal?.aborted) throw new DOMException("aborted", "AbortError");
        calls.put.push(url);
      } finally {
        if (!url.includes("/raw/")) active.upload--;
      }
    },
    async process(b) {
      calls.process.push({ imageId: b.imageId, revision: b.revision, sourcePath: b.sourcePath, logoPlacement: b.logoPlacement });
      const n = (attempts.get(b.imageId) ?? 0) + 1;
      attempts.set(b.imageId, n);
      await tick(latency);
      if (removed.has(b.imageId)) throw new ApiError("Image was removed.", 409);
      if (opts.failProcess?.(b.imageId, n)) throw new ApiError("boom", 422);
      latest.set(b.imageId, Math.max(latest.get(b.imageId) ?? 0, b.revision));
      return { wmPath: `wm/${b.imageId}-r${b.revision}.webp`, revision: b.revision };
    },
    async rawDone(id) { calls.rawDone.push(id); active.raw--; },
    async remove(id) { calls.remove.push(id); removed.add(id); },
    async discard(id) { calls.discard.push(id); },
  };
  const render = async (_b: Blob, crop: CropSpec) => {
    calls.render++;
    active.render++;
    active.maxRender = Math.max(active.maxRender, active.render);
    await tick(opts.renderMs ?? 3);
    active.render--;
    return new Blob([JSON.stringify(crop)], { type: "image/jpeg" });
  };
  const queue = new ImageUploadQueue({
    sessionId: "s1", context: "add", category: "bracelet", placement: "bottom_left",
    api, render, uploadOriginals: opts.uploadOriginals ?? false,
    concurrency: { render: 2, upload: 4, raw: 2 },
  });
  return { queue, calls, active };
}

const crop = (n = 0): CropSpec => ({ x: n, y: 0, width: 100, height: 100 });
const file = (name = "a.jpg") => new Blob([name], { type: "image/jpeg" });

describe("ImageUploadQueue", () => {
  it.each([1, 10, 20, 30, 50])("uploads %i cropped images in the background with bounded concurrency, in order", async (n) => {
    const { queue, calls, active } = harness();
    const ids = Array.from({ length: n }, (_, i) => queue.addLocal(file(`${i}.jpg`), `${i}.jpg`));
    ids.forEach((id, i) => queue.setCrop(id, crop(i)));
    await queue.whenIdle();
    const s = queue.getSnapshot();
    expect(s.counts.uploaded).toBe(n);
    expect(s.counts.failed).toBe(0);
    expect(queue.blocker()).toBeNull();
    expect(queue.finalPaths()).toEqual(ids.map((id) => `wm/${id}-r1.webp`));
    // each image rendered, sent and processed exactly once
    expect(calls.render).toBe(n);
    expect(calls.put).toHaveLength(n);
    expect(calls.process).toHaveLength(n);
    expect(active.maxRender).toBeLessThanOrEqual(2);
    expect(active.maxUpload).toBeLessThanOrEqual(4);
    if (n >= 4) expect(active.maxUpload).toBeGreaterThan(1); // actually parallel
  });

  it("images awaiting crop block saving; 'use as-is' uploads the original without rendering", async () => {
    const { queue, calls } = harness();
    const a = queue.addLocal(file(), "a.jpg");
    const b = queue.addLocal(file(), "b.heic");
    expect(queue.getSnapshot().counts.awaiting_crop).toBe(2);
    expect(queue.blocker()).toMatch(/2 images are waiting to be cropped/);
    queue.setCrop(a, crop());
    queue.setCrop(b, null);
    await queue.whenIdle();
    expect(queue.blocker()).toBeNull();
    expect(calls.render).toBe(1);
    expect(queue.finalPaths()).toEqual([`wm/${a}-r1.webp`, `wm/${b}-r1.webp`]);
  });

  it("re-cropping while uploading keeps only the newest crop", async () => {
    const { queue, calls } = harness({ latency: 5 });
    const a = queue.addLocal(file(), "a.jpg");
    queue.setCrop(a, crop(1));
    await tick(8); // mid-flight
    queue.setCrop(a, crop(2));
    await queue.whenIdle();
    const item = queue.get(a)!;
    expect(item.status).toBe("uploaded");
    expect(item.revision).toBe(2);
    expect(queue.finalPaths()).toEqual([`wm/${a}-r2.webp`]);
    // the final watermark came from the second crop's source
    expect(calls.process.at(-1)).toMatchObject({ revision: 2, sourcePath: `originals/${a}-r2` });
  });

  it("changing logo placement re-watermarks finished images from their uploaded source — no re-render, no re-upload", async () => {
    const { queue, calls } = harness();
    const ids = [queue.addLocal(file(), "a"), queue.addLocal(file(), "b")];
    ids.forEach((id) => queue.setCrop(id, crop()));
    await queue.whenIdle();
    const renders = calls.render, puts = calls.put.length;
    queue.setPlacement("center");
    await queue.whenIdle();
    expect(calls.render).toBe(renders);
    expect(calls.put).toHaveLength(puts);
    const last = calls.process.slice(-2);
    expect(last.every((p) => p.logoPlacement === "center")).toBe(true);
    expect(last.map((p) => p.sourcePath).sort()).toEqual(ids.map((id) => `originals/${id}-r1`).sort());
    expect(queue.finalPaths()).toEqual(ids.map((id) => `wm/${id}-r2.webp`));
  });

  it("removing an image mid-upload cancels it, tells the server, and keeps it out of the listing", async () => {
    const { queue, calls } = harness({ latency: 5 });
    const a = queue.addLocal(file(), "a");
    const b = queue.addLocal(file(), "b");
    queue.setCrop(a, crop());
    queue.setCrop(b, crop());
    await tick(8);
    queue.remove(a);
    await queue.whenIdle();
    await tick(20);
    expect(queue.ids()).toEqual([b]);
    expect(queue.finalPaths()).toEqual([`wm/${b}-r1.webp`]);
    expect(calls.remove).toContain(a);
  });

  it("failed images can be retried individually or all at once", async () => {
    const { queue } = harness({ failProcess: (_id, attempt) => attempt === 1 });
    const ids = [queue.addLocal(file(), "a"), queue.addLocal(file(), "b"), queue.addLocal(file(), "c")];
    ids.forEach((id) => queue.setCrop(id, crop()));
    await queue.whenIdle();
    expect(queue.getSnapshot().counts.failed).toBe(3);
    expect(queue.blocker()).toMatch(/3 images failed/);
    queue.retry(ids[0]);
    await queue.whenIdle();
    expect(queue.get(ids[0])!.status).toBe("uploaded");
    queue.retryAllFailed();
    await queue.whenIdle();
    expect(queue.getSnapshot().counts.uploaded).toBe(3);
    expect(queue.blocker()).toBeNull();
  });

  it("a retry doesn't re-render or re-upload a source that already made it", async () => {
    const { queue, calls } = harness({ failProcess: (_id, attempt) => attempt === 1 });
    const a = queue.addLocal(file(), "a");
    queue.setCrop(a, crop());
    await queue.whenIdle();
    queue.retry(a);
    await queue.whenIdle();
    expect(calls.render).toBe(1);
    expect(calls.put).toHaveLength(1);
    expect(calls.process).toHaveLength(2);
  });

  it("reordering changes order only (cover = first) — nothing is re-uploaded", async () => {
    const { queue, calls } = harness();
    const ids = [queue.addLocal(file(), "a"), queue.addLocal(file(), "b"), queue.addLocal(file(), "c")];
    ids.forEach((id) => queue.setCrop(id, crop()));
    await queue.whenIdle();
    const before = { r: calls.render, p: calls.put.length, x: calls.process.length };
    queue.move(2, 0);
    expect(queue.finalPaths()).toEqual([ids[2], ids[0], ids[1]].map((id) => `wm/${id}-r1.webp`));
    expect({ r: calls.render, p: calls.put.length, x: calls.process.length }).toEqual(before);
  });

  it("published images on /edit are kept untouched; a placement change doesn't re-watermark them", async () => {
    const { queue, calls } = harness();
    const pub = queue.addExisting("wm/old.webp", "https://x/wm/old.webp");
    const fresh = queue.addLocal(file(), "new");
    queue.setCrop(fresh, crop());
    queue.setPlacement("center");
    await queue.whenIdle();
    expect(queue.finalPaths()).toEqual(["wm/old.webp", expect.stringMatching(new RegExp(`^wm/${fresh}-r\\d\\.webp$`))]);
    expect(calls.process.every((p) => p.imageId === fresh)).toBe(true);
    expect(queue.get(pub)!.status).toBe("uploaded");
  });

  it("re-cropping a published image uses the supplied clean source", async () => {
    const { queue, calls } = harness();
    const pub = queue.addExisting("wm/old.webp", "https://x/wm/old.webp");
    queue.setCrop(pub, crop(5), { file: new Blob(["clean"]) });
    await queue.whenIdle();
    expect(queue.finalPaths()).toEqual([`wm/${pub}-r1.webp`]);
    expect(calls.process[0].sourcePath).toBe(`originals/${pub}-r1`);
  });

  it("originals are uploaded once each, at low priority, and saving waits for them", async () => {
    const { queue, calls, active } = harness({ uploadOriginals: true });
    for (let i = 0; i < 6; i++) queue.addOriginal(file(`o${i}`));
    const a = queue.addLocal(file(), "a");
    queue.setCrop(a, crop());
    await queue.whenIdle();
    expect(calls.rawDone).toHaveLength(6);
    expect(calls.slot.filter((s) => s.kind === "raw")).toHaveLength(6);
    expect(active.maxRaw).toBeLessThanOrEqual(2);
    expect(queue.getSnapshot().originals).toEqual({ total: 6, done: 6, failed: 0 });
  });

  it("discard drops the whole session on the server", async () => {
    const { queue, calls } = harness();
    const a = queue.addLocal(file(), "a");
    queue.setCrop(a, crop());
    await queue.whenIdle();
    await queue.discard();
    expect(calls.discard).toEqual(["s1"]);
  });

  it("recovers finished uploads after a refresh without uploading them again", async () => {
    const { queue, calls } = harness();
    queue.addRecovered({ id: "r1", name: "a", file: file(), crop: crop(), revision: 1, wmPath: "wm/r1-r1.webp", wmPlacement: "bottom_left", sourcePath: "originals/r1-r1", existingPath: null });
    queue.addRecovered({ id: "r2", name: "b", file: file(), crop: crop(), revision: 1, wmPath: null, wmPlacement: null, sourcePath: null, existingPath: null });
    queue.addRecovered({ id: "r3", name: "c", file: file(), crop: undefined, revision: 0, wmPath: null, wmPlacement: null, sourcePath: null, existingPath: null });
    await queue.whenIdle();
    expect(calls.process.map((p) => p.imageId)).toEqual(["r2"]);
    expect(queue.get("r1")!.status).toBe("uploaded");
    expect(queue.get("r3")!.status).toBe("awaiting_crop");
  });
});

describe("ImageUploadQueue tile previews (async thumbnails)", () => {
  function withPreviews() {
    const pending: { blob: Blob; resolve: (u: string | null) => void }[] = [];
    const revoked: string[] = [];
    let n = 0;
    const api: QueueApi = {
      slot: async (b) => ({ signedUrl: `put://${b.imageId}`, path: `originals/${b.imageId}-r${b.revision}` }),
      put: async () => {},
      process: async (b) => ({ wmPath: `wm/${b.imageId}-r${b.revision}.webp`, revision: b.revision }),
      rawDone: async () => {}, remove: async () => {}, discard: async () => {},
    };
    const queue = new ImageUploadQueue({
      sessionId: "s1", context: "add", category: "bracelet", placement: "bottom_left",
      api, render: async () => new Blob(["cropped"], { type: "image/jpeg" }),
      previews: {
        create: (blob) => new Promise<string | null>((resolve) => pending.push({ blob, resolve })),
        revoke: (u) => { revoked.push(u); },
      },
    });
    const settle = (i: number) => pending[i].resolve(`thumb:${++n}`);
    return { queue, pending, revoked, settle };
  }

  it("shows the thumbnail once it is ready, then the cropped one", async () => {
    const { queue, pending, revoked, settle } = withPreviews();
    const id = queue.addLocal(file(), "a.jpg");
    expect(queue.get(id)?.previewUrl).toBeNull(); // placeholder until the thumbnail is made
    settle(0);
    await tick();
    expect(queue.get(id)?.previewUrl).toBe("thumb:1");
    queue.setCrop(id, crop());
    await tick(5);
    expect(pending).toHaveLength(2); // thumbnail of the cropped render
    settle(1);
    await tick();
    expect(queue.get(id)?.previewUrl).toBe("thumb:2");
    expect(revoked).toEqual(["thumb:1"]);
    await queue.whenIdle();
  });

  it("a slow older thumbnail never replaces a newer one, and is released", async () => {
    const { queue, revoked, settle } = withPreviews();
    const id = queue.addLocal(file(), "a.jpg");
    queue.setCrop(id, crop());
    await queue.whenIdle();
    settle(1); // cropped render's thumbnail first
    await tick();
    settle(0); // the original's, late
    await tick();
    expect(queue.get(id)?.previewUrl).toBe("thumb:1");
    expect(revoked).toEqual(["thumb:2"]);
  });

  it("a thumbnail finishing after the photo was removed is released", async () => {
    const { queue, revoked, settle } = withPreviews();
    const id = queue.addLocal(file(), "a.jpg");
    queue.remove(id);
    settle(0);
    await tick();
    expect(revoked).toEqual(["thumb:1"]);
  });
});
