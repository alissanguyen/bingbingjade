/**
 * Declared jade preferences — validation + model. Pure, browser-safe.
 *
 * Array semantics (mirrors migration_151 customer_jade_preferences):
 *   null  = not provided       []  = explicitly "no preference"
 *   [...] = selected values, always from the catalog taxonomy
 *
 * Declared preferences are written ONLY by the customer (or an admin). Nothing
 * observed from browsing, saving or buying ever overwrites them — observed
 * interests are derived separately at read time (lib/discovery).
 */
import { CATALOG_CATEGORIES, CATALOG_COLORS, CATALOG_TEXTURES } from "@/lib/catalog/taxonomy";

export const BUDGET_PRESETS = [
  { value: "under_150", label: "Under $150", min: 0, max: 150 },
  { value: "150_500", label: "$150–$500", min: 150, max: 500 },
  { value: "500_1500", label: "$500–$1,500", min: 500, max: 1500 },
  { value: "1500_3000", label: "$1,500–$3,000", min: 1500, max: 3000 },
  { value: "3000_5000", label: "$3,000–$5,000", min: 3000, max: 5000 },
  { value: "5000_10000", label: "$5,000–$10,000", min: 5000, max: 10000 },
  { value: "10000_plus", label: "$10,000+", min: 10000, max: null },
  { value: "flexible", label: "Flexible for the right piece", min: null, max: null },
  { value: "no_preference", label: "No budget preference", min: null, max: null },
] as const;
export type BudgetPreset = (typeof BUDGET_PRESETS)[number]["value"] | "custom";

export const FULFILLMENT_OPTIONS = [
  { value: "ready_to_ship", label: "Ready to Ship" },
  { value: "sourced_for_you", label: "Sourced For You" },
  { value: "both", label: "Both" },
  { value: "no_preference", label: "No preference" },
] as const;

export const WEAR_STYLE_OPTIONS = [
  { value: "everyday", label: "Everyday wear" },
  { value: "collecting", label: "Collecting" },
  { value: "both", label: "A bit of both" },
] as const;

export const BANGLE_SIZE_LIMITS = { min: 40, max: 80 };
export const BEAD_SIZE_LIMITS = { min: 2, max: 40 };
export const WRIST_LIMITS_CM = { min: 10, max: 30 };
export const DREAM_PIECE_MAX = 500;

export type JadePreferences = {
  categories: string[] | null;
  colors: string[] | null;
  textures: string[] | null;
  bangle_size_status: "known" | "unsure" | "no_preference" | null;
  bangle_size_min_mm: number | null;
  bangle_size_max_mm: number | null;
  bangle_shapes: string[] | null;
  wrist_circumference_cm: number | null;
  bead_size_min_mm: number | null;
  bead_size_max_mm: number | null;
  budget_preset: BudgetPreset | null;
  budget_min_usd: number | null;
  budget_max_usd: number | null;
  fulfillment: "ready_to_ship" | "sourced_for_you" | "both" | "no_preference" | null;
  wear_style: "everyday" | "collecting" | "both" | null;
  dream_piece: string | null;
};

export const EMPTY_PREFERENCES: JadePreferences = {
  categories: null, colors: null, textures: null,
  bangle_size_status: null, bangle_size_min_mm: null, bangle_size_max_mm: null, bangle_shapes: null,
  wrist_circumference_cm: null, bead_size_min_mm: null, bead_size_max_mm: null,
  budget_preset: null, budget_min_usd: null, budget_max_usd: null,
  fulfillment: null, wear_style: null, dream_piece: null,
};

type Result = { ok: true; value: JadePreferences } | { ok: false; error: string };

function parseList(raw: unknown, allowed: readonly string[], label: string): { ok: true; v: string[] | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, v: null };
  if (!Array.isArray(raw)) return { ok: false, error: `Please choose valid ${label}.` };
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !allowed.includes(item)) return { ok: false, error: `Please choose valid ${label}.` };
    if (!out.includes(item)) out.push(item);
  }
  return { ok: true, v: out };
}

