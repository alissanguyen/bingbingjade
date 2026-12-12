/**
 * Background upload queue for product images (browser side).
 *
 * Every confirmed crop is processed and uploaded while the admin keeps
 * working, so "Add Product" / "Save" only has to wait for whatever is still
 * in flight.
 *
 * One unit of work per image, "sync to revision r":
 *   1. render  — crop the original (Web Worker, falls back to main thread);
 *                skipped if the crop's source is already uploaded/rendered
 *   2. upload  — signed URL → direct PUT to Storage (no Vercel body limit)
 *   3. process — server watermarks that source with the chosen logo placement
 * Re-crop, logo-placement change and retry each bump the revision; a result
 * that comes back for an older revision is discarded (the server refuses it
 * too). A placement change only re-runs step 3 — the source is never re-sent
 * and the logo is always applied to the clean source, never on top of an
 * existing watermark.
 *
 * Framework-agnostic and dependency-injected so it can be unit tested; React
 * binds to it with useSyncExternalStore (see use-image-queue.ts).
 */
import type { CropSpec } from "./crop-render";
import type { LogoPlacement } from "./placement";

export type ImageStatus =
  | "awaiting_crop"
  | "queued"
  | "processing"
  | "uploading"
  | "uploaded"
  | "failed";

export type QueueItem = {
  id: string;
  name: string;
  /** Original (or, on /edit, the clean pre-watermark source of a published image). */
  file: Blob | null;
  /** Local preview of what will be published (cropped render when available). */
  previewUrl: string | null;
  /** /edit: the published wm/ path this item currently is (unmanaged until changed). */
  existingPath: string | null;
  /** undefined = awaiting crop · null = use as-is · CropSpec = manual crop */
  crop: CropSpec | null | undefined;
  revision: number;
  status: ImageStatus;
  error: string | null;
  /** Latest finished watermark output for the current revision. */
  wmPath: string | null;
  /** Placement the wmPath was rendered with. */
  wmPlacement: LogoPlacement | null;
  sourcePath: string | null;
  sourceKey: string | null;
  /** True once the server has a tracking row for this image. */
  tracked: boolean;
};

export type QueueSnapshot = {
  items: QueueItem[];
  counts: Record<ImageStatus, number> & { total: number };
  /** Untouched camera originals being saved for provenance (admin/partner only). */
  originals: { total: number; done: number; failed: number };
  placement: LogoPlacement;
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type QueueApi = {
  slot(body: {
    sessionId: string;
    imageId: string;
    context: "add" | "edit";
    productId: string | null;
    kind: "source" | "raw";
    revision: number;
    displayOrder?: number;
    crop?: CropSpec | null;
    logoPlacement?: LogoPlacement;
  }, signal?: AbortSignal): Promise<{ signedUrl: string; path: string }>;
  put(signedUrl: string, blob: Blob, signal?: AbortSignal): Promise<void>;
  process(body: {
    imageId: string;
    revision: number;
    sourcePath: string;
    logoPlacement: LogoPlacement;
    category: string;
  }, signal?: AbortSignal): Promise<{ wmPath: string; revision: number }>;
  rawDone(imageId: string): Promise<void>;
  remove(imageId: string): Promise<void>;
  discard(sessionId: string): Promise<void>;
};

export type QueueOptions = {
  sessionId: string;
  context: "add" | "edit";
  productId?: string | null;
  category: string;
  placement: LogoPlacement;
  api: QueueApi;
  render: (blob: Blob, crop: CropSpec) => Promise<Blob>;
  /** Save untouched originals for provenance (never for catalog contributors). */
  uploadOriginals?: boolean;
  concurrency?: { render?: number; upload?: number; raw?: number };
  /**
   * Tile previews. `create` may be async (small thumbnails, see thumbs.ts):
   * the tile shows its placeholder until it resolves.
   */
  previews?: { create(blob: Blob): string | null | Promise<string | null>; revoke(url: string): void };
  onChange?: () => void;
};

class Semaphore {
  private waiters: (() => void)[] = [];
  private active = 0;
  constructor(private readonly max: number) {}
  async acquire(): Promise<() => void> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.waiters.shift()?.();
    };
  }
  get busy() { return this.active; }
  get queued() { return this.waiters.length; }
}

