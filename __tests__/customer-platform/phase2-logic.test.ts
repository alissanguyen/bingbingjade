import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: {} }));
vi.mock("../../lib/supabase-admin", () => ({ supabaseAdmin: {} }));

import { compareAtPrice, effectivePublicPrice, formatUsd, priceChangeSinceSaved } from "@/lib/catalog/effective-price";
import { CATALOG_CATEGORIES, CATALOG_COLORS, CATALOG_TEXTURES, isPurchasableStatus, textureRank } from "@/lib/catalog/taxonomy";
import { planGuestMerge, reliableSavedAt } from "@/lib/customer-platform/saved";
import { declaredBangleRange, parsePreferencesInput, preferenceCompletion } from "@/lib/customer-platform/preferences";
import { birthdayChangeDecision, daysInMonth, formatBirthday, parseBirthday, parseNotificationInput } from "@/lib/customer-platform/customer-settings";
import { selectIndicators } from "@/lib/engagement/social-proof";
import {
  bangleSizeSimilarity, hasPersonalSignals, inDeclaredBangleRange, isSimilarBangleSize, personalScore,
  priceSimilarity, rankSimilar, similarityScore, type DeclaredSignals, type Rankable,
} from "@/lib/discovery/scoring";
import { ENGAGEMENT_DEFAULTS, aggregationConfig, engagementConfig } from "@/lib/engagement/config";
import { dedupKey, shopperKey, validateClientEvents } from "@/lib/engagement/events";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const A = "11111111-2222-4333-8444-555555555555";
const B = "22222222-2222-4333-8444-555555555555";
const C = "33333333-2222-4333-8444-555555555555";
const D = "44444444-2222-4333-8444-555555555555";

// ── Effective price & price-drop detection ──────────────────────────────────
describe("effectivePublicPrice", () => {
  const base = { show_price: true, price_display_usd: 1000, sale_price_usd: null };
  it("uses sale price over display price", () => expect(effectivePublicPrice({ ...base, sale_price_usd: 800 })).toBe(800));
  it("hidden price is null (never leaked)", () => expect(effectivePublicPrice({ ...base, show_price: false })).toBeNull());
  it("inquiry-level price is null", () => expect(effectivePublicPrice({ ...base, price_display_usd: 30000 })).toBeNull());
  it("uses the lowest AVAILABLE variant only", () => {
    expect(effectivePublicPrice(base, [
      { price_usd: 500, sale_price_usd: null, status: "sold" },
      { price_usd: 700, sale_price_usd: null, status: "available" },
      { price_usd: 900, sale_price_usd: 650, status: "available" },
    ])).toBe(650);
  });
  it("applies an event price only when lower", () => {
    expect(effectivePublicPrice(base, [], 900)).toBe(900);
    expect(effectivePublicPrice(base, [], 1200)).toBe(1000);
  });
  it("compare-at only for a genuine reduction", () => {
    expect(compareAtPrice(base, 800)).toBe(1000);
    expect(compareAtPrice(base, 1000)).toBeNull();
    expect(compareAtPrice({ ...base, show_price: false }, 800)).toBeNull();
  });
});

describe("priceChangeSinceSaved", () => {
  it("reports a genuine drop", () => expect(priceChangeSinceSaved(1000, 850)).toEqual({ kind: "drop", from: 1000, to: 850 }));
  it("ignores increases, equal prices and rounding noise", () => {
    expect(priceChangeSinceSaved(1000, 1100)).toEqual({ kind: "none" });
    expect(priceChangeSinceSaved("1000.00", 1000)).toEqual({ kind: "none" });
    expect(priceChangeSinceSaved(1000, 999.999)).toEqual({ kind: "none" });
  });
  it("no comparison when either price is unknown/hidden", () => {
    expect(priceChangeSinceSaved(null, 800)).toEqual({ kind: "none" });
    expect(priceChangeSinceSaved(1000, null)).toEqual({ kind: "none" });
  });
  it("formats USD", () => {
    expect(formatUsd(1200)).toBe("$1,200");
    expect(formatUsd(99.5)).toBe("$99.50");
  });
});

