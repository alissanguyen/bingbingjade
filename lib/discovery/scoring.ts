/**
 * Recommendation scoring — pure, explainable, unit-tested. No ML, no AI.
 *
 * Every signal is an actual catalog attribute (products.category, size_mm,
 * is_oval, tier, color, effective public price) or an actual customer signal
 * (declared preferences, Saved Pieces, permitted recent views). A reason is
 * only attached when the matching data really matched.
 */
import { textureRank } from "@/lib/catalog/taxonomy";

export type Rankable = {
  id: string;
  category: string;
  colors: string[];
  textures: string[];
  sizeMm: number | null;
  isOval: boolean;
  /** Effective public price; null when hidden ("inquire"). */
  price: number | null;
  quickShip: boolean;
  listedAt: string | null;
  popularity?: number;
};

/** Final weights (documented in docs/customer-platform-architecture.md §P2). */
export const SIMILARITY_WEIGHTS = {
  bangle: { category: 0.3, size: 0.25, price: 0.2, texture: 0.15, color: 0.1 },
  bracelet: { category: 0.3, size: 0.2, price: 0.25, texture: 0.15, color: 0.1 },
  default: { category: 0.35, size: 0, price: 0.3, texture: 0.2, color: 0.15 },
} as const;

function weightsFor(category: string) {
  if (category === "bangle") return SIMILARITY_WEIGHTS.bangle;
  if (category === "bracelet") return SIMILARITY_WEIGHTS.bracelet;
  return SIMILARITY_WEIGHTS.default;
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  const inter = b.filter((x) => sa.has(x)).length;
  return inter / new Set([...a, ...b]).size;
}

/**
 * Bangle inner-diameter compatibility. Round and oval bangles are measured
 * differently, so a shape mismatch is never treated as a substitute; a
 * missing measurement makes no claim (0).
 */
export function bangleSizeSimilarity(a: Pick<Rankable, "sizeMm" | "isOval">, b: Pick<Rankable, "sizeMm" | "isOval">): number {
  if (a.sizeMm == null || b.sizeMm == null) return 0;
  if (a.isOval !== b.isOval) return 0;
  const d = Math.abs(a.sizeMm - b.sizeMm);
  if (d <= 0.5) return 1;
  if (d <= 1) return 0.8;
  if (d <= 2) return 0.5;
  if (d <= 3) return 0.2;
  return 0;
}

/** Bracelet bead diameter similarity (relative). */
export function beadSizeSimilarity(a: number | null, b: number | null): number {
  if (a == null || b == null || a <= 0 || b <= 0) return 0;
  const rel = Math.abs(a - b) / Math.max(a, b);
  if (rel <= 0.1) return 1;
  if (rel <= 0.2) return 0.5;
  return 0;
}

/** 1 at equal price, 0 at ≥ 3× apart (log scale). Unknown price → neutral 0.3. */
export function priceSimilarity(a: number | null, b: number | null): number {
  if (a == null || b == null || a <= 0 || b <= 0) return 0.3;
  return Math.max(0, 1 - Math.abs(Math.log(a / b)) / Math.log(3));
}

/** Same tier → 1; neighbouring on the coarse→fine scale → partial credit. */
export function textureSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let best = 0;
  for (const x of a) for (const y of b) {
    const rx = textureRank(x), ry = textureRank(y);
    if (rx < 0 || ry < 0) continue;
    const d = Math.abs(rx - ry);
    best = Math.max(best, d === 0 ? 1 : d === 1 ? 0.6 : d === 2 ? 0.3 : 0);
  }
  return best;
}

export function similarityScore(anchor: Rankable, c: Rankable): number {
  const w = weightsFor(anchor.category);
  const category = anchor.category === c.category ? 1 : 0;
  let size = 0;
  if (anchor.category === "bangle" && c.category === "bangle") size = bangleSizeSimilarity(anchor, c);
  else if (anchor.category === "bracelet" && c.category === "bracelet") size = beadSizeSimilarity(anchor.sizeMm, c.sizeMm);
  return (
    w.category * category +
    w.size * size +
    w.price * priceSimilarity(anchor.price, c.price) +
    w.texture * textureSimilarity(anchor.textures, c.textures) +
    w.color * jaccard(anchor.colors, c.colors)
  );
}

/** Rank candidates against an anchor; excludes the anchor and any id in `exclude`. */
export function rankSimilar(anchor: Rankable, candidates: Rankable[], limit: number, exclude: Set<string> = new Set()): Rankable[] {
  return candidates
    .filter((c) => c.id !== anchor.id && !exclude.has(c.id))
    .map((c) => ({ c, s: similarityScore(anchor, c) + freshnessNudge(c) }))
    .sort((x, y) => y.s - x.s || x.c.id.localeCompare(y.c.id))
    .slice(0, limit)
    .map((x) => x.c);
}

