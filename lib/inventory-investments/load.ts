/**
 * Server-side loader for Inventory Investments. The only module here that
 * does I/O: it reads the raw rows and hands them to the pure engine
 * (metrics.ts). Admin-only callers — every importer must check isAdmin()
 * first; this file uses the service-role client.
 *
 * Money events come from the Sales & Tax report engine so sales, refunds,
 * store-credit refunds, chargebacks and processing fees have one
 * definition across the admin.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { fetchAllRows } from "@/lib/supabase-fetch-all";
import { generateReport } from "@/lib/sales-report/load";
import { pacificYmd } from "@/lib/sales-report/dates";
import type { ReportWarning } from "@/lib/sales-report/types";
import { attributeToProducts, type AttributionOrderItem } from "./attribution";
import { DEFAULT_RATES, toCents } from "./money";
import { allocationInputHash, planAllocation, type AllocationUnit, type MissingPriceStrategy } from "./allocation";
import {
  aggregate, agingReport, byCategory, computeInvestments, computeItems, computeTrips,
  type ComputedItem, type InvestmentSummary, type PricingAssumptions, type RawInvBatch,
  type RawInvItem, type RawItemExpense, type RawProduct, type RawTrip, type RawTripExpense, type TripSummary,
} from "./metrics";

export const ITEM_COLUMNS =
  "id, batch_id, product_id, inventory_code, item_name, category, sourcing_trip_id, purchase_date, received_date, " +
  "country, vendor, purchase_currency, purchase_price_original, exchange_rate, actual_usd_cost, " +
  "assigned_inventory_cost_usd, item_expense_usd, manual_shared_allocation_usd, planned_retail_price_usd, " +
  "target_margin_pct, disposition, disposition_date, disposition_recovery_usd, certificate_id, notes, " +
  "archived_at, created_at, allocation_method, client_row_id";

export const BATCH_COLUMNS =
  "id, name, batch_code, vendor, country, description, sourcing_type, sourcing_trip_id, status, purchase_date, " +
  "purchase_date_end, received_date, goods_cost_usd, freight_cost_usd, insurance_cost_usd, duties_cost_usd, " +
  "certification_cost_usd, misc_cost_usd, total_batch_cost_usd, partner_payment_usd, payment_to_partner_usd, " +
  "item_count, default_currency, default_exchange_rate, shared_expense_allocation_method, notes, archived_at, created_at";

const PRODUCT_COLUMNS = "id, name, public_id, slug, status, category, price_display_usd, sale_price_usd, created_at, published_at, is_published";

export interface InvestmentSettings {
  cnyPerUsd: number;
  vndPerUsd: number;
  variableSellingPct: number;
  fixedSellingUsd: number;
}

export async function loadSettings(): Promise<InvestmentSettings> {
  const { data } = await supabaseAdmin
    .from("accounting_settings")
    .select("cny_per_usd, vnd_per_usd, default_variable_selling_pct, default_fixed_selling_usd")
    .limit(1)
    .maybeSingle();
  const row = (data ?? {}) as Record<string, number | string | null>;
  return {
    cnyPerUsd: Number(row.cny_per_usd ?? DEFAULT_RATES.CNY),
    vndPerUsd: Number(row.vnd_per_usd ?? DEFAULT_RATES.VND),
    variableSellingPct: Number(row.default_variable_selling_pct ?? 0),
    // Default item selling expense (est. shipping + packaging when sold).
    fixedSellingUsd: Number(row.default_fixed_selling_usd ?? 20),
  };
}

export function pricingFrom(s: InvestmentSettings): PricingAssumptions {
  return { variableSellingPct: s.variableSellingPct, fixedSellingCents: toCents(s.fixedSellingUsd) ?? 0 };
}

async function chunkedIn<T>(ids: string[], run: (chunk: string[]) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await run(ids.slice(i, i + 200));
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
  }
  return out;
}

export interface InvestmentDataset {
  today: string;
  settings: InvestmentSettings;
  batches: RawInvBatch[];
  trips: RawTrip[];
  tripExpenses: RawTripExpense[];
  items: ComputedItem[];
  investments: InvestmentSummary[];
  tripSummaries: TripSummary[];
  warnings: ReportWarning[];
  lastStripeSyncAt: string | null;
}

/**
 * Load and compute everything. Archived batches/items are kept (history is
 * never dropped) and flagged so callers can hide them.
 */