// ── Taxonomy stays in step with the admin product form ──────────────────────
describe("catalog taxonomy", () => {
  const form = readFileSync(join(process.cwd(), "app/add/ProductForm.tsx"), "utf8");
  it("categories and tiers match ProductForm", () => {
    expect(form).toContain(`const CATEGORIES: ProductCategory[] = ${JSON.stringify([...CATALOG_CATEGORIES]).replace(/,/g, ", ")}`);
    expect(form).toContain(`const TIERS = ${JSON.stringify([...CATALOG_TEXTURES]).replace(/,/g, ", ")}`);
  });
  it.each([...CATALOG_COLORS])("color %s exists in ProductForm", (c) => expect(form).toContain(`value: "${c}"`));
  it("texture ranks are ordered and purchasable statuses are narrow", () => {
    expect(textureRank("Bean")).toBeLessThan(textureRank("Glassy"));
    expect(textureRank("unknown")).toBe(-1);
    expect(isPurchasableStatus("available")).toBe(true);
    expect(isPurchasableStatus("on_sale")).toBe(true);
    expect(isPurchasableStatus("reserved")).toBe(false);
    expect(isPurchasableStatus("sold")).toBe(false);
  });
});

// ── Guest → account merge ───────────────────────────────────────────────────
describe("planGuestMerge", () => {
  it("inserts new, skips active, reactivates only removals older than the guest save", () => {
    const plan = planGuestMerge(
      [
        { product_id: A, removed_at: null },
        { product_id: B, removed_at: new Date(NOW - 10 * 86_400_000).toISOString() }, // removed 10d ago
        { product_id: C, removed_at: new Date(NOW - 1 * 86_400_000).toISOString() },  // removed yesterday
      ],
      [
        { id: A, savedAt: NOW - 3600_000 },
        { id: B, savedAt: NOW - 2 * 86_400_000 }, // guest saved after the removal → re-save
        { id: C, savedAt: NOW - 5 * 86_400_000 }, // guest save is older than the removal → stays removed
        { id: D, savedAt: NOW - 86_400_000 },
        { id: D, savedAt: NOW },                  // duplicate ignored
        { id: "nope", savedAt: NOW },
      ],
      NOW,
    );
    expect(plan.insert).toEqual([{ productId: D, firstSavedAt: new Date(NOW - 86_400_000).toISOString() }]);
    expect(plan.reactivate).toEqual([B]);
    expect(plan.skippedActive).toBe(1);
    expect(plan.skippedRemovedLater).toBe(1);
    expect(plan.invalid).toBe(1);
  });
  it("is case-insensitive about ids and never creates duplicates", () => {
    const plan = planGuestMerge([{ product_id: A, removed_at: null }], [{ id: A.toUpperCase(), savedAt: NOW }], NOW);
    expect(plan.insert).toHaveLength(0);
    expect(plan.skippedActive).toBe(1);
  });
  it("only trusts plausible client save times", () => {
    expect(reliableSavedAt(NOW + 86_400_000, NOW)).toBe(new Date(NOW).toISOString());
    expect(reliableSavedAt(NOW - 400 * 86_400_000, NOW)).toBe(new Date(NOW).toISOString());
    expect(reliableSavedAt("x", NOW)).toBe(new Date(NOW).toISOString());
    expect(reliableSavedAt(NOW - 1000, NOW)).toBe(new Date(NOW - 1000).toISOString());
  });
});

