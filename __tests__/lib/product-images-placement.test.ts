import { describe, it, expect } from "vitest";
import { defaultLogoPlacement, effectiveLogoPlacement, isLogoPlacement } from "@/lib/product-images/placement";
import { resolveWatermarkPosition } from "@/lib/watermark";

describe("logo placement defaults", () => {
  it.each([
    ["bangle", "center"],
    ["necklace", "center"],
    ["Bangle", "center"],
    ["bracelet", "bottom_left"],
    ["ring", "bottom_left"],
    ["pendant", "bottom_left"],
    ["", "bottom_left"],
  ])("%s → %s", (category, expected) => {
    expect(defaultLogoPlacement(category)).toBe(expected);
  });

  it("a manual choice wins over the category and survives category changes", () => {
    expect(effectiveLogoPlacement("bangle", "bottom_left")).toBe("bottom_left");
    expect(effectiveLogoPlacement("ring", "center")).toBe("center");
    expect(effectiveLogoPlacement("necklace", "center")).toBe("center");
  });

  it("reset (null override) returns to the category default", () => {
    expect(effectiveLogoPlacement("bangle", null)).toBe("center");
    expect(effectiveLogoPlacement("ring", null)).toBe("bottom_left");
  });

  it("validates placement values", () => {
    expect(isLogoPlacement("center")).toBe(true);
    expect(isLogoPlacement("bottom_left")).toBe(true);
    expect(isLogoPlacement("top")).toBe(false);
    expect(isLogoPlacement(null)).toBe(false);
  });
});

describe("resolveWatermarkPosition with a listing-level placement", () => {
  const base = { width: 2000, height: 2000, wmarkW: 880, wmarkH: 300 };

  it("matches the category default when no placement is given (unchanged behavior)", () => {
    expect(resolveWatermarkPosition({ ...base, category: "bangle" }))
      .toEqual(resolveWatermarkPosition({ ...base, category: "ring", placement: "center" }));
    expect(resolveWatermarkPosition({ ...base, category: "ring" }))
      .toEqual(resolveWatermarkPosition({ ...base, category: "bangle", placement: "bottom_left" }));
  });

  it("center = center-right, bottom_left = 10%/10%", () => {
    expect(resolveWatermarkPosition({ ...base, placement: "center" })).toEqual({ left: 2000 - 880 - 600, top: 1000 - 150 });
    expect(resolveWatermarkPosition({ ...base, placement: "bottom_left" })).toEqual({ left: 200, top: 2000 - 300 - 200 });
  });
});