function parseNum(raw: unknown, lo: number, hi: number, label: string, decimals = 1): { ok: true; v: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, v: null };
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n) || n < lo || n > hi) return { ok: false, error: `${label} must be between ${lo} and ${hi}.` };
  const f = 10 ** decimals;
  return { ok: true, v: Math.round(n * f) / f };
}

function parseEnum<T extends string>(raw: unknown, allowed: readonly T[], label: string): { ok: true; v: T | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, v: null };
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) return { ok: false, error: `Please choose a valid ${label}.` };
  return { ok: true, v: raw as T };
}

/** Strip control characters and collapse whitespace; the UI renders it as text. */
export function cleanFreeText(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  return t.slice(0, max);
}

/** Validate a full preferences document (the UI always sends the whole form). */
export function parsePreferencesInput(body: unknown): Result {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Invalid request." };
  const b = body as Record<string, unknown>;

  const categories = parseList(b.categories, CATALOG_CATEGORIES, "categories");
  if (!categories.ok) return categories;
  const colors = parseList(b.colors, CATALOG_COLORS, "colors");
  if (!colors.ok) return colors;
  const textures = parseList(b.textures, CATALOG_TEXTURES, "textures");
  if (!textures.ok) return textures;
  const shapes = parseList(b.bangle_shapes, ["round", "oval"], "bangle shapes");
  if (!shapes.ok) return shapes;

  const sizeStatus = parseEnum(b.bangle_size_status, ["known", "unsure", "no_preference"] as const, "bangle size option");
  if (!sizeStatus.ok) return sizeStatus;
  let sMin = parseNum(b.bangle_size_min_mm, BANGLE_SIZE_LIMITS.min, BANGLE_SIZE_LIMITS.max, "Bangle size");
  if (!sMin.ok) return sMin;
  let sMax = parseNum(b.bangle_size_max_mm, BANGLE_SIZE_LIMITS.min, BANGLE_SIZE_LIMITS.max, "Bangle size");
  if (!sMax.ok) return sMax;
  const bangleStatus = sizeStatus.v;
  if (bangleStatus === "known") {
    if (sMin.v == null && sMax.v == null) return { ok: false, error: "Enter your bangle size, or choose “I'm not sure”." };
    // A single size is stored as min = max.
    if (sMin.v == null) sMin = { ok: true, v: sMax.v };
    if (sMax.v == null) sMax = { ok: true, v: sMin.v };
    if (sMin.v! > sMax.v!) return { ok: false, error: "The smallest bangle size must not be larger than the largest." };
  } else {
    // Sizes only mean something when the customer says they know them.
    sMin = { ok: true, v: null };
    sMax = { ok: true, v: null };
  }

  const wrist = parseNum(b.wrist_circumference_cm, WRIST_LIMITS_CM.min, WRIST_LIMITS_CM.max, "Wrist circumference");
  if (!wrist.ok) return wrist;
  const bMin = parseNum(b.bead_size_min_mm, BEAD_SIZE_LIMITS.min, BEAD_SIZE_LIMITS.max, "Bead size");
  if (!bMin.ok) return bMin;
  const bMax = parseNum(b.bead_size_max_mm, BEAD_SIZE_LIMITS.min, BEAD_SIZE_LIMITS.max, "Bead size");
  if (!bMax.ok) return bMax;
  if (bMin.v != null && bMax.v != null && bMin.v > bMax.v) return { ok: false, error: "The smallest bead size must not be larger than the largest." };

  const presetValues = [...BUDGET_PRESETS.map((p) => p.value), "custom"] as const;
  const preset = parseEnum(b.budget_preset, presetValues as unknown as readonly BudgetPreset[], "budget");
  if (!preset.ok) return preset;
  let budgetMin: number | null = null;
  let budgetMax: number | null = null;
  if (preset.v === "custom") {
    const lo = parseNum(b.budget_min_usd, 0, 10_000_000, "Budget", 2);
    if (!lo.ok) return lo;
    const hi = parseNum(b.budget_max_usd, 0, 10_000_000, "Budget", 2);
    if (!hi.ok) return hi;
    if (lo.v == null && hi.v == null) return { ok: false, error: "Enter a minimum or maximum budget." };
    if (lo.v != null && hi.v != null && lo.v > hi.v) return { ok: false, error: "The minimum budget must not be larger than the maximum." };
    budgetMin = lo.v;
    budgetMax = hi.v;
  } else if (preset.v) {
    const p = BUDGET_PRESETS.find((x) => x.value === preset.v)!;
    budgetMin = p.min;
    budgetMax = p.max;
  }

  const fulfillment = parseEnum(b.fulfillment, ["ready_to_ship", "sourced_for_you", "both", "no_preference"] as const, "fulfillment option");
  if (!fulfillment.ok) return fulfillment;
  const wear = parseEnum(b.wear_style, ["everyday", "collecting", "both"] as const, "style");
  if (!wear.ok) return wear;
  if (typeof b.dream_piece === "string" && b.dream_piece.length > DREAM_PIECE_MAX * 2) return { ok: false, error: `Please keep your dream piece under ${DREAM_PIECE_MAX} characters.` };

  return {
    ok: true,
    value: {
      categories: categories.v,
      colors: colors.v,
      textures: textures.v,
      bangle_size_status: bangleStatus,
      bangle_size_min_mm: sMin.v,
      bangle_size_max_mm: sMax.v,
      bangle_shapes: shapes.v,
      wrist_circumference_cm: wrist.v,
      bead_size_min_mm: bMin.v,
      bead_size_max_mm: bMax.v,
      budget_preset: preset.v,
      budget_min_usd: budgetMin,
      budget_max_usd: budgetMax,
      fulfillment: fulfillment.v,
      wear_style: wear.v,
      dream_piece: cleanFreeText(b.dream_piece, DREAM_PIECE_MAX),
    },
  };
}

