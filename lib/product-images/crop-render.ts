/**
 * Renders a manual crop into the un-watermarked source image that gets
 * uploaded and watermarked on the server.
 *
 * One implementation shared by the Web Worker (OffscreenCanvas) and the
 * main-thread fallback (HTMLCanvasElement), so both produce identical output.
 * Output matches the previous crop modal exactly: crop region at full source
 * resolution (no resize), JPEG quality 0.95, no automatic enhancement — only
 * the saturation / vibrance the admin set by hand. Orientation is applied
 * from EXIF (same as the <img> the crop was drawn on).
 */

export type CropSpec = {
  x: number;
  y: number;
  width: number;
  height: number;
  saturation?: number; // -100..100, manual only
  vibrance?: number;   // -100..100, manual only
};

export const SOURCE_JPEG_QUALITY = 0.95;

export function applyVibranceToImageData(data: Uint8ClampedArray, amount: number) {
  // amount: -100 to 100. Selectively boosts low-saturation pixels more than high-saturation ones.
  const v = amount / 100;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const max = Math.max(r, g, b);
    const avg = (r + g + b) / 3;
    const satLevel = max === 0 ? 0 : (max - avg) / max;
    const boost = v * (1 - satLevel);
    data[i]     = Math.min(255, Math.max(0, r + (max - r) * boost));
    data[i + 1] = Math.min(255, Math.max(0, g + (max - g) * boost));
    data[i + 2] = Math.min(255, Math.max(0, b + (max - b) * boost));
  }
}

/** Clamp a crop to the image bounds (crop UIs can round a pixel past the edge). */
export function clampCrop(crop: CropSpec, w: number, h: number): CropSpec {
  const x = Math.max(0, Math.min(Math.round(crop.x), w - 1));
  const y = Math.max(0, Math.min(Math.round(crop.y), h - 1));
  const width = Math.max(1, Math.min(Math.round(crop.width), w - x));
  const height = Math.max(1, Math.min(Math.round(crop.height), h - y));
  return { ...crop, x, y, width, height };
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Draw + adjust. Returns false if a requested adjustment isn't supported in this context. */
export function drawCrop(ctx: Ctx2D, source: CanvasImageSource, crop: CropSpec): boolean {
  const sat = crop.saturation ?? 0;
  const vib = crop.vibrance ?? 0;
  if (sat !== 0) {
    if (!("filter" in ctx)) return false; // e.g. older Safari OffscreenCanvas
    ctx.filter = `saturate(${1 + sat / 100})`;
  }
  ctx.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
  if (sat !== 0) ctx.filter = "none";
  if (vib !== 0) {
    const img = ctx.getImageData(0, 0, crop.width, crop.height);
    applyVibranceToImageData(img.data, vib);
    ctx.putImageData(img, 0, 0);
  }
  return true;
}

/** Main-thread fallback (always available in a browser). */
export async function renderCropOnMainThread(blob: Blob, crop: CropSpec): Promise<Blob> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("This image couldn't be decoded by the browser."));
      el.src = url;
    });
    const c = clampCrop(crop, img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = c.width;
    canvas.height = c.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable.");
    drawCrop(ctx, img, c);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't encode the cropped image."))), "image/jpeg", SOURCE_JPEG_QUALITY),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}
