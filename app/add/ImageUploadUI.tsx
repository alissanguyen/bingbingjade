"use client";
/**
 * Shared UI for background image uploads on /add and /edit:
 * queue hook, logo-placement selector, progress summary, per-tile status
 * and a watermark preview overlay.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { ImageUploadQueue, QueueItem, QueueSnapshot } from "@/lib/product-images/queue";
import {
  LOGO_PLACEMENTS,
  defaultLogoPlacement,
  type LogoPlacement,
} from "@/lib/product-images/placement";

export function useQueueSnapshot(queue: ImageUploadQueue): QueueSnapshot {
  return useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
}

/** Warn before closing the tab while uploads are still running (browser uploads stop with the tab). */
export function useUnloadGuard(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [active]);
}

export const STATUS_LABEL: Record<QueueItem["status"], string> = {
  awaiting_crop: "Awaiting crop",
  queued: "Queued",
  processing: "Processing",
  uploading: "Uploading",
  uploaded: "Uploaded",
  failed: "Failed",
};

// ── Logo placement ────────────────────────────────────────────────────────────

export function LogoPlacementSelector({
  category,
  override,
  onChange,
  note,
}: {
  category: string;
  override: LogoPlacement | null;
  onChange: (p: LogoPlacement | null) => void;
  note?: string;
}) {
  const def = defaultLogoPlacement(category);
  const effective = override ?? def;
  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] sm:text-sm font-medium text-gray-700 dark:text-gray-300 mr-1">Logo placement</span>
        {LOGO_PLACEMENTS.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => onChange(p.id === def ? null : p.id)}
            aria-pressed={effective === p.id}
            className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors ${
              effective === p.id
                ? "bg-emerald-600 border-emerald-600 text-white"
                : "border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:border-emerald-500"
            }`}
          >
            {p.label}
            {p.id === def && <span className={`ml-1 ${effective === p.id ? "text-emerald-100" : "text-gray-400"}`}>(default)</span>}
          </button>
        ))}
        {override && (
          <button type="button" onClick={() => onChange(null)} className="text-xs text-emerald-700 dark:text-emerald-400 hover:underline">
            Reset to category default
          </button>
        )}
      </div>
      <p className="mt-1 text-[11px] text-gray-400">
        {override
          ? "Manual choice — kept even if you change the category."
          : `Following the ${category || "category"} default. Applies to every photo in this listing.`}
        {note ? ` ${note}` : ""}
      </p>
    </div>
  );
}

/** Approximate on-tile preview of where the logo will go (same geometry as lib/watermark). */
export function WatermarkPreview({ placement }: { placement: LogoPlacement }) {
  const style: React.CSSProperties =
    placement === "center"
      ? { right: "30%", top: "50%", width: "44%", transform: "translateY(-50%)" }
      : { left: "10%", bottom: "10%", width: "44%" };
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/watermark.svg"
      alt=""
      aria-hidden
      className="absolute pointer-events-none select-none"
      style={{ ...style, opacity: 0.7 }}
    />
  );
}

// ── Progress ──────────────────────────────────────────────────────────────────

export function UploadProgress({
  snap,
  onRetryAll,
  onRetryOriginals,
}: {
  snap: QueueSnapshot;
  onRetryAll: () => void;
  onRetryOriginals?: () => void;
}) {
  const c = snap.counts;
  if (c.total === 0 && snap.originals.total === 0) return null;
  const cropped = c.total - c.awaiting_crop;
  const inFlight = c.queued + c.processing + c.uploading;
  const pct = c.total ? Math.round((c.uploaded / c.total) * 100) : 0;
  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50/60 dark:bg-gray-800/40 px-3 py-2.5 space-y-1.5" aria-live="polite">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-gray-600 dark:text-gray-300">
        <span><b>{c.total}</b> selected</span>
        <span><b>{cropped}</b> cropped</span>
        {c.awaiting_crop > 0 && <span className="text-amber-600 dark:text-amber-400"><b>{c.awaiting_crop}</b> awaiting crop</span>}
        {inFlight > 0 && <span className="text-sky-600 dark:text-sky-400"><b>{inFlight}</b> processing / uploading</span>}
        <span className="text-emerald-700 dark:text-emerald-400"><b>{c.uploaded}</b> uploaded</span>
        {c.failed > 0 && (
          <span className="text-red-600 dark:text-red-400">
            <b>{c.failed}</b> failed ·{" "}
            <button type="button" onClick={onRetryAll} className="underline font-medium">Retry all failed</button>
          </span>
        )}
      </div>
      {c.total > 0 && (
        <div className="h-1.5 rounded-full bg-gray-200 dark:bg-gray-700 overflow-hidden">
          <div className="h-full bg-emerald-500 transition-all duration-300" style={{ width: `${pct}%` }} />
        </div>
      )}
      {snap.originals.total > 0 && (snap.originals.done < snap.originals.total) && (
        <p className="text-[10px] text-gray-400">
          Saving originals {snap.originals.done}/{snap.originals.total}
          {snap.originals.failed > 0 && onRetryOriginals && (
            <> · {snap.originals.failed} failed · <button type="button" onClick={onRetryOriginals} className="underline">retry</button></>
          )}
        </p>
      )}
    </div>
  );
}

/** Small status chip shown on each accepted tile. */
export function TileStatus({ item, onRetry }: { item: QueueItem; onRetry: () => void }) {
  if (item.status === "uploaded" && !item.existingPath) {
    return <span className="absolute bottom-1 left-1 z-10 text-[9px] font-semibold bg-emerald-600/90 text-white px-1 py-0.5 rounded-sm leading-none">✓</span>;
  }
  if (item.status === "uploaded") return null;
  if (item.status === "failed") {
    return (
      <button
        type="button"
        title={item.error ?? "Upload failed"}
        onClick={(e) => { e.stopPropagation(); onRetry(); }}
        className="absolute inset-x-0 bottom-0 z-10 bg-red-600/90 text-white text-[9px] font-semibold py-0.5 leading-tight"
      >
        Failed · Retry
      </button>
    );
  }
  const busy = item.status === "processing" || item.status === "uploading";
  return (
    <span className={`absolute inset-x-0 bottom-0 z-10 text-[9px] font-semibold py-0.5 text-center leading-tight ${
      item.status === "awaiting_crop" ? "bg-amber-500/90 text-white" : "bg-black/60 text-white"
    } ${busy ? "animate-pulse" : ""}`}>
      {STATUS_LABEL[item.status]}
    </span>
  );
}
