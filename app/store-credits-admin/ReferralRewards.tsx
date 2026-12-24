"use client";

import { useEffect, useState } from "react";
import type { ReferralRow } from "@/lib/referral-admin";
import { OrderLink, Person, SelfBadge, StatusBadge } from "@/app/customers-admin/[id]/ReferralDetails";

type Balance = { id: string; name: string | null; email: string | null; balance_usd: number };

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const usd = (n: number) => `$${n.toFixed(2)}`;
const card = "bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 overflow-x-auto";
const th = "px-4 py-2.5";

/** Referral rewards for every customer: who referred whom, on which order, and balances held. */
export function ReferralRewards() {
  const [data, setData] = useState<{ referrals: ReferralRow[]; balances: Balance[] } | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    fetch("/api/admin/referrals")
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then(setData)
      .catch(() => setError(true));
  }, []);

  const total = data?.balances.reduce((s, b) => s + b.balance_usd, 0) ?? 0;

  return (
    <section className="mt-10">
      <div className="mb-1 flex items-baseline justify-between gap-4">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Referral rewards</h2>
        {data && <p className="text-sm text-gray-500 dark:text-gray-400">{data.balances.length} customers hold {usd(total)} in balances</p>}
      </div>
      <p className="mb-4 text-xs text-gray-500 dark:text-gray-400">Credit earned by referring friends. This balance is separate from the store credit codes above.</p>

      {error ? <p className="text-sm text-red-600 dark:text-red-400">Couldn&apos;t load referral rewards. Refresh to try again.</p>
        : !data ? <p className="text-sm text-gray-400">Loading…</p> : (
        <div className="space-y-6">
          <div className={card}>
            <table className="w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-900/60 text-left text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                <tr><th className={th}>Referrer</th><th className={th}>Referred</th><th className={th}>Order</th><th className={th}>Status</th><th className={th}>They saved</th><th className={th}>Reward</th><th className={th}>Date</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {data.referrals.length === 0 ? (
                  <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-400">No referrals yet.</td></tr>
                ) : data.referrals.map((r) => (
                  <tr key={r.id} className="align-top">
                    <td className="px-4 py-3"><Person p={r.referrer} /></td>
                    <td className="px-4 py-3"><Person p={r.referred} /></td>
                    <td className="px-4 py-3"><OrderLink o={r.order} /></td>
                    <td className="px-4 py-3"><span className="flex flex-wrap gap-1"><StatusBadge status={r.status} />{r.self_referral && <SelfBadge />}</span></td>
                    <td className="px-4 py-3 text-gray-600 dark:text-gray-300">{r.discount_cents != null ? usd(r.discount_cents / 100) : "—"}</td>
                    <td className="px-4 py-3 font-medium text-emerald-700 dark:text-emerald-400">{r.reward_usd != null ? usd(r.reward_usd) : "—"}</td>
                    <td className="px-4 py-3 text-gray-500 dark:text-gray-400">{fmtDate(r.credited_at ?? r.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className={card}>
            <table className="w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-900/60 text-left text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                <tr><th className={th}>Customer with a balance</th><th className={`${th} text-right`}>Balance</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {data.balances.length === 0 ? (
                  <tr><td colSpan={2} className="px-4 py-8 text-center text-gray-400">No customer holds a balance.</td></tr>
                ) : data.balances.map((b) => (
                  <tr key={b.id}>
                    <td className="px-4 py-3"><Person p={{ customer_id: b.id, name: b.name, email: b.email }} /></td>
                    <td className="px-4 py-3 text-right font-medium text-gray-900 dark:text-gray-100">{usd(b.balance_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
