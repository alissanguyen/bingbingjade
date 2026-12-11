"use client";

import Link from "next/link";
import type { OrderReviewFlags } from "@/lib/order-review";

function fmtDate(iso: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

const MATCH_LABEL: Record<string, string> = { email: "Email", address: "Shipping address", both: "Email and shipping address" };

/**
 * Warnings computed after Stripe collected the customer's details and
 * authorized payment (lib/order-review.ts). Red = blacklist match (approval
 * needs explicit confirmation, re-checked on the server). Amber = possible
 * reuse of a first-order discount (informational; approve at the existing
 * discounted price or decline).
 */
export function OrderReviewBanners({
  flags,
  acknowledgedAt,
  discountAmountCents,
}: {
  flags: OrderReviewFlags | null;
  acknowledgedAt: string | null;
  discountAmountCents: number;
}) {
  if (!flags || (flags.blacklist.length === 0 && !flags.discountAbuse)) return null;

  return (
    <div className="space-y-3 mb-5">
      {flags.blacklist.length > 0 && (
        <div role="alert" className="rounded-xl border-2 border-red-500 bg-red-50 dark:bg-red-950/40 px-4 py-4">
          <p className="text-sm font-bold uppercase tracking-wide text-red-700 dark:text-red-300">Blacklisted customer detected</p>
          <p className="mt-1 text-sm text-red-800 dark:text-red-200">
            This customer&apos;s information matches an existing blacklist record. Review the record before approving this order.
          </p>
          <ul className="mt-3 space-y-2">
            {flags.blacklist.map((m) => (
              <li key={m.restrictionId} className="rounded-lg bg-white/70 dark:bg-red-950/40 border border-red-200 dark:border-red-900 px-3 py-2 text-sm text-red-900 dark:text-red-100">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
                  <span><span className="text-red-600 dark:text-red-400">Match type:</span> {MATCH_LABEL[m.matchType] ?? m.matchType}{m.signals.some((s) => s === "phone" || s === "customer_id") ? ` (+ ${m.signals.filter((s) => s === "phone" || s === "customer_id").join(", ")})` : ""}</span>
                  <span><span className="text-red-600 dark:text-red-400">Date blacklisted:</span> {fmtDate(m.blacklistedAt)}</span>
                  <span className="sm:col-span-2"><span className="text-red-600 dark:text-red-400">Reason:</span> {m.reason || "—"}</span>
                  {m.email && <span className="sm:col-span-2"><span className="text-red-600 dark:text-red-400">Blacklisted email:</span> {m.email}</span>}
                </div>
                <Link href={`/restricted-customers?highlight=${m.restrictionId}`} className="mt-1 inline-block text-xs font-semibold text-red-700 dark:text-red-300 underline underline-offset-2">
                  Open blacklist record →
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-red-700 dark:text-red-300">
            {acknowledgedAt
              ? `Approved despite this warning on ${fmtDate(acknowledgedAt)}.`
              : "Not declined automatically. You can release the authorization, or approve after confirming."}
          </p>
        </div>
      )}

      {flags.discountAbuse && (
        <div role="status" className="rounded-xl border-2 border-amber-400 bg-amber-50 dark:bg-amber-950/30 px-4 py-4">
          <p className="text-sm font-bold uppercase tracking-wide text-amber-700 dark:text-amber-300">Potential first-order discount abuse</p>
          <p className="mt-1 text-sm text-amber-900 dark:text-amber-200">
            This customer or shipping address may be associated with a previous completed order. A shared address is a possible match, not proof.
          </p>
          <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-sm text-amber-900 dark:text-amber-100">
            <span><span className="text-amber-700 dark:text-amber-400">Current discount:</span> ${((flags.discountAbuse.discountAmountCents || discountAmountCents) / 100).toFixed(2)} ({flags.discountAbuse.discountSource})</span>
            <span><span className="text-amber-700 dark:text-amber-400">First-order discount used before:</span> {flags.discountAbuse.firstOrderDiscountPreviouslyRedeemed ? "Yes" : "No"}</span>
            {flags.discountAbuse.otherEmails.length > 0 && (
              <span className="sm:col-span-2"><span className="text-amber-700 dark:text-amber-400">Other emails at this address:</span> {flags.discountAbuse.otherEmails.join(", ")}</span>
            )}
          </div>
          <ul className="mt-2 space-y-1 text-sm">
            {flags.discountAbuse.previousOrders.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center gap-x-2 text-amber-900 dark:text-amber-100">
                <Link href={`/orders-admin/${o.id}`} className="font-semibold underline underline-offset-2">{o.orderNumber ?? o.id.slice(0, 8)}</Link>
                <span>· {fmtDate(o.createdAt)}</span>
                <span>· matched on {o.matchedOn.join(" + ")}</span>
                {o.email && <span>· {o.email}</span>}
                {o.usedFirstOrderDiscount && <span className="rounded-full bg-amber-200/70 dark:bg-amber-900/60 px-2 text-xs">used {o.discountSource} discount</span>}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">The order keeps its discounted price if approved — nothing is changed automatically.</p>
        </div>
      )}
    </div>
  );
}
