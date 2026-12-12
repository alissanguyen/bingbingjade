/**
 * One-time legacy product price migration (10% embedded pricing buffer).
 *
 *   Dry run (default, read-only):
 *     npx tsx scripts/legacy-price-migration.ts
 *       → migration-reports/legacy-price-<timestamp>/{report.md, items.csv, plan.json, integrity-before.json}
 *
 *   Execute a reviewed plan (writes):
 *     npx tsx scripts/legacy-price-migration.ts --execute --plan <dir>/plan.json --confirm-hosted-checkout-live
 *
 *   Roll back an executed run (writes; never overwrites later manual changes or sold items):
 *     npx tsx scripts/legacy-price-migration.ts --rollback <execute-run-id>
 *
 *   Verify integrity after a run (read-only):
 *     npx tsx scripts/legacy-price-migration.ts --verify <dir>/integrity-before.json
 *
 * Reads NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from .env.local
 * (or the environment). Requires migration_140 for --execute / --rollback.
 * Classification: lib/pricing/legacy-migration.ts. Writes:
 * apply_legacy_price_migration() / rollback_legacy_price_migration(), which
 * re-check every condition under a row lock.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  DEFAULT_PRICING_BUFFERS,
  LEGACY_MIGRATED_MODEL_VERSION,
  bufferBreakdown,
  totalBufferPct,
  validateBuffers,
  type PricingBuffers,
} from "../lib/pricing/engine";
import {
  classifyForMigration,
  increasePct,
  median,
  toApplyItem,
  type MigrationDecision,
  type MigrationOptionInput,
  type MigrationOrderRef,
  type MigrationProductInput,
} from "../lib/pricing/legacy-migration";

// ── Setup ───────────────────────────────────────────────────────────────────

function loadEnv() {
  const path = join(process.cwd(), ".env.local");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function client(): SupabaseClient {
  loadEnv();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
  return createClient(url, key, { auth: { persistSession: false } });
}

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] ?? "" : null;
};
const flag = (name: string) => process.argv.includes(name);

// Filters are applied loosely typed: the script reads tables generically.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQuery = any;
async function fetchAll<T>(sb: SupabaseClient, table: string, columns: string, apply?: (q: AnyQuery) => AnyQuery): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    let q: AnyQuery = sb.from(table).select(columns).order("id").range(from, from + 999);
    if (apply) q = apply(q);
    const { data, error } = (await q) as { data: unknown[] | null; error: { message: string } | null };
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) return out;
  }
}

async function loadBuffers(sb: SupabaseClient): Promise<PricingBuffers> {
  const { data, error } = await sb.from("accounting_settings").select("*").limit(1).maybeSingle();
  if (error) throw new Error(`accounting_settings: ${error.message}`);
  const n = (v: unknown, d: number) => (v == null || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
  const row = (data ?? {}) as Record<string, unknown>;
  const b: PricingBuffers = {
    transactionPct: n(row.pricing_transaction_buffer_pct, DEFAULT_PRICING_BUFFERS.transactionPct),
    insurancePct: n(row.pricing_insurance_buffer_pct, DEFAULT_PRICING_BUFFERS.insurancePct),
    taxProcessingPct: n(row.pricing_tax_processing_buffer_pct, DEFAULT_PRICING_BUFFERS.taxProcessingPct),
    contingencyPct: n(row.pricing_contingency_buffer_pct, DEFAULT_PRICING_BUFFERS.contingencyPct),
  };
  const errs = validateBuffers(b);
  if (errs.length) throw new Error(`Configured buffers are invalid: ${errs.join(" ")}`);
  return b;
}

// ── Data ────────────────────────────────────────────────────────────────────

const PRODUCT_COLUMNS_BASE = "id, name, status, price_display_usd, sale_price_usd, pricing_model_version, reserved_until, reserved_livestream_item_id, pending_data, listing_status, quick_ship, inventory_type, is_published";
const PRODUCT_COLUMNS_140 = `${PRODUCT_COLUMNS_BASE}, base_price_usd, sale_base_price_usd, pricing_migrated_at`;

interface Dataset {
  products: MigrationProductInput[];
  options: Map<string, MigrationOptionInput[]>;
  orders: Map<string, MigrationOrderRef[]>;
  holds: Set<string>;
  reservations: Set<string>;
  livestream: Map<string, string[]>;
  batchItems: Map<string, { batch_id: string | null; disposition: string | null; archived_at: string | null }[]>;
  has140: boolean;
}

async function loadDataset(sb: SupabaseClient): Promise<Dataset> {
  let has140 = true;
  let products: MigrationProductInput[];
  try {
    products = await fetchAll<MigrationProductInput>(sb, "products", PRODUCT_COLUMNS_140);
  } catch {
    has140 = false;
    products = await fetchAll<MigrationProductInput>(sb, "products", PRODUCT_COLUMNS_BASE);
  }
  const opts = await fetchAll<MigrationOptionInput & { product_id: string }>(sb, "product_options", has140 ? "id, product_id, label, status, price_usd, base_price_usd, pricing_migrated_at" : "id, product_id, label, status, price_usd");
  const items = await fetchAll<{ id: string; order_id: string; product_id: string | null }>(sb, "order_items", "id, order_id, product_id", (q) => q.not("product_id", "is", null));
  const orders = await fetchAll<MigrationOrderRef & { id: string }>(sb, "orders", "id, order_status, status, capture_status");
  const nowIso = new Date().toISOString();
  const holds = await fetchAll<{ id: string; product_id: string }>(sb, "checkout_holds", "id, product_id", (q) => q.gt("expires_at", nowIso)).catch(() => []);
  // Any non-cancelled reservation that is unexpired, or whose deposit was paid
  // (the customer may still be owed the piece at the agreed price).
  const reservations = (await fetchAll<{ id: string; product_id: string; expires_at: string; deposit_paid: boolean }>(sb, "product_reservations", "id, product_id, expires_at, deposit_paid", (q) => q.is("cancelled_at", null)))
    .filter((r) => r.deposit_paid || r.expires_at > nowIso);
  const live = await fetchAll<{ id: string; product_id: string | null; status: string }>(sb, "livestream_items", "id, product_id, status");
  const batch = await fetchAll<{ id: string; product_id: string | null; batch_id: string | null; disposition: string | null; archived_at: string | null }>(sb, "inventory_batch_items", "id, product_id, batch_id, disposition, archived_at").catch(() => []);

  const group = <T, K>(rows: T[], key: (r: T) => K | null | undefined) => {
    const m = new Map<K, T[]>();
    for (const r of rows) { const k = key(r); if (k == null) continue; const l = m.get(k); if (l) l.push(r); else m.set(k, [r]); }
    return m;
  };
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const ordersByProduct = new Map<string, MigrationOrderRef[]>();
  for (const it of items) {
    const o = orderById.get(it.order_id);
    if (!it.product_id || !o) continue;
    const l = ordersByProduct.get(it.product_id) ?? [];
    l.push(o);
    ordersByProduct.set(it.product_id, l);
  }
  return {
    products,
    options: group(opts, (o) => o.product_id),
    orders: ordersByProduct,
    holds: new Set(holds.map((h) => h.product_id)),
    reservations: new Set(reservations.map((r) => r.product_id)),
    livestream: new Map([...group(live, (l) => l.product_id)].map(([k, v]) => [k, v.map((x) => x.status)])),
    batchItems: group(batch, (b) => b.product_id),
    has140,
  };
}

function classifyAll(ds: Dataset, buffers: PricingBuffers, now = new Date()) {
  return ds.products.map((p) => ({
    product: p,
    decision: classifyForMigration(p, {
      options: ds.options.get(p.id) ?? [],
      orders: ds.orders.get(p.id) ?? [],
      activeCheckoutHold: ds.holds.has(p.id),
      activeReservation: ds.reservations.has(p.id),
      livestreamStatuses: ds.livestream.get(p.id) ?? [],
      batchItems: ds.batchItems.get(p.id) ?? [],
      now,
    }, buffers),
  }));
}

// ── Integrity snapshot ──────────────────────────────────────────────────────

const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
const sha = (v: unknown) => createHash("sha256").update(canon(v)).digest("hex");

interface IntegritySnapshot {
  takenAt: string;
  soldProducts: Record<string, string>;
  soldOptions: Record<string, string>;
  orders: Record<string, string>;
  orderItems: Record<string, string>;
  /** Products not eligible in the plan (deferred / review / excluded) — must not change. */
  untouchedProducts: Record<string, string>;
}