const cropKey = (crop: CropSpec | null) => (crop === null ? "as-is" : JSON.stringify(crop));

const isAbort = (e: unknown) => e instanceof DOMException && e.name === "AbortError";

const newUuid = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
        (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16));

export { newUuid };

export class ImageUploadQueue {
  readonly sessionId: string;
  private readonly opts: QueueOptions;
  private order: string[] = [];
  private items = new Map<string, QueueItem>();
  /** Items whose current revision still needs work. */
  private dirty = new Set<string>();
  /** Item id → controller of its running job. */
  private running = new Map<string, AbortController>();
  /** Last rendered source per item (key = crop) — avoids re-rendering for a placement change or retry. */
  private rendered = new Map<string, { key: string; blob: Blob }>();
  /** Latest preview request per item, so a slow older thumbnail never replaces a newer one. */
  private previewGen = new Map<string, number>();
  private renderSem: Semaphore;
  private uploadSem: Semaphore;
  /** Untouched originals (the "Pending Process" files), uploaded once each, low priority. */
  private originals = new Map<string, { file: Blob; state: "queued" | "running" | "done" | "failed" }>();
  private idleWaiters: (() => void)[] = [];
  private listeners = new Set<() => void>();
  private snap: QueueSnapshot | null = null;
  private placement: LogoPlacement;
  private category: string;
  private disposed = false;

  constructor(opts: QueueOptions) {
    this.opts = opts;
    this.sessionId = opts.sessionId;
    this.placement = opts.placement;
    this.category = opts.category;
    this.renderSem = new Semaphore(opts.concurrency?.render ?? 2);
    this.uploadSem = new Semaphore(opts.concurrency?.upload ?? 4);
  }

  // ── Store interface ────────────────────────────────────────────────────────

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  getSnapshot = (): QueueSnapshot => {
    if (this.snap) return this.snap;
    const items = this.order.map((id) => this.items.get(id)!).map((i) => ({ ...i }));
    const counts = {
      awaiting_crop: 0, queued: 0, processing: 0, uploading: 0, uploaded: 0, failed: 0,
      total: items.length,
    };
    for (const i of items) counts[i.status]++;
    const o = [...this.originals.values()];
    this.snap = {
      items, counts, placement: this.placement,
      originals: { total: o.length, done: o.filter((x) => x.state === "done").length, failed: o.filter((x) => x.state === "failed").length },
    };
    return this.snap;
  };

  private emit() {
    this.snap = null;
    for (const fn of this.listeners) fn();
    this.opts.onChange?.();
    if (this.isIdle()) {
      const w = this.idleWaiters;
      this.idleWaiters = [];
      w.forEach((r) => r());
    }
  }

  /** Point the item's tile at a preview of `blob` (now, or when the thumbnail is ready). */
  private setPreview(id: string, blob: Blob) {
    const p = this.opts.previews;
    if (!p) return;
    const gen = (this.previewGen.get(id) ?? 0) + 1;
    this.previewGen.set(id, gen);
    const apply = (url: string | null) => {
      if (!url) return;
      const it = this.items.get(id);
      if (this.disposed || !it || this.previewGen.get(id) !== gen) { p.revoke(url); return; }
      if (it.previewUrl && it.previewUrl !== url && it.file) p.revoke(it.previewUrl);
      this.patch(id, { previewUrl: url });
    };
    const r = p.create(blob);
    if (r && typeof r !== "string") void r.then(apply, () => {});
    else apply(r);
  }

  private patch(id: string, p: Partial<QueueItem>) {
    const cur = this.items.get(id);
    if (!cur) return;
    this.items.set(id, { ...cur, ...p });
    this.emit();
  }

