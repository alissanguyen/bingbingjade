"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

type Row = {
  id: string; customer_name: string | null; customer_email: string; account_activated: boolean; account_status: string;
  account_activated_at: string | null; last_login_at: string | null; eligible_order_count: number;
  first_purchase_at: string | null; last_purchase_at: string | null; gross_merchandise_cents: number; discount_cents: number;
  refund_cents: number; net_merchandise_cents: number; shipping_and_fees_cents: number; tax_cents: number; store_credit_balance: number | null;
};
type Counts = { customers: number; activated: number; purchasers: number; unactivatedPurchasers: number; openReviews: number; openRequests: number };

const usd = (c: number) => (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const d = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");
const input = "rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-1.5 text-sm";
const btn = "rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50";

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}

// ── Accounts & spend ────────────────────────────────────────────────────────

function AccountsTab() {
  const [rows, setRows] = useState<Row[]>([]);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [activated, setActivated] = useState("");
  const [purchases, setPurchases] = useState("");
  const [sort, setSort] = useState("net_desc");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const p = new URLSearchParams({ search, activated, purchases, sort, page: String(page), counts: counts ? "0" : "1" });
    const res = await fetch(`/api/admin/customer-accounts?${p}`, { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) setError(data.error ?? "Failed to load");
    else {
      setRows(data.rows);
      setTotal(data.total);
      if (data.counts) setCounts(data.counts);
    }
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, activated, purchases, sort, page]);

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  const pages = Math.max(1, Math.ceil(total / 50));

  return (
    <div className="space-y-4">
      {counts && (
        <div className="grid grid-cols-2 sm:grid-cols-6 gap-3">
          {[
            ["Customers", counts.customers],
            ["Activated accounts", counts.activated],
            ["With purchases", counts.purchasers],
            ["Purchasers not activated", counts.unactivatedPurchasers],
            ["Open reviews", counts.openReviews],
            ["Open requests", counts.openRequests],
          ].map(([label, n]) => (
            <div key={label as string} className="rounded-xl border border-gray-100 dark:border-gray-800 p-3">
              <p className="text-[11px] text-gray-500">{label}</p>
              <p className="text-xl font-semibold text-gray-900 dark:text-gray-100">{n}</p>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <input className={input} placeholder="Search name or email" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
        <select className={input} value={activated} onChange={(e) => { setActivated(e.target.value); setPage(1); }}>
          <option value="">All accounts</option><option value="yes">Activated</option><option value="no">Not activated</option>
        </select>
        <select className={input} value={purchases} onChange={(e) => { setPurchases(e.target.value); setPage(1); }}>
          <option value="">Any purchases</option><option value="with">With purchases</option><option value="without">Without purchases</option>
        </select>
        <select className={input} value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="net_desc">Highest net spend</option><option value="net_asc">Lowest net spend</option>
          <option value="last_purchase">Most recent purchase</option><option value="orders_desc">Most orders</option>
          <option value="activated_recent">Recently activated</option><option value="newest">Newest customer</option>
        </select>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="overflow-x-auto rounded-xl border border-gray-100 dark:border-gray-800">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 dark:bg-gray-900 text-[11px] uppercase tracking-wide text-gray-500">
            <tr>
              <th className="px-3 py-2 text-left">Customer</th><th className="px-3 py-2 text-left">Account</th>
              <th className="px-3 py-2 text-right">Orders</th><th className="px-3 py-2 text-right">Gross merch.</th>
              <th className="px-3 py-2 text-right">Discounts</th><th className="px-3 py-2 text-right">Refunds</th>
              <th className="px-3 py-2 text-right">Net merch.</th><th className="px-3 py-2 text-right">Ship/fees</th>
              <th className="px-3 py-2 text-right">Tax</th><th className="px-3 py-2 text-left">Last purchase</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
            {loading && rows.length === 0 ? (
              <tr><td colSpan={10} className="px-3 py-6 text-center text-gray-400">Loading…</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={10} className="px-3 py-6 text-center text-gray-400">No customers match.</td></tr>
            ) : rows.map((r) => (
              <tr key={r.id} className="hover:bg-gray-50/60 dark:hover:bg-gray-900/60">
                <td className="px-3 py-2">
                  <Link href={`/customers-admin/${r.id}`} className="font-medium text-gray-900 dark:text-gray-100 hover:text-emerald-700">{r.customer_name || "—"}</Link>
                  <p className="text-xs text-gray-500">{r.customer_email}</p>
                </td>
                <td className="px-3 py-2 text-xs">
                  {r.account_activated ? <span className="text-emerald-700 dark:text-emerald-400 font-semibold">Activated {d(r.account_activated_at)}</span> : <span className="text-gray-400">Not activated</span>}
                  {r.account_status !== "active" && <span className="ml-1 text-red-600 font-semibold">({r.account_status})</span>}
                </td>
                <td className="px-3 py-2 text-right">{r.eligible_order_count}</td>
                <td className="px-3 py-2 text-right">{usd(r.gross_merchandise_cents)}</td>
                <td className="px-3 py-2 text-right text-gray-500">{usd(r.discount_cents)}</td>
                <td className="px-3 py-2 text-right text-gray-500">{usd(r.refund_cents)}</td>
                <td className="px-3 py-2 text-right font-semibold">{usd(r.net_merchandise_cents)}</td>
                <td className="px-3 py-2 text-right text-gray-500">{usd(r.shipping_and_fees_cents)}</td>
                <td className="px-3 py-2 text-right text-gray-500">{usd(r.tax_cents)}</td>
                <td className="px-3 py-2 text-xs text-gray-500">{d(r.last_purchase_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-gray-400">
        Spend counts confirmed orders only (excludes unconfirmed, cancelled, refunded, authorization-only and failed payments). Net merchandise = item prices − discounts − succeeded refunds; shipping, fees and tax are shown separately.
      </p>
      <div className="flex items-center justify-between text-sm">
        <button className={btn} disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
        <span className="text-gray-500">Page {page} of {pages} · {total} customers</span>
        <button className={btn} disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
      </div>
    </div>
  );
}

// ── Reviews & requests ──────────────────────────────────────────────────────

type DupRecord = { id: string; name: string | null; email: string; createdAt: string; eligibleOrders: number; legacyCreditUsd: number; linked: boolean };
type Review = {
  id: string; kind: string; customer_id: string | null; email: string | null; details: Record<string, unknown>; status: string; created_at: string; resolution_note: string | null;
  assessment?: { classification: "formatting_only" | "possible_shared_email"; label: string; records: DupRecord[] } | null;
};
type Req = { id: string; customer_id: string; request_type: string; status: string; details: Record<string, unknown>; created_at: string; resolution_note: string | null; customers: { customer_name: string | null; customer_email: string } | null };

const REVIEW_HELP: Record<string, string> = {
  duplicate_customer_records: "Several customer records share this email. Sign-in used the record with the exactly matching email (else the oldest). Only that record's orders and credit are visible to the customer; the other records stay hidden and are never merged automatically. If the customer confirms they are theirs, consolidate them deliberately and note what you did here; otherwise leave them separate.",
  already_claimed: "This email's customer record belongs to a different sign-in identity. Sign-in was refused.",
  order_linked_to_other_customer: "An order with this checkout email belongs to a different customer record. It was NOT moved.",
  closed_account_login: "Someone signed in with the email of a closed account. Sign-in was refused.",
  restricted_account_login: "Someone signed in with the email of a restricted account. Sign-in was refused.",
  email_change_conflict: "A requested email change collides with another customer record. The change was not applied. Contact the customer; reject the request or resolve the other record first.",
};

function ReviewsTab() {
  const [status, setStatus] = useState<"open" | "all">("open");
  const [reviews, setReviews] = useState<Review[]>([]);
  const [requests, setRequests] = useState<Req[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const fetchReviews = useCallback(async (): Promise<{ reviews: Review[]; requests: Req[] } | null> => {
    const res = await fetch(`/api/admin/customer-accounts/reviews?status=${status}`, { cache: "no-store" });
    return res.ok ? res.json() : null;
  }, [status]);
  const load = useCallback(async () => {
    const data = await fetchReviews();
    if (data) { setReviews(data.reviews); setRequests(data.requests); }
  }, [fetchReviews]);
  useEffect(() => {
    let cancelled = false;
    fetchReviews().then((data) => {
      if (!cancelled && data) { setReviews(data.reviews); setRequests(data.requests); }
    });
    return () => { cancelled = true; };
  }, [fetchReviews]);

  async function act(url: string, body: Record<string, unknown>, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    const note = window.prompt("Optional note for the audit log:") ?? null;
    const r = await post(url, { ...body, note });
    setMsg(r.ok ? "Done." : (r.data.error ?? "Failed."));
    load();
  }

  return (
    <div className="space-y-8">
      <div className="flex items-center gap-3">
        <select className={input} value={status} onChange={(e) => setStatus(e.target.value as "open" | "all")}>
          <option value="open">Open only</option><option value="all">All (recent 200)</option>
        </select>
        {msg && <p className="text-sm text-gray-600 dark:text-gray-300">{msg}</p>}
      </div>

      <section>
        <h2 className="text-sm font-semibold mb-3">Customer requests</h2>
        {requests.length === 0 ? <p className="text-sm text-gray-400">None.</p> : (
          <ul className="space-y-3">
            {requests.map((r) => (
              <li key={r.id} className="rounded-xl border border-gray-100 dark:border-gray-800 p-4 text-sm">
                <div className="flex flex-wrap justify-between gap-2">
                  <p className="font-semibold">{r.request_type.replace("_", " ")} · <Link className="text-emerald-700 hover:underline" href={`/customers-admin/${r.customer_id}`}>{r.customers?.customer_name || r.customers?.customer_email}</Link></p>
                  <p className="text-xs text-gray-500">{d(r.created_at)} · {r.status}</p>
                </div>
                {typeof r.details.new_email === "string" && <p className="mt-1">Requested new email: <span className="font-mono">{r.details.new_email}</span> (current: {r.customers?.customer_email})</p>}
                {typeof r.details.message === "string" && <p className="mt-1 text-gray-600 dark:text-gray-300">“{r.details.message}”</p>}
                {r.resolution_note && <p className="mt-1 text-xs text-gray-500">Note: {r.resolution_note}</p>}
                {r.status === "open" && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {r.request_type === "email_change" && (
                      <button className={btn} onClick={() => act(`/api/admin/customer-accounts/requests/${r.id}`, { action: "apply_email_change" }, "Change this customer's sign-in email? Their sessions will be signed out. Confirm you've verified the request with the customer.")}>Apply email change</button>
                    )}
                    <button className={btn} onClick={() => act(`/api/admin/customer-accounts/requests/${r.id}`, { action: "complete" }, r.request_type === "account_deletion" ? "Mark as completed? This does NOT delete anything — complete the deletion manually first." : undefined)}>Mark completed</button>
                    <button className={btn} onClick={() => act(`/api/admin/customer-accounts/requests/${r.id}`, { action: "reject" })}>Reject</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-3">Identity reviews</h2>
        {reviews.length === 0 ? <p className="text-sm text-gray-400">None.</p> : (
          <ul className="space-y-3">
            {reviews.map((r) => (
              <li key={r.id} className="rounded-xl border border-gray-100 dark:border-gray-800 p-4 text-sm">
                <div className="flex flex-wrap justify-between gap-2">
                  <p className="font-semibold">{r.kind.replace(/_/g, " ")}</p>
                  <p className="text-xs text-gray-500">{d(r.created_at)} · {r.status}</p>
                </div>
                <p className="mt-1 text-gray-600 dark:text-gray-300">{REVIEW_HELP[r.kind] ?? ""}</p>
                <p className="mt-1 text-xs text-gray-500">
                  {r.email && <>Email: <span className="font-mono">{r.email}</span> · </>}
                  {r.customer_id && <Link className="text-emerald-700 hover:underline" href={`/customers-admin/${r.customer_id}`}>Open customer</Link>}
                </p>
                {r.assessment && (
                  <div className={`mt-2 rounded-lg p-3 text-xs ${r.assessment.classification === "formatting_only" ? "bg-gray-50 dark:bg-gray-900" : "bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200"}`}>
                    <p className="font-medium">{r.assessment.label}</p>
                    <table className="mt-2 w-full text-left">
                      <thead><tr className="text-gray-500"><th className="pr-2">Record</th><th className="pr-2">Name</th><th className="pr-2">Email as stored</th><th className="pr-2">Created</th><th className="pr-2">Purchases</th><th>Referral credit</th></tr></thead>
                      <tbody>
                        {r.assessment.records.map((x) => (
                          <tr key={x.id}>
                            <td className="pr-2"><Link className="text-emerald-700 hover:underline" href={`/customers-admin/${x.id}`}>{x.linked ? "Signed-in account" : "Other record"}</Link></td>
                            <td className="pr-2">{x.name || "—"}</td>
                            <td className="pr-2 font-mono">{JSON.stringify(x.email)}</td>
                            <td className="pr-2">{d(x.createdAt)}</td>
                            <td className="pr-2">{x.eligibleOrders}</td>
                            <td>${x.legacyCreditUsd.toFixed(2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <pre className="mt-2 max-h-32 overflow-auto rounded bg-gray-50 dark:bg-gray-900 p-2 text-[11px]">{JSON.stringify(r.details, null, 2)}</pre>
                {r.status === "open" && (
                  <div className="mt-3 flex gap-2">
                    <button className={btn} onClick={() => act(`/api/admin/customer-accounts/reviews/${r.id}`, { status: "resolved" })}>Mark resolved</button>
                    <button className={btn} onClick={() => act(`/api/admin/customer-accounts/reviews/${r.id}`, { status: "dismissed" })}>Dismiss</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// ── Invitations ─────────────────────────────────────────────────────────────

type Candidate = { id: string; customer_name: string | null; customer_email: string; eligible_order_count: number; last_purchase_at: string | null };
type Invite = { id: string; customer_id: string; email: string; status: string; sent_at: string | null; created_at: string; error: string | null; batch_id: string | null };
type Check = { customerId: string; eligible: boolean; reason: string | null };

function InvitationsTab() {
  const [state, setState] = useState<{ operational: boolean; disabledReason: string | null; maxBatchSize: number; recent: Invite[]; candidates: Candidate[] } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [preview, setPreview] = useState<string | null>(null);
  const [testTo, setTestTo] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/customer-accounts/invitations", { cache: "no-store" });
    if (res.ok) setState(await res.json());
  }, []);
  useEffect(() => { load(); }, [load]);

  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else if (n.size < (state?.maxBatchSize ?? 25)) n.add(id); return n; });

  async function run(body: Record<string, unknown>) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await post("/api/admin/customer-accounts/invitations", body);
      return r;
    } finally {
      setBusy(false);
    }
  }

  if (!state) return <p className="text-sm text-gray-400">Loading…</p>;

  return (
    <div className="space-y-8">
      <div className={`rounded-xl px-4 py-3 text-sm ${state.operational ? "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200" : "bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200"}`}>
        {state.operational
          ? "Invitations are enabled. Nothing is sent automatically — only the actions below send email."
          : `Sending is disabled: ${state.disabledReason} Preview and eligibility checks still work.`}
      </div>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">1 · Preview &amp; test</h2>
        <div className="flex flex-wrap gap-2">
          <button className={btn} disabled={busy} onClick={async () => { const r = await run({ mode: "preview" }); if (r.ok) setPreview(r.data.html); }}>Preview email</button>
          <input className={input} placeholder="Your test address" value={testTo} onChange={(e) => setTestTo(e.target.value)} />
          <button className={btn} disabled={busy || !state.operational || !testTo} onClick={async () => { const r = await run({ mode: "test", to: testTo }); setMsg(r.ok ? "Test sent." : r.data.error); }}>Send test</button>
        </div>
        {preview && <iframe title="Invitation preview" sandbox="" srcDoc={preview} className="w-full h-[520px] rounded-xl border border-gray-100 dark:border-gray-800 bg-white" />}
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">2 · Choose customers (dry run)</h2>
        <p className="text-xs text-gray-500">Unactivated customers with confirmed purchases (most recent 100). Select up to {state.maxBatchSize}, then check eligibility — unsubscribed, restricted and recently-invited customers are excluded.</p>
        <div className="max-h-80 overflow-auto rounded-xl border border-gray-100 dark:border-gray-800">
          <table className="w-full text-sm">
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {state.candidates.map((c) => (
                <tr key={c.id}>
                  <td className="px-3 py-1.5 w-8"><input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} aria-label={`Select ${c.customer_email}`} /></td>
                  <td className="px-3 py-1.5"><Link href={`/customers-admin/${c.id}`} className="hover:underline">{c.customer_name || "—"}</Link> <span className="text-xs text-gray-500">{c.customer_email}</span></td>
                  <td className="px-3 py-1.5 text-xs text-gray-500">{c.eligible_order_count} order{c.eligible_order_count === 1 ? "" : "s"} · last {d(c.last_purchase_at)}</td>
                  <td className="px-3 py-1.5 text-xs">{checks[c.id] ? (checks[c.id].eligible ? <span className="text-emerald-700">Eligible</span> : <span className="text-amber-700">{checks[c.id].reason}</span>) : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button className={btn} disabled={busy || selected.size === 0} onClick={async () => {
          const r = await run({ mode: "check", customerIds: [...selected] });
          if (r.ok) setChecks(Object.fromEntries((r.data.results as Check[]).map((x) => [x.customerId, x])));
        }}>Check eligibility ({selected.size})</button>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">3 · Send</h2>
        <p className="text-xs text-gray-500">Each send re-checks eligibility. Type <span className="font-mono">SEND {selected.size}</span> to confirm.</p>
        <div className="flex flex-wrap gap-2">
          <input className={input} value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={`SEND ${selected.size}`} />
          <button className={`${btn} border-emerald-700 text-emerald-800`} disabled={busy || !state.operational || selected.size === 0 || confirm !== `SEND ${selected.size}`} onClick={async () => {
            const r = await run({ mode: "batch", customerIds: [...selected], confirm });
            if (r.ok) {
              const res = r.data.results as { status: string }[];
              setMsg(`Sent ${res.filter((x) => x.status === "sent").length}, skipped ${res.filter((x) => x.status === "skipped").length}, failed ${res.filter((x) => x.status === "failed").length}.`);
              setSelected(new Set()); setConfirm(""); setChecks({}); load();
            } else setMsg(r.data.error);
          }}>Send invitations</button>
        </div>
        {msg && <p className="text-sm text-gray-700 dark:text-gray-300">{msg}</p>}
      </section>

      <section>
        <h2 className="text-sm font-semibold mb-3">Recent invitations</h2>
        {state.recent.length === 0 ? <p className="text-sm text-gray-400">None sent yet.</p> : (
          <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-sm">
            {state.recent.map((i) => (
              <li key={i.id} className="py-2 flex flex-wrap justify-between gap-2">
                <Link href={`/customers-admin/${i.customer_id}`} className="hover:underline">{i.email}</Link>
                <span className="text-xs text-gray-500">{i.status}{i.error ? ` (${i.error})` : ""} · {d(i.sent_at ?? i.created_at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

const TABS = [
  { key: "accounts", label: "Accounts & spend" },
  { key: "reviews", label: "Reviews & requests" },
  { key: "invitations", label: "Invitations" },
] as const;

export function AccountsAdminClient() {
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("accounts");
  return (
    <div>
      <div role="tablist" className="flex gap-1 border-b border-gray-100 dark:border-gray-800 mb-6">
        {TABS.map((t) => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
            className={`px-4 py-2 text-sm font-semibold border-b-2 -mb-px ${tab === t.key ? "border-emerald-700 text-emerald-800 dark:text-emerald-300" : "border-transparent text-gray-500 hover:text-gray-800"}`}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === "accounts" && <AccountsTab />}
      {tab === "reviews" && <ReviewsTab />}
      {tab === "invitations" && <InvitationsTab />}
    </div>
  );
}
