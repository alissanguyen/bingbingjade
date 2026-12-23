/**
 * Engagement / discovery thresholds and weights — one place, documented.
 * SERVER-ONLY (reads env). Defaults are the Phase 2 spec defaults; an
 * optional ENGAGEMENT_CONFIG env var holding JSON may override individual
 * keys (unknown keys ignored, every value clamped to a sane range), e.g.
 *
 *   ENGAGEMENT_CONFIG={"cart_min_display":3,"views_min_count_display":8}
 *
 * The popularity / trending keys are passed verbatim into the SQL function
 * public.refresh_product_engagement_stats(p_config) (migration_151).
 */

export const ENGAGEMENT_DEFAULTS = {
  // Social proof (product page) -------------------------------------------
  cart_active_hours: 24,          // cart presence counts this long after the last add
  cart_min_display: 2,            // "In N other carts" needs >= N other shoppers
  views_min_generic_display: 3,   // "Recently viewed by other shoppers"
  views_min_count_display: 5,     // "N other shoppers viewed this in the past 24 hours"
  saves_min_display: 3,           // "Saved by N other shoppers"
  max_indicators: 2,
  stats_fresh_minutes: 30,        // older aggregates are never shown publicly
  refresh_interval_minutes: 10,   // lazy refresh when the last run is older

  // Popularity (rolling, decayed) ------------------------------------------
  w_view: 1,
  w_return: 2,
  w_save: 4,
  w_cart: 6,
  w_checkout: 10,
  popularity_days: 30,
  popularity_half_life_days: 14,
  popular_min_identities: 5,
  popular_min_score: 15,
  popular_min_products: 4,        // hide "Popular Pieces" + sort until this many qualify

  // Trending ----------------------------------------------------------------
  trending_days: 7,
  trending_half_life_days: 3,
  trending_smoothing: 5,
  trending_growth_cap: 3,
  trending_min_identities: 4,
  trending_min_score: 12,
  trending_max_products: 12,
  trending_min_products: 3,

  // Abuse bounds ------------------------------------------------------------
  max_products_per_identity: 400,

  // Shoppers Also Viewed ----------------------------------------------------
  affinity_max_products_per_identity: 30,
  affinity_min_coviewers: 3,
  affinity_top_per_product: 12,
  affinity_min_display: 3,

  // Recently viewed / recommendations --------------------------------------
  recent_keep: 30,
  recent_display: 12,
  recent_history_days: 30,
  section_length: 8,
} as const;

export type EngagementConfig = { -readonly [K in keyof typeof ENGAGEMENT_DEFAULTS]: number };

const BOUNDS: Partial<Record<keyof EngagementConfig, [number, number]>> = {
  cart_active_hours: [1, 72],
  cart_min_display: [1, 50],
  views_min_generic_display: [2, 100],
  views_min_count_display: [2, 500],
  saves_min_display: [2, 100],
  max_indicators: [0, 3],
  stats_fresh_minutes: [5, 240],
  refresh_interval_minutes: [2, 120],
  popularity_days: [7, 90],
  trending_days: [1, 30],
  recent_keep: [5, 100],
  recent_display: [4, 24],
  recent_history_days: [1, 90],
  section_length: [4, 16],
};

let cached: { raw: string | undefined; cfg: EngagementConfig } | null = null;

export function engagementConfig(): EngagementConfig {
  const raw = process.env.ENGAGEMENT_CONFIG;
  if (cached && cached.raw === raw) return cached.cfg;
  const cfg: EngagementConfig = { ...ENGAGEMENT_DEFAULTS };
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (!(k in cfg) || typeof v !== "number" || !Number.isFinite(v) || v < 0) continue;
        const b = BOUNDS[k as keyof EngagementConfig] ?? [0, 100_000];
        (cfg as Record<string, number>)[k] = Math.min(Math.max(v, b[0]), b[1]);
      }
    } catch {
      console.error("[engagement] ENGAGEMENT_CONFIG is not valid JSON — using defaults");
    }
  }
  cached = { raw, cfg };
  return cfg;
}

/** The subset handed to refresh_product_engagement_stats(p_config). */
export function aggregationConfig(cfg = engagementConfig()): Record<string, number> {
  const keys = [
    "w_view", "w_return", "w_save", "w_cart", "w_checkout",
    "popularity_days", "popularity_half_life_days", "popular_min_identities", "popular_min_score",
    "trending_days", "trending_half_life_days", "trending_smoothing", "trending_growth_cap",
    "trending_min_identities", "trending_min_score", "trending_max_products",
    "cart_active_hours", "max_products_per_identity",
    "affinity_max_products_per_identity", "affinity_min_coviewers", "affinity_top_per_product",
  ] as const;
  return Object.fromEntries(keys.map((k) => [k, cfg[k]]));
}