async function integritySnapshot(sb: SupabaseClient, untouchedIds: Set<string> | null): Promise<IntegritySnapshot> {
  const all = await fetchAll<Record<string, unknown>>(sb, "products", "*");
  const opts = await fetchAll<Record<string, unknown>>(sb, "product_options", "*");
  const orders = await fetchAll<Record<string, unknown>>(sb, "orders", "*");
  const items = await fetchAll<Record<string, unknown>>(sb, "order_items", "*");
  const map = (rows: Record<string, unknown>[], keep: (r: Record<string, unknown>) => boolean) =>
    Object.fromEntries(rows.filter(keep).map((r) => [String(r.id), sha(r)]));
  return {
    takenAt: new Date().toISOString(),
    soldProducts: map(all, (r) => r.status === "sold"),
    soldOptions: map(opts, (r) => r.status === "sold"),
    orders: map(orders, () => true),
    orderItems: map(items, () => true),
    untouchedProducts: untouchedIds ? map(all, (r) => untouchedIds.has(String(r.id))) : {},
  };
}

function compareIntegrity(before: IntegritySnapshot, after: IntegritySnapshot) {
  const problems: string[] = [];
  const cmp = (label: string, a: Record<string, string>, b: Record<string, string>, critical: boolean) => {
    let changed = 0;
    for (const [id, h] of Object.entries(a)) {
      if (b[id] !== h) { changed++; if (changed <= 20) problems.push(`${critical ? "CRITICAL" : "WARN"}: ${label} ${id} ${b[id] ? "changed" : "missing"}`); }
    }
    return changed;
  };
  const counts = {
    soldProductsChanged: cmp("sold product", before.soldProducts, after.soldProducts, true),
    soldOptionsChanged: cmp("sold option", before.soldOptions, after.soldOptions, true),
    // Orders and lines may legitimately be added or updated by live traffic during a run;
    // compare only rows that existed before, and treat changes as critical for review.
    ordersChanged: cmp("order", before.orders, after.orders, true),
    orderItemsChanged: cmp("order item", before.orderItems, after.orderItems, true),
    untouchedProductsChanged: cmp("non-eligible product", before.untouchedProducts, after.untouchedProducts, false),
  };
  return { counts, problems, critical: counts.soldProductsChanged + counts.soldOptionsChanged + counts.ordersChanged + counts.orderItemsChanged > 0 };
}

