/**
 * Product-page social proof — the pure decision (browser-safe, unit-tested).
 *
 * Inputs are aggregate counts (product_engagement_stats) plus whether the
 * CURRENT shopper is themselves part of each count. Output is at most
 * `max_indicators` display-ready messages; any count below its threshold,
 * stale data, or an ineligible product produces nothing. Raw counts below a
 * threshold never leave the server.
 */

export type IndicatorKind = "cart" | "views" | "saves";
export type Indicator = { kind: IndicatorKind; text: string };

export type ProofStats = {
  views_24h: number;
  active_carts: number;
  active_saves: number;
};

export type SelfMembership = { inCart: boolean; viewed: boolean; saved: boolean };

export type ProofConfig = {
  cart_min_display: number;
  views_min_generic_display: number;
  views_min_count_display: number;
  saves_min_display: number;
  max_indicators: number;
};

export function selectIndicators(
  stats: ProofStats | null,
  self: SelfMembership,
  cfg: ProofConfig,
  opts: {
    /** The aggregates (views, saves) are recent enough to show. */
    fresh: boolean;
    eligible: boolean;
    enabled: Partial<Record<IndicatorKind, boolean>>;
    /** active_carts was counted live at request time (not from the aggregate). */
    liveCarts?: boolean;
  },
): Indicator[] {
  if (!stats || !opts.eligible) return [];
  if (!opts.fresh && !opts.liveCarts) return [];
  const out: Indicator[] = [];
  const others = (n: number, mine: boolean) => Math.max(0, n - (mine ? 1 : 0));

  // Priority 1 — genuine active cart interest (never implies a reservation).
  const carts = others(stats.active_carts, self.inCart);
  if (opts.enabled.cart !== false && (opts.liveCarts || opts.fresh) && carts >= cfg.cart_min_display) {
    out.push({ kind: "cart", text: carts === 1 ? "In 1 other shopper’s cart" : `In ${carts} other shoppers’ carts` });
  }
  // Priority 2 — distinct other viewers in the past 24 hours (not "right now").
  // Views and saves come from the aggregate: never shown when it is stale.
  const views = others(stats.views_24h, self.viewed);
  if (opts.enabled.views !== false && opts.fresh) {
    if (views >= cfg.views_min_count_display) out.push({ kind: "views", text: `${views} other shoppers viewed this in the past 24 hours` });
    else if (views >= cfg.views_min_generic_display) out.push({ kind: "views", text: "Recently viewed by other shoppers" });
  }
  // Priority 3 — distinct signed-in customers who currently have it saved.
  const saves = others(stats.active_saves, self.saved);
  if (opts.enabled.saves !== false && opts.fresh && saves >= cfg.saves_min_display) {
    out.push({ kind: "saves", text: `Saved by ${saves} other shoppers` });
  }
  return out.slice(0, Math.max(0, cfg.max_indicators));
}
