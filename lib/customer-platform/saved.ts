/**
 * Saved Pieces (account wishlist) — SERVER-ONLY.
 *
 * Ownership is the permanent customers.id from the session; no function here
 * accepts a customer id from the browser. One row per (customer, product)
 * forever: removing sets removed_at, re-saving clears it. That makes saves
 * idempotent (no duplicates, no toggle inflation) and lets a stale guest list
 * be reconciled without resurrecting pieces the customer removed later.
 */
import { supabaseAdmin } from "../supabase-admin";
import { effectivePublicPrice, priceChangeSinceSaved, type PriceChange } from "../catalog/effective-price";
import { fetchPublicRows, rowsToCards, type PublicCard, type PublicProductRow } from "../catalog/public-cards";
import { getActiveEventPrices } from "../active-event-prices";

export const MAX_SAVED_PER_CUSTOMER = 500;
export const MAX_MERGE_ITEMS = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

// ── Guest → account reconciliation (pure, unit-tested) ─────────────────────

export type ExistingSaved = { product_id: string; removed_at: string | null };
export type LocalSaved = { id: string; savedAt: number };
export type MergePlan = {
  insert: { productId: string; firstSavedAt: string }[];
  reactivate: string[];
  skippedActive: number;
  skippedRemovedLater: number;
  invalid: number;
};

/** A client-reported save time is trusted only if plausible (past year, not future). */
export function reliableSavedAt(savedAt: unknown, nowMs: number): string {
  const n = typeof savedAt === "number" ? savedAt : NaN;
  if (Number.isFinite(n) && n <= nowMs + 60_000 && n >= nowMs - 365 * 86_400_000) return new Date(Math.min(n, nowMs)).toISOString();
  return new Date(nowMs).toISOString();
}

/**
 * Rules:
 *  - already saved on the account → untouched (account wins, original date kept)
 *  - removed on the account AFTER the guest saved it → stays removed (no resurrection)
 *  - removed BEFORE the guest saved it again → re-saved
 *  - new → inserted with the guest's save time when plausible
 */
export function planGuestMerge(existing: ExistingSaved[], local: LocalSaved[], nowMs: number): MergePlan {
  const byId = new Map(existing.map((e) => [e.product_id.toLowerCase(), e]));
  const plan: MergePlan = { insert: [], reactivate: [], skippedActive: 0, skippedRemovedLater: 0, invalid: 0 };
  const seen = new Set<string>();
  for (const item of local.slice(0, MAX_MERGE_ITEMS)) {
    if (!item || !isUuid(item.id)) { plan.invalid++; continue; }
    const id = item.id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const e = byId.get(id);
    if (!e) { plan.insert.push({ productId: id, firstSavedAt: reliableSavedAt(item.savedAt, nowMs) }); continue; }
    if (!e.removed_at) { plan.skippedActive++; continue; }
    const removedMs = Date.parse(e.removed_at);
    const localMs = typeof item.savedAt === "number" ? item.savedAt : 0;
    if (Number.isFinite(removedMs) && removedMs >= localMs) plan.skippedRemovedLater++;
    else plan.reactivate.push(id);
  }
  return plan;
}

// ── Reads ───────────────────────────────────────────────────────────────────

export async function listSavedProductIds(customerId: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("customer_saved_products")
    .select("product_id")
    .eq("customer_id", customerId)
    .is("removed_at", null)
    .not("product_id", "is", null)
    .order("saved_at", { ascending: false })
    .limit(MAX_SAVED_PER_CUSTOMER);
  if (error) throw new Error("saved_ids_failed");
  return (data ?? []).map((r) => r.product_id as string);
}

export type SavedPiece = {
  savedId: string;
  productId: string | null;
  savedAt: string;
  firstSavedAt: string;
  savedPrice: number | null;
  /** Live public card — null when the listing is no longer public. */
  card: PublicCard | null;
  snapshot: { name: string | null; image: string | null; category: string | null };
  priceChange: PriceChange;
};