  get(id: string) { return this.items.get(id) ?? null; }
  ids() { return [...this.order]; }

  // ── Adding ─────────────────────────────────────────────────────────────────

  /** A new local image, waiting for the admin to crop it (or choose "use as-is"). */
  addLocal(file: Blob, name: string, opts: { id?: string; crop?: CropSpec | null; at?: number } = {}): string {
    const id = opts.id ?? newUuid();
    const item: QueueItem = {
      id, name, file,
      previewUrl: null, // set just below
      existingPath: null,
      crop: undefined,
      revision: 0,
      status: "awaiting_crop",
      error: null,
      wmPath: null, wmPlacement: null, sourcePath: null, sourceKey: null,
      tracked: false,
    };
    this.items.set(id, item);
    if (opts.at !== undefined) this.order.splice(opts.at, 0, id);
    else this.order.push(id);
    this.setPreview(id, file);
    this.emit();
    if (opts.crop !== undefined) this.setCrop(id, opts.crop);
    return id;
  }

  /** /edit: an already-published image. Never re-watermarked unless its clean source is supplied. */
  addExisting(path: string, previewUrl: string, id: string = newUuid()): string {
    this.items.set(id, {
      id, name: path.split("/").pop() ?? path, file: null, previewUrl,
      existingPath: path, crop: null, revision: 0, status: "uploaded", error: null,
      wmPath: path, wmPlacement: null, sourcePath: null, sourceKey: null,
      tracked: false,
    });
    this.order.push(id);
    this.emit();
    return id;
  }

  /**
   * Draft recovery: an image whose upload already finished in an earlier
   * page load. Kept as-is (no re-upload) — the server row was checked by the caller.
   */
  addRecovered(item: Pick<QueueItem, "id" | "name" | "file" | "crop" | "revision" | "wmPath" | "wmPlacement" | "sourcePath" | "existingPath"> & {
    /** Shown when there is no local file (restored on another device): the uploaded image. */
    previewUrl?: string | null;
  }) {
    const uploaded = !!item.wmPath && item.crop !== undefined;
    this.items.set(item.id, {
      id: item.id, name: item.name, file: item.file,
      previewUrl: item.file ? null : item.previewUrl ?? null, // local file: thumbnail set below
      existingPath: item.existingPath,
      crop: item.crop,
      revision: item.revision,
      status: item.crop === undefined ? "awaiting_crop" : uploaded ? "uploaded" : "queued",
      error: null,
      wmPath: uploaded ? item.wmPath : null,
      wmPlacement: uploaded ? item.wmPlacement : null,
      sourcePath: item.sourcePath,
      sourceKey: item.sourcePath && item.crop !== undefined ? cropKey(item.crop) : null,
      tracked: true,
    });
    this.order.push(item.id);
    if (item.file) this.setPreview(item.id, item.file);
    if (!uploaded && item.crop !== undefined) {
      this.patch(item.id, { revision: item.revision + 1 });
      this.dirty.add(item.id);
    } else if (uploaded && item.wmPlacement !== this.placement && !item.existingPath) {
      this.patch(item.id, { revision: item.revision + 1, status: "queued" });
      this.dirty.add(item.id);
    }
    this.emit();
    this.pump();
  }

  // ── Admin actions ──────────────────────────────────────────────────────────

  /** Crop confirmed (or "use as-is" with null). Starts processing immediately. */
  setCrop(id: string, crop: CropSpec | null, opts: { file?: Blob } = {}) {
    const cur = this.items.get(id);
    if (!cur) return;
    const file = opts.file ?? cur.file;
    if (!file) return; // published image without a clean source: can't be re-cropped
    const changed = cropKey(crop) !== (cur.crop === undefined ? undefined : cropKey(cur.crop)) || !!opts.file;
    if (!changed && (cur.status === "uploaded" || this.dirty.has(id))) return;
    // A new crop invalidates any running job for the old one.
    if (changed) this.running.get(id)?.abort();
    if (opts.file) this.rendered.delete(id);
    this.items.set(id, {
      ...cur,
      file,
      crop,
      revision: cur.revision + 1,
      status: "queued",
      error: null,
    });
    this.dirty.add(id);
    this.emit();
    this.pump();
  }

