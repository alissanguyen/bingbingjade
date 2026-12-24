import type { Metadata } from "next";
import { requireCustomer } from "@/lib/customer-platform/session";
import { getCustomerCoupons, getCustomerRewards } from "@/lib/customer-platform/account-data";
import { formatUsd } from "@/lib/customer-platform/order-view";
import { Card, CardTitle, PageHeader, WalletBadge, fmtShortDate } from "../ui";
import { CopyCode } from "./CopyCode";

export const metadata: Metadata = { title: "Rewards & Offers" };

export default async function RewardsPage() {
  const session = await requireCustomer("/account/rewards");
  const c = session.customer;
  // Read-only: nothing on this page writes to coupons, credits or ledgers.
  const [rewards, offers] = await Promise.all([
    getCustomerRewards({ id: c.id, email: c.email }),
    getCustomerCoupons({ id: c.id, email: c.email }),
  ]);
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.bingbingjade.com";

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="My Account" title="Rewards & Offers" intro="Your referral credit, store credits and personal offers, exactly as they stand today." />

      <Card>
        <CardTitle>Referral credit</CardTitle>
        <p className="text-3xl font-light text-gray-900 dark:text-gray-100">${rewards.legacyBalanceUsd.toFixed(2)}</p>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Applied automatically at checkout when you use {c.email}.</p>
        {rewards.referralCode ? (
          <div className="mt-6 space-y-4">
            <div>
              <p className="text-xs text-gray-400 dark:text-gray-500 mb-1.5">Your referral code</p>
              <CopyCode value={rewards.referralCode} />
            </div>
            <div>
              <p className="text-xs text-gray-400 dark:text-gray-500 mb-1.5">Shareable link</p>
              <CopyCode value={`${siteUrl}/?ref=${rewards.referralCode}`} small />
            </div>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              {rewards.referrals.successful} successful referral{rewards.referrals.successful === 1 ? "" : "s"} · {rewards.referrals.pending} pending
            </p>
          </div>
        ) : (
          <p className="mt-4 text-sm text-gray-500 dark:text-gray-400">Your referral code unlocks after your first piece is delivered.</p>
        )}
        {rewards.legacyHistory.length > 0 && (
          <details className="mt-6">
            <summary className="cursor-pointer text-sm font-semibold text-emerald-700 dark:text-emerald-400">Credit history</summary>
            <ul className="mt-3 divide-y divide-gray-100 dark:divide-gray-800 text-sm">
              {rewards.legacyHistory.map((h) => (
                <li key={h.id} className="flex justify-between py-2">
                  <span className="text-gray-600 dark:text-gray-300">{h.type} · {fmtShortDate(h.createdAt)}</span>
                  <span className={h.amountUsd < 0 ? "text-gray-500" : "text-emerald-700 dark:text-emerald-400"}>{formatUsd(Math.round(h.amountUsd * 100))}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      <Card>
        <CardTitle>Store credits</CardTitle>
        {rewards.storeCredits.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">You don&rsquo;t have any store credits.</p>
        ) : (
          <ul className="space-y-4">
            {rewards.storeCredits.map((sc) => (
              <li key={sc.id} className="rounded-xl border border-gray-100 dark:border-gray-800 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{sc.reasonLabel}</p>
                  <WalletBadge status={sc.status} />
                </div>
                <p className="mt-2 text-2xl font-light text-gray-900 dark:text-gray-100">
                  {formatUsd(sc.remainingCents)} <span className="text-xs text-gray-400">of {formatUsd(sc.originalCents)}</span>
                </p>
                {sc.status === "active" && <div className="mt-3"><CopyCode value={sc.code} /></div>}
                {sc.message && <p className="mt-3 text-sm text-gray-600 dark:text-gray-300 italic">&ldquo;{sc.message}&rdquo;</p>}
                <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
                  Issued {fmtShortDate(sc.issuedAt)}
                  {sc.startsAt ? ` · Valid from ${fmtShortDate(sc.startsAt)}` : ""}
                  {sc.expiresAt ? ` · ${sc.status === "expired" ? "Expired" : "Expires"} ${fmtShortDate(sc.expiresAt)}` : " · No expiration"}
                </p>
                {sc.checkoutEmail && (
                  <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
                    Issued to {sc.checkoutEmail}. To use it, enter that email at checkout.
                  </p>
                )}
                {sc.conditions.length > 0 && (
                  <ul className="mt-2 text-xs text-gray-500 dark:text-gray-400 list-disc pl-4 space-y-0.5">
                    {sc.conditions.map((t, i) => <li key={i}>{t}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardTitle>Personal offers</CardTitle>
        {offers.coupons.length === 0 && !offers.welcome ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">You don&rsquo;t have any personal offers right now.</p>
        ) : (
          <ul className="space-y-4">
            {offers.welcome && (
              <li className="rounded-xl border border-gray-100 dark:border-gray-800 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">Welcome offer · $10 off, or $20 off orders of $150+</p>
                  <WalletBadge status={offers.welcome.status} />
                </div>
                {offers.welcome.status === "active" && <div className="mt-3"><CopyCode value={offers.welcome.code} /></div>}
                <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
                  First order only
                  {offers.welcome.expiresAt ? ` · ${offers.welcome.status === "expired" ? "Expired" : "Expires"} ${fmtShortDate(offers.welcome.expiresAt)}` : ""}
                  {offers.welcome.status === "not_eligible" ? " · Already used a first-order offer or placed an order" : ""}
                </p>
              </li>
            )}
            {offers.coupons.map((cp) => (
              <li key={cp.id} className="rounded-xl border border-gray-100 dark:border-gray-800 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{cp.title} · {cp.discountLabel}</p>
                  <WalletBadge status={cp.status} />
                </div>
                {cp.status === "active" && <div className="mt-3"><CopyCode value={cp.code} /></div>}
                <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
                  Issued {fmtShortDate(cp.issuedAt)}
                  {cp.startsAt ? ` · Starts ${fmtShortDate(cp.startsAt)}` : ""}
                  {cp.expiresAt ? ` · ${cp.status === "expired" ? "Expired" : "Expires"} ${fmtShortDate(cp.expiresAt)}` : " · No expiration"}
                  {cp.minimumOrderUsd ? ` · Minimum order $${cp.minimumOrderUsd.toFixed(2)}` : ""}
                  {cp.newCustomersOnly ? " · New customers only" : ""}
                  {cp.remainingUses != null && cp.status === "active" ? ` · ${cp.remainingUses} use${cp.remainingUses === 1 ? "" : "s"} left` : ""}
                </p>
                {cp.issuedToEmail && (
                  <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">Originally sent to {cp.issuedToEmail}.</p>
                )}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">One discount per order. Eligibility is confirmed at checkout.</p>
      </Card>
    </div>
  );
}
