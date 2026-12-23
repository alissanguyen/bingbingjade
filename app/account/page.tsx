import Link from "next/link";
import Image from "next/image";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { JadeAvatar } from "@/app/components/JadeAvatar";
import { getCustomerIdentity } from "@/lib/customer-platform/identity-server";
import { PROFILE_PROMPT_DISMISSED_COOKIE } from "@/lib/customer-platform/profile-prompt";
import { ProfilePrompt } from "./ProfilePrompt";
import { customerGreetingName, requireCustomer } from "@/lib/customer-platform/session";
import { getCustomerCollection, getCustomerCoupons, getCustomerRewards, listCustomerOrders, collectionThumb } from "@/lib/customer-platform/account-data";
import { customerOrderStatus, formatUsd } from "@/lib/customer-platform/order-view";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { Badge, Card, CardTitle, EmptyState, JadePlaceholder, fmtDate, fmtShortDate } from "./ui";

export const metadata: Metadata = { title: "Overview" };

export default async function AccountDashboard({ searchParams }: { searchParams: Promise<{ welcome?: string }> }) {
  const session = await requireCustomer("/account");
  const c = session.customer;
  const { welcome } = await searchParams;

  const [orders, rewards, offers, collection, clientRow, identity] = await Promise.all([
    listCustomerOrders(c.id, 1, 3),
    getCustomerRewards({ id: c.id, email: c.email }),
    getCustomerCoupons({ id: c.id, email: c.email }),
    getCustomerCollection(c.id),
    supabaseAdmin.from("customers").select("first_paid_order_at").eq("id", c.id).maybeSingle(),
    getCustomerIdentity(c.id),
  ]);

  const name = customerGreetingName(c);
  const activeCredits = rewards.storeCredits.filter((s) => s.status === "active");
  const activeCreditCents = activeCredits.reduce((s, x) => s + x.remainingCents, 0);
  const activeOffers = offers.coupons.filter((x) => x.status === "active").length + (offers.welcome?.status === "active" ? 1 : 0);
  const profileIncomplete = !c.first_name && !c.last_name && !identity.username;
  const promptDismissed = (await cookies()).get(PROFILE_PROMPT_DISMISSED_COOKIE)?.value === "1";

  return (
    <div className="space-y-6">
      <header className="flex items-center gap-4 sm:gap-5">
        <Link href="/account/settings" aria-label="Change avatar" title="Change avatar" className="shrink-0 rounded-full">
        <JadeAvatar index={identity.avatarIndex} size={64} className="rounded-full ring-1 ring-emerald-900/10 dark:ring-emerald-200/10 w-14 h-14 sm:w-16 sm:h-16" />
        </Link>
        <div className="min-w-0">
          <p className="text-[10px] sm:text-xs font-semibold uppercase tracking-[0.2em] text-emerald-700 dark:text-emerald-400 mb-2">My Account</p>
          <h1 className="text-3xl sm:text-4xl font-light tracking-tight text-gray-900 dark:text-gray-100">
            {name ? `Welcome back, ${name}` : "Welcome back"} <span className="text-emerald-600 dark:text-emerald-400">♡</span>
          </h1>
          {identity.username && <p className="mt-1 text-sm text-emerald-700 dark:text-emerald-400">@{identity.username}</p>}
          <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">
            Member since {fmtDate(c.account_activated_at)}
            {clientRow.data?.first_paid_order_at ? ` · Client since ${fmtDate(clientRow.data.first_paid_order_at)}` : ""}
          </p>
        </div>
      </header>

      {welcome === "1" && (
        <div role="status" className="rounded-2xl border border-emerald-100 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/30 px-5 py-4 text-sm text-emerald-900 dark:text-emerald-200">
          Your account is ready. {orders.total > 0 ? "We've gathered your past orders below." : "Your pieces and rewards will appear here once you make your first purchase."}
        </div>
      )}

      {profileIncomplete && !promptDismissed && <ProfilePrompt />}

      <Card className="bg-gradient-to-br from-emerald-900 to-emerald-950 dark:from-emerald-950 dark:to-gray-950 border-emerald-900 text-white">
        <p className="text-[10px] sm:text-xs font-semibold uppercase tracking-[0.2em] text-emerald-200/80">Your Jade Rewards</p>
        <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-6">
          <div>
            <p className="text-3xl font-light">${rewards.legacyBalanceUsd.toFixed(2)}</p>
            <p className="mt-1 text-xs text-emerald-100/70">Referral credit · applied automatically at checkout</p>
          </div>
          <div>
            <p className="text-3xl font-light">{formatUsd(activeCreditCents)}</p>
            <p className="mt-1 text-xs text-emerald-100/70">Store credit available ({activeCredits.length} code{activeCredits.length === 1 ? "" : "s"})</p>
          </div>
          <div>
            <p className="text-3xl font-light">{activeOffers}</p>
            <p className="mt-1 text-xs text-emerald-100/70">Active offer{activeOffers === 1 ? "" : "s"}</p>
          </div>
        </div>
        <Link href="/account/rewards" className="inline-block mt-6 text-sm font-semibold text-white hover:underline underline-offset-2">View rewards &amp; offers &rarr;</Link>
      </Card>

      <Card>
        <CardTitle action={orders.total > 0 ? <Link href="/account/orders" className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline">All orders</Link> : undefined}>
          Recent Orders
        </CardTitle>
        {orders.orders.length === 0 ? (
          <EmptyState
            title="Your jade journey starts here."
            body="Once you make your first purchase, your pieces and rewards will appear in your account."
            cta={{ href: "/products", label: "Explore the collection" }}
          />
        ) : (
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {orders.orders.map((o) => {
              const st = customerOrderStatus(o.statusInput);
              return (
                <li key={o.id}>
                  <Link href={o.orderNumber ? `/account/orders/${o.orderNumber}` : "/account/orders"} className="flex items-center gap-4 py-3 group">
                    <div className="relative w-12 h-12 rounded-lg overflow-hidden shrink-0">
                      {o.items[0]?.thumb ? <Image src={o.items[0].thumb} alt="" fill sizes="48px" unoptimized className="object-cover" /> : <JadePlaceholder className="w-full h-full" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate group-hover:text-emerald-700 dark:group-hover:text-emerald-400">
                        {o.items[0]?.name ?? "Order"}{o.itemCount > 1 ? ` + ${o.itemCount - 1} more` : ""}
                      </p>
                      <p className="text-xs text-gray-500 dark:text-gray-400">{o.orderNumber ?? "—"} · {fmtShortDate(o.createdAt)}</p>
                    </div>
                    <Badge tone={st.tone}>{st.label}</Badge>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card>
        <CardTitle action={collection.pieces.length > 0 ? <Link href="/account/collection" className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline">View collection</Link> : undefined}>
          My Jade Collection
        </CardTitle>
        {collection.pieces.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {collection.pendingCount > 0
              ? "Your pieces will join your collection once your order is confirmed."
              : "Pieces you purchase will be kept here, even after they leave the shop."}
          </p>
        ) : (
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-3">
            {collection.pieces.slice(0, 6).map((p) => (
              <Link key={p.orderItemId} href={`/account/collection/${p.orderItemId}`} className="relative aspect-square rounded-xl overflow-hidden" aria-label={p.name}>
                {p.images[0] ? <Image src={collectionThumb(p.images[0])} alt={p.name} fill sizes="120px" unoptimized className="object-cover hover:scale-105 transition-transform duration-500" /> : <JadePlaceholder className="w-full h-full" />}
              </Link>
            ))}
          </div>
        )}
      </Card>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Link href="/account/addresses" className="rounded-2xl border border-gray-100 dark:border-gray-800 px-5 py-4 hover:border-emerald-200 dark:hover:border-emerald-900 transition-colors">
          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">My Addresses</p>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Save shipping addresses for faster checkout.</p>
        </Link>
        <Link href="/account/settings" className="rounded-2xl border border-gray-100 dark:border-gray-800 px-5 py-4 hover:border-emerald-200 dark:hover:border-emerald-900 transition-colors">
          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">Account Settings</p>
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Profile, sign-in email and privacy.</p>
        </Link>
      </div>
    </div>
  );
}