// ── Jade preferences ────────────────────────────────────────────────────────
describe("parsePreferencesInput", () => {
  it("accepts a complete, valid document", () => {
    const r = parsePreferencesInput({
      categories: ["bangle"], colors: ["lavender", "green"], textures: ["Icy"], bangle_size_status: "known",
      bangle_size_min_mm: "53.5", bangle_size_max_mm: 55, bangle_shapes: ["round"], budget_preset: "custom",
      budget_min_usd: 500, budget_max_usd: 2000, fulfillment: "both", wear_style: "everyday", dream_piece: "  icy\u0000 lavender  ",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.bangle_size_min_mm).toBe(53.5);
    expect(r.value.dream_piece).toBe("icy lavender");
    expect(declaredBangleRange(r.value)).toEqual([53.5, 55]);
    expect(preferenceCompletion(r.value)).toEqual({ answered: 6, total: 6 });
  });
  it("distinguishes 'no preference' ([]) from 'not provided' (null)", () => {
    const r = parsePreferencesInput({ colors: [] });
    expect(r.ok && r.value.colors).toEqual([]);
    expect(r.ok && r.value.categories).toBeNull();
    expect(r.ok && preferenceCompletion(r.value).answered).toBe(1);
  });
  it.each([
    [{ colors: ["purple"] }],
    [{ textures: ["icy"] }],                                      // case-sensitive tier names
    [{ categories: ["Bangle"] }],
    [{ bangle_size_status: "known" }],                            // known but no size
    [{ bangle_size_status: "known", bangle_size_min_mm: 58, bangle_size_max_mm: 54 }],
    [{ bangle_size_status: "known", bangle_size_min_mm: 120 }],
    [{ budget_preset: "custom" }],
    [{ budget_preset: "custom", budget_min_usd: 5000, budget_max_usd: 100 }],
    [{ budget_preset: "lots" }],
    [{ fulfillment: "drone" }],
    [{ bead_size_min_mm: 12, bead_size_max_mm: 8 }],
    [null], [[]], ["x"],
  ])("rejects %j", (input) => expect(parsePreferencesInput(input).ok).toBe(false));
  it("a single known size is stored as min = max", () => {
    const r = parsePreferencesInput({ bangle_size_status: "known", bangle_size_max_mm: 56 });
    expect(r.ok && [r.value.bangle_size_min_mm, r.value.bangle_size_max_mm]).toEqual([56, 56]);
  });
  it("sizes are dropped unless the customer says they know them", () => {
    const r = parsePreferencesInput({ bangle_size_status: "unsure", bangle_size_min_mm: 54, bangle_size_max_mm: 55 });
    expect(r.ok && r.value.bangle_size_min_mm).toBeNull();
    expect(r.ok && declaredBangleRange(r.value)).toBeNull();
  });
});

// ── Birthday & notifications ────────────────────────────────────────────────
describe("birthday", () => {
  it("validates month/day including Feb 29 and rejects a year", () => {
    expect(daysInMonth(2)).toBe(29);
    expect(parseBirthday({ month: 2, day: 29 })).toEqual({ ok: true, value: { month: 2, day: 29 } });
    expect(parseBirthday({ month: 2, day: 30 }).ok).toBe(false);
    expect(parseBirthday({ month: 4, day: 31 }).ok).toBe(false);
    expect(parseBirthday({ month: 13, day: 1 }).ok).toBe(false);
    expect(parseBirthday({ month: 5, day: 1, year: 1990 }).ok).toBe(false);
    expect(parseBirthday({ clear: true })).toEqual({ ok: true, value: null });
    expect(formatBirthday(12, 25)).toBe("December 25");
  });
  it("change policy: free edits until locked, then an admin-reviewed request", () => {
    const free = { month: 5, day: 1, lockedAt: null };
    expect(birthdayChangeDecision(free, { month: 5, day: 1 })).toBe("noop");
    expect(birthdayChangeDecision(free, { month: 6, day: 1 })).toBe("update");
    expect(birthdayChangeDecision(free, null)).toBe("clear");
    expect(birthdayChangeDecision({ month: null, day: null, lockedAt: null }, null)).toBe("noop");
    expect(birthdayChangeDecision({ ...free, lockedAt: "2027-05-01T00:00:00Z" }, { month: 6, day: 1 })).toBe("request");
  });
});

describe("parseNotificationInput", () => {
  it("accepts explicit booleans only", () => {
    expect(parseNotificationInput({ notify_price_drops: true, notify_frequency: "weekly" })).toEqual({ ok: true, value: { notify_price_drops: true, notify_frequency: "weekly" }, withdrawAll: false });
    expect(parseNotificationInput({ notify_price_drops: "yes" }).ok).toBe(false);
    expect(parseNotificationInput({ notify_frequency: "hourly" }).ok).toBe(false);
    expect(parseNotificationInput({}).ok).toBe(false);
  });
  it("withdraw_all turns every category off", () => {
    const r = parseNotificationInput({ withdraw_all: true, notify_exclusive_offers: true });
    expect(r.ok && r.withdrawAll).toBe(true);
    expect(r.ok && Object.values(r.value).every((v) => v === false)).toBe(true);
  });
});

// ── Social proof ────────────────────────────────────────────────────────────
describe("selectIndicators", () => {
  const cfg = { cart_min_display: 2, views_min_generic_display: 3, views_min_count_display: 5, saves_min_display: 3, max_indicators: 2 };
  const none = { inCart: false, viewed: false, saved: false };
  const ok = { fresh: true, eligible: true, enabled: {} };
  it("shows nothing below thresholds, when stale, or when ineligible (sold/reserved)", () => {
    expect(selectIndicators({ views_24h: 2, active_carts: 1, active_saves: 2 }, none, cfg, ok)).toEqual([]);
    const busy = { views_24h: 50, active_carts: 5, active_saves: 9 };
    expect(selectIndicators(busy, none, cfg, { ...ok, fresh: false })).toEqual([]);
    expect(selectIndicators(busy, none, cfg, { ...ok, eligible: false })).toEqual([]);
    expect(selectIndicators(null, none, cfg, ok)).toEqual([]);
  });
  it("excludes the current shopper from every count", () => {
    // 2 carts incl. mine → 1 other → below threshold
    expect(selectIndicators({ views_24h: 0, active_carts: 2, active_saves: 0 }, { ...none, inCart: true }, cfg, ok)).toEqual([]);
    expect(selectIndicators({ views_24h: 5, active_carts: 0, active_saves: 0 }, { ...none, viewed: true }, cfg, ok))
      .toEqual([{ kind: "views", text: "Recently viewed by other shoppers" }]);
    expect(selectIndicators({ views_24h: 0, active_carts: 0, active_saves: 3 }, { ...none, saved: true }, cfg, ok)).toEqual([]);
  });
  it("prioritises carts > views > saves and caps the count", () => {
    const out = selectIndicators({ views_24h: 7, active_carts: 3, active_saves: 4 }, none, cfg, ok);
    expect(out).toEqual([
      { kind: "cart", text: "In 3 other shoppers’ carts" },
      { kind: "views", text: "7 other shoppers viewed this in the past 24 hours" },
    ]);
  });
  it("words the cart line for one shopper and for several", () => {
    const one = { ...cfg, cart_min_display: 1 };
    expect(selectIndicators({ views_24h: 0, active_carts: 1, active_saves: 0 }, none, one, ok)).toEqual([{ kind: "cart", text: "In 1 other shopper’s cart" }]);
    expect(selectIndicators({ views_24h: 0, active_carts: 2, active_saves: 0 }, none, one, ok)).toEqual([{ kind: "cart", text: "In 2 other shoppers’ carts" }]);
  });
  it("live cart counts show even when the aggregate is stale; views/saves never do", () => {
    const busy = { views_24h: 50, active_carts: 3, active_saves: 9 };
    expect(selectIndicators(busy, none, cfg, { ...ok, fresh: false, liveCarts: true })).toEqual([{ kind: "cart", text: "In 3 other shoppers’ carts" }]);
    expect(selectIndicators(busy, none, cfg, { ...ok, fresh: false, liveCarts: false })).toEqual([]);
    expect(selectIndicators(busy, none, cfg, { ...ok, eligible: false, liveCarts: true })).toEqual([]);
  });
  it("respects per-indicator flags and never uses urgency wording", () => {
    const out = selectIndicators({ views_24h: 7, active_carts: 3, active_saves: 4 }, none, cfg, { ...ok, enabled: { cart: false } });
    expect(out.map((i) => i.kind)).toEqual(["views", "saves"]);
    for (const i of out) expect(i.text).not.toMatch(/right now|hurry|only|last chance|selling fast/i);
  });
});

// ── Similarity & personalization ────────────────────────────────────────────
function r(id: string, o: Partial<Rankable> = {}): Rankable {
  return { id, category: "bangle", colors: ["green"], textures: ["Icy"], sizeMm: 54, isOval: false, price: 1000, quickShip: false, listedAt: null, ...o };
}
describe("similarity", () => {
  it("bangle size: same shape only, graded by distance", () => {
    expect(bangleSizeSimilarity({ sizeMm: 54, isOval: false }, { sizeMm: 54.4, isOval: false })).toBe(1);
    expect(bangleSizeSimilarity({ sizeMm: 54, isOval: false }, { sizeMm: 55, isOval: false })).toBe(0.8);
    expect(bangleSizeSimilarity({ sizeMm: 54, isOval: false }, { sizeMm: 54, isOval: true })).toBe(0);
    expect(bangleSizeSimilarity({ sizeMm: 54, isOval: false }, { sizeMm: null, isOval: false })).toBe(0);
    expect(bangleSizeSimilarity({ sizeMm: 54, isOval: false }, { sizeMm: 58, isOval: false })).toBe(0);
  });
  it("price similarity is symmetric, log-scaled, neutral when unknown", () => {
    expect(priceSimilarity(1000, 1000)).toBe(1);
    expect(priceSimilarity(1000, 3000)).toBeCloseTo(0);
    expect(priceSimilarity(500, 1000)).toBeCloseTo(priceSimilarity(1000, 500));
    expect(priceSimilarity(null, 1000)).toBe(0.3);
  });
  it("ranks the same-size, same-category piece first and excludes the anchor", () => {
    const anchor = r("a");
    const ranked = rankSimilar(anchor, [r("a"), r("far", { sizeMm: 60 }), r("near", { sizeMm: 54.2 }), r("pendant", { category: "pendant", sizeMm: null })], 3);
    expect(ranked.map((x) => x.id)).toEqual(["near", "far", "pendant"]);
    expect(similarityScore(anchor, r("near", { sizeMm: 54.2 }))).toBeGreaterThan(similarityScore(anchor, r("x", { sizeMm: 54.2, isOval: true })));
  });
  it("declared range honours ±0.5 mm and declared shapes", () => {
    expect(inDeclaredBangleRange(r("x", { sizeMm: 55.5 }), [54, 55], null)).toBe(true);
    expect(inDeclaredBangleRange(r("x", { sizeMm: 55.6 }), [54, 55], null)).toBe(false);
    expect(inDeclaredBangleRange(r("x", { isOval: true }), [54, 55], ["round"])).toBe(false);
    expect(inDeclaredBangleRange(r("x", { category: "ring" }), [54, 55], null)).toBe(false);
    expect(isSimilarBangleSize(r("a"), r("b", { sizeMm: 55 }))).toBe(true);
    expect(isSimilarBangleSize(r("a"), r("b", { sizeMm: 55.2 }))).toBe(false);
  });
});

describe("personalScore", () => {
  const declared: DeclaredSignals = { categories: ["bangle"], colors: ["lavender"], textures: ["Icy"], bangleRange: [54, 55], bangleShapes: null, budgetMin: 500, budgetMax: 1500, readyToShip: false };
  const noObs = { saved: [], recent: [] };
  it("gives truthful reasons only for genuine matches", () => {
    const match = personalScore(r("m", { colors: ["lavender"] }), declared, noObs);
    expect(match.reasons).toEqual(expect.arrayContaining(["In a category you love", "Available in your preferred size", "Matches your preferred colors", "Matches your preferred texture", "Within your preferred budget"]));
    const miss = personalScore(r("x", { category: "pendant", colors: ["white"], textures: ["Bean"], sizeMm: null, price: 9000 }), declared, noObs);
    expect(miss.reasons).toEqual([]);
  });
  it("a bangle that won't fit scores below one that does", () => {
    expect(personalScore(r("fits"), declared, noObs).score).toBeGreaterThan(personalScore(r("big", { sizeMm: 60 }), declared, noObs).score);
  });
  it("hidden price never claims a budget match", () => {
    expect(personalScore(r("h", { price: null }), declared, noObs).reasons).not.toContain("Within your preferred budget");
  });
  it("'no preference' and empty signals do not personalise", () => {
    const empty: DeclaredSignals = { categories: [], colors: null, textures: [], bangleRange: null, bangleShapes: null, budgetMin: null, budgetMax: null, readyToShip: false };
    expect(hasPersonalSignals(empty, noObs)).toBe(false);
    expect(hasPersonalSignals(empty, { saved: [], recent: [{ category: "bangle", colors: [] }] })).toBe(false);
    expect(hasPersonalSignals(empty, { saved: [{ category: "bangle", colors: [], textures: [] }], recent: [] })).toBe(true);
  });
});

// ── Engagement config & events ──────────────────────────────────────────────
describe("engagementConfig", () => {
  const prev = process.env.ENGAGEMENT_CONFIG;
  beforeEach(() => { delete process.env.ENGAGEMENT_CONFIG; });
  afterEach(() => { if (prev === undefined) delete process.env.ENGAGEMENT_CONFIG; else process.env.ENGAGEMENT_CONFIG = prev; });
  it("defaults match the documented thresholds", () => {
    const c = engagementConfig();
    expect(c).toEqual({ ...ENGAGEMENT_DEFAULTS });
    expect([c.cart_min_display, c.views_min_generic_display, c.views_min_count_display, c.saves_min_display, c.max_indicators]).toEqual([2, 3, 5, 3, 2]);
  });
  it("overrides are clamped so social proof can't be set to show single shoppers", () => {
    process.env.ENGAGEMENT_CONFIG = JSON.stringify({ views_min_generic_display: 0, saves_min_display: 1, max_indicators: 9, unknown_key: 5, cart_min_display: -3 });
    const c = engagementConfig();
    expect(c.views_min_generic_display).toBe(2);
    expect(c.saves_min_display).toBe(2);
    expect(c.max_indicators).toBe(3);
    expect(c.cart_min_display).toBe(ENGAGEMENT_DEFAULTS.cart_min_display);
    expect("unknown_key" in c).toBe(false);
  });
  it("invalid JSON falls back to defaults", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.ENGAGEMENT_CONFIG = "{nope";
    expect(engagementConfig()).toEqual({ ...ENGAGEMENT_DEFAULTS });
    spy.mockRestore();
  });
  it("aggregation config passes only numeric scoring keys", () => {
    const a = aggregationConfig();
    expect(Object.values(a).every((v) => typeof v === "number")).toBe(true);
    expect(a).not.toHaveProperty("max_indicators");
  });
});