function freshnessNudge(c: Rankable): number {
  if (!c.listedAt) return 0;
  const days = (Date.now() - Date.parse(c.listedAt)) / 86_400_000;
  return days >= 0 && days < 30 ? 0.01 * (1 - days / 30) : 0;
}

// ── Size matching ───────────────────────────────────────────────────────────

/** In the customer's DECLARED range (±0.5 mm tolerance), honouring declared shapes. */
export function inDeclaredBangleRange(c: Pick<Rankable, "category" | "sizeMm" | "isOval">, range: [number, number], shapes: string[] | null): boolean {
  if (c.category !== "bangle" || c.sizeMm == null) return false;
  if (shapes && shapes.length > 0 && !shapes.includes(c.isOval ? "oval" : "round")) return false;
  return c.sizeMm >= range[0] - 0.5 && c.sizeMm <= range[1] + 0.5;
}

/** Contextual "similar size" to the bangle being viewed: same shape, within 1 mm. */
export function isSimilarBangleSize(anchor: Pick<Rankable, "category" | "sizeMm" | "isOval">, c: Pick<Rankable, "category" | "sizeMm" | "isOval">): boolean {
  if (anchor.category !== "bangle" || c.category !== "bangle") return false;
  if (anchor.sizeMm == null || c.sizeMm == null || anchor.isOval !== c.isOval) return false;
  return Math.abs(anchor.sizeMm - c.sizeMm) <= 1;
}

// ── Personalised ranking ────────────────────────────────────────────────────

export type DeclaredSignals = {
  categories: string[] | null;
  colors: string[] | null;
  textures: string[] | null;
  bangleRange: [number, number] | null;
  bangleShapes: string[] | null;
  budgetMin: number | null;
  budgetMax: number | null;
  readyToShip: boolean;
};

export type ObservedSignals = {
  /** Attributes of pieces the customer saved (always permitted — explicit action). */
  saved: Pick<Rankable, "category" | "colors" | "textures">[];
  /** Attributes of recently viewed pieces — only when behavioural use is permitted. */
  recent: Pick<Rankable, "category" | "colors">[];
};

export type PersonalReason =
  | "Available in your preferred size"
  | "Matches your preferred colors"
  | "Matches your preferred texture"
  | "Within your preferred budget"
  | "Similar to pieces you’ve saved"
  | "Inspired by your recent browsing"
  | "In a category you love";

export function personalScore(c: Rankable, d: DeclaredSignals, o: ObservedSignals): { score: number; reasons: PersonalReason[] } {
  let score = 0;
  const reasons: PersonalReason[] = [];
  if (d.categories && d.categories.length > 0 && d.categories.includes(c.category)) {
    score += 3;
    reasons.push("In a category you love");
  }
  if (d.bangleRange && inDeclaredBangleRange(c, d.bangleRange, d.bangleShapes)) {
    score += 3;
    reasons.push("Available in your preferred size");
  } else if (d.bangleRange && c.category === "bangle") {
    score -= 2; // a bangle that won't fit is a poor suggestion
  }
  if (d.colors && d.colors.length > 0 && c.colors.some((x) => d.colors!.includes(x))) {
    score += 2;
    reasons.push("Matches your preferred colors");
  }
  if (d.textures && d.textures.length > 0 && c.textures.some((x) => d.textures!.includes(x))) {
    score += 1.5;
    reasons.push("Matches your preferred texture");
  }
  if ((d.budgetMin != null || d.budgetMax != null) && c.price != null) {
    const okLo = d.budgetMin == null || c.price >= d.budgetMin;
    const okHi = d.budgetMax == null || c.price <= d.budgetMax;
    if (okLo && okHi) {
      score += 1.5;
      reasons.push("Within your preferred budget");
    }
  }
  if (d.readyToShip && c.quickShip) score += 0.5;

  const savedMatch = o.saved.some((s) => s.category === c.category && (jaccard(s.colors, c.colors) >= 0.5 || textureSimilarity(s.textures, c.textures) >= 0.6));
  if (savedMatch) {
    score += 2;
    reasons.push("Similar to pieces you’ve saved");
  }
  const recentMatch = o.recent.filter((r) => r.category === c.category && r.colors.some((x) => c.colors.includes(x))).length;
  if (recentMatch >= 2) {
    score += 1;
    reasons.push("Inspired by your recent browsing");
  }
  score += Math.min(1, (c.popularity ?? 0) / 50);
  score += freshnessNudge(c) * 20;
  return { score, reasons };
}

export function hasPersonalSignals(d: DeclaredSignals, o: ObservedSignals): boolean {
  return !!(
    (d.categories && d.categories.length) || (d.colors && d.colors.length) || (d.textures && d.textures.length) ||
    d.bangleRange || d.budgetMin != null || d.budgetMax != null || o.saved.length > 0 || o.recent.length >= 2
  );
}
