/**
 * Admin-only, read-only views of referral rewards: who referred whom, on which
 * order, and the store credit balance history behind each customer's balance.
 * Reads the existing tables (referrals, store_credit_ledger, orders,
 * customers); changes nothing.
 */
import { supabaseAdmin } from "@/lib/supabase-admin";

export interface PersonRef { customer_id: string | null; name: string | null; email: string | null }
export interface OrderRef { id: string; order_number: string | null; order_status: string | null; amount_total: number | null; currency: string | null }

export interface ReferralRow {
  id: string;
  status: string;
  referral_code: string;
  created_at: string;
  credited_at: string | null;
  /** What the referred customer saved on their order. */
  discount_cents: number | null;
  /** Store credit paid to the referrer for this referral (sum of its ledger rows). */
  reward_usd: number | null;
  referrer: PersonRef;
  referred: PersonRef;
  order: OrderRef | null;
  /** The referrer used their own code (same customer or same email). */
  self_referral: boolean;
}

export interface CreditHistoryRow {
  id: string;
  type: string;
  amount_usd: number;
  notes: string | null;
  created_at: string;
  order: OrderRef | null;
  /** For referral rewards: the customer whose order earned it. */
  referred: PersonRef | null;
}

const REFERRAL_COLS = "id, status, referral_code, referrer_customer_id, referred_customer_email, referred_order_id, discount_amount_cents, credited_at, created_at";
const ORDER_COLS = "id, order_number, order_status, amount_total, currency, customer_id";

type RawReferral = {
  id: string; status: string; referral_code: string; referrer_customer_id: string; referred_customer_email: string;
  referred_order_id: string | null; discount_amount_cents: number | null; credited_at: string | null; created_at: string;
};
type RawOrder = OrderRef & { customer_id: string | null };
type RawCustomer = { id: string; customer_name: string | null; customer_email: string | null };

const uniq = <T,>(xs: (T | null | undefined)[]) => [...new Set(xs.filter((x): x is T => x != null))];
const norm = (e: string | null | undefined) => (e ?? "").trim().toLowerCase();

async function ordersById(ids: string[]): Promise<Map<string, RawOrder>> {
  if (!ids.length) return new Map();
  const { data, error } = await supabaseAdmin.from("orders").select(ORDER_COLS).in("id", ids);
  if (error) throw new Error(error.message);
  return new Map(((data ?? []) as RawOrder[]).map((o) => [o.id, o]));
}

async function customersBy(ids: string[], emails: string[]): Promise<{ byId: Map<string, RawCustomer>; byEmail: Map<string, RawCustomer> }> {
  const [a, b] = await Promise.all([
    ids.length ? supabaseAdmin.from("customers").select("id, customer_name, customer_email").in("id", ids) : Promise.resolve({ data: [], error: null }),
    emails.length ? supabaseAdmin.from("customers").select("id, customer_name, customer_email").in("customer_email", emails) : Promise.resolve({ data: [], error: null }),
  ]);
  if (a.error || b.error) throw new Error((a.error ?? b.error)!.message);
  const all = [...((a.data ?? []) as RawCustomer[]), ...((b.data ?? []) as RawCustomer[])];
  return {
    byId: new Map(all.map((c) => [c.id, c])),
    byEmail: new Map(all.filter((c) => c.customer_email).map((c) => [norm(c.customer_email), c])),
  };
}

const order = (o: RawOrder | undefined): OrderRef | null =>
  o ? { id: o.id, order_number: o.order_number, order_status: o.order_status, amount_total: o.amount_total, currency: o.currency } : null;
const person = (c: RawCustomer | undefined, email: string | null = null): PersonRef =>
  ({ customer_id: c?.id ?? null, name: c?.customer_name ?? null, email: c?.customer_email ?? email });

