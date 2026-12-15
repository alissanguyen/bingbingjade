import Link from "next/link";
import Image from "next/image";
import type { Metadata } from "next";
import { requireCustomer } from "@/lib/customer-platform/session";
import { listCustomerOrders } from "@/lib/customer-platform/account-data";
import { customerOrderStatus, customerPaymentStatus, formatUsd } from "@/lib/customer-platform/order-view";
import { Badge, EmptyState, JadePlaceholder, PageHeader, fmtDate } from "../ui";

export const metadata: Metadata = { title: "My Orders" };

const PAGE_SIZE = 10;

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const session = await requireCustomer("/account/orders");
  const { page: pageRaw } = await searchParams;
  const page = Math.max(1, Math.min(1000, Number.parseInt(pageRaw ?? "1", 10) || 1));
  const { orders, total } = await listCustomerOrders(session.customer.id, page, PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div>
      <PageHeader eyebrow="My Account" title="My Orders" intro="Every order placed with your email, including cancelled and refunded ones, with the prices you actually paid." />

      {orders.length === 0 ? (
        <EmptyState
          title="No orders yet"
          body="Your jade journey starts here. Once you make your first purchase, your pieces and rewards will appear in your account."
          cta={{ href: "/products", label: "Explore the collection" }}
        />
      ) : (
        <ul className="space-y-4">
          {orders.map((o) => {
            const st = customerOrderStatus(o.statusInput);
            return (
              <li key={o.id} className="rounded-2xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{o.orderNumber ?? "Order"}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Placed {fmtDate(o.createdAt)} · {customerPaymentStatus(o.statusInput)}</p>
                  </div>
                  <div className="flex items-center gap-3">
                    <Badge tone={st.tone}>{st.label}</Badge>
                    <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{formatUsd(o.amountTotalCents)}</span>
                  </div>
                </div>
                <div className="mt-4 flex items-center gap-3">
                  {o.items.map((i) => (
                    <div key={i.id} className="relative w-14 h-14 rounded-lg overflow-hidden shrink-0" title={i.name}>
                      {i.thumb ? <Image src={i.thumb} alt={i.name} fill sizes="56px" unoptimized loading="lazy" className="object-cover" /> : <JadePlaceholder className="w-full h-full" />}
                    </div>
                  ))}
                  <p className="text-sm text-gray-600 dark:text-gray-300 min-w-0 truncate">
                    {o.items.map((i) => i.name).join(", ")}
                    {o.itemCount > o.items.length ? ` + ${o.itemCount - o.items.length} more` : ""}
                  </p>
                </div>
                {o.orderNumber && (
                  <div className="mt-4">
                    <Link href={`/account/orders/${o.orderNumber}`} className="text-sm font-semibold text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2">
                      View order details &rarr;
                    </Link>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {pages > 1 && (
        <nav aria-label="Order pages" className="mt-8 flex items-center justify-between text-sm">
          {page > 1 ? <Link href={`/account/orders?page=${page - 1}`} className="text-emerald-700 dark:text-emerald-400 hover:underline">&larr; Newer</Link> : <span />}
          <span className="text-gray-500 dark:text-gray-400">Page {page} of {pages}</span>
          {page < pages ? <Link href={`/account/orders?page=${page + 1}`} className="text-emerald-700 dark:text-emerald-400 hover:underline">Older &rarr;</Link> : <span />}
        </nav>
      )}
    </div>
  );
}
