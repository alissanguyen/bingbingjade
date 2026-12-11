/**
 * Sales & Tax Report — Stripe sync (server only).
 *
 * Copies Stripe's own settlement ledger into the migration_133 cache tables:
 *   - balance transactions (charges, refunds, disputes, reversals, fees)
 *   - checkout-session breakdowns (+ Stripe Tax jurisdiction detail)
 *
 * Writes ONLY to stripe_balance_transactions, stripe_checkout_breakdowns and
 * sales_report_sync_runs. Never touches orders, order_payments or any other
 * existing financial record. Upserts are keyed by Stripe ids, so re-running
 * is idempotent.
 *
 * Walks forward through time in fixed windows (oldest → newest) and records
 * a high-water mark, so a sync that hits the serverless time limit is saved
 * as 'partial' and the next click resumes where it stopped.
 */

import "server-only";
import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  parseBalanceTransaction,
  parseCheckoutSession,
  summarizeTaxLineItems,
  REPORTABLE_CATEGORIES,
  type CheckoutBreakdownRow,
} from "./stripe-parse";

const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const OVERLAP_MS = 2 * 24 * 60 * 60 * 1000;
const DEFAULT_EPOCH = "2025-01-01T00:00:00Z";

export interface SyncResult {
  runId: string;
  status: "succeeded" | "partial" | "failed";
  balanceTxns: number;
  checkoutSessions: number;
  taxDetails: number;
  syncedFrom: string;
  syncedThrough: string;
  livemode: boolean;
  error?: string;
}

async function earliestOrderDate(): Promise<string> {
  const { data } = await supabaseAdmin.from("orders").select("created_at").order("created_at", { ascending: true }).limit(1).maybeSingle();
  const first = (data?.created_at as string | undefined) ?? DEFAULT_EPOCH;
  // Start a little before the first order to catch deposits / sourcing charges.
  return new Date(new Date(first).getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
}

async function resumePoint(livemode: boolean): Promise<string | null> {
  const { data } = await supabaseAdmin
    .from("sales_report_sync_runs")
    .select("synced_through")
    .in("status", ["succeeded", "partial"])
    .eq("livemode", livemode)
    .not("synced_through", "is", null)
    .order("synced_through", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data?.synced_through as string | undefined) ?? null;
}

async function upsertChunks(table: string, rows: object[], onConflict: string) {
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await supabaseAdmin.from(table).upsert(rows.slice(i, i + 200), { onConflict });
    if (error) throw new Error(`${table} upsert failed: ${error.message}`);
  }
}

async function syncBalanceTxns(gte: number, lt: number, livemode: boolean): Promise<number> {
  const rows = [];
  for await (const bt of stripe.balanceTransactions.list({
    created: { gte: Math.floor(gte / 1000), lt: Math.floor(lt / 1000) },
    limit: 100,
    expand: ["data.source"],
  })) {
    if (!REPORTABLE_CATEGORIES.has(bt.reporting_category)) continue;
    const row = parseBalanceTransaction(bt);
    rows.push({ ...row, livemode: row.livemode ?? livemode, synced_at: new Date().toISOString() });
  }
  await upsertChunks("stripe_balance_transactions", rows, "id");
  return rows.length;
}

async function fetchAllLineItems(cs: Stripe.Checkout.Session): Promise<Stripe.LineItem[]> {
  const first = cs.line_items;
  if (first && !first.has_more) return first.data;
  const all: Stripe.LineItem[] = [];
  for await (const li of stripe.checkout.sessions.listLineItems(cs.id, { limit: 100 })) all.push(li);
  return all;
}

async function captureTaxDetail(row: CheckoutBreakdownRow): Promise<boolean> {
  if (!row.tax_calculation_id) return false;
  try {
    const lines: Stripe.Tax.CalculationLineItem[] = [];
    for await (const li of stripe.tax.calculations.listLineItems(row.tax_calculation_id, { limit: 100 })) lines.push(li);
    const { taxableAmountCents, jurisdictions } = summarizeTaxLineItems(lines);
    row.tax_detail_status = "captured";
    row.tax_taxable_amount_cents = taxableAmountCents;
    row.tax_jurisdictions = jurisdictions;
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    row.tax_detail_status = code === "resource_missing" ? "expired" : "unavailable";
    return false;
  }
}

