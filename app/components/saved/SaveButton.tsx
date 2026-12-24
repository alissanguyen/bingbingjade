"use client";

import { usePhase2 } from "./SavedProvider";

/**
 * Heart toggle for Saved Pieces. Safe inside a card <Link>: it stops the
 * click from navigating. Fixed size in both states → no layout shift.
 */
export function SaveButton({
  productId,
  productName,
  variant = "card",
  className,
}: {
  productId: string;
  productName: string;
  /** card = small heart on a card image · image = larger heart on the listing gallery · detail = labelled pill */
  variant?: "card" | "image" | "detail";
  className?: string;
}) {
  const { features, isSaved, toggle, mode } = usePhase2();
  if (!features.saved) return null;
  const saved = mode !== "loading" && isSaved(productId);
  const label = saved ? `Remove ${productName} from Saved Pieces` : `Save ${productName} to Saved Pieces`;

  const onClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    void toggle(productId, productName);
  };

  if (variant === "detail") {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-pressed={saved}
        aria-label={label}
        title={saved ? "Saved" : "Save this piece"}
        className={`inline-flex h-10 items-center gap-2 rounded-full border px-4 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
          saved
            ? "border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400"
            : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:border-rose-300 hover:text-rose-600"
        } ${className ?? ""}`}
      >
        <Heart filled={saved} />
        <span className="w-12 text-left">{saved ? "Saved" : "Save"}</span>
      </button>
    );
  }

  if (variant === "image") {
    // Sits on a photo: the same white frosted backing in light and dark mode,
    // so it stays visible on dark images. Heart only on mobile, "Save ♡" on ≥sm.
    return (
      <button
        type="button"
        onClick={onClick}
        aria-pressed={saved}
        aria-label={label}
        title={saved ? "Saved" : "Save this piece"}
        className={`absolute top-3 right-3 z-20 inline-flex h-10 min-w-10 items-center justify-center gap-1.5 rounded-full bg-white/90 px-0 sm:px-4 text-sm font-medium shadow-sm backdrop-blur-sm transition-transform hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
          saved ? "text-rose-500" : "text-gray-700 hover:text-rose-500"
        } ${className ?? ""}`}
      >
        <span className="hidden sm:inline">{saved ? "Saved" : "Save"}</span>
        <Heart filled={saved} size={18} />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={saved}
      aria-label={label}
      className={`absolute top-2 right-2 sm:top-3 sm:right-3 z-20 flex h-7 w-7 sm:h-9 sm:w-9 items-center justify-center rounded-full bg-white/85 dark:bg-gray-950/75 backdrop-blur-sm shadow-sm transition-transform hover:scale-105 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
        saved ? "text-rose-500" : "text-gray-500 dark:text-gray-300 hover:text-rose-500"
      } ${className ?? ""}`}
    >
      {/* 14px on mobile; on ≥sm half the circle, in rem so it scales with it */}
      <Heart filled={saved} size={14} className="sm:h-[1.125rem] sm:w-[1.125rem]" />
    </button>
  );
}

function Heart({ filled, size = 16, className }: { filled: boolean; size?: number; className?: string }) {
  return (
    <svg aria-hidden="true" width={size} height={size} className={className} viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
    </svg>
  );
}