export async function listSavedPieces(customerId: string, limit = 120): Promise<SavedPiece[]> {
  const { data, error } = await supabaseAdmin
    .from("customer_saved_products")
    .select("id, product_id, saved_at, first_saved_at, saved_price_usd, snapshot_name, snapshot_image, snapshot_category")
    .eq("customer_id", customerId)
    .is("removed_at", null)
    .order("saved_at", { ascending: false })
    .limit(Math.min(limit, MAX_SAVED_PER_CUSTOMER));
  if (error) throw new Error("saved_list_failed");
  const rows = data ?? [];
  const productIds = rows.map((r) => r.product_id as string | null).filter((v): v is string => !!v);
  const productRows = await fetchPublicRows(productIds);
  // A saved row never grants access to a non-public listing: only published,
  // non-archived products get a live card; the rest show the saved snapshot.
  const publicRows = productRows.filter((r) => r.is_published && r.status !== "archived");
  const cards = await rowsToCards(publicRows);
  return rows.map((r) => {
    const card = r.product_id ? cards.get(r.product_id as string) ?? null : null;
    const savedPrice = r.saved_price_usd == null ? null : Number(r.saved_price_usd);
    return {
      savedId: r.id as string,
      productId: (r.product_id as string | null) ?? null,
      savedAt: r.saved_at as string,
      firstSavedAt: r.first_saved_at as string,
      savedPrice,
      card,
      snapshot: { name: r.snapshot_name as string | null, image: r.snapshot_image as string | null, category: r.snapshot_category as string | null },
      priceChange: card && card.availability === "available" ? priceChangeSinceSaved(savedPrice, card.price) : { kind: "none" },
    };
  });
}

// ── Writes ──────────────────────────────────────────────────────────────────

type SnapshotSource = Pick<PublicProductRow, "id" | "name" | "images" | "category" | "is_published" | "status" | "show_price" | "price_display_usd" | "sale_price_usd">;

async function priceSnapshots(rows: SnapshotSource[]): Promise<Map<string, number | null>> {
  const ids = rows.map((r) => r.id);
  const [optRes, events] = await Promise.all([
    supabaseAdmin.from("product_options").select("product_id, price_usd, sale_price_usd, status").in("product_id", ids),
    getActiveEventPrices(ids).catch(() => new Map()),
  ]);
  const out = new Map<string, number | null>();
  for (const r of rows) {
    const opts = (optRes.data ?? []).filter((o) => o.product_id === r.id);
    out.set(r.id, effectivePublicPrice(r, opts, events.get(r.id)?.computedBasePrice ?? null));
  }
  return out;
}

/** Only publicly listed products (sold pieces included) can be saved. */
async function saveableRows(productIds: string[]): Promise<SnapshotSource[]> {
  const rows = await fetchPublicRows(productIds);
  return rows.filter((r) => r.is_published && r.status !== "archived");
}

export type SaveResult = { ok: true; changed: boolean } | { ok: false; status: number; error: string };

export async function saveProduct(customerId: string, productId: string): Promise<SaveResult> {
  if (!isUuid(productId)) return { ok: false, status: 400, error: "Invalid piece." };
  const [row] = await saveableRows([productId]);
  if (!row) return { ok: false, status: 404, error: "This piece is not available to save." };

  const { data: existing } = await supabaseAdmin
    .from("customer_saved_products").select("id, removed_at")
    .eq("customer_id", customerId).eq("product_id", productId).maybeSingle();
  if (existing && !existing.removed_at) return { ok: true, changed: false };

  const { count } = await supabaseAdmin
    .from("customer_saved_products").select("id", { count: "exact", head: true })
    .eq("customer_id", customerId).is("removed_at", null);
  if ((count ?? 0) >= MAX_SAVED_PER_CUSTOMER) return { ok: false, status: 409, error: "Your Saved Pieces list is full. Remove a few pieces to save more." };

  const price = (await priceSnapshots([row])).get(row.id) ?? null;
  const now = new Date().toISOString();
  const snapshot = { snapshot_name: row.name?.slice(0, 300) ?? null, snapshot_image: row.images?.[0]?.slice(0, 500) ?? null, snapshot_category: row.category?.slice(0, 40) ?? null };

  if (existing) {
    const { error } = await supabaseAdmin.from("customer_saved_products")
      .update({ removed_at: null, saved_at: now, saved_price_usd: price, updated_at: now, ...snapshot })
      .eq("id", existing.id).eq("customer_id", customerId);
    if (error) return { ok: false, status: 500, error: "We couldn't save this piece. Please try again." };
    return { ok: true, changed: true };
  }
  const { error } = await supabaseAdmin.from("customer_saved_products").upsert(
    [{ customer_id: customerId, product_id: productId, saved_price_usd: price, saved_at: now, first_saved_at: now, updated_at: now, ...snapshot }],
    { onConflict: "customer_id,product_id", ignoreDuplicates: true },
  );
  if (error) return { ok: false, status: 500, error: "We couldn't save this piece. Please try again." };
  return { ok: true, changed: true };
}

