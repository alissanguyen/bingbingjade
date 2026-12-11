/**
 * Watermark utility — applies the watermark.svg as a semi-transparent
 * overlay onto product images at upload time.
 *
 * NOTE: This is deterrence / branding, not DRM. A determined person can still
 * remove a watermark. The goal is to make casual copying less useful.
 *
 * Requires: npm install sharp
 * Works in Node.js API routes. Requires librsvg for SVG rasterization (available
 * on Vercel's Node.js runtime via the Sharp native bundle).
 */

import sharp from "sharp";
import { readFileSync } from "fs";
import { join } from "path";
import { defaultLogoPlacement, type LogoPlacement } from "./product-images/placement";

// ── Tweak these to adjust watermark appearance ───────────────────────────────
export const WATERMARK = {
  /** Watermark width as a fraction of the image width (0–1). */
  sizePercent: 0.44,
  /** Gap between the RIGHT edge of the watermark and the RIGHT border of the image,
   *  expressed as a fraction of image width. 0.30 = 30% in from the right edge,
   *  making it hard to crop out with a simple edge crop. */
  marginRightPercent: 0.30,
  /** Vertical position as a fraction of image height (0 = top, 1 = bottom).
   *  0.5 = vertically centered. */
  verticalPositionPercent: 0.50,
  /** Quality for the customer-facing WebP output (0–100). */
  outputQuality: 90,
};
// ─────────────────────────────────────────────────────────────────────────────

// Cache the raw SVG buffer after first read so we don't hit disk on every upload.
let _svgBuffer: Buffer | null = null;

function getSvgBuffer(): Buffer {
  if (_svgBuffer) return _svgBuffer;
  const svgPath = join(process.cwd(), "public", "watermark.svg");
  _svgBuffer = readFileSync(svgPath);
  return _svgBuffer;
}

// Category → default placement lives in lib/product-images/placement.ts
// (bangle / necklace → "center", everything else → "bottom_left") so the
// client can show the same default the server applies.

/**
 * Pure position math, split out from applyWatermark so it can be unit
 * tested without needing to run image data through sharp.
 */
export function resolveWatermarkPosition(params: {
  width: number;
  height: number;
  wmarkW: number;
  wmarkH: number;
  category?: string;
  position?: { xPercent: number; yPercent: number };
  /** Listing-level override; when absent the category default applies. */
  placement?: LogoPlacement;
}): { left: number; top: number } {
  const { width, height, wmarkW, wmarkH, category = "", position } = params;
  const placement = params.placement ?? defaultLogoPlacement(category);

  if (position) {
    // Center the watermark on the chosen point, clamped so it stays fully on-canvas.
    return {
      left: Math.min(Math.max(0, Math.round((position.xPercent / 100) * width - wmarkW / 2)), width - wmarkW),
      top: Math.min(Math.max(0, Math.round((position.yPercent / 100) * height - wmarkH / 2)), height - wmarkH),
    };
  }
  if (placement === "center") {
    // Center-right: right edge 30% inset from right, vertically centered
    return {
      left: Math.max(0, width - wmarkW - Math.round(width * WATERMARK.marginRightPercent)),
      top: Math.max(0, Math.round(height * WATERMARK.verticalPositionPercent - wmarkH / 2)),
    };
  }
  // Bottom-left: 10% from left edge, 10% from bottom edge
  return {
    left: Math.round(width * 0.10),
    top: Math.max(0, height - wmarkH - Math.round(height * 0.10)),
  };
}

/**
 * Applies the logo watermark to an image buffer.
 *
 * Position resolution:
 *   - `position` supplied → watermark is centered at that exact {xPercent, yPercent}
 *     point (0-100, relative to image width/height), clamped so it never runs off
 *     the edge. Used for admin-chosen placements (e.g. BingBing Gallery uploads).
 *   - otherwise, position depends on `category`:
 *       bangle / necklace  → center-right (30% inset from right, vertically centered)
 *       everything else    → bottom-left  (10% from left, 10% from bottom)
 */
// Rasterized, 70%-opacity logo PNGs keyed by pixel width. Most product photos
// share a handful of output widths (e.g. 2000), so this skips re-rasterizing
// the SVG for every image. Bounded so odd sizes can't grow it without limit.
const _wmarkCache = new Map<number, { png: Buffer; height: number }>();
const WMARK_CACHE_MAX = 32;

async function getWatermarkPng(wmarkW: number): Promise<{ png: Buffer; height: number }> {
  const hit = _wmarkCache.get(wmarkW);
  if (hit) return hit;

  // Rasterize SVG to PNG at the target width, then scale alpha channel to 70%.
  // Sharp's composite has no built-in opacity param, so we manipulate raw pixels.
  const { data: rawWmark, info: wmarkInfo } = await sharp(getSvgBuffer())
    .resize(wmarkW, null, { fit: "inside", withoutEnlargement: false })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const wmarkBuf = Buffer.from(rawWmark);
  for (let i = 3; i < wmarkBuf.length; i += 4) {
    wmarkBuf[i] = Math.round(wmarkBuf[i] * 0.7);
  }

  const png = await sharp(wmarkBuf, {
    raw: { width: wmarkInfo.width, height: wmarkInfo.height, channels: 4 },
  })
    .png()
    .toBuffer();

  const entry = { png, height: wmarkInfo.height };
  if (_wmarkCache.size >= WMARK_CACHE_MAX) _wmarkCache.delete(_wmarkCache.keys().next().value!);
  _wmarkCache.set(wmarkW, entry);
  return entry;
}

export async function applyWatermark(
  input: Buffer,
  category = "",
  position?: { xPercent: number; yPercent: number },
  opts: { placement?: LogoPlacement } = {}
): Promise<Buffer> {
  // Compute post-resize dimensions without encoding an intermediate JPEG.
  // Sharp's fit:"inside" with withoutEnlargement scales by min(2000/w, 2000/h, 1).
  //
  // IMPORTANT: sharp(input).metadata() returns the *stored* pixel dimensions, but
  // the pipeline starts with .rotate() which applies EXIF auto-rotation. For phone
  // photos shot in portrait mode, the stored width/height are transposed relative
  // to the final output. EXIF orientations 5–8 rotate 90° or 270°, swapping axes.
  const { width: storedW = 800, height: storedH = 800, orientation } = await sharp(input).metadata();
  const isTransposed = typeof orientation === "number" && orientation >= 5 && orientation <= 8;
  const origW = isTransposed ? storedH : storedW;
  const origH = isTransposed ? storedW : storedH;
  const scale = Math.min(1, 2000 / Math.max(origW, origH));
  const width = Math.round(origW * scale);
  const height = Math.round(origH * scale);

  const wmarkW = Math.max(60, Math.round(width * WATERMARK.sizePercent));

  const { png: wmarkPng, height: wmarkH } = await getWatermarkPng(wmarkW);

  const { left, top } = resolveWatermarkPosition({
    width, height, wmarkW, wmarkH, category, position, placement: opts.placement,
  });

  // Single pipeline: rotate → resize → composite → WebP. No intermediate encoding.
  return sharp(input)
    .rotate()
    .resize(2000, 2000, { fit: "inside", withoutEnlargement: true })
    .composite([{ input: wmarkPng, left, top, blend: "over" }])
    .webp({ quality: WATERMARK.outputQuality })
    .toBuffer();
}