// ── Reports ─────────────────────────────────────────────────────────────────

const money = (n: number | null | undefined) => (n == null ? "" : n.toFixed(2));
const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function productType(p: MigrationProductInput) {
  return p.quick_ship || p.inventory_type === "available_now" ? "Ship Now" : "Sourced For You";
}

function writeCsv(path: string, rows: { product: MigrationProductInput; decision: MigrationDecision }[], ds: Dataset, buffers: PricingBuffers) {
  const header = [
    "product_id", "option_id", "product_name", "product_type", "product_status", "published", "inventory_batch_id",
    "existing_pricing_model_version", "pricing_category", "existing_buffer_configuration",
    "original_regular_price", "preserved_regular_base_price", "updated_regular_retail_price",
    "original_sale_price", "preserved_sale_base_price", "updated_sale_retail_price",
    "unrounded_adjusted_price", "unrounded_adjusted_sale_price", "rounding_adjustment", "embedded_pricing_buffer",
    "dollar_increase", "percentage_increase", "migration_eligibility", "exclusion_reason", "manual_review_reason", "flags", "note",
  ];
  const lines = [header.join(",")];
  const bufferLabel = `${totalBufferPct(buffers)}% (${buffers.transactionPct}/${buffers.insurancePct}/${buffers.taxProcessingPct}/${buffers.contingencyPct})`;
  for (const { product: p, decision: d } of rows) {
    const batchIds = [...new Set((ds.batchItems.get(p.id) ?? []).map((b) => b.batch_id).filter(Boolean))].join(" ");
    const eligible = d.eligibility === "eligible";
    const pct = increasePct(d);
    lines.push([
      p.id, "", p.name, productType(p), p.status, p.is_published ? "yes" : "no", batchIds,
      p.pricing_model_version ?? "(none — legacy)", d.category, p.pricing_model_version ? "" : "none (no embedded buffer)",
      money(d.originalPrice), eligible ? money(d.originalPrice) : "", eligible ? money(d.newPrice) : "",
      money(d.originalSalePrice), eligible && d.originalSalePrice != null ? money(d.originalSalePrice) : "", eligible ? money(d.newSalePrice) : "",
      eligible ? money(d.unroundedPrice) : "", eligible ? money(d.unroundedSalePrice) : "", eligible ? money(d.roundingAdjustment) : "", eligible ? money(d.embeddedBuffer) : "",
      eligible && d.newPrice != null && d.originalPrice != null ? money(d.newPrice - d.originalPrice) : "", eligible && pct != null ? pct.toFixed(2) : "",
      d.eligibility, d.eligibility === "excluded" || d.eligibility === "deferred" ? d.reason : "", d.eligibility === "review" ? d.reason : "",
      d.flags.join(" "), d.note ?? "",
    ].map(csvCell).join(","));
    for (const o of d.options) {
      lines.push([
        p.id, o.optionId, `${p.name ?? ""} — ${o.label ?? "option"}`, productType(p), p.status, p.is_published ? "yes" : "no", batchIds,
        "(none — legacy)", "legacy", "option own price",
        money(o.originalPrice), money(o.originalPrice), money(o.newPrice), "", "", "",
        money(o.unroundedPrice), "", money(o.roundingAdjustment), money(o.newPrice - o.originalPrice),
        money(o.newPrice - o.originalPrice), (((o.newPrice - o.originalPrice) / o.originalPrice) * 100).toFixed(2),
        "eligible", "", "", "", `migrates with product ${p.id}`,
      ].map(csvCell).join(","));
    }
  }
  writeFileSync(path, lines.join("\n") + "\n");
  void bufferLabel;
}

