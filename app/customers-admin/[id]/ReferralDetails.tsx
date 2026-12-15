"use client";

import type { CreditHistoryRow, PersonRef, ReferralRow } from "@/lib/referral-admin";

const STATUS_TONE: Record<string, string> = {
  rewarded: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
  qualified: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  pending: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400",
  cancelled: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
};
const CREDIT_TYPES: Record<string, string> = {
  referral_reward: "Referral reward",
  manual_credit: "Manual credit",
  redemption: "Used at checkout",
  reversal: "Reversal",
};

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;
const link = "text-emerald-700 dark:text-emerald-400 hover:underline";

export function Person({ p }: { p: PersonRef }) {
  const label = p.name || p.email || "Unknown";
  return (
    <span className="min-w-0">
      {p.customer_id ? <a href={`/customers-admin/${p.customer_id}`} className={`font-medium ${link}`}>{label}</a> : <span className="font-medium text-gray-800 dark:text-gray-200">{label}</span>}
      {p.name && p.email && <span className="block truncate text-[11px] text-gray-400">{p.email}</span>}
    </span>
  );
}

export function OrderLink({ o }: { o: ReferralRow["order"] }) {
  if (!o) return <span className="text-gray-400">No order linked</span>;
  return <a href={`/orders-admin/${o.id}`} className={`font-mono ${link}`}>{o.order_number ?? "Order"}</a>;
}

export function SelfBadge() {
  return (
    <span title="The referrer used their own code on their own order" className="inline-block rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-900/30 dark:text-red-400">
      Own code
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  return <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium capitalize ${STATUS_TONE[status] ?? STATUS_TONE.pending}`}>{status}</span>;
}

function ReferralItem({ r, who }: { r: ReferralRow; who: "referred" | "referrer" }) {
  return (
    <li className="rounded-lg bg-gray-50 dark:bg-gray-800/60 p-2.5 text-xs space-y-1">
      <div className="flex items-start justify-between gap-2">
        <Person p={r[who]} />
        <span className="flex shrink-0 gap-1">{r.self_referral && <SelfBadge />}<StatusBadge status={r.status} /></span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-gray-500 dark:text-gray-400">
        <span>Order <OrderLink o={r.order} /></span>
        {r.reward_usd != null && <span>Reward <span className="font-semibold text-emerald-700 dark:text-emerald-400">{usd(r.reward_usd)}</span></span>}
        {r.discount_cents != null && <span>They saved {usd(r.discount_cents / 100)}</span>}
      </div>
      <p className="text-[11px] text-gray-400">
        Referred {fmtDate(r.created_at)}{r.credited_at ? ` · credited ${fmtDate(r.credited_at)}` : ""}
      </p>
    </li>
  );
}

export function ReferralDetails({ made, referredBy, history }: {
  made: ReferralRow[] | null | undefined;
  referredBy: ReferralRow[] | null | undefined;
  history: CreditHistoryRow[] | null | undefined;
}) {
  if (made === undefined) return null; // older API response
  if (made === null || history === null) {
    return <p className="text-xs text-red-600 dark:text-red-400">Couldn&apos;t load referral details. Refresh to try again.</p>;
  }
  return (
    <div className="space-y-4">
      <section>
        <h3 className="mb-1.5 text-xs font-semibold text-gray-600 dark:text-gray-300">People they referred</h3>
        {made.length === 0 ? <p className="text-xs text-gray-400">No referrals yet.</p> : (
          <ul className="space-y-1.5">{made.map((r) => <ReferralItem key={r.id} r={r} who="referred" />)}</ul>
        )}
      </section>

      {referredBy && referredBy.length > 0 && (
        <section>
          <h3 className="mb-1.5 text-xs font-semibold text-gray-600 dark:text-gray-300">Referred by</h3>
          <ul className="space-y-1.5">{referredBy.map((r) => <ReferralItem key={r.id} r={r} who="referrer" />)}</ul>
        </section>
      )}

      <section>
        <h3 className="mb-1.5 text-xs font-semibold text-gray-600 dark:text-gray-300">Balance history</h3>
        {history!.length === 0 ? <p className="text-xs text-gray-400">No credits or uses yet.</p> : (
          <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-xs">
            {history!.map((h) => (
              <li key={h.id} className="py-2 space-y-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-gray-700 dark:text-gray-300">{CREDIT_TYPES[h.type] ?? h.type}</span>
                  <span className={`font-semibold ${h.amount_usd < 0 ? "text-gray-600 dark:text-gray-300" : "text-emerald-700 dark:text-emerald-400"}`}>
                    {h.amount_usd > 0 ? "+" : ""}{usd(h.amount_usd)}
                  </span>
                </div>
                <div className="text-gray-500 dark:text-gray-400">
                  {fmtDate(h.created_at)}
                  {h.order && <> · <OrderLink o={h.order} /></>}
                  {h.referred && <> · from <Person p={{ ...h.referred, email: h.referred.name ? null : h.referred.email }} /></>}
                </div>
                {h.notes && h.type !== "referral_reward" && <p className="text-[11px] text-gray-400">{h.notes}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
