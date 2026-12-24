"use client";

import { useState, useEffect, useCallback } from "react";
import Image from "next/image";
import { productGalleryUrl, productMicroUrl, productZoomUrl } from "@/lib/storage";

function PlayIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="currentColor">
      <polygon points="5 3 19 12 5 21 5 3" />
    </svg>
  );
}

function ChevronLeft() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="15 18 9 12 15 6" />
    </svg>
  );
}

function ChevronRight() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

type MediaItem = { type: "image"; src: string } | { type: "video"; src: string };

const CENTER_CATEGORIES = new Set(["bangle", "necklace"]);

function ArrowButton({
  direction,
  onClick,
  lightbox = false,
}: {
  direction: "prev" | "next";
  onClick: (e: React.MouseEvent) => void;
  lightbox?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={`absolute top-1/2 -translate-y-1/2 z-10 flex items-center justify-center rounded-full transition-all ${
        direction === "prev" ? "left-2" : "right-2"
      } ${
        lightbox
          ? "w-11 h-11 bg-white/10 hover:bg-white/25 text-white"
          : "w-9 h-9 bg-black/30 hover:bg-black/50 text-white opacity-0 group-hover:opacity-100"
      }`}
    >
      {direction === "prev" ? <ChevronLeft /> : <ChevronRight />}
    </button>
  );
}

