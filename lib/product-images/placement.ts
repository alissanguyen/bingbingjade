/**
 * Listing-level logo placement — pure, safe for client and server.
 *
 * "center" is the long-standing bangle/necklace placement (center-right: the
 * logo's right edge 30% in from the right, vertically centered — it sits in
 * the empty middle of a bangle). "bottom_left" is the placement every other
 * category has always used. The geometry itself lives in lib/watermark.ts and
 * is unchanged; this module only decides WHICH of the two to use.
 */

export type LogoPlacement = "center" | "bottom_left";

export const LOGO_PLACEMENTS: { id: LogoPlacement; label: string }[] = [
  { id: "center", label: "Center" },
  { id: "bottom_left", label: "Bottom left" },
];

const CENTER_CATEGORIES = new Set(["bangle", "necklace"]);

/** The category default — identical to the rule lib/watermark.ts has always applied. */
export function defaultLogoPlacement(category: string | null | undefined): LogoPlacement {
  return CENTER_CATEGORIES.has((category ?? "").toLowerCase()) ? "center" : "bottom_left";
}

export function isLogoPlacement(v: unknown): v is LogoPlacement {
  return v === "center" || v === "bottom_left";
}

/**
 * The placement in effect for a listing. A manual choice wins and survives
 * category changes; without one, the category default applies.
 */
export function effectiveLogoPlacement(category: string, manual: LogoPlacement | null): LogoPlacement {
  return manual ?? defaultLogoPlacement(category);
}
