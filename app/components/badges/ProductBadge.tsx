/**
 * Product card badges: one quiet, consistent system for every card grid.
 *
 * Placement:
 *  - <ImageBadge>   one badge at most, image top-left (sale / sold / event).
 *                   The wishlist heart owns image top-right.
 *  - <CardBadges>   status chips in a row just below the image
 *                   (Ship now, Trending, Popular).
 *
 * Sizing (mobile first): 10px / 500 weight, 20px tall, 6px side padding,
 * 4px radius, 4px gaps; one step up on ≥sm. Sentence case, no glow, no
 * saturated fills: muted tints that read in both light and dark mode.
 */

const BASE =
  "inline-flex shrink-0 items-center gap-1 h-5 sm:h-6 px-1.5 sm:px-2 rounded sm:rounded-md border text-[10px] sm:text-[11px] font-medium leading-none whitespace-nowrap";

// Sits on a photo, so it carries its own frosted backing.
const IMAGE_TONES = {
  // Champagne gold: sale, clearance and campaign pricing.
  price:
    "bg-white/90 text-[#7A5A1E] border-[#7A5A1E]/15 dark:bg-gray-950/75 dark:text-[#E9D3A0] dark:border-[#E9D3A0]/20",
  sold: "bg-white/90 text-gray-600 border-gray-900/10 dark:bg-gray-950/75 dark:text-gray-300 dark:border-white/10",
  draft: "bg-white/90 text-gray-600 border-gray-900/10 dark:bg-gray-950/75 dark:text-gray-300 dark:border-white/10",
} as const;

// Sits on the card surface.
const CHIP_TONES = {
  jade: "bg-emerald-50 text-emerald-800 border-emerald-800/10 dark:bg-emerald-300/[0.08] dark:text-emerald-200 dark:border-emerald-200/15",
  champagne:
    "bg-amber-50/70 text-[#7A5A1E] border-[#7A5A1E]/15 dark:bg-[#E9D3A0]/[0.06] dark:text-[#E9D3A0] dark:border-[#E9D3A0]/15",
  lavender: "bg-violet-50 text-violet-700 border-violet-700/10 dark:bg-violet-300/[0.08] dark:text-violet-200 dark:border-violet-200/15",
} as const;

export type ImageBadgeTone = keyof typeof IMAGE_TONES;

export function ImageBadge({ tone, children, className = "" }: { tone: ImageBadgeTone; children: React.ReactNode; className?: string }) {
  return (
    <span className={`${BASE} backdrop-blur-sm ${IMAGE_TONES[tone]} ${className}`}>
      {children}
    </span>
  );
}

/** Whole-percent discount, or null when it would read as 0% or less. */
export function discountPercent(price: number | null | undefined, salePrice: number | null | undefined): number | null {
  if (price == null || salePrice == null || price <= 0) return null;
  const pct = Math.round((1 - salePrice / price) * 100);
  return pct > 0 ? pct : null;
}

/** "Sale −21%" (or just "Sale" when the discount isn't shown). */
export function priceBadgeLabel(label: string, pct: number | null): string {
  return pct != null ? `${label} −${pct}%` : label;
}

export interface CardBadgeFlags {
  shipNow?: boolean;
  trending?: boolean;
  popular?: boolean;
}

export function hasCardBadges(f: CardBadgeFlags): boolean {
  return !!(f.shipNow || f.trending || f.popular);
}

/** The status chip row shown directly below the image. Renders nothing when empty. */
export function CardBadges({ shipNow, trending, popular, className = "" }: CardBadgeFlags & { className?: string }) {
  if (!hasCardBadges({ shipNow, trending, popular })) return null;
  return (
    <div className={`ProductCard_Badges flex flex-wrap gap-1 sm:gap-1.5 ${className}`}>
      {shipNow && (
        <span className={`${BASE} ${CHIP_TONES.jade}`}>
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-300" />
          Ship now
        </span>
      )}
      {trending && (
        <span className={`${BASE} ${CHIP_TONES.champagne}`}>
          <svg aria-hidden width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 17 17 7M9 7h8v8" />
          </svg>
          Trending
        </span>
      )}
      {popular && (
        <span className={`${BASE} ${CHIP_TONES.lavender}`}>
          <svg aria-hidden width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
            <path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z" />
          </svg>
          Popular
        </span>
      )}
    </div>
  );
}
