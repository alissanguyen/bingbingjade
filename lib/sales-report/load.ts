/**
 * Sales & Tax Report — data loading (server only, read only).
 *
 * Pulls every record the report needs with the service-role client.
 * Nothing in this file writes to the database. Each table is paged in full
 * via fetchAllRows so CSV exports are never limited by UI pagination.
 *
 * Customer PII is not selected: no names, emails, phone numbers, street
 * lines or recipient names — only city / state / postal / country.
 */

import "server-only";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { fetchAllRows } from "@/lib/supabase-fetch-all";
import { buildReport, type RawData, type RawOrderItem, type RawLinkedPaymentIntent } from "./build";

type PgError = { message: string; code?: string } | null;

function isMissingTable(err: PgError): boolean {
  if (!err) return false;
  return err.code === "42P01" || err.code === "PGRST205" || /does not exist|schema cache/i.test(err.message);
}

/** fetchAllRows, but resolves to null instead of throwing when the table isn't installed. */
async function fetchOptional<T>(
  make: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: PgError }>
): Promise<T[] | null> {
  try {
    const probe = await make(0, 0);
    if (isMissingTable(probe.error)) return null;
    return await fetchAllRows<T>(make as never);
  } catch (err) {
    if (err instanceof Error && /does not exist|schema cache/i.test(err.message)) return null;
    throw err;
  }
}

export interface SyncInfo {
  finished_at: string | null;
  synced_through: string | null;
  status: "succeeded" | "partial";
  livemode: boolean | null;
}

