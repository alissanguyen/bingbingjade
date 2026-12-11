"use client";
/**
 * Local draft persistence for /add and /edit (IndexedDB).
 *
 * Keeps the original image files, crop settings and form fields on this
 * device so a refresh or crash doesn't lose work. Image *uploads* that
 * already finished are recovered from the server (product_image_uploads) and
 * are not uploaded again. Nothing here is ever sent anywhere by itself.
 */

const DB_NAME = "bbj-listing-drafts";
const DB_VERSION = 1;
const META = "drafts";
const FILES = "files";

export type DraftMeta = {
  key: string;
  sessionId: string;
  savedAt: number;
  /** Form fields snapshot — shape owned by the form. */
  form: unknown;
  /** Queue items (see ImageUploadQueue.serialize). */
  images: unknown[];
  /** Pending ("originals") tiles: id + name; files are in the FILES store. */
  pending: { id: string; name: string; originalId: string | null }[];
  originals: { id: string; done: boolean }[];
  placementOverride: string | null;
};

function open(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: "key" });
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null); // private mode etc. — drafts just aren't kept
  });
}

function tx<T>(db: IDBDatabase, stores: string[], mode: IDBTransactionMode, fn: (t: IDBTransaction) => IDBRequest<T> | void): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result: T | undefined;
    const r = fn(t);
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const fileKey = (draftKey: string, id: string) => `${draftKey}::${id}`;

export async function saveDraftMeta(meta: DraftMeta): Promise<void> {
  const db = await open();
  if (!db) return;
  try { await tx(db, [META], "readwrite", (t) => t.objectStore(META).put(meta)); } catch { /* quota etc. */ }
  db.close();
}

export async function saveDraftFile(draftKey: string, id: string, file: Blob, name: string): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    await tx(db, [FILES], "readwrite", (t) => t.objectStore(FILES).put({ blob: file, name, type: file.type }, fileKey(draftKey, id)));
  } catch { /* quota — recovery will just miss this file */ }
  db.close();
}

export async function deleteDraftFile(draftKey: string, id: string): Promise<void> {
  const db = await open();
  if (!db) return;
  try { await tx(db, [FILES], "readwrite", (t) => t.objectStore(FILES).delete(fileKey(draftKey, id))); } catch { /* ignore */ }
  db.close();
}

export async function loadDraft(draftKey: string): Promise<{ meta: DraftMeta; files: Map<string, File> } | null> {
  const db = await open();
  if (!db) return null;
  try {
    const meta = await tx<DraftMeta>(db, [META], "readonly", (t) => t.objectStore(META).get(draftKey));
    if (!meta) return null;
    const files = new Map<string, File>();
    const prefix = `${draftKey}::`;
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction([FILES], "readonly");
      const req = t.objectStore(FILES).openCursor(IDBKeyRange.bound(prefix, `${prefix}￿`));
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        const v = c.value as { blob: Blob; name: string; type: string };
        files.set(String(c.key).slice(prefix.length), new File([v.blob], v.name, { type: v.type }));
        c.continue();
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
    return { meta, files };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function clearDraft(draftKey: string): Promise<void> {
  const db = await open();
  if (!db) return;
  const prefix = `${draftKey}::`;
  try {
    await tx(db, [META, FILES], "readwrite", (t) => {
      t.objectStore(META).delete(draftKey);
      t.objectStore(FILES).delete(IDBKeyRange.bound(prefix, `${prefix}￿`));
    });
  } catch { /* ignore */ }
  db.close();
}

/** Drafts older than this are dropped on load (server-side uploads expire on their own). */
export const DRAFT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