/** How many of the main sections have an answer (incl. "no preference"). */
export function preferenceCompletion(p: JadePreferences | null): { answered: number; total: number } {
  const total = 6;
  if (!p) return { answered: 0, total };
  const answered = [
    p.categories !== null,
    p.colors !== null,
    p.textures !== null,
    p.bangle_size_status !== null,
    p.budget_preset !== null,
    p.fulfillment !== null,
  ].filter(Boolean).length;
  return { answered, total };
}

/** Declared size range as a usable [min,max] (null unless the customer knows it). */
export function declaredBangleRange(p: JadePreferences | null): [number, number] | null {
  if (!p || p.bangle_size_status !== "known" || p.bangle_size_min_mm == null || p.bangle_size_max_mm == null) return null;
  return [Number(p.bangle_size_min_mm), Number(p.bangle_size_max_mm)];
}

export function rowToPreferences(row: Record<string, unknown> | null): JadePreferences | null {
  if (!row) return null;
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    categories: (row.categories as string[] | null) ?? null,
    colors: (row.colors as string[] | null) ?? null,
    textures: (row.textures as string[] | null) ?? null,
    bangle_size_status: (row.bangle_size_status as JadePreferences["bangle_size_status"]) ?? null,
    bangle_size_min_mm: n(row.bangle_size_min_mm),
    bangle_size_max_mm: n(row.bangle_size_max_mm),
    bangle_shapes: (row.bangle_shapes as string[] | null) ?? null,
    wrist_circumference_cm: n(row.wrist_circumference_cm),
    bead_size_min_mm: n(row.bead_size_min_mm),
    bead_size_max_mm: n(row.bead_size_max_mm),
    budget_preset: (row.budget_preset as BudgetPreset | null) ?? null,
    budget_min_usd: n(row.budget_min_usd),
    budget_max_usd: n(row.budget_max_usd),
    fulfillment: (row.fulfillment as JadePreferences["fulfillment"]) ?? null,
    wear_style: (row.wear_style as JadePreferences["wear_style"]) ?? null,
    dream_piece: (row.dream_piece as string | null) ?? null,
  };
}

export const PREFERENCE_COLUMNS =
  "categories, colors, textures, bangle_size_status, bangle_size_min_mm, bangle_size_max_mm, bangle_shapes, wrist_circumference_cm, bead_size_min_mm, bead_size_max_mm, budget_preset, budget_min_usd, budget_max_usd, fulfillment, wear_style, dream_piece, created_at, updated_at";
