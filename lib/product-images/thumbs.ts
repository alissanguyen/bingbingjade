"use client";
/**
 * Small tile thumbnails for /add and /edit.
 *
 * Tiles used to show each photo through a blob: URL of the full file, so the
 * browser kept a full-resolution decode per visible tile (a 12 MP photo is
 * ~48 MB decoded). With 30 photos plus their cropped renders that is well
 * over a gigabyte, which crashes mobile Safari, typically while scrolling.
 *
 * Here each photo is decoded once, drawn into a ≤ THUMB_MAX px canvas and
 * re-encoded as a small JPEG; the full decode is released straight away.
 * Jobs run one at a time so only one full-size decode exists at any moment.
 */

export const THUMB_MAX = 480;

let chain: Promise<unknown> = Promise.resolve();

/** Serialize: at most one full-resolution decode in memory at a time. */
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = chain.then(job, job);
  chain = run.catch(() => undefined);
  return run;
}

function fit(w: number, h: number) {
  const s = Math.min(1, THUMB_MAX / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

async function drawToBlob(source: CanvasImageSource, w: number, h: number): Promise<Blob | null> {
  const { w: tw, h: th } = fit(w, h);
  const canvas = document.createElement("canvas");
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, tw, th);
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
  canvas.width = canvas.height = 0; // release the backing store now (Safari keeps it otherwise)
  return out;
}

async function viaBitmap(blob: Blob): Promise<Blob | null> {
  if (typeof createImageBitmap === "undefined") return null;
  const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
  try {
    return await drawToBlob(bmp, bmp.width, bmp.height);
  } finally {
    bmp.close();
  }
}

async function viaImage(blob: Blob): Promise<Blob | null> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.decoding = "async";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode failed"));
      el.src = url;
    });
    const out = await drawToBlob(img, img.naturalWidth, img.naturalHeight);
    img.src = "";
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * A blob: URL of a small thumbnail of `blob`, or null if the browser can't
 * decode it (the tile then shows its placeholder). Revoke with URL.revokeObjectURL.
 */
export function makeThumbUrl(blob: Blob): Promise<string | null> {
  return enqueue(async () => {
    let thumb: Blob | null = null;
    try { thumb = await viaBitmap(blob); } catch { /* e.g. HEIC in Chrome: try <img> */ }
    if (!thumb) {
      try { thumb = await viaImage(blob); } catch { /* undecodable */ }
    }
    return thumb ? URL.createObjectURL(thumb) : null;
  });
}