export async function loadRawData(): Promise<RawData & { syncInfo: SyncInfo | null }> {
  const sb = supabaseAdmin;

  const [
    orders,
    itemsRaw,
    addresses,
    payments,
    claims,
    claimRefunds,
    claimEvents,
    returns,
    storeCredits,
    storeCreditTxns,
    sourcing,
    reservations,
    services,
    stripeTxns,
    checkoutBreakdowns,
    lastSync,
  ] = await Promise.all([
    fetchAllRows((f, t) =>
      sb.from("orders")
        .select(
          "id, order_number, created_at, status, order_status, cancellation_reason, source, currency, amount_total, " +
          "discount_amount_cents, subtotal_before_discount_cents, fee_breakdown, store_credit_used_cents, " +
          "sourcing_credit_applied, reservation_deposit_credit_cents, stripe_session_id, stripe_payment_intent_id, " +
          "capture_status, captured_at, shipping_address_id, shipping_address_json"
        )
        .order("id")
        .range(f, t)
    ),
    fetchAllRows((f, t) =>
      sb.from("order_items")
        .select("order_id, product_name, option_label, price_usd, quantity, line_total, products(sku)")
        .order("id")
        .range(f, t)
    ),
    fetchAllRows((f, t) =>
      sb.from("customer_addresses").select("id, city, state_or_region, postal_code, country").order("id").range(f, t)
    ),
    fetchAllRows((f, t) =>
      sb.from("order_payments")
        .select("id, order_id, bbj_order_code, payment_provider, payment_type, provider_transaction_id, amount_paid_usd, payment_fee_usd, currency, payment_date, payment_status, notes")
        .order("id")
        .range(f, t)
    ),
    fetchOptional((f, t) => sb.from("claims").select("id, claim_number, order_id, claim_type").order("id").range(f, t)),
    fetchOptional((f, t) =>
      sb.from("claim_refunds")
        .select("id, claim_id, order_id, method, stripe_refund_id, amount_usd, status, transaction_fee_retained_usd, reference_number, initiated_at")
        .order("id")
        .range(f, t)
    ),
    fetchOptional((f, t) =>
      sb.from("claim_financial_events")
        .select("id, claim_id, order_id, event_type, amount_usd, waived, created_at")
        .in("event_type", ["restocking_fee", "transaction_fee_retained"])
        .order("id")
        .range(f, t)
    ),
    fetchOptional((f, t) => sb.from("returns").select("order_id").order("id").range(f, t)),
    fetchOptional((f, t) =>
      sb.from("store_credits")
        .select("id, source_order_id, reason, original_amount_cents, issued_at")
        .not("source_order_id", "is", null)
        .order("id")
        .range(f, t)
    ),
    fetchOptional((f, t) =>
      sb.from("store_credit_transactions")
        .select("id, store_credit_id, order_id, transaction_type, amount_cents, reason, created_at")
        .eq("transaction_type", "restored")
        .order("id")
        .range(f, t)
    ),
    fetchOptional((f, t) =>
      sb.from("sourcing_requests").select("id, stripe_payment_intent_id").not("stripe_payment_intent_id", "is", null).order("id").range(f, t)
    ),
    fetchOptional((f, t) =>
      sb.from("reservation_deposit_payments").select("id, reservation_id, stripe_payment_intent_id").not("stripe_payment_intent_id", "is", null).order("id").range(f, t)
    ),
    fetchOptional((f, t) =>
      sb.from("service_requests").select("id, request_number, stripe_payment_intent_id").not("stripe_payment_intent_id", "is", null).order("id").range(f, t)
    ),
    fetchOptional((f, t) =>
      sb.from("stripe_balance_transactions")
        .select(
          "id, type, reporting_category, amount_cents, fee_cents, net_cents, currency, source_currency, source_amount_cents, " +
          "created_at_stripe, source_id, charge_id, payment_intent_id, refund_id, dispute_id, payment_method_type, " +
          "card_country, reason, dispute_status, livemode, description"
        )
        .order("id")
        .range(f, t)
    ),
    fetchOptional((f, t) =>
      sb.from("stripe_checkout_breakdowns")
        .select(
          "session_id, payment_intent_id, livemode, product_cents, shipping_cents, insurance_cents, customer_fee_cents, tax_cents, " +
          "promo_discount_cents, store_credit_cents, sourcing_credit_cents, reservation_deposit_cents, amount_total_cents, " +
          "ship_country, ship_state, ship_city, ship_postal, tax_detail_status, tax_taxable_amount_cents, tax_jurisdictions"
        )
        .order("session_id")
        .range(f, t)
    ),
    sb.from("sales_report_sync_runs")
      .select("finished_at, synced_through, status, livemode")
      .in("status", ["succeeded", "partial"])
      .order("finished_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const items: RawOrderItem[] = (itemsRaw as Array<Record<string, unknown>>).map((i) => {
    const prod = i.products as { sku: string | null } | Array<{ sku: string | null }> | null;
    const sku = Array.isArray(prod) ? prod[0]?.sku ?? null : prod?.sku ?? null;
    return {
      order_id: i.order_id as string,
      product_name: (i.product_name as string) ?? null,
      option_label: (i.option_label as string) ?? null,
      price_usd: i.price_usd as number | string | null,
      quantity: (i.quantity as number) ?? null,
      line_total: i.line_total as number | string | null,
      sku: sku?.trim() || null,
    };
  });

  const linked: RawLinkedPaymentIntent[] = [];
  for (const s of (sourcing ?? []) as Array<{ stripe_payment_intent_id: string }>) {
    linked.push({ payment_intent_id: s.stripe_payment_intent_id, kind: "sourcing_deposit", reference: null });
  }
  for (const r of (reservations ?? []) as Array<{ stripe_payment_intent_id: string }>) {
    linked.push({ payment_intent_id: r.stripe_payment_intent_id, kind: "reservation_deposit", reference: null });
  }
  for (const s of (services ?? []) as Array<{ stripe_payment_intent_id: string; request_number: string | null }>) {
    linked.push({ payment_intent_id: s.stripe_payment_intent_id, kind: "service_request", reference: s.request_number });
  }

  const stripeCacheAvailable = stripeTxns !== null && checkoutBreakdowns !== null;
  const lastSyncRow = isMissingTable(lastSync.error) ? null : (lastSync.data as SyncInfo | null);

  return {
    orders: orders as unknown as RawData["orders"],
    items,
    addresses: addresses as unknown as RawData["addresses"],
    payments: payments as unknown as RawData["payments"],
    claims: (claims ?? []) as RawData["claims"],
    claimRefunds: (claimRefunds ?? []) as RawData["claimRefunds"],
    claimEvents: (claimEvents ?? []) as RawData["claimEvents"],
    returnOrderIds: ((returns ?? []) as Array<{ order_id: string }>).map((r) => r.order_id),
    storeCredits: (storeCredits ?? []) as RawData["storeCredits"],
    storeCreditTxns: (storeCreditTxns ?? []) as RawData["storeCreditTxns"],
    stripeTxns: (stripeTxns ?? []) as unknown as RawData["stripeTxns"],
    checkoutBreakdowns: (checkoutBreakdowns ?? []) as unknown as RawData["checkoutBreakdowns"],
    linkedPaymentIntents: linked,
    stripeCacheAvailable,
    lastStripeSyncAt: lastSyncRow?.finished_at ?? null,
    syncInfo: lastSyncRow,
  };
}

export async function generateReport() {
  const raw = await loadRawData();
  const built = buildReport(raw);
  const livemode = process.env.NEXT_PUBLIC_CHECKOUT_MODE === "live";
  if (raw.syncInfo?.status === "partial") {
    built.warnings.unshift({
      code: "stripe_sync_partial",
      severity: "warning",
      message: `Last Stripe sync stopped early (time limit) — synced through ${raw.syncInfo.synced_through ?? "unknown"}. Click “Sync Stripe” again to continue.`,
    });
  }
  if (!livemode) {
    built.warnings.unshift({
      code: "stripe_test_mode",
      severity: "warning",
      message: "This deployment is using Stripe TEST keys (NEXT_PUBLIC_CHECKOUT_MODE is not “live”). Synced Stripe data is test data and is excluded.",
    });
  }
  return { ...built, syncInfo: raw.syncInfo, stripeCacheAvailable: raw.stripeCacheAvailable };
}