export async function loadInvestmentDataset(): Promise<InvestmentDataset> {
  const sb = supabaseAdmin;
  const [items, batches, trips, tripExpenses, expenses, settings] = await Promise.all([
    fetchAllRows<RawInvItem>((f, t) => sb.from("inventory_batch_items").select(ITEM_COLUMNS).order("created_at").range(f, t) as never),
    fetchAllRows<RawInvBatch>((f, t) => sb.from("inventory_batches").select(BATCH_COLUMNS).order("created_at", { ascending: false }).range(f, t) as never),
    fetchAllRows<RawTrip>((f, t) => sb.from("sourcing_trips").select("id, name, trip_code, start_date, end_date, countries, status, archived_at, cities, description, notes").order("start_date", { ascending: false }).range(f, t) as never),
    fetchAllRows<RawTripExpense>((f, t) => sb.from("business_expenses").select("id, sourcing_trip_id, expense_date, amount_usd, deductible_amount_usd, trip_expense_type, vendor, notes, business_use_percent, category").not("sourcing_trip_id", "is", null).range(f, t) as never),
    fetchAllRows<RawItemExpense>((f, t) => sb.from("inventory_item_expenses").select("item_id, classification, amount_usd").range(f, t) as never),
    loadSettings(),
  ]);

  const productIds = [...new Set(items.map((i) => i.product_id).filter((x): x is string => !!x))];
  const [products, orderItems, report] = await Promise.all([
    // Base selling prices (migration_140) weight proportional allocation; fall back without them.
    chunkedIn<RawProduct>(productIds, (ids) => sb.from("products").select(`${PRODUCT_COLUMNS}, base_price_usd, sale_base_price_usd`).in("id", ids) as never)
      .catch(() => chunkedIn<RawProduct>(productIds, (ids) => sb.from("products").select(PRODUCT_COLUMNS).in("id", ids) as never)),
    chunkedIn<{ order_id: string }>(productIds, (ids) => sb.from("order_items").select("order_id").in("product_id", ids) as never),
    productIds.length > 0 ? generateReport() : Promise.resolve(null),
  ]);

  // All lines of every order that contains an investment product — the
  // other lines are needed so multi-item orders split correctly.
  const orderIds = [...new Set(orderItems.map((o) => o.order_id))];
  // Pricing snapshot columns (migration_140) give adjusted revenue; without
  // them every line counts as base (adjusted = actual).
  const LINE_COLUMNS = "order_id, product_id, line_total, price_usd, quantity";
  const allLines = await chunkedIn<AttributionOrderItem>(orderIds, (ids) =>
    sb.from("order_items").select(`${LINE_COLUMNS}, pricing_retail_price_usd, pricing_base_price_usd, pricing_basis`).in("order_id", ids) as never
  ).catch(() => chunkedIn<AttributionOrderItem>(orderIds, (ids) =>
    sb.from("order_items").select(LINE_COLUMNS).in("order_id", ids) as never
  ));
  const ordersWithInvestments = new Set(orderIds);
  const rows = (report?.rows ?? []).filter((r) => r.orderId && ordersWithInvestments.has(r.orderId));
  const attribution = attributeToProducts(rows, allLines, new Set(productIds));

  await attachAllocationInfo(batches, items, products);

  const today = pacificYmd(new Date());
  const pricing = pricingFrom(settings);
  const computed = computeItems({ items, batches, products, expenses, attribution, pricing, today });
  const investments = computeInvestments(batches, computed, pricing, today);
  const tripSummaries = computeTrips(trips, investments, computed, tripExpenses, today);

  return {
    today,
    settings,
    batches,
    trips,
    tripExpenses,
    items: computed,
    investments,
    tripSummaries,
    warnings: (report?.warnings ?? []).filter((w) => w.severity !== "info"),
    lastStripeSyncAt: report?.syncInfo?.finished_at ?? null,
  };
}