async function syncCheckoutSessions(gte: number, lt: number): Promise<{ sessions: number; taxDetails: number }> {
  const parsed: CheckoutBreakdownRow[] = [];
  for await (const cs of stripe.checkout.sessions.list({
    created: { gte: Math.floor(gte / 1000), lt: Math.floor(lt / 1000) },
    limit: 100,
    expand: ["data.line_items", "data.total_details.breakdown"],
  })) {
    if (cs.status !== "complete") continue; // expired / abandoned checkouts never collected money
    const lineItems = await fetchAllLineItems(cs);
    parsed.push(parseCheckoutSession({ ...cs, line_items: { ...(cs.line_items ?? { object: "list", url: "", has_more: false }), data: lineItems } } as Stripe.Checkout.Session));
  }
  if (parsed.length === 0) return { sessions: 0, taxDetails: 0 };

  // Keep tax detail already captured on an earlier run (Stripe expires it).
  const { data: existing } = await supabaseAdmin
    .from("stripe_checkout_breakdowns")
    .select("session_id, tax_detail_status, tax_taxable_amount_cents, tax_jurisdictions")
    .in("session_id", parsed.map((p) => p.session_id));
  const prior = new Map((existing ?? []).map((e) => [e.session_id as string, e]));

  let taxDetails = 0;
  for (const row of parsed) {
    const p = prior.get(row.session_id);
    if (p?.tax_detail_status === "captured") {
      row.tax_detail_status = "captured";
      row.tax_taxable_amount_cents = p.tax_taxable_amount_cents as number | null;
      row.tax_jurisdictions = p.tax_jurisdictions as CheckoutBreakdownRow["tax_jurisdictions"];
    } else if (row.tax_calculation_id && row.tax_cents > 0) {
      if (await captureTaxDetail(row)) taxDetails++;
    }
  }

  await upsertChunks(
    "stripe_checkout_breakdowns",
    parsed.map((r) => ({ ...r, synced_at: new Date().toISOString() })),
    "session_id"
  );
  return { sessions: parsed.length, taxDetails };
}

export async function runStripeSync(opts: { mode: "incremental" | "full"; triggeredBy: string; timeBudgetMs?: number }): Promise<SyncResult> {
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? 240_000;
  const livemode = process.env.NEXT_PUBLIC_CHECKOUT_MODE === "live";

  const resume = opts.mode === "incremental" ? await resumePoint(livemode) : null;
  const fromIso = resume
    ? new Date(new Date(resume).getTime() - OVERLAP_MS).toISOString()
    : await earliestOrderDate();

  const { data: run, error: runErr } = await supabaseAdmin
    .from("sales_report_sync_runs")
    .insert({ mode: resume ? opts.mode : "full", livemode, synced_from: fromIso, triggered_by: opts.triggeredBy })
    .select("id")
    .single();
  if (runErr || !run) throw new Error(`Could not start sync run: ${runErr?.message ?? "unknown error"} (has migration_133 been applied?)`);

  let cursor = new Date(fromIso).getTime();
  const end = Date.now();
  let balanceTxns = 0, sessions = 0, taxDetails = 0;
  let status: SyncResult["status"] = "succeeded";
  let error: string | undefined;

  try {
    while (cursor < end) {
      if (Date.now() - started > budget) { status = "partial"; break; }
      const windowEnd = Math.min(cursor + WINDOW_MS, end);
      balanceTxns += await syncBalanceTxns(cursor, windowEnd, livemode);
      const cs = await syncCheckoutSessions(cursor, windowEnd);
      sessions += cs.sessions;
      taxDetails += cs.taxDetails;
      cursor = windowEnd;
      await supabaseAdmin
        .from("sales_report_sync_runs")
        .update({ synced_through: new Date(cursor).toISOString(), balance_txns: balanceTxns, checkout_sessions: sessions, tax_details: taxDetails })
        .eq("id", run.id);
    }
  } catch (err) {
    status = "failed";
    error = err instanceof Error ? err.message : String(err);
  }

  await supabaseAdmin
    .from("sales_report_sync_runs")
    .update({
      status,
      finished_at: new Date().toISOString(),
      synced_through: new Date(cursor).toISOString(),
      balance_txns: balanceTxns,
      checkout_sessions: sessions,
      tax_details: taxDetails,
      error: error ?? null,
    })
    .eq("id", run.id);

  return {
    runId: run.id as string,
    status,
    balanceTxns,
    checkoutSessions: sessions,
    taxDetails,
    syncedFrom: fromIso,
    syncedThrough: new Date(cursor).toISOString(),
    livemode,
    error,
  };
}