  /** Logo placement for the whole listing. Re-watermarks finished images from their clean source. */
  setPlacement(placement: LogoPlacement) {
    if (placement === this.placement) return;
    this.placement = placement;
    for (const id of this.order) {
      const it = this.items.get(id)!;
      // Awaiting crop, or a published image with no clean source: left as-is.
      if (it.crop === undefined || (!it.file && !it.sourcePath)) continue;
      if (it.status === "uploaded" && it.wmPlacement === placement) continue;
      this.items.set(id, { ...it, revision: it.revision + 1, status: it.status === "failed" ? "failed" : "queued" });
      if (it.status !== "failed") this.dirty.add(id);
    }
    this.emit();
    this.pump();
  }

  setCategory(category: string) {
    this.category = category; // placement is resolved by the caller; category is passed for logging/compat only
  }

  getPlacement() { return this.placement; }

  retry(id: string) {
    const it = this.items.get(id);
    if (!it || it.status !== "failed") return;
    this.items.set(id, { ...it, revision: it.revision + 1, status: "queued", error: null });
    this.dirty.add(id);
    this.emit();
    this.pump();
  }

  retryAllFailed() {
    for (const id of this.order) {
      const it = this.items.get(id)!;
      if (it.status === "failed") {
        this.items.set(id, { ...it, revision: it.revision + 1, status: "queued", error: null });
        this.dirty.add(id);
      }
    }
    this.emit();
    this.pump();
  }

  /** Remove: cancels in-flight work; the server refuses any late completion and cleans up. */
  remove(id: string) {
    const it = this.items.get(id);
    if (!it) return;
    this.running.get(id)?.abort();
    this.running.delete(id);
    this.dirty.delete(id);
    this.rendered.delete(id);
    this.previewGen.delete(id);
    this.items.delete(id);
    this.order = this.order.filter((x) => x !== id);
    if (it.previewUrl && it.file) this.opts.previews?.revoke(it.previewUrl);
    if (it.tracked) this.opts.api.remove(id).catch(() => { /* cron cleanup is the backstop */ });
    this.emit();
  }

  /** Reorder only changes order — never re-uploads. Index 0 is the cover. */
  move(from: number, to: number) {
    if (from === to || from < 0 || to < 0 || from >= this.order.length || to >= this.order.length) return;
    const next = [...this.order];
    const [m] = next.splice(from, 1);
    next.splice(to, 0, m);
    this.order = next;
    this.emit();
  }

  /** Drop everything in this session (discard draft / cancel edit). */
  async discard() {
    for (const c of this.running.values()) c.abort();
    const anyTracked = [...this.items.values()].some((i) => i.tracked) ||
      [...this.originals.values()].some((o) => o.state !== "queued");
    this.dispose();
    if (anyTracked) await this.opts.api.discard(this.sessionId).catch(() => { /* cron backstop */ });
  }

  dispose() {
    this.disposed = true;
    for (const c of this.running.values()) c.abort();
    this.running.clear();
    this.dirty.clear();
    for (const it of this.items.values()) if (it.previewUrl && it.file) this.opts.previews?.revoke(it.previewUrl);
  }

  // ── Finalize support ───────────────────────────────────────────────────────

  isIdle() {
    return this.dirty.size === 0 && this.running.size === 0 &&
      ![...this.originals.values()].some((o) => o.state === "queued" || o.state === "running");
  }