function summarize(rows: { product: MigrationProductInput; decision: MigrationDecision }[], ds: Dataset, buffers: PricingBuffers) {
  const count = <K extends string>(f: (r: (typeof rows)[number]) => K) => rows.reduce((m, r) => { const k = f(r); m[k] = (m[k] ?? 0) + 1; return m; }, {} as Record<string, number>);
  const eligible = rows.filter((r) => r.decision.eligibility === "eligible");
  const pcts = eligible.map((r) => increasePct(r.decision)).filter((x): x is number => x != null);
  const sum = (xs: (number | null)[]) => xs.reduce<number>((s, x) => s + (x ?? 0), 0);
  const inBatch = (r: (typeof rows)[number]) => (ds.batchItems.get(r.product.id) ?? []).length > 0;
  const catalogBefore = sum(eligible.map((r) => r.decision.originalPrice));
  const catalogAfter = sum(eligible.map((r) => r.decision.newPrice));
  return {
    totalInspected: rows.length,
    byStatus: count((r) => r.product.status ?? "null"),
    byEligibility: count((r) => r.decision.eligibility),
    byCategory: count((r) => r.decision.category),
    reasons: count((r) => (r.decision.eligibility === "eligible" ? "eligible" : `${r.decision.eligibility}: ${r.decision.reason}`)),
    eligible: {
      total: eligible.length,
      shipNow: eligible.filter((r) => productType(r.product) === "Ship Now").length,
      sourcedForYou: eligible.filter((r) => productType(r.product) === "Sourced For You").length,
      withSalePrice: eligible.filter((r) => r.decision.originalSalePrice != null).length,
      onSaleStatus: eligible.filter((r) => r.product.status === "on_sale").length,
      inventoryBatch: eligible.filter(inBatch).length,
      standalone: eligible.filter((r) => !inBatch(r)).length,
      unpublished: eligible.filter((r) => !r.product.is_published).length,
      archived: eligible.filter((r) => r.product.status === "archived").length,
      optionsWithOwnPrice: sum(eligible.map((r) => r.decision.options.length)),
      largeIncreaseFlagged: eligible.filter((r) => r.decision.flags.some((f) => f.startsWith("large_increase"))).length,
    },
    increasePct: {
      average: pcts.length ? pcts.reduce((s, x) => s + x, 0) / pcts.length : null,
      median: median(pcts),
      max: pcts.length ? Math.max(...pcts) : null,
      min: pcts.length ? Math.min(...pcts) : null,
    },
    catalogRetailBefore: catalogBefore,
    catalogRetailAfter: catalogAfter,
    preservedBaseValue: catalogBefore,
    embeddedBufferTotal: catalogAfter - catalogBefore,
    saleRetailBefore: sum(eligible.map((r) => r.decision.originalSalePrice)),
    saleRetailAfter: sum(eligible.map((r) => r.decision.newSalePrice)),
    buffers,
    totalBufferPct: totalBufferPct(buffers),
    has140: ds.has140,
  };
}