describe("Phase 2 engagement events", () => {
  it("accepts save and recommendation events, rejects unknown sections", () => {
    const out = validateClientEvents([
      { type: "save_add", product_id: A },
      { type: "cart_clear" },
      { type: "recommendation_click", product_id: A, metadata: { section: "similar" } },
      { type: "recommendation_view", product_id: A, metadata: { section: "made_up" } },
    ]);
    expect(out.map((e) => e.eventType)).toContain("save_add");
    expect(out.map((e) => e.eventType)).toContain("cart_clear");
    const click = out.find((e) => e.eventType === "recommendation_click");
    expect(click?.metadata).toEqual({ section: "similar" });
    const view = out.find((e) => e.eventType === "recommendation_view");
    expect(view?.metadata?.section).toBeUndefined();
  });
  it("recommendation dedup is per section", () => {
    const [a] = validateClientEvents([{ type: "recommendation_view", product_id: A, metadata: { section: "similar" } }]);
    const [b] = validateClientEvents([{ type: "recommendation_view", product_id: A, metadata: { section: "trending" } }]);
    expect(dedupKey(a, "v", NOW)).not.toBe(dedupKey(b, "v", NOW));
  });
  it("shopper keys prefer the account and never mix formats", () => {
    expect(shopperKey(A, "abcdefghijklmnop")).toBe(`c:${A}`);
    expect(shopperKey(null, "abcdefghijklmnop")).toBe("v:abcdefghijklmnop");
    expect(shopperKey(null, null)).toBeNull();
  });
});
