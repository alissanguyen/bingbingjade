/** Listing Health: shared types and labels (safe for client components). */

export const LIFECYCLE_ACTIONS = ["confirm", "delist", "relist", "snooze", "exempt", "unexempt", "refresh", "snooze_refresh", "mark_sold"] as const;
export type LifecycleAction = (typeof LIFECYCLE_ACTIONS)[number];

export const DELIST_REASONS = {
  unconfirmed: "Availability can't be confirmed",
  supplier_sold: "Supplier sold it elsewhere",
  supplier_unavailable: "Supplier no longer offers it",
  admin_choice: "Don't want it listed",
  other: "Other",
} as const;
export type DelistReason = keyof typeof DELIST_REASONS;

export const VIEWS = {
  due: "Needs review",
  overdue: "30+ days past due",
  d60: "60–89 days",
  d90: "90–119 days",
  d120: "120–179 days",
  d180: "180+ days",
  over30: "30+ days unconfirmed",
  over90: "90+ days unconfirmed",
  over120: "120+ days unconfirmed",
  snoozed: "Snoozed",
  exempt: "Exempt",
  protected: "Protected",
  delisted: "Delisted",
  delisted_month: "Delisted this month",
  confirmed_month: "Confirmed this month",
  listed: "All public listings",
  available: "Available",
  sourced: "Sourced For You",
  ship_now: "Ship Now",
  conflict: "Check fulfillment type",
  refresh: "Ready to refresh",
  refresh_snoozed: "Refresh snoozed",
} as const;
export type HealthView = keyof typeof VIEWS;

export const SORTS = {
  most_overdue: "Most overdue",
  oldest_confirmation: "Oldest confirmation",
  oldest_listing: "Oldest listing",
  newest: "Newest listing",
  price_desc: "Highest price",
  price_asc: "Lowest price",
  refresh_overdue: "Longest since refresh",
  recently_delisted: "Recently delisted",
} as const;
export type HealthSort = keyof typeof SORTS;

/** Why a product is protected, or why an action skipped it. */
export const REASON_LABEL: Record<string, string> = {
  reserved: "Reserved for a customer",
  deposit_held: "A reservation deposit is held",
  livestream_claim: "Claimed in a livestream",
  in_checkout: "In a customer's checkout right now",
  payment_authorized: "A payment is authorized on it",
  active_order: "On an order still being fulfilled",
  sold: "Already sold",
  archived: "Archived",
  draft: "Draft, not listed",
  already_delisted: "Already delisted",
  not_delisted: "Not delisted",
  needs_confirmation: "Availability must be confirmed first",
  ship_now: "Ship Now pieces don't need availability review",
  sourced: "Only Ship Now pieces can be refreshed",
  unavailable: "Not currently available",
  recently_refreshed: "Refreshed in the last 24 hours",
  not_exempt: "Not exempt",
  already_exempt: "Already exempt",
  not_found: "Product no longer exists",
  owned_stock: "In your own inventory. Record the sale as an order so its cost and revenue match",
  unknown_action: "Run supabase/migration_144.sql to turn this on",
};
export const reasonLabel = (code: string) => REASON_LABEL[code] ?? code;

/**
 * Ship Now lives in products.quick_ship. inventory_type is an older copy of
 * the same fact, so whoever writes one writes both and they can't disagree.
 */
export const fulfillmentColumns = (shipNow: boolean) => ({
  quick_ship: shipNow, inventory_type: shipNow ? "available_now" : "sourced_for_you",
});

export interface HealthFilter {
  view: HealthView;
  category?: string;
  vendor_id?: string;
  min_price?: number;
  max_price?: number;
  on_sale?: boolean;
  premium?: boolean;
  q?: string;
}

export interface HealthRow {
  id: string; public_id: string; slug: string; sku: string | null; name: string; category: string; image: string | null;
  status: string; is_published: boolean; lifecycle: "listed" | "delisted" | "draft" | "archived" | "sold";
  fulfillment: "ship_now" | "sourced"; fulfillment_conflict: boolean; quick_ship: boolean; inventory_type: string | null;
  regular_price: number | null; sale_price: number | null; on_sale: boolean;
  listed_at: string; listed_at_estimated: boolean; listing_age_days: number; published_at: string | null;
  last_availability_confirmed_at: string | null; days_since_confirmed: number; review_due_at: string; review_interval_days: number;
  review_state: "due" | "current" | "snoozed" | "exempt" | "protected" | "ship_now" | "unavailable" | "not_listed";
  review_snoozed_until: string | null; review_exempt_note: string | null; protection: string | null;
  delisted_at: string | null; delisted_reason: DelistReason | null; delisted_note: string | null;
  renewed_at: string | null; refresh_due: boolean; refresh_due_at: string; refresh_snoozed_until: string | null;
  vendor_id: string | null; vendor_name: string | null; batch_id: string | null; batch_name: string | null; held_since: string | null;
}

export interface HealthMetrics {
  total_products: number; listed: number; available: number; sourced: number; ship_now: number;
  due: number; overdue: number; due_premium: number; due_60_89: number; due_90_119: number; due_120_179: number; due_180_plus: number;
  over_30?: number; over_90: number; over_120: number; reviewable: number; snoozed: number; exempt: number; protected: number;
  delisted: number; sold: number; draft: number; archived: number; refresh_due: number;
  confirmed_month: number; delisted_month: number; fulfillment_conflict: number;
  due_pct: number; due_by_category: Record<string, number>;
}

export interface PriceTier { min_usd: number; days: number }
export interface ReviewSettings {
  default_interval_days: number; price_tiers_enabled: boolean; price_tiers: PriceTier[];
  refresh_interval_days: number; premium_min_usd: number;
}

export type Selection = { mode: "ids"; ids: string[] } | { mode: "filter"; filter: HealthFilter };
export interface ActionParams { until?: string; note?: string; reason?: DelistReason; confirmed_available?: boolean }
export interface ActionPreview { selected: number; eligible: number; blocked: Record<string, number> }
export interface ActionResult {
  done: number; alreadyDone: number;
  skipped: { reason: string; count: number }[];
  failed: { id: string; reason: string }[];
}