export { aggregate, agingReport, byCategory };


/**
 * Attach each supplier batch's allocation quality (status, completeness,
 * estimated references, unrecorded units, recalc-recommended) using the same
 * planner as the "Calculate Allocated Cost" preview. Tolerant: before
 * migration_136 is applied, batches simply carry no allocation info.
 */
async function attachAllocationInfo(batches: RawInvBatch[], items: RawInvItem[], products: RawProduct[]): Promise<void> {
  const supplier = batches.filter((b) => b.sourcing_type !== "self_sourced_batch");
  if (!supplier.length) return;
  const ids = supplier.map((b) => b.id);
  const [{ data: metas, error: e1 }, { data: extra, error: e2 }] = await Promise.all([
    supabaseAdmin.from("inventory_batches").select("id, allocation_status, missing_price_strategy, default_reference_price_usd, allocation_calculated_at, allocation_input_hash").in("id", ids),
    supabaseAdmin.from("inventory_batch_items").select("id, allocation_reference_price_usd, original_reference_price_usd, allocation_locked").in("batch_id", ids).is("archived_at", null),
  ]);
  if (e1 || e2 || !metas) return;
  const metaById = new Map(metas.map((m) => [m.id as string, m]));
  const extraById = new Map((extra ?? []).map((x) => [x.id as string, x]));
  const productById = new Map(products.map((p) => [p.id, p]));
  for (const b of supplier) {
    const m = metaById.get(b.id);
    if (!m) continue;
    const rows = items.filter((i) => i.batch_id === b.id && !i.archived_at);
    const units: AllocationUnit[] = rows.map((r) => {
      const p = r.product_id ? productById.get(r.product_id) : undefined;
      const x = extraById.get(r.id);
      return {
        id: r.id, label: r.item_name ?? r.id, certificateId: r.certificate_id, productName: p?.name ?? null,
        method: (r as unknown as { allocation_method?: string }).allocation_method ?? "proportional",
        assignedCents: toCents(r.assigned_inventory_cost_usd) ?? 0, locked: !!x?.allocation_locked, sold: p?.status === "sold",
        manualReferenceCents: toCents(x?.allocation_reference_price_usd), originalReferenceCents: toCents(x?.original_reference_price_usd),
        // Preserved base selling price, not the buffered retail price: the
        // embedded buffer and rounding must not distort relative cost weights.
        listPriceCents: toCents(p?.base_price_usd ?? p?.price_display_usd), plannedRetailCents: toCents(r.planned_retail_price_usd),
        currentPriceCents: null, sellingExpenseCents: toCents(r.item_expense_usd) ?? 0,
      };
    });
    const total = toCents(b.total_batch_cost_usd) ?? 0;
    const settings = {
      totalCents: total, purchasedUnits: Math.max(b.item_count ?? 0, units.length),
      strategy: (m.missing_price_strategy ?? "average") as MissingPriceStrategy,
      defaultReferenceCents: toCents(m.default_reference_price_usd), recalculateSold: false,
    };
    const plan = planAllocation(units, settings);
    const allocated = units.reduce((t, u) => t + u.assignedCents, 0);
    b.allocation = {
      status: m.allocation_status ?? "unallocated",
      completionPct: total > 0 ? (allocated / total) * 100 : null,
      estimatedReferenceCount: plan.estimatedReferenceCount,
      knownReferenceCount: plan.knownReferenceCount,
      manualCount: plan.manualCount,
      unrecordedUnits: plan.unrecordedUnits,
      recalcRecommended: m.allocation_status !== "locked" && m.allocation_status !== "finalized" && (m.allocation_input_hash ? m.allocation_input_hash !== allocationInputHash(units, settings) : units.length > 0 && allocated !== total),
      calculatedAt: m.allocation_calculated_at ?? null,
    };
  }
}
