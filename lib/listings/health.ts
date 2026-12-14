/**
 * Listing Health — server access. Eligibility, protections and every write
 * live in migration_142's SQL functions, so the queue, "select all matching",
 * previews and actions share one definition. This file validates input,
 * batches, and clears caches. Admin-only callers.
 */
import { supabaseAdmin } from "@/lib/supabase-admin";
import { revalidateStorefront } from "./visibility";
import {
  DELIST_REASONS, LIFECYCLE_ACTIONS, SORTS, VIEWS,
  type ActionParams, type ActionPreview, type ActionResult, type HealthFilter, type HealthMetrics, type HealthRow,
  type HealthSort, type HealthView, type LifecycleAction, type PriceTier, type ReviewSettings, type Selection,
} from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PAGE_SIZE = 50;
const BATCH = 200;
const MAX_SELECTION = 5000;

export class NotInstalledError extends Error {
  constructor() { super("Run supabase/migration_142.sql to turn on Listing Health."); }
}
export class BadRequestError extends Error {}

async function rpc<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await supabaseAdmin.rpc(fn, args);
  if (error) {
    if (error.code === "PGRST202" || error.code === "42883" || error.code === "42P01") throw new NotInstalledError();
    throw new Error(`${fn}: ${error.message}`);
  }
  return data as T;
}

// ── Input ────────────────────────────────────────────────────────────────

const num = (v: unknown) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) || Number(v) < 0 ? undefined : Number(v));

/** Anything → a filter the database function accepts. Unknown values are dropped. */
export function parseFilter(raw: Record<string, unknown> | null | undefined): HealthFilter {
  const r = raw ?? {};
  const f: HealthFilter = { view: typeof r.view === "string" && Object.hasOwn(VIEWS, r.view) ? (r.view as HealthView) : "due" };
  if (typeof r.category === "string" && /^[a-z_]{1,30}$/.test(r.category)) f.category = r.category;
  if (typeof r.vendor_id === "string" && UUID.test(r.vendor_id)) f.vendor_id = r.vendor_id;
  if (num(r.min_price) !== undefined) f.min_price = num(r.min_price);
  if (num(r.max_price) !== undefined) f.max_price = num(r.max_price);
  if (r.on_sale === true || r.on_sale === "1") f.on_sale = true;
  if (r.premium === true || r.premium === "1") f.premium = true;
  if (typeof r.q === "string" && r.q.trim()) f.q = r.q.trim().slice(0, 100);
  return f;
}

export function parseSort(v: unknown, view: HealthView): HealthSort {
  if (typeof v === "string" && Object.hasOwn(SORTS, v)) return v as HealthSort;
  return view.startsWith("refresh") ? "refresh_overdue" : view.startsWith("delisted") ? "recently_delisted" : "most_overdue";
}

export function parseAction(body: Record<string, unknown>): { action: LifecycleAction; selection: Selection; params: ActionParams } {
  const action = body.action as LifecycleAction;
  if (!LIFECYCLE_ACTIONS.includes(action)) throw new BadRequestError("Unknown action.");
  const s = (body.selection ?? {}) as Record<string, unknown>;
  let selection: Selection;
  if (s.mode === "filter" && s.filter && typeof s.filter === "object") {
    const raw = s.filter as Record<string, unknown>;
    // Never let a bad view fall back to the default: that would widen the selection.
    if (typeof raw.view !== "string" || !Object.hasOwn(VIEWS, raw.view)) throw new BadRequestError("Unknown filter.");
    selection = { mode: "filter", filter: parseFilter(raw) };
  } else if (s.mode === "ids" && Array.isArray(s.ids) && s.ids.length > 0 && s.ids.length <= MAX_SELECTION && s.ids.every((x) => typeof x === "string" && UUID.test(x))) {
    selection = { mode: "ids", ids: [...new Set(s.ids as string[])] };
  } else throw new BadRequestError("Select at least one product.");

  const p = (body.params ?? {}) as Record<string, unknown>;
  const params: ActionParams = {};
  if (action === "snooze" || action === "snooze_refresh") {
    const t = typeof p.until === "string" ? Date.parse(p.until) : NaN;
    if (!Number.isFinite(t) || t <= Date.now() || t > Date.now() + 366 * 86_400_000) throw new BadRequestError("Pick a snooze date within the next year.");
    params.until = new Date(t).toISOString();
  }
  if (action === "delist") params.reason = typeof p.reason === "string" && Object.hasOwn(DELIST_REASONS, p.reason) ? (p.reason as ActionParams["reason"]) : "unconfirmed";
  if (action === "relist" && p.confirmed_available === true) params.confirmed_available = true;
  if (typeof p.note === "string" && p.note.trim()) params.note = p.note.trim().slice(0, 1000);
  return { action, selection, params };
}