export async function removeSavedProduct(customerId: string, productId: string): Promise<SaveResult> {
  if (!isUuid(productId)) return { ok: false, status: 400, error: "Invalid piece." };
  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin.from("customer_saved_products")
    .update({ removed_at: now, updated_at: now })
    .eq("customer_id", customerId).eq("product_id", productId).is("removed_at", null)
    .select("id");
  if (error) return { ok: false, status: 500, error: "We couldn't update your Saved Pieces. Please try again." };
  return { ok: true, changed: (data ?? []).length > 0 };
}

/** Remove a saved row whose product no longer exists (product_id NULL). */
export async function removeSavedRow(customerId: string, savedId: string): Promise<SaveResult> {
  if (!isUuid(savedId)) return { ok: false, status: 400, error: "Invalid piece." };
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin.from("customer_saved_products")
    .update({ removed_at: now, updated_at: now })
    .eq("id", savedId).eq("customer_id", customerId).is("removed_at", null);
  if (error) return { ok: false, status: 500, error: "We couldn't update your Saved Pieces. Please try again." };
  return { ok: true, changed: true };
}

export type MergeResult = { added: number; alreadySaved: number; skippedRemoved: number; unavailable: number };

export async function mergeGuestSaved(customerId: string, local: LocalSaved[]): Promise<MergeResult> {
  const candidateIds = [...new Set(local.slice(0, MAX_MERGE_ITEMS).map((l) => l?.id).filter(isUuid).map((s) => s.toLowerCase()))];
  if (candidateIds.length === 0) return { added: 0, alreadySaved: 0, skippedRemoved: 0, unavailable: 0 };

  const { data: existingRows, error } = await supabaseAdmin
    .from("customer_saved_products").select("product_id, removed_at")
    .eq("customer_id", customerId).in("product_id", candidateIds);
  if (error) throw new Error("merge_read_failed");

  const plan = planGuestMerge((existingRows ?? []) as ExistingSaved[], local, Date.now());
  const targetIds = [...plan.insert.map((i) => i.productId), ...plan.reactivate];
  const rows = await saveableRows(targetIds);
  const ok = new Map(rows.map((r) => [r.id, r]));
  const prices = rows.length > 0 ? await priceSnapshots(rows) : new Map<string, number | null>();
  const now = new Date().toISOString();

  const inserts = plan.insert.filter((i) => ok.has(i.productId)).map((i) => {
    const r = ok.get(i.productId)!;
    return {
      customer_id: customerId, product_id: i.productId, first_saved_at: i.firstSavedAt, saved_at: i.firstSavedAt,
      saved_price_usd: prices.get(i.productId) ?? null, source: "guest_merge", updated_at: now,
      snapshot_name: r.name?.slice(0, 300) ?? null, snapshot_image: r.images?.[0]?.slice(0, 500) ?? null, snapshot_category: r.category?.slice(0, 40) ?? null,
    };
  });
  if (inserts.length > 0) {
    const { error: insErr } = await supabaseAdmin.from("customer_saved_products")
      .upsert(inserts, { onConflict: "customer_id,product_id", ignoreDuplicates: true });
    if (insErr) throw new Error("merge_insert_failed");
  }
  const react = plan.reactivate.filter((id) => ok.has(id));
  for (const id of react) {
    await supabaseAdmin.from("customer_saved_products")
      .update({ removed_at: null, saved_at: now, saved_price_usd: prices.get(id) ?? null, updated_at: now })
      .eq("customer_id", customerId).eq("product_id", id).not("removed_at", "is", null);
  }
  return {
    added: inserts.length + react.length,
    alreadySaved: plan.skippedActive,
    skippedRemoved: plan.skippedRemovedLater,
    unavailable: targetIds.length - (inserts.length + react.length),
  };
}