export function ProductGallery({ images, videos, category = "", activeIndex }: { images: string[]; videos: string[]; category?: string; activeIndex?: number | null }) {
  const wmStyle: React.CSSProperties = CENTER_CATEGORIES.has(category)
    ? { width: "44%", right: "30%", top: "50%", transform: "translateY(-50%)" }
    : { width: "44%", left: "10%", bottom: "10%" };
  const initialIndex = activeIndex != null && activeIndex >= 0 && activeIndex < images.length ? activeIndex : 0;
  const [current, setCurrent] = useState(initialIndex);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const all: MediaItem[] = [
    ...images.map((src) => ({ type: "image" as const, src })),
    ...videos.map((src) => ({ type: "video" as const, src })),
  ];

  const total = all.length;

  const prev = useCallback(() => setCurrent((i) => (i - 1 + total) % total), [total]);
  const next = useCallback(() => setCurrent((i) => (i + 1) % total), [total]);

  // Keyboard navigation when lightbox is open
  useEffect(() => {
    if (!lightboxOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") prev();
      else if (e.key === "ArrowRight") next();
      else if (e.key === "Escape") setLightboxOpen(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [lightboxOpen, prev, next]);

  if (total === 0) {
    return (
      <div className="w-full aspect-square rounded-2xl bg-emerald-50 dark:bg-emerald-950 flex items-center justify-center text-6xl">
        🪨
      </div>
    );
  }

  const active = all[current];

  // ── Download deterrence ────────────────────────────────────────────────────
  // This is lightweight deterrence only — not true DRM. A determined person can
  // still capture frames or use devtools. The goal is to raise the friction for
  // casual right-click saves and drag-and-drop copying.
  function blockContextMenu(e: React.MouseEvent) { e.preventDefault(); }
  function blockDrag(e: React.DragEvent) { e.preventDefault(); }

  return (
    <>
      {/* ── Carousel ─────────────────────────────────────────────────────── */}
      <div className="flex flex-col gap-3" onContextMenu={blockContextMenu}>
        {/* Main slide */}
        <div
          className={`relative w-full aspect-square rounded-2xl overflow-hidden bg-gray-100 dark:bg-gray-800 group select-none ${active.type === "image" ? "cursor-zoom-in" : ""}`}
          onClick={() => { if (active.type === "image") setLightboxOpen(true); }}
        >
          {/* Transparent overlay — blocks right-click save on images */}
          {active.type === "image" && (
            <div className="absolute inset-0 z-1 pointer-events-auto" onContextMenu={blockContextMenu} />
          )}
          {active.type === "image" ? (
            <Image
              src={productGalleryUrl(active.src)}
              alt="Product"
              fill
              unoptimized
              className="object-cover pointer-events-none"
              draggable={false}
              sizes="(max-width: 1024px) 100vw, 50vw"
              priority={current === 0}
              loading={current === 0 ? undefined : "lazy"}
              onDragStart={blockDrag}
            />
          ) : (
            <video
              key={active.src}
              src={active.src}
              controls
              playsInline
              muted
              /* Download deterrence — not true DRM */
              controlsList="nodownload nofullscreen"
              disablePictureInPicture
              className="w-full h-full object-contain bg-black"
              onClick={(e) => e.stopPropagation()}
              onContextMenu={blockContextMenu}
            />
          )}

          {/* Hover overlay — images only */}
          {active.type === "image" && (
            <div className="absolute inset-0 bg-black/0 group-hover:bg-black/15 transition-colors pointer-events-none" />
          )}

          {/* Logo overlay on videos — matches image watermark position */}
          {active.type === "video" && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src="/watermark.svg"
              alt=""
              aria-hidden
              draggable={false}
              className="absolute z-2 pointer-events-none select-none"
              style={wmStyle}
            />
          )}

          {/* Expand button for videos */}
          {active.type === "video" && (
            <button
              onClick={(e) => { e.stopPropagation(); setLightboxOpen(true); }}
              className="absolute bottom-2.5 right-2.5 z-10 flex items-center justify-center w-8 h-8 rounded-full bg-black/50 hover:bg-black/75 text-white opacity-0 group-hover:opacity-100 transition-opacity"
              aria-label="Expand video"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            </button>
          )}

          {/* Arrows (only when multiple) */}
          {total > 1 && (
            <>
              <ArrowButton direction="prev" onClick={(e) => { e.stopPropagation(); prev(); }} />
              <ArrowButton direction="next" onClick={(e) => { e.stopPropagation(); next(); }} />
            </>
          )}

          {/* Dot indicators */}
          {total > 1 && (
            <div className="absolute bottom-2.5 left-1/2 -translate-x-1/2 flex gap-1.5">
              {all.map((_, i) => (
                <button
                  key={i}
                  onClick={(e) => { e.stopPropagation(); setCurrent(i); }}
                  className={`w-1.5 h-1.5 rounded-full transition-all ${
                    i === current ? "bg-white scale-125" : "bg-white/50 hover:bg-white/80"
                  }`}
                />
              ))}
            </div>
          )}
        </div>

        {/* Thumbnails */}
        {total > 1 && (
          <div className="flex gap-2 flex-wrap">
            {all.map((item, i) => (
              <button
                key={i}
                onClick={() => setCurrent(i)}
                className={`relative w-16 h-16 rounded-xl overflow-hidden shrink-0 border-2 transition-all ${
                  i === current
                    ? "border-emerald-500 opacity-100"
                    : "border-transparent opacity-55 hover:opacity-90"
                }`}
              >
                {item.type === "image" ? (
                  <Image src={productMicroUrl(item.src)} alt="" fill unoptimized className="object-cover" sizes="64px" loading="lazy" />
                ) : (
                  <div className="w-full h-full bg-gray-800 flex items-center justify-center text-white">
                    <PlayIcon />
                  </div>
                )}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ── Lightbox ─────────────────────────────────────────────────────── */}
      {lightboxOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/92 p-4"
          onClick={() => setLightboxOpen(false)}
        >
          {/* Close */}
          <button
            className="absolute top-4 right-4 text-white/60 hover:text-white transition-colors z-10"
            onClick={() => setLightboxOpen(false)}
          >
            <CloseIcon />
          </button>

          {/* Counter */}
          {total > 1 && (
            <div className="absolute top-4 left-1/2 -translate-x-1/2 text-xs text-white/50 tabular-nums z-10">
              {current + 1} / {total}
            </div>
          )}

          {/* Media */}
          <div
            className="relative flex items-center justify-center max-w-full max-h-full select-none"
            onClick={(e) => e.stopPropagation()}
            onContextMenu={blockContextMenu}
          >
            {active.type === "image" ? (
              <>
                {/* Transparent overlay blocks right-click save in lightbox */}
                <div className="absolute inset-0 z-1" onContextMenu={blockContextMenu} />
                <Image
                  src={productZoomUrl(active.src)}
                  alt="Product"
                  width={1800}
                  height={1800}
                  unoptimized
                  sizes="90vw"
                  draggable={false}
                  className="w-auto h-auto max-w-[90vw] max-h-[90vh] object-contain rounded-lg pointer-events-none"
                  onDragStart={blockDrag}
                />
              </>
            ) : (
              <div className="relative">
                <video
                  src={active.src}
                  controls
                  autoPlay
                  playsInline
                  muted
                  controlsList="nodownload nofullscreen"
                  disablePictureInPicture
                  onContextMenu={blockContextMenu}
                  className="max-w-[90vw] max-h-[90vh] object-contain rounded-lg"
                />
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="/watermark.svg"
                  alt=""
                  aria-hidden
                  draggable={false}
                  className="absolute z-2 pointer-events-none select-none"
                  style={wmStyle}
                />
              </div>
            )}

            {/* Lightbox arrows */}
            {total > 1 && (
              <>
                <ArrowButton direction="prev" onClick={(e) => { e.stopPropagation(); prev(); }} lightbox />
                <ArrowButton direction="next" onClick={(e) => { e.stopPropagation(); next(); }} lightbox />
              </>
            )}
          </div>

          {/* Dot indicators */}
          {total > 1 && (
            <div className="absolute bottom-5 left-1/2 -translate-x-1/2 flex gap-2">
              {all.map((_, i) => (
                <button
                  key={i}
                  onClick={(e) => { e.stopPropagation(); setCurrent(i); }}
                  className={`w-2 h-2 rounded-full transition-all ${
                    i === current ? "bg-white scale-125" : "bg-white/35 hover:bg-white/60"
                  }`}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}