export function parseSettings(b: Record<string, unknown>): ReviewSettings {
  const days = (v: unknown, label: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 730) throw new BadRequestError(`${label} must be 1–730 days.`);
    return n;
  };
  const tiers = Array.isArray(b.price_tiers) ? (b.price_tiers as Record<string, unknown>[]) : [];
  if (tiers.length < 1 || tiers.length > 10) throw new BadRequestError("Add 1–10 price tiers.");
  const price_tiers: PriceTier[] = tiers.map((t) => {
    const min = Number(t?.min_usd);
    if (!Number.isFinite(min) || min < 0) throw new BadRequestError("Tier prices must be 0 or more.");
    return { min_usd: min, days: days(t?.days, "Each tier") };
  }).sort((a, z) => a.min_usd - z.min_usd);
  if (price_tiers[0].min_usd !== 0) throw new BadRequestError("The first tier must start at $0.");
  if (new Set(price_tiers.map((t) => t.min_usd)).size !== price_tiers.length) throw new BadRequestError("Two tiers start at the same price.");
  const premium = Number(b.premium_min_usd);
  if (!Number.isFinite(premium) || premium < 0) throw new BadRequestError("Premium price must be 0 or more.");
  return {
    default_interval_days: days(b.default_interval_days, "Review interval"),
    price_tiers_enabled: b.price_tiers_enabled === true,
    price_tiers,
    refresh_interval_days: days(b.refresh_interval_days, "Refresh interval"),
    premium_min_usd: premium,
  };
}

// ── Reads ────────────────────────────────────────────────────────────────

export const loadMetrics = () => rpc<HealthMetrics>("listing_health_metrics");

export function loadPage(filter: HealthFilter, sort: HealthSort, page: number) {
  return rpc<{ total: number; rows: HealthRow[] }>("listing_health_page", {
    p_filter: filter, p_sort: sort, p_limit: PAGE_SIZE, p_offset: (Math.max(1, page) - 1) * PAGE_SIZE,
  });
}

export async function loadSettings(): Promise<ReviewSettings> {
  const { data, error } = await supabaseAdmin.from("listing_review_settings")
    .select("default_interval_days, price_tiers_enabled, price_tiers, refresh_interval_days, premium_min_usd").eq("id", true).maybeSingle();
  if (error || !data) throw new NotInstalledError();
  return { ...data, premium_min_usd: Number(data.premium_min_usd) } as ReviewSettings;
}

export async function saveSettings(s: ReviewSettings): Promise<void> {
  const { error } = await supabaseAdmin.from("listing_review_settings").update({ ...s, updated_at: new Date().toISOString() }).eq("id", true);
  if (error) throw new Error(error.message);
}

export async function loadHistory(productId: string) {
  if (!UUID.test(productId)) throw new BadRequestError("Invalid product.");
  const { data, error } = await supabaseAdmin.from("product_lifecycle_events")
    .select("id, action, previous_state, new_state, reason, note, actor, bulk_operation_id, created_at")
    .eq("product_id", productId).order("created_at", { ascending: false }).limit(50);
  if (error) throw new Error(error.message);
  return data ?? [];
}

// ── Actions ──────────────────────────────────────────────────────────────

async function resolve(action: LifecycleAction, selection: Selection, params: ActionParams) {
  return rpc<ActionPreview & { ids: string[] }>("listing_lifecycle_preview", {
    p_action: action,
    p_ids: selection.mode === "ids" ? selection.ids : null,
    p_filter: selection.mode === "filter" ? selection.filter : { view: "due" },
    p_params: params,
  });
}

export async function previewAction(action: LifecycleAction, selection: Selection, params: ActionParams): Promise<ActionPreview> {
  const { selected, eligible, blocked } = await resolve(action, selection, params);
  return { selected, eligible, blocked };
}

/**
 * Run an action. `expected` is the eligible count the admin confirmed: if a
 * filter selection has GROWN since, nothing runs and they are asked again.
 * Safe to re-send with the same operationId.
 */
export async function runAction(
  action: LifecycleAction, selection: Selection, params: ActionParams,
  opts: { operationId: string; actor: string; expected: number }
): Promise<ActionResult> {
  if (!UUID.test(opts.operationId)) throw new BadRequestError("Missing operation id.");
  const resolved = await resolve(action, selection, params);
  if (selection.mode === "filter" && resolved.ids.length > opts.expected) {
    throw new BadRequestError("More products match now than when you confirmed. Please review the count and try again.");
  }
  // An explicit selection goes through whole, so the result names every skip.
  const ids = selection.mode === "ids" ? selection.ids : resolved.ids;
  if (ids.length > MAX_SELECTION) throw new BadRequestError(`Select at most ${MAX_SELECTION} products at a time.`);

  const out: ActionResult = { done: 0, alreadyDone: 0, skipped: [], failed: [] };
  const skipped = new Map<string, number>(selection.mode === "filter" ? Object.entries(resolved.blocked) : []);
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    try {
      const rows = await rpc<{ id: string; result: string; reason?: string }[]>("listing_lifecycle_apply", {
        p_action: action, p_ids: chunk, p_operation_id: opts.operationId, p_actor: opts.actor, p_params: params,
      });
      for (const r of rows) {
        if (r.result === "done") out.done++;
        else if (r.result === "already_done") out.alreadyDone++;
        else if (r.result === "skipped") skipped.set(r.reason ?? "unavailable", (skipped.get(r.reason ?? "unavailable") ?? 0) + 1);
        else {
          console.error("[listing-health] item failed", action, r.id, r.reason);
          out.failed.push({ id: r.id, reason: "Couldn't be updated" });
        }
      }
    } catch (e) {
      // This batch rolled back as a whole; earlier ones stand. Retrying is safe.
      console.error("[listing-health] batch failed", action, e);
      out.failed.push(...chunk.map((id) => ({ id, reason: "Couldn't be updated" })));
    }
  }
  out.skipped = [...skipped].map(([reason, count]) => ({ reason, count }));
  if (out.done > 0 && (action === "delist" || action === "relist" || action === "refresh" || action === "mark_sold")) revalidateStorefront();
  return out;
}
