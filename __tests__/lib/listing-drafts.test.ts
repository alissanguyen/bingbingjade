import { describe, it, expect, vi, beforeEach } from "vitest";
import { createImageUploadsFake } from "../helpers/image-uploads-fake";

const fake = { current: createImageUploadsFake() };
vi.mock("@/lib/supabase-admin", () => ({
  get supabaseAdmin() { return fake.current.client; },
}));
vi.mock("@/lib/watermark", () => ({ applyWatermark: async (b: Buffer) => b }));

import { closeDraft, listDrafts, saveDraft } from "@/lib/listing-drafts/server";
import {
  cleanupAbandonedUploads,
  finalizeSession,
  getRawDownloadUrls,
  markRawUploaded,
  requestUploadSlot,
} from "@/lib/product-images/server";
import type { SessionUser } from "@/lib/approved-auth";

const admin = { type: "admin" } as SessionUser;
const employee = { type: "approved", user: { id: "11111111-1111-4111-8111-111111111111", role: "catalog_contributor" } } as unknown as SessionUser;
const S1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const S2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const IMG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PRODUCT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const meta = (n = 1) => ({ images: Array.from({ length: n }, (_, i) => ({ id: `i${i}` })), pending: [], originals: [], form: { form: { name: "Bangle" } } });

const drafts = () => fake.current.tables.listing_drafts ?? [];

beforeEach(() => { fake.current = createImageUploadsFake(); });

describe("listing drafts across devices", () => {
  it("saves on one device and lists it for the same login on another", async () => {
    expect(await saveDraft(admin, { key: "add", sessionId: S1, device: "iPhone", meta: meta() })).toEqual({ ok: true, saved: true });
    const r = await listDrafts(admin, "add");
    expect(r.ok && r.drafts.map((d) => [d.session_id, d.device])).toEqual([[S1, "iPhone"]]);
    // updating the same listing keeps one row
    await saveDraft(admin, { key: "add", sessionId: S1, device: "Mac", meta: meta(2) });
    expect(drafts()).toHaveLength(1);
    expect(drafts()[0]).toMatchObject({ device: "Mac", status: "open" });
  });

  it("never shows or overwrites another login's draft", async () => {
    await saveDraft(admin, { key: "add", sessionId: S1, meta: meta() });
    const other = await listDrafts(employee, "add");
    expect(other.ok && other.drafts).toEqual([]);
    expect(await saveDraft(employee, { key: "add", sessionId: S1, meta: meta(3) })).toMatchObject({ ok: false, status: 404 });
    await closeDraft(employee, S1, "discarded");
    expect(drafts()[0]).toMatchObject({ status: "open" });
  });

  it("a discarded or saved listing is not offered again, and a stale tab can't reopen it", async () => {
    await saveDraft(admin, { key: "add", sessionId: S1, meta: meta() });
    await closeDraft(admin, S1, "discarded");
    expect((await listDrafts(admin, "add")).ok && (await listDrafts(admin, "add") as { drafts: unknown[] }).drafts).toEqual([]);
    expect(await saveDraft(admin, { key: "add", sessionId: S1, meta: meta() })).toMatchObject({ ok: false, status: 409 });

    await saveDraft(admin, { key: "add", sessionId: S2, meta: meta() });
    await finalizeSession(S2, PRODUCT, []);
    expect(drafts().find((d) => d.session_id === S2)).toMatchObject({ status: "finalized" });
    expect(await saveDraft(admin, { key: "add", sessionId: S2, meta: meta() })).toMatchObject({ ok: false, status: 409 });
  });

  it("an emptied listing is deleted", async () => {
    await saveDraft(admin, { key: "add", sessionId: S1, meta: meta() });
    await closeDraft(admin, S1, "empty");
    expect(drafts()).toEqual([]);
  });

  it("rejects bad input", async () => {
    expect(await saveDraft(admin, { key: "edit", sessionId: S1, meta: meta() })).toMatchObject({ ok: false, status: 400 });
    expect(await saveDraft(admin, { key: "add", sessionId: "nope", meta: meta() })).toMatchObject({ ok: false, status: 400 });
    expect(await saveDraft(admin, { key: "add", sessionId: S1, meta: [] })).toMatchObject({ ok: false, status: 400 });
    expect(await saveDraft(admin, { key: "add", sessionId: S1, meta: { big: "x".repeat(300_000) } })).toMatchObject({ ok: false, status: 413 });
    expect(await listDrafts(admin, "whatever")).toMatchObject({ ok: false, status: 400 });
  });

  it("drafts older than 7 days are not offered", async () => {
    await saveDraft(admin, { key: "add", sessionId: S1, meta: meta() });
    const later = new Date(Date.now() + 8 * 24 * 3600 * 1000);
    const r = await listDrafts(admin, "add", later);
    expect(r.ok && r.drafts).toEqual([]);
  });
});

describe("restoring photos on another device", () => {
  async function rawOriginal() {
    const slot = await requestUploadSlot(admin, { sessionId: S1, imageId: IMG, context: "add", kind: "raw", revision: 0 });
    if (!slot.ok) throw new Error(slot.error);
    fake.current.put(slot.bucket, slot.path);
    await markRawUploaded(admin, IMG);
  }

  it("gives signed download links for the session's originals, own login only", async () => {
    await rawOriginal();
    const r = await getRawDownloadUrls(admin, S1);
    expect(r).toEqual({ ok: true, files: [{ id: IMG, url: `https://fake/download/jade-images/originals/${IMG}-raw` }] });
    const other = await getRawDownloadUrls(employee, S1);
    expect(other).toEqual({ ok: true, files: [] });
  });

  it("cleanup keeps the photos of a listing still waiting on another device", async () => {
    await rawOriginal();
    await saveDraft(admin, { key: "add", sessionId: S1, meta: meta() });
    fake.current.age(100);
    expect((await cleanupAbandonedUploads(72)).expired).toBe(0);
    expect(fake.current.storage.size).toBe(1);
    // once discarded, the usual cleanup applies
    await closeDraft(admin, S1, "discarded");
    expect((await cleanupAbandonedUploads(72)).expired).toBe(1);
    expect(fake.current.storage.size).toBe(0);
  });
});