function reportMarkdown(s: ReturnType<typeof summarize>, rows: { product: MigrationProductInput; decision: MigrationDecision }[]) {
  const fmt = (n: number | null) => (n == null ? "—" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const pct = (n: number | null) => (n == null ? "—" : `${n.toFixed(2)}%`);
  const table = (o: Record<string, number>) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `| ${k} | ${v} |`).join("\n");
  const largest = rows
    .filter((r) => r.decision.eligibility === "eligible")
    .map((r) => ({ r, p: increasePct(r.decision) ?? 0 }))
    .sort((a, b) => b.p - a.p)
    .slice(0, 15)
    .map(({ r, p }) => `| ${r.product.name ?? r.product.id} | ${fmt(r.decision.originalPrice)} | ${fmt(r.decision.newPrice)} | ${p.toFixed(1)}% |`)
    .join("\n");
  return `# Legacy price migration — dry run

Generated ${new Date().toISOString()}. **Read-only: nothing was changed.**

Buffer: ${s.totalBufferPct}% (transaction ${s.buffers.transactionPct}%, insurance ${s.buffers.insurancePct}%, tax-related processing ${s.buffers.taxProcessingPct}%, contingency ${s.buffers.contingencyPct}%).
Formula: new price = ceil((original ÷ (1 − ${s.totalBufferPct / 100})) / 5) × 5; the original price is preserved as the base selling price.
migration_140 applied: ${s.has140 ? "yes" : "no (required before --execute)"}

## Products inspected: ${s.totalInspected}

| Status | Count |
|---|---:|
${table(s.byStatus)}

| Outcome | Count |
|---|---:|
${table(s.byEligibility)}

| Current pricing model | Count |
|---|---:|
${table(s.byCategory)}

| Outcome and reason | Count |
|---|---:|
${table(s.reasons)}

## Eligible for automatic migration: ${s.eligible.total}

| | Count |
|---|---:|
| Ship Now | ${s.eligible.shipNow} |
| Sourced For You | ${s.eligible.sourcedForYou} |
| With a sale price | ${s.eligible.withSalePrice} |
| Status on sale | ${s.eligible.onSaleStatus} |
| In an inventory batch / item record | ${s.eligible.inventoryBatch} |
| Standalone | ${s.eligible.standalone} |
| Unpublished (temporarily unlisted) | ${s.eligible.unpublished} |
| Archived | ${s.eligible.archived} |
| Options with their own price (migrate with the product) | ${s.eligible.optionsWithOwnPrice} |
| Flagged: increase above 15% (small prices, $5 rounding) | ${s.eligible.largeIncreaseFlagged} |

| Price increase | |
|---|---:|
| Average | ${pct(s.increasePct.average)} |
| Median | ${pct(s.increasePct.median)} |
| Minimum | ${pct(s.increasePct.min)} |
| Maximum | ${pct(s.increasePct.max)} |

| Catalog value (eligible products, regular price) | |
|---|---:|
| Retail before | ${fmt(s.catalogRetailBefore)} |
| Retail after | ${fmt(s.catalogRetailAfter)} |
| Preserved base selling value | ${fmt(s.preservedBaseValue)} |
| Total embedded pricing buffer | ${fmt(s.embeddedBufferTotal)} |
| Sale prices before → after | ${fmt(s.saleRetailBefore)} → ${fmt(s.saleRetailAfter)} |

### Largest percentage increases

| Product | Before | After | Increase |
|---|---:|---:|---:|
${largest}

Every product, with its outcome and reason, is in items.csv. Products marked review, deferred or excluded are never written by --execute.
`;
}

