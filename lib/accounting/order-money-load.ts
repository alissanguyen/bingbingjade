/**
 * Server loader for the order money model (read only). Pages every table in
 * full so totals are never cut off by Supabase's 1,000-row default.
 */
import "server-only";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { fetchAllRows } from "@/lib/supabase-fetch-all";
import {
  analyzeOrderMoney,
  type MoneyOrder, type MoneyPayment, type MoneyClaimRefund,
  type MoneyStoreCredit, type MoneyCreditTxn, type MoneyStripeTxn,
  type OrderMoneyAnalysis,
} from "./order-money";

async function optional<T>(p: Promise<T[]>): Promise<T[] | null> {
  try { return await p; } catch { return null; }
}

export async function loadOrderMoneyAnalysis(): Promise<OrderMoneyAnalysis> {
  const sb = supabaseAdmin;
  const [orders, payments, claimRefunds, storeCredits, creditTxns, stripeTxns] = await Promise.all([
    fetchAllRows<MoneyOrder>((f, t) => sb.from("orders")
      .select("id, order_number, order_status, status, amount_total, store_credit_used_cents, created_at, stripe_payment_intent_id")
      .order("id").range(f, t) as never),
    fetchAllRows<MoneyPayment>((f, t) => sb.from("order_payments")
      .select("order_id, amount_paid_usd, payment_status, payment_type, payment_date")
      .order("id").range(f, t) as never),
    fetchAllRows<MoneyClaimRefund>((f, t) => sb.from("claim_refunds")
      .select("order_id, amount_usd, status, initiated_at")
      .order("id").range(f, t) as never),
    fetchAllRows<MoneyStoreCredit>((f, t) => sb.from("store_credits")
      .select("id, source_order_id, reason, original_amount_cents, remaining_amount_cents, status, issued_at")
      .order("id").range(f, t) as never),
    fetchAllRows<MoneyCreditTxn>((f, t) => sb.from("store_credit_transactions")
      .select("store_credit_id, order_id, transaction_type, amount_cents, created_at")
      .order("id").range(f, t) as never),
    optional(fetchAllRows<MoneyStripeTxn>((f, t) => sb.from("stripe_balance_transactions")
      .select("payment_intent_id, reporting_category, amount_cents, created_at_stripe")
      .not("payment_intent_id", "is", null)
      .order("id").range(f, t) as never)),
  ]);
  return analyzeOrderMoney({ orders, payments, claimRefunds, storeCredits, creditTxns, stripeTxns });
}
