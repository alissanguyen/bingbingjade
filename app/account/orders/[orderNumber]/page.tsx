import Link from "next/link";
import Image from "next/image";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { requireCustomer } from "@/lib/customer-platform/session";
import { getCustomerOrder } from "@/lib/customer-platform/account-data";
import {
  customerOrderStatus,
  customerPaymentStatus,
  formatUsd,
  lineTotalCents,
  orderMoneyBreakdown,
  type OrderMoneyInput,
} from "@/lib/customer-platform/order-view";
import { Badge, Card, CardTitle, JadePlaceholder, PageHeader, fmtDate, fmtShortDate } from "../../ui";

export const metadata: Metadata = { title: "Order details" };

function trackingHref(carrier: string | null, tracking: string | null, custom: string | null): string | null {
  if (custom) return custom.startsWith("http") ? custom : `https://${custom}`;
  if (!tracking) return null;
  const c = (carrier ?? "").toLowerCase();
  const t = encodeURIComponent(tracking);
  if (c === "ups") return `https://www.ups.com/track?tracknum=${t}`;
  if (c === "fedex") return `https://www.fedex.com/fedextrack/?trknbr=${t}`;
  if (c === "usps") return `https://tools.usps.com/go/TrackAction?tLabels=${t}`;
  return null;
}

export default async function OrderDetailPage({ params }: { params: Promise<{ orderNumber: string }> }) {
  const session = await requireCustomer("/account/orders");
  const { orderNumber } = await params;
  // Ownership is enforced in the query: someone else's order number simply 404s.
  const detail = await getCustomerOrder(session.customer.id, decodeURIComponent(orderNumber));
  if (!detail) notFound();

  const { order, items, shipping, shipments, refundedCents } = detail;
  const statusInput = { order_status: order.order_status, status: order.status, capture_status: order.capture_status, cancellation_reason: order.cancellation_reason };
  const st = customerOrderStatus(statusInput);
  const money = orderMoneyBreakdown(order as unknown as OrderMoneyInput, items.map((i) => ({ price_usd: i.priceUsd, quantity: i.quantity })), refundedCents);

  return (
    <div className="space-y-6">
      <div>
        <Link href="/account/orders" className="text-xs text-gray-500 dark:text-gray-400 hover:text-emerald-700 dark:hover:text-emerald-400">&larr; All orders</Link>
      </div>
      <PageHeader eyebrow={`Order ${order.order_number}`} title={fmtDate(order.created_at)} intro={st.detail} />

      <div className="flex flex-wrap items-center gap-3 -mt-4">
        <Badge tone={st.tone}>{st.label}</Badge>
        <span className="text-sm text-gray-500 dark:text-gray-400">{customerPaymentStatus(statusInput)}</span>
        {order.order_number && (
          <Link href={`/orders/${order.order_number}`} className="text-sm font-semibold text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2">Track progress &rarr;</Link>
        )}
      </div>

      <Card>
        <CardTitle>Pieces</CardTitle>
        <ul className="divide-y divide-gray-100 dark:divide-gray-800">
          {items.map((i) => (
            <li key={i.id} className="flex items-center gap-4 py-3">
              <div className="relative w-16 h-16 rounded-lg overflow-hidden shrink-0">
                {i.thumb ? <Image src={i.thumb} alt={i.name} fill sizes="64px" unoptimized className="object-cover" /> : <JadePlaceholder className="w-full h-full" />}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{i.name}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {i.option ? `${i.option} · ` : ""}Qty {i.quantity}
                  {i.returned ? " · Returned" : i.returnInProgress ? " · Return in progress" : ""}
                </p>
              </div>
              <p className="text-sm text-gray-900 dark:text-gray-100">{formatUsd(lineTotalCents({ price_usd: i.priceUsd, quantity: i.quantity }))}</p>
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <CardTitle>Payment summary</CardTitle>
        <dl className="space-y-2 text-sm">
          {money.lines.map((l) => (
            <div key={l.key} className="flex justify-between gap-4">
              <dt className="text-gray-500 dark:text-gray-400">{l.label}</dt>
              <dd className={l.cents < 0 ? "text-emerald-700 dark:text-emerald-400" : "text-gray-900 dark:text-gray-100"}>{formatUsd(l.cents)}</dd>
            </div>
          ))}
          <div className="flex justify-between gap-4 border-t border-gray-100 dark:border-gray-800 pt-2 font-semibold">
            <dt className="text-gray-900 dark:text-gray-100">Order total</dt>
            <dd className="text-gray-900 dark:text-gray-100">{formatUsd(money.totalCents)}</dd>
          </div>
          {money.tenders.map((t) => (
            <div key={t.key} className="flex justify-between gap-4">
              <dt className="text-gray-500 dark:text-gray-400">{t.label}</dt>
              <dd className="text-emerald-700 dark:text-emerald-400">{formatUsd(t.cents)}</dd>
            </div>
          ))}
          {money.charged.cents != null && (
            <div className="flex justify-between gap-4">
              <dt className="text-gray-500 dark:text-gray-400">{money.charged.label}</dt>
              <dd className="text-gray-900 dark:text-gray-100">{formatUsd(money.charged.cents)}</dd>
            </div>
          )}
          {money.refundedCents > 0 && (
            <div className="flex justify-between gap-4">
              <dt className="text-gray-500 dark:text-gray-400">Refunded</dt>
              <dd className="text-gray-900 dark:text-gray-100">{formatUsd(-money.refundedCents)}</dd>
            </div>
          )}
        </dl>
        <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">Prices shown are what you paid at the time of purchase.</p>
      </Card>

      {shipments.length > 0 && (
        <Card>
          <CardTitle>Shipping</CardTitle>
          <ul className="space-y-3 text-sm">
            {shipments.map((s, idx) => {
              const href = trackingHref(s.carrier, s.tracking_number, s.tracking_url);
              return (
                <li key={idx} className="text-gray-700 dark:text-gray-300">
                  <span className="font-medium">{s.carrier ? s.carrier.toUpperCase() : "Shipment"}</span>
                  {s.tracking_number ? ` · ${s.tracking_number}` : ""}
                  {s.shipped_at ? ` · Shipped ${fmtShortDate(s.shipped_at)}` : ""}
                  {s.delivered_at ? ` · Delivered ${fmtShortDate(s.delivered_at)}` : ""}
                  {href && (
                    <a href={href} target="_blank" rel="noopener noreferrer" className="ml-2 text-emerald-700 dark:text-emerald-400 hover:underline">Track &rarr;</a>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {shipping && (
        <Card>
          <CardTitle>Shipped to</CardTitle>
          <address className="not-italic text-sm text-gray-700 dark:text-gray-300 leading-relaxed">
            {shipping.name && <>{shipping.name}<br /></>}
            {shipping.line1}<br />
            {shipping.line2 && <>{shipping.line2}<br /></>}
            {[shipping.city, shipping.state, shipping.postal].filter(Boolean).join(", ")}<br />
            {shipping.country}
          </address>
          <p className="mt-3 text-xs text-gray-400 dark:text-gray-500">This is the address recorded with this order. Changes to your address book don&rsquo;t affect past orders.</p>
        </Card>
      )}
    </div>
  );
}