// ── Modes ───────────────────────────────────────────────────────────────────

async function dryRun(sb: SupabaseClient) {
  const buffers = await loadBuffers(sb);
  const ds = await loadDataset(sb);
  const rows = classifyAll(ds, buffers);
  const s = summarize(rows, ds, buffers);
  const dir = join(process.cwd(), "migration-reports", `legacy-price-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(dir, { recursive: true });
  writeCsv(join(dir, "items.csv"), rows, ds, buffers);
  writeFileSync(join(dir, "report.md"), reportMarkdown(s, rows));
  writeFileSync(join(dir, "summary.json"), JSON.stringify(s, null, 2));
  const eligible = rows.filter((r) => r.decision.eligibility === "eligible").map((r) => r.decision);
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ generatedAt: new Date().toISOString(), buffers, totalBufferPct: totalBufferPct(buffers), modelVersion: LEGACY_MIGRATED_MODEL_VERSION, items: eligible }, null, 2));
  const untouched = new Set(rows.filter((r) => r.decision.eligibility !== "eligible").map((r) => r.product.id));
  writeFileSync(join(dir, "integrity-before.json"), JSON.stringify(await integritySnapshot(sb, untouched)));
  console.log(reportMarkdown(s, rows));
  console.log(`\nWrote ${dir}`);
}

async function execute(sb: SupabaseClient) {
  const planPath = arg("--plan");
  if (!planPath) throw new Error("--execute needs --plan <dry-run dir>/plan.json (review the dry run first).");
  if (!flag("--confirm-hosted-checkout-live")) {
    throw new Error("Refusing to run: pass --confirm-hosted-checkout-live once NEXT_PUBLIC_CHECKOUT_FLOW=hosted is live in production. The legacy checkout still charges a separate transaction fee and insurance; re-priced products sold through it would charge the customer twice.");
  }
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as { generatedAt: string; buffers: PricingBuffers; totalBufferPct: number; items: MigrationDecision[] };
  const ageH = (Date.now() - new Date(plan.generatedAt).getTime()) / 3_600_000;
  if (ageH > 72 && !flag("--allow-old-plan")) throw new Error(`Plan is ${ageH.toFixed(0)}h old. Re-run the dry run (or pass --allow-old-plan).`);

  const buffers = await loadBuffers(sb);
  if (canon(bufferBreakdown(buffers)) !== canon(bufferBreakdown(plan.buffers))) throw new Error("Buffer settings changed since the dry run. Re-run the dry run.");

  // Re-classify now; only items still eligible with identical prices proceed.
  const ds = await loadDataset(sb);
  if (!ds.has140) throw new Error("migration_140 is not applied.");
  const fresh = new Map(classifyAll(ds, buffers).map((r) => [r.product.id, r.decision]));
  const items = plan.items.filter((d) => {
    const f = fresh.get(d.productId);
    return f && f.eligibility === "eligible" && f.originalPrice === d.originalPrice && f.originalSalePrice === d.originalSalePrice && f.newPrice === d.newPrice && f.newSalePrice === d.newSalePrice && canon(f.options) === canon(d.options);
  });
  const dropped = plan.items.length - items.length;
  console.log(`Plan: ${plan.items.length} items; ${items.length} still eligible and unchanged; ${dropped} dropped (changed, sold, held or no longer eligible since the dry run).`);
  if (!flag("--yes")) {
    console.log("Re-run with --yes to apply.");
    return;
  }

  const untouched = new Set([...fresh.entries()].filter(([, d]) => d.eligibility !== "eligible").map(([id]) => id));
  const before = await integritySnapshot(sb, untouched);
  const dir = dirname(planPath);
  writeFileSync(join(dir, "integrity-before-execute.json"), JSON.stringify(before));

  const { data: run, error: runErr } = await sb.from("product_price_migration_runs").insert({
    kind: "execute", buffer_pct: totalBufferPct(buffers), buffer_breakdown: bufferBreakdown(buffers), model_version: LEGACY_MIGRATED_MODEL_VERSION,
    notes: `plan ${planPath} (${plan.generatedAt})`,
  }).select("id").single();
  if (runErr || !run) throw new Error(`Could not create run: ${runErr?.message}`);
  console.log(`Run ${run.id}`);

  const results: { product_id: string; status: string; reason?: string }[] = [];
  try {
    for (let i = 0; i < items.length; i += 50) {
      const batch = items.slice(i, i + 50).map(toApplyItem);
      const { data, error } = await sb.rpc("apply_legacy_price_migration", { p_run_id: run.id, p_items: batch });
      if (error) throw new Error(`Batch at ${i}: ${error.message}`);
      results.push(...((data ?? []) as typeof results));
      process.stdout.write(`\r${Math.min(i + 50, items.length)} / ${items.length}`);
    }
  } finally {
    const counts = results.reduce((m, r) => { const k = r.status === "applied" ? "applied" : `skipped:${r.reason}`; m[k] = (m[k] ?? 0) + 1; return m; }, {} as Record<string, number>);
    await sb.from("product_price_migration_runs").update({ status: results.length === items.length ? "completed" : "failed", counts, finished_at: new Date().toISOString() }).eq("id", run.id);
    writeFileSync(join(dir, `execute-${run.id}.json`), JSON.stringify({ runId: run.id, counts, results }, null, 2));
    console.log(`\n${JSON.stringify(counts, null, 2)}`);
  }

  const after = await integritySnapshot(sb, untouched);
  const check = compareIntegrity(before, after);
  const applied = new Set(results.filter((r) => r.status === "applied").map((r) => r.product_id));
  const post = await postChecks(sb, run.id, applied);
  writeFileSync(join(dir, `verify-${run.id}.json`), JSON.stringify({ ...check, post }, null, 2));
  console.log(JSON.stringify({ integrity: check.counts, post }, null, 2));
  if (check.critical || post.problems.length) {
    console.error(`\nCRITICAL: integrity check failed — see verify-${run.id}.json. Roll back with: npx tsx scripts/legacy-price-migration.ts --rollback ${run.id}`);
    process.exitCode = 2;
  } else {
    console.log(`\nVerified: no sold product, order or order line changed. Rollback (if ever needed): --rollback ${run.id}`);
  }
}

/** Post-run checks on the applied products. */
async function postChecks(sb: SupabaseClient, runId: string, applied: Set<string>) {
  const problems: string[] = [];
  const ids = [...applied];
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await sb.from("products").select("id, status, price_display_usd, sale_price_usd, base_price_usd, sale_base_price_usd, pricing_migration_run_id").in("id", ids.slice(i, i + 200));
    for (const p of data ?? []) {
      if (p.status === "sold") problems.push(`migrated product ${p.id} is sold`);
      if (p.pricing_migration_run_id !== runId) problems.push(`product ${p.id} not tagged with run`);
      if (Number(p.price_display_usd) % 5 !== 0) problems.push(`product ${p.id} price not a multiple of $5`);
      if (p.sale_price_usd != null && Number(p.sale_price_usd) >= Number(p.price_display_usd)) problems.push(`product ${p.id} sale ≥ regular`);
      if (p.base_price_usd == null || Number(p.base_price_usd) >= Number(p.price_display_usd)) problems.push(`product ${p.id} base not below retail`);
    }
  }
  const { data: dup } = await sb.from("product_price_migration_items").select("product_id, product_option_id").eq("status", "applied");
  const seen = new Set<string>();
  let duplicates = 0;
  for (const r of dup ?? []) { const k = `${r.product_id}|${r.product_option_id ?? ""}`; if (seen.has(k)) duplicates++; seen.add(k); }
  if (duplicates) problems.push(`${duplicates} products/options carry more than one applied migration`);
  return { problems: problems.slice(0, 50), problemCount: problems.length, appliedChecked: ids.length };
}

async function rollback(sb: SupabaseClient, executeRunId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(executeRunId)) throw new Error("--rollback needs the execute run id (uuid).");
  if (!flag("--yes")) {
    const { count } = await sb.from("product_price_migration_items").select("id", { count: "exact", head: true }).eq("run_id", executeRunId).eq("status", "applied");
    console.log(`${count ?? 0} applied products/options in run ${executeRunId} would be checked and restored where unchanged. Re-run with --yes.`);
    return;
  }
  const { data: run, error } = await sb.from("product_price_migration_runs").insert({
    kind: "rollback", buffer_pct: 0, buffer_breakdown: {}, model_version: "rollback", notes: `rollback of ${executeRunId}`,
  }).select("id").single();
  if (error || !run) throw new Error(`Could not create rollback run: ${error?.message}`);
  const { data, error: rbErr } = await sb.rpc("rollback_legacy_price_migration", { p_execute_run_id: executeRunId, p_rollback_run_id: run.id });
  const results = (data ?? []) as { status: string; reason: string | null }[];
  const counts = results.reduce((m, r) => { const k = r.status === "rolled_back" ? "rolled_back" : `skipped:${r.reason}`; m[k] = (m[k] ?? 0) + 1; return m; }, {} as Record<string, number>);
  await sb.from("product_price_migration_runs").update({ status: rbErr ? "failed" : "completed", counts, finished_at: new Date().toISOString() }).eq("id", run.id);
  if (rbErr) throw new Error(rbErr.message);
  console.log(JSON.stringify(counts, null, 2));
}

async function verify(sb: SupabaseClient, path: string) {
  const before = JSON.parse(readFileSync(path, "utf8")) as IntegritySnapshot;
  const untouched = new Set(Object.keys(before.untouchedProducts));
  const after = await integritySnapshot(sb, untouched);
  const check = compareIntegrity(before, after);
  console.log(JSON.stringify(check, null, 2));
  if (check.critical) process.exitCode = 2;
}

async function main() {
  const sb = client();
  if (flag("--execute")) return execute(sb);
  const rb = arg("--rollback");
  if (rb !== null) return rollback(sb, rb);
  const v = arg("--verify");
  if (v !== null) return verify(sb, v);
  return dryRun(sb);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