  /** Resolves when nothing is queued or in flight (including provenance originals). */
  whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /**
   * Why the listing can't be saved yet, or null. Pending uploads are not a
   * blocker — the caller waits for them.
   */
  blocker(): string | null {
    const s = this.getSnapshot();
    if (s.counts.awaiting_crop) {
      return `${s.counts.awaiting_crop} image${s.counts.awaiting_crop === 1 ? " is" : "s are"} waiting to be cropped. Crop ${s.counts.awaiting_crop === 1 ? "it" : "them"} (or choose “Use as-is”) first.`;
    }
    if (s.counts.failed) {
      return `${s.counts.failed} image${s.counts.failed === 1 ? "" : "s"} failed to upload. Retry or remove ${s.counts.failed === 1 ? "it" : "them"}.`;
    }
    return null;
  }

  /** Final ordered paths. Only valid once idle with no blocker. */
  finalPaths(): string[] {
    return this.order.map((id) => {
      const it = this.items.get(id)!;
      if (it.status !== "uploaded" || !it.wmPath) throw new Error("Images are still uploading.");
      return it.wmPath;
    });
  }

  // ── Scheduling ─────────────────────────────────────────────────────────────

  private pump() {
    if (this.disposed) return;
    for (const id of this.order) {
      if (this.dirty.has(id) && !this.running.has(id)) void this.sync(id);
    }
    this.pumpRaw();
  }

  private stale(id: string, revision: number, ctrl: AbortController) {
    const it = this.items.get(id);
    return this.disposed || ctrl.signal.aborted || !it || it.revision !== revision;
  }

  private async sync(id: string) {
    const start = this.items.get(id);
    if (!start || start.crop === undefined) { this.dirty.delete(id); return; }
    const revision = start.revision;
    const crop = start.crop;
    const key = cropKey(crop);
    const placement = this.placement;
    const ctrl = new AbortController();
    this.running.set(id, ctrl);

    let release: (() => void) | null = null;
    try {
      // 1+2: make sure the clean source for this crop is in Storage.
      let sourcePath = start.sourceKey === key ? start.sourcePath : null;
      if (!sourcePath) {
        let blob: Blob;
        const cached = this.rendered.get(id);
        if (!start.file) {
          throw new Error("The original photo isn't available on this device any more — remove it and add it again.");
        } else if (crop === null) {
          blob = start.file;
        } else if (cached?.key === key) {
          blob = cached.blob;
        } else {
          release = await this.renderSem.acquire();
          if (this.stale(id, revision, ctrl)) return;
          this.patch(id, { status: "processing" });
          blob = await this.opts.render(start.file, crop);
          release(); release = null;
          if (this.stale(id, revision, ctrl)) return;
          this.rendered.set(id, { key, blob });
          this.setPreview(id, blob);
        }

        release = await this.uploadSem.acquire();
        if (this.stale(id, revision, ctrl)) return;
        // Tracked from the moment the request leaves: a remove() during it must still tell the server.
        this.patch(id, { status: "uploading", tracked: true });
        const slot = await this.opts.api.slot({
          sessionId: this.sessionId,
          imageId: id,
          context: this.opts.context,
          productId: this.opts.productId ?? null,
          kind: "source",
          revision,
          displayOrder: this.order.indexOf(id),
          crop,
          logoPlacement: placement,
        }, ctrl.signal);
        await this.opts.api.put(slot.signedUrl, blob, ctrl.signal);
        sourcePath = slot.path;
        // The source is valid for this crop even if a placement change arrives meanwhile.
        if (this.items.get(id) && cropKey(this.items.get(id)!.crop ?? null) === key) {
          this.patch(id, { sourcePath, sourceKey: key });
          // Uploaded: later runs for this crop reuse sourcePath, so the
          // rendered copy (several MB each) no longer needs to stay in memory.
          if (this.rendered.get(id)?.key === key) this.rendered.delete(id);
        }
        if (this.stale(id, revision, ctrl)) return;
      } else {
        release = await this.uploadSem.acquire();
        if (this.stale(id, revision, ctrl)) return;
        this.patch(id, { status: "uploading" });
      }

      // 3: watermark on the server from the clean source.
      const res = await this.opts.api.process({
        imageId: id,
        revision,
        sourcePath,
        logoPlacement: placement,
        category: this.category,
      }, ctrl.signal);
      if (this.stale(id, revision, ctrl)) return;
      const done = this.items.get(id)!;
      this.dirty.delete(id);
      this.items.set(id, { ...done, status: "uploaded", error: null, wmPath: res.wmPath, wmPlacement: placement });
      this.emit();
    } catch (err) {
      // Stale (re-cropped, placement changed, removed): the newer revision's job takes over.
      if (isAbort(err) || this.stale(id, revision, ctrl)) return;
      this.dirty.delete(id);
      this.patch(id, { status: "failed", error: err instanceof Error ? err.message : "Upload failed" });
    } finally {
      release?.();
      if (this.running.get(id) === ctrl) this.running.delete(id);
      this.emit();
      this.pump();
    }
  }

