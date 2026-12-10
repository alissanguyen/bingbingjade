/**
 * In-memory stand-in for the parts of supabase-js the coupon code uses, backed
 * by real rows so tests can assert on resulting state (e.g. "ends_at did not
 * change") rather than on mock call order.
 *
 * Supports: from(t).select/insert/update + eq/neq/in/is/or/order/limit,
 * maybeSingle/single/await, `{ count: "exact", head: true }`, and
 * rpc("redeem_coupon_campaign") emulating migration_137 (per-campaign lock).
 *
 * A single UPDATE is applied atomically (filter + write in one synchronous
 * step), matching Postgres semantics for a conditional UPDATE.
 */

type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;

export type FakeDb = {
  tables: Record<string, Row[]>;
  writes: { table: string; op: "insert" | "update"; values: Row }[];
  client: {
    from: (table: string) => unknown;
    rpc: (fn: string, args: Row) => Promise<{ data: unknown; error: unknown }>;
  };
};

let idSeq = 0;
const nextId = () => `id-${++idSeq}`;

function parseOr(expr: string): Filter {
  // "col.is.null,col.lt.2026-01-01T00:00:00.000Z" (ISO values contain no commas)
  const parts = expr.split(",").map((p) => {
    const [col, op, ...rest] = p.split(".");
    const val = rest.join(".");
    return (r: Row) => {
      const v = r[col];
      if (op === "is" && val === "null") return v == null;
      if (op === "lt") return v != null && String(v) < val;
      if (op === "lte") return v != null && String(v) <= val;
      if (op === "gt") return v != null && String(v) > val;
      if (op === "gte") return v != null && String(v) >= val;
      if (op === "eq") return String(v) === val;
      throw new Error(`fake: unsupported or() op ${op}`);
    };
  });
  return (r) => parts.some((f) => f(r));
}