/** Fill in people, orders and reward amounts for raw referral rows. */
async function enrich(rows: RawReferral[]): Promise<ReferralRow[]> {
  if (!rows.length) return [];
  const [orders, ledger] = await Promise.all([
    ordersById(uniq(rows.map((r) => r.referred_order_id))),
    supabaseAdmin.from("store_credit_ledger").select("referral_id, amount").eq("type", "referral_reward").in("referral_id", rows.map((r) => r.id)),
  ]);
  if (ledger.error) throw new Error(ledger.error.message);
  const rewards = new Map<string, number>();
  for (const l of (ledger.data ?? []) as { referral_id: string; amount: number | string }[]) {
    rewards.set(l.referral_id, Math.round(((rewards.get(l.referral_id) ?? 0) + Number(l.amount)) * 100) / 100);
  }
  const people = await customersBy(
    uniq([...rows.map((r) => r.referrer_customer_id), ...[...orders.values()].map((o) => o.customer_id)]),
    uniq(rows.map((r) => norm(r.referred_customer_email))),
  );
  return rows.map((r) => {
    const o = r.referred_order_id ? orders.get(r.referred_order_id) : undefined;
    // The order's own customer is the surest match; fall back to the email used.
    const referred = (o?.customer_id && people.byId.get(o.customer_id)) || people.byEmail.get(norm(r.referred_customer_email));
    const referrer = person(people.byId.get(r.referrer_customer_id));
    const referredPerson = person(referred || undefined, r.referred_customer_email);
    const self = (!!referrer.customer_id && referrer.customer_id === referredPerson.customer_id)
      || (!!referrer.email && norm(referrer.email) === norm(r.referred_customer_email));
    return {
      id: r.id, status: r.status, referral_code: r.referral_code, created_at: r.created_at, credited_at: r.credited_at,
      discount_cents: r.discount_amount_cents, reward_usd: rewards.get(r.id) ?? null,
      referrer, referred: referredPerson, order: order(o), self_referral: self,
    };
  });
}

/** Every referral, newest first (capped). */
export async function listReferrals(limit = 500): Promise<ReferralRow[]> {
  const { data, error } = await supabaseAdmin.from("referrals").select(REFERRAL_COLS).order("created_at", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return enrich((data ?? []) as RawReferral[]);
}

/** Referrals this customer made, and the referral (if any) that brought them in. */
export async function customerReferrals(customerId: string, emails: string[], orderIds: string[]): Promise<{ made: ReferralRow[]; referredBy: ReferralRow[] }> {
  const mails = uniq(emails.map(norm)).filter(Boolean);
  const [made, byEmail, byOrder] = await Promise.all([
    supabaseAdmin.from("referrals").select(REFERRAL_COLS).eq("referrer_customer_id", customerId).order("created_at", { ascending: false }),
    mails.length ? supabaseAdmin.from("referrals").select(REFERRAL_COLS).in("referred_customer_email", mails) : Promise.resolve({ data: [], error: null }),
    orderIds.length ? supabaseAdmin.from("referrals").select(REFERRAL_COLS).in("referred_order_id", orderIds) : Promise.resolve({ data: [], error: null }),
  ]);
  const err = made.error ?? byEmail.error ?? byOrder.error;
  if (err) throw new Error(err.message);
  const inbound = new Map<string, RawReferral>();
  for (const r of [...((byEmail.data ?? []) as RawReferral[]), ...((byOrder.data ?? []) as RawReferral[])]) inbound.set(r.id, r);
  const [m, b] = await Promise.all([enrich((made.data ?? []) as RawReferral[]), enrich([...inbound.values()])]);
  return { made: m, referredBy: b };
}

/** The ledger behind customers.store_credit_balance, newest first. */
export async function creditHistory(customerId: string): Promise<CreditHistoryRow[]> {
  const { data, error } = await supabaseAdmin.from("store_credit_ledger")
    .select("id, type, amount, notes, created_at, order_id, referral_id")
    .eq("customer_id", customerId).order("created_at", { ascending: false }).limit(200);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { id: string; type: string; amount: number | string; notes: string | null; created_at: string; order_id: string | null; referral_id: string | null }[];
  const refIds = uniq(rows.map((r) => r.referral_id));
  const refs = refIds.length ? await supabaseAdmin.from("referrals").select(REFERRAL_COLS).in("id", refIds) : { data: [], error: null };
  if (refs.error) throw new Error(refs.error.message);
  const enriched = new Map((await enrich((refs.data ?? []) as RawReferral[])).map((r) => [r.id, r]));
  const orders = await ordersById(uniq(rows.map((r) => r.order_id)));
  return rows.map((r) => ({
    id: r.id, type: r.type, amount_usd: Number(r.amount), notes: r.notes, created_at: r.created_at,
    order: order(r.order_id ? orders.get(r.order_id) : undefined),
    referred: r.referral_id ? enriched.get(r.referral_id)?.referred ?? null : null,
  }));
}

/** Customers holding a referral/store credit balance, largest first. */
export async function customersWithBalance(limit = 500): Promise<{ id: string; name: string | null; email: string | null; balance_usd: number }[]> {
  const { data, error } = await supabaseAdmin.from("customers").select("id, customer_name, customer_email, store_credit_balance")
    .gt("store_credit_balance", 0).order("store_credit_balance", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return ((data ?? []) as (RawCustomer & { store_credit_balance: number | string })[])
    .map((c) => ({ id: c.id, name: c.customer_name, email: c.customer_email, balance_usd: Number(c.store_credit_balance) }));
}