  // ── Provenance originals ───────────────────────────────────────────────────

  /**
   * Save an untouched original (every file the admin adds, even if never
   * used — same as before). Uploaded once, in the background, at low
   * priority; linked to the SKU when the listing is saved.
   */
  addOriginal(file: Blob, opts: { id?: string; done?: boolean } = {}): string | null {
    if (!this.opts.uploadOriginals) return null;
    const id = opts.id ?? newUuid();
    this.originals.set(id, { file, state: opts.done ? "done" : "queued" });
    this.emit();
    this.pumpRaw();
    return id;
  }

  retryOriginals() {
    for (const o of this.originals.values()) if (o.state === "failed") o.state = "queued";
    this.emit();
    this.pumpRaw();
  }

  originalIds(): { id: string; done: boolean }[] {
    return [...this.originals.entries()].map(([id, o]) => ({ id, done: o.state === "done" }));
  }

  /** Main uploads go first; originals use what's left (max `raw` at a time). */
  private pumpRaw() {
    if (this.disposed) return;
    const mainBusy = this.dirty.size > 0;
    const runningRaw = [...this.originals.values()].filter((o) => o.state === "running").length;
    let free = (this.opts.concurrency?.raw ?? 2) - runningRaw;
    if (mainBusy) free = Math.min(free, 1 - runningRaw); // trickle while crops are uploading
    for (const [id, o] of this.originals) {
      if (free <= 0) break;
      if (o.state !== "queued") continue;
      free--;
      void this.uploadOriginal(id);
    }
  }

  private async uploadOriginal(id: string) {
    const o = this.originals.get(id);
    if (!o) return;
    o.state = "running";
    this.emit();
    try {
      const slot = await this.opts.api.slot({
        sessionId: this.sessionId, imageId: id, context: this.opts.context,
        productId: this.opts.productId ?? null, kind: "raw", revision: 0,
      });
      if (this.disposed) return;
      await this.opts.api.put(slot.signedUrl, o.file);
      await this.opts.api.rawDone(id);
      o.state = "done";
    } catch {
      // Provenance copy only — never blocks the listing; "Retry" is offered.
      o.state = "failed";
    } finally {
      this.emit();
      this.pumpRaw();
    }
  }

  // ── Persistence ────────────────────────────────────────────────────────────

  /** Metadata needed to recover after a refresh (blobs are stored separately). */
  serialize() {
    return this.order.map((id) => {
      const it = this.items.get(id)!;
      return {
        id: it.id, name: it.name, crop: it.crop === undefined ? "awaiting" as const : it.crop,
        revision: it.revision, wmPath: it.status === "uploaded" ? it.wmPath : null,
        wmPlacement: it.status === "uploaded" ? it.wmPlacement : null,
        sourcePath: it.sourcePath, existingPath: it.existingPath,
        hasFile: !!it.file,
      };
    });
  }
}

export type SerializedItem = ReturnType<ImageUploadQueue["serialize"]>[number];