export function createFakeDb(seed: Partial<Record<string, Row[]>> = {}): FakeDb {
  const tables: Record<string, Row[]> = {
    coupon_campaigns: [],
    coupon_redemptions: [],
    audit_logs: [],
    ...Object.fromEntries(Object.entries(seed).map(([k, v]) => [k, (v ?? []).map((r) => ({ ...r }))])),
  };
  const writes: FakeDb["writes"] = [];
  const locks = new Map<string, Promise<void>>();

  function from(table: string) {
    const filters: Filter[] = [];
    let op: "select" | "insert" | "update" = "select";
    let payload: Row | Row[] | null = null;
    let countMode = false;
    let headMode = false;
    let returning = false;

    const run = () => {
      const rows = tables[table] ?? (tables[table] = []);
      if (op === "insert") {
        const list: Row[] = (Array.isArray(payload) ? payload : [payload!]).map((p) => ({ id: nextId(), created_at: new Date().toISOString(), ...p }));
        if (table === "coupon_redemptions") {
          for (const n of list) {
            const dup = rows.some((r) => r.campaign_id === n.campaign_id && r.customer_email === n.customer_email && r.status !== "cancelled");
            if (dup) return { data: null, error: { code: "23505", message: "duplicate key" } };
          }
        }
        rows.push(...list);
        list.forEach((v) => writes.push({ table, op: "insert", values: v }));
        return { data: Array.isArray(payload) ? list : list[0], error: null };
      }
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "update") {
        for (const r of matched) Object.assign(r, payload);
        writes.push({ table, op: "update", values: { ...(payload as Row), __matched: matched.length } });
        return { data: returning ? matched.map((r) => ({ ...r })) : null, error: null };
      }
      return { data: headMode ? null : matched.map((r) => ({ ...r })), error: null, count: countMode ? matched.length : undefined };
    };

    const b: Record<string, unknown> = {
      select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
        if (op === "select") { countMode = opts?.count === "exact"; headMode = !!opts?.head; }
        else returning = true;
        return b;
      },
      insert: (v: Row | Row[]) => { op = "insert"; payload = v; return b; },
      update: (v: Row) => { op = "update"; payload = v; return b; },
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return b; },
      neq: (c: string, v: unknown) => { filters.push((r) => r[c] !== v); return b; },
      in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return b; },
      is: (c: string, v: null) => { filters.push((r) => (v === null ? r[c] == null : r[c] === v)); return b; },
      not: (c: string, o: string, v: null) => { filters.push((r) => (o === "is" && v === null ? r[c] != null : true)); return b; },
      or: (expr: string) => { filters.push(parseOr(expr)); return b; },
      lte: (c: string, v: string) => { filters.push((r) => r[c] != null && String(r[c]) <= v); return b; },
      gt: (c: string, v: string) => { filters.push((r) => r[c] != null && String(r[c]) > v); return b; },
      order: () => b,
      limit: () => b,
      maybeSingle: () => {
        const res = run() as { data: unknown; error: unknown };
        const d = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
        return Promise.resolve({ data: d, error: res.error });
      },
      single: () => {
        const res = run() as { data: unknown; error: unknown };
        const d = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
        return Promise.resolve({ data: d, error: res.error ?? (d ? null : { message: "no rows" }) });
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
    };
    return b;
  }

  /** Emulates redeem_coupon_campaign(): FOR UPDATE on the campaign row, then check + insert. */
  async function rpc(fn: string, a: Row): Promise<{ data: unknown; error: unknown }> {
    if (fn !== "redeem_coupon_campaign") return { data: null, error: { code: "PGRST202", message: `Could not find the function ${fn}` } };
    const key = String(a.p_campaign_id);
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    locks.set(key, prev.then(() => mine));
    await prev; // wait for the row lock
    try {
      // Yield so concurrent callers genuinely interleave around the lock.
      await new Promise((r) => setTimeout(r, 1));
      const campaign = tables.coupon_campaigns.find((c) => c.id === key);
      if (!campaign) return { data: null, error: { message: "COUPON_NOT_FOUND" } };
      const live = tables.coupon_redemptions.filter((r) => r.campaign_id === key && r.status !== "cancelled");
      if (a.p_enforce_limits) {
        const max = campaign.max_total_redemptions as number | null;
        if (max != null && live.length >= max) return { data: null, error: { message: "COUPON_LIMIT_REACHED" } };
        const mine = live.filter((r) => r.customer_email === a.p_customer_email).length;
        if (mine >= (campaign.max_redemptions_per_customer as number)) return { data: null, error: { message: "COUPON_CUSTOMER_LIMIT_REACHED" } };
      }
      const dup = live.some((r) => r.customer_email === a.p_customer_email);
      if (dup) return { data: null, error: { code: "23505", message: "duplicate key" } };
      const id = nextId();
      tables.coupon_redemptions.push({
        id, campaign_id: key, customer_email: a.p_customer_email, customer_id: a.p_customer_id,
        order_id: a.p_order_id, discount_amount_cents: a.p_discount_amount_cents, status: "confirmed",
        redeemed_at: new Date().toISOString(),
      });
      writes.push({ table: "coupon_redemptions", op: "insert", values: { id } });
      return { data: id, error: null };
    } finally {
      release();
    }
  }

  return { tables, writes, client: { from, rpc } };
}

/** A personal customer coupon row with sensible defaults. */
export function couponRow(over: Row = {}): Row {
  return {
    id: "coupon-1",
    code: "5YUFRXQ8",
    name: "Thank You — Test",
    discount_type: "fixed",
    discount_value: 20,
    active: true,
    starts_at: null,
    ends_at: "2026-12-11T19:56:00.000Z",
    new_customers_only: false,
    minimum_order_amount: null,
    max_redemptions_per_customer: 1,
    max_total_redemptions: 1,
    created_at: "2026-09-12T19:56:00.000Z",
    created_by: "admin",
    notes: null,
    customer_email: "buyer@example.com",
    coupon_purpose: "thank_you",
    scheduled_send_at: null,
    email_sent_at: "2026-09-12T19:56:30.000Z",
    reminder1_sent_at: null,
    reminder2_sent_at: null,
    last_email_sent_at: "2026-09-12T19:56:30.000Z",
    last_email_type: "initial",
    reminder_email_count: 0,
    expiring_soon_email_count: 0,
    email_send_lock_until: null,
    ...over,
  };
}
