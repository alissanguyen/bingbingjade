import { describe, it, expect } from "vitest";
import { recommendRingSize } from "@/app/components/RingSizeGuide";

describe("recommendRingSize", () => {
  // ── Empty state ────────────────────────────────────────────────────────────

  it("returns empty when no inputs are provided", () => {
    expect(recommendRingSize()).toEqual({ status: "empty" });
    expect(recommendRingSize(undefined, undefined)).toEqual({ status: "empty" });
  });

  it("returns empty for NaN inputs", () => {
    expect(recommendRingSize(NaN, NaN)).toEqual({ status: "empty" });
  });

  // ── Diameter only ──────────────────────────────────────────────────────────
  // Chart rows (US size: diameter mm / circumference mm), e.g.
  //   3.75: 14.7/46.1 · 4.25: 15.1/47.4 · 4.5: 15.3/48.0 · 5: 15.7/49.3 · 5.25: 15.9/50.0
  //   5.5: 16.1/50.6 · 6: 16.5/51.9 · 6.25: 16.7/52.5 · 13: 22.2/69.7

  it("recommends a size from diameter only", () => {
    expect(recommendRingSize(16.5)).toEqual({ status: "ok", size: 6, source: "diameter" });
  });

  it("recommends the nearest size for a diameter between two sizes", () => {
    // 15.25 is 0.15 from 4.25 (15.1) and 0.05 from 4.5 (15.3) → 4.5
    expect(recommendRingSize(15.25)).toEqual({ status: "ok", size: 4.5, source: "diameter" });
  });

  it("an exact halfway diameter picks the larger size (comfort), despite floating-point rounding", () => {
    expect(recommendRingSize(15.2)).toEqual({ status: "ok", size: 4.5, source: "diameter" });   // 4.25 | 4.5
    expect(recommendRingSize(16.0)).toEqual({ status: "ok", size: 5.5, source: "diameter" });   // 5.25 | 5.5
    expect(recommendRingSize(19.7)).toEqual({ status: "ok", size: 10, source: "diameter" });    // 9.75 | 10
    expect(recommendRingSize(15.0)).toEqual({ status: "ok", size: 4.25, source: "diameter" });  // 4 | 4.25
  });

  it("handles decimal diameter input", () => {
    expect(recommendRingSize(16.7)).toEqual({ status: "ok", size: 6.25, source: "diameter" });
  });

  // ── Circumference only ─────────────────────────────────────────────────────

  it("recommends a size from circumference only", () => {
    // 52 is closest to 51.9 → 6
    expect(recommendRingSize(undefined, 52)).toEqual({ status: "ok", size: 6, source: "circumference" });
  });

  it("matches an exact circumference row", () => {
    expect(recommendRingSize(undefined, 48)).toEqual({ status: "ok", size: 4.5, source: "circumference" });
  });

  it("handles circumference that falls between two rows", () => {
    // 49.5 is 0.2 from 49.3 (5) and 0.5 from 50.0 (5.25) → 5
    expect(recommendRingSize(undefined, 49.5)).toEqual({ status: "ok", size: 5, source: "circumference" });
  });

  it("an exact halfway circumference picks the larger size", () => {
    expect(recommendRingSize(undefined, 49.65)).toEqual({ status: "ok", size: 5.25, source: "circumference" }); // 5 | 5.25
  });

  it("handles decimal circumference input", () => {
    expect(recommendRingSize(undefined, 49.3)).toEqual({ status: "ok", size: 5, source: "circumference" });
  });

  // ── Both inputs — matching ─────────────────────────────────────────────────

  it("returns both_agree when diameter and circumference point to the same size", () => {
    expect(recommendRingSize(16.5, 51.9)).toEqual({ status: "ok", size: 6, source: "both_agree" });
  });

  // ── Both inputs — conflicting ──────────────────────────────────────────────

  it("returns conflict and recommends the larger size when methods disagree", () => {
    // diam 16.1 → 5.5, circ 51.9 → 6
    expect(recommendRingSize(16.1, 51.9)).toMatchObject({ status: "conflict", size: 6, sizeDiam: 5.5, sizeCirc: 6 });
  });

  it("conflict always returns the larger of the two sizes", () => {
    // diam 16.5 → 6, circ 50.6 → 5.5
    expect(recommendRingSize(16.5, 50.6)).toMatchObject({ status: "conflict", size: 6, sizeDiam: 6, sizeCirc: 5.5 });
  });

  // ── Below minimum ──────────────────────────────────────────────────────────

  it("returns below when diameter is too small", () => {
    expect(recommendRingSize(10)).toEqual({ status: "below" });
  });

  it("returns below when circumference is too small", () => {
    expect(recommendRingSize(undefined, 30)).toEqual({ status: "below" });
  });

  it("returns below when both inputs are below the minimum", () => {
    expect(recommendRingSize(10, 30)).toEqual({ status: "below" });
  });

  // ── Above maximum ──────────────────────────────────────────────────────────

  it("returns above when diameter is too large", () => {
    expect(recommendRingSize(30)).toEqual({ status: "above" });
  });

  it("returns above when circumference is too large", () => {
    expect(recommendRingSize(undefined, 90)).toEqual({ status: "above" });
  });

  it("returns above when both inputs are above the maximum", () => {
    expect(recommendRingSize(30, 90)).toEqual({ status: "above" });
  });

  // ── Edge / boundary cases ──────────────────────────────────────────────────

  it("handles the smallest size (US 3.75) correctly", () => {
    expect(recommendRingSize(14.7)).toEqual({ status: "ok", size: 3.75, source: "diameter" });
    expect(recommendRingSize(undefined, 46.1)).toEqual({ status: "ok", size: 3.75, source: "circumference" });
  });

  it("handles the largest size (US 13) correctly", () => {
    expect(recommendRingSize(22.2)).toEqual({ status: "ok", size: 13, source: "diameter" });
    expect(recommendRingSize(undefined, 69.7)).toEqual({ status: "ok", size: 13, source: "circumference" });
  });
});
