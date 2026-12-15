"use client";

import { useCallback, useEffect, useState } from "react";

type Panel = {
  customer: { customer_email: string; auth_user_id: string | null; account_status: string; account_activated_at: string | null; last_login_at: string | null; account_closed_at: string | null; first_name: string | null; last_name: string | null; profile_phone: string | null };
  overview: { eligible_order_count: number; gross_merchandise_cents: number; discount_cents: number; refund_cents: number; net_merchandise_cents: number; shipping_and_fees_cents: number; tax_cents: number; first_purchase_at: string | null; last_purchase_at: string | null } | null;
  reviews: { id: string; kind: string; status: string; created_at: string }[];
  requests: { id: string; request_type: string; status: string; created_at: string }[];
  invitations: { id: string; status: string; sent_at: string | null; created_at: string }[];
  activeSessions: number;
  audit: { id: string; action: string; created_at: string }[];
  placedForOthers: { order_number: string | null; customer_email: string | null; created_at: string }[];
  invite: { eligible: boolean; reason?: string };
};

const usd = (c: number) => (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const d = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—");
const btn = "rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50";

/** Admin-only account panel; renders nothing for partners (the API returns 401). */
export function CustomerAccountPanel({ customerId }: { customerId: string }) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [hidden, setHidden] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(`/api/admin/customer-accounts/${customerId}`, { cache: "no-store" });
    if (!res.ok) { setHidden(true); return; }
    setPanel(await res.json());
  }, [customerId]);
  useEffect(() => { load(); }, [load]);

  async function action(url: string, body: Record<string, unknown>, confirmText: string) {
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      setMsg(res.ok ? (data.result ? `Invitation: ${data.result.status}${data.result.reason ? ` (${data.result.reason})` : ""}` : "Done.") : (data.error ?? "Failed."));
      await load();
    } finally {
      setBusy(false);
    }
  }

  if (hidden || !panel) return null;
  const c = panel.customer;
  const o = panel.overview;

  return (
    <section className="max-w-6xl mx-auto px-4 sm:px-6 pt-6">
      <div className="rounded-2xl border border-emerald-100 dark:border-emerald-900/50 bg-white dark:bg-gray-900 p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Customer account</h2>
          <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${c.auth_user_id ? "bg-emerald-100 text-emerald-800" : "bg-gray-100 text-gray-500"}`}>
            {c.auth_user_id ? "Activated" : "Not activated"} · {c.account_status}
          </span>
        </div>

        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <div><dt className="text-[11px] text-gray-500">Activated</dt><dd>{d(c.account_activated_at)}</dd></div>
          <div><dt className="text-[11px] text-gray-500">Last sign-in</dt><dd>{d(c.last_login_at)}</dd></div>
          <div><dt className="text-[11px] text-gray-500">Active sessions</dt><dd>{panel.activeSessions}</dd></div>
          <div><dt className="text-[11px] text-gray-500">Profile name</dt><dd>{[c.first_name, c.last_name].filter(Boolean).join(" ") || "—"}</dd></div>
        </dl>

        {o && (
          <dl className="grid grid-cols-2 sm:grid-cols-7 gap-4 text-sm border-t border-gray-100 dark:border-gray-800 pt-4">
            <div><dt className="text-[11px] text-gray-500">Confirmed orders</dt><dd>{o.eligible_order_count}</dd></div>
            <div><dt className="text-[11px] text-gray-500">Gross merch.</dt><dd>{usd(o.gross_merchandise_cents)}</dd></div>
            <div><dt className="text-[11px] text-gray-500">Discounts</dt><dd>{usd(o.discount_cents)}</dd></div>
            <div><dt className="text-[11px] text-gray-500">Refunds</dt><dd>{usd(o.refund_cents)}</dd></div>
            <div><dt className="text-[11px] text-gray-500">Net merch.</dt><dd className="font-semibold">{usd(o.net_merchandise_cents)}</dd></div>
            <div><dt className="text-[11px] text-gray-500">Shipping & fees</dt><dd>{usd(o.shipping_and_fees_cents)}</dd></div>
            <div><dt className="text-[11px] text-gray-500">Tax</dt><dd>{usd(o.tax_cents)}</dd></div>
          </dl>
        )}

        {panel.placedForOthers.length > 0 && (
          <p className="text-xs text-gray-500">Also placed while signed in, under another checkout email: {panel.placedForOthers.map((p) => p.order_number).join(", ")}</p>
        )}

        {(panel.reviews.some((r) => r.status === "open") || panel.requests.some((r) => r.status === "open")) && (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            Open items: {[...panel.reviews.filter((r) => r.status === "open").map((r) => r.kind), ...panel.requests.filter((r) => r.status === "open").map((r) => `${r.request_type} request`)].join(", ")} — handle in Customer Accounts → Reviews &amp; requests.
          </p>
        )}

        <div className="flex flex-wrap gap-2">
          {!c.auth_user_id && (
            <button className={btn} disabled={busy || !panel.invite.eligible} title={panel.invite.reason}
              onClick={() => action("/api/admin/customer-accounts/invitations", { mode: "individual", customerId }, `Send an account invitation email to ${c.customer_email}?`)}>
              Send invitation{panel.invite.eligible ? "" : ` (${panel.invite.reason})`}
            </button>
          )}
          {panel.activeSessions > 0 && (
            <button className={btn} disabled={busy} onClick={() => action(`/api/admin/customer-accounts/${customerId}`, { action: "revoke_sessions" }, "Sign this customer out on all devices?")}>Sign out everywhere</button>
          )}
          {c.account_status === "active" ? (
            <>
              <button className={btn} disabled={busy} onClick={() => action(`/api/admin/customer-accounts/${customerId}`, { action: "restrict" }, "Restrict this account? The customer will be signed out and unable to sign in. Guest checkout is not affected.")}>Restrict</button>
              <button className={btn} disabled={busy} onClick={() => action(`/api/admin/customer-accounts/${customerId}`, { action: "close" }, "Close this account? The customer will be signed out and unable to sign in. Orders and history are kept.")}>Close account</button>
            </>
          ) : (
            <button className={btn} disabled={busy} onClick={() => action(`/api/admin/customer-accounts/${customerId}`, { action: "reopen" }, "Reopen this account?")}>Reopen account</button>
          )}
        </div>
        {msg && <p className="text-sm text-gray-700 dark:text-gray-300">{msg}</p>}

        {(panel.invitations.length > 0 || panel.audit.length > 0) && (
          <details className="text-xs text-gray-500">
            <summary className="cursor-pointer font-semibold">Invitation &amp; account history</summary>
            <ul className="mt-2 space-y-1">
              {panel.invitations.map((i) => <li key={i.id}>Invitation {i.status} · {d(i.sent_at ?? i.created_at)}</li>)}
              {panel.audit.map((a) => <li key={a.id}>{a.action.replace(/_/g, " ")} · {d(a.created_at)}</li>)}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
