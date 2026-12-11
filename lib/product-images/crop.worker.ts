/// <reference lib="webworker" />
/**
 * Off-main-thread crop: decode (EXIF-oriented) → crop → JPEG 0.95.
 * Replies { id, blob } or { id, unsupported } / { id, error }; the caller
 * falls back to the main thread on anything but a blob.
 */
import { clampCrop, drawCrop, SOURCE_JPEG_QUALITY, type CropSpec } from "./crop-render";

type Req = { id: number; blob: Blob; crop: CropSpec };

self.onmessage = async (e: MessageEvent<Req>) => {
  const { id, blob, crop } = e.data;
  try {
    if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
      (self as unknown as Worker).postMessage({ id, unsupported: true });
      return;
    }
    const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
    try {
      const c = clampCrop(crop, bmp.width, bmp.height);
      const canvas = new OffscreenCanvas(c.width, c.height);
      const ctx = canvas.getContext("2d");
      if (!ctx || !drawCrop(ctx, bmp, c)) {
        (self as unknown as Worker).postMessage({ id, unsupported: true });
        return;
      }
      const out = await canvas.convertToBlob({ type: "image/jpeg", quality: SOURCE_JPEG_QUALITY });
      (self as unknown as Worker).postMessage({ id, blob: out });
    } finally {
      bmp.close();
    }
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
