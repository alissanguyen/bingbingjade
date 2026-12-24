export const dynamic = "force-dynamic";

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isValidOrderViewKey } from "@/lib/order-view-access";
import { getSessionUser } from "@/lib/approved-auth";
import { OrderViewAccessForm } from "./OrderViewAccessForm";
import Link from "next/link";
import Image from "next/image";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveFirstImageUrl } from "@/lib/storage";
import type { OrderStatus } from "@/types/orders";
import ReviewForm from "./ReviewForm";
import OrderTimeline from "./OrderTimeline";
import ClaimsSection from "./ClaimsSection";
import { isRefundRow } from "@/lib/revenue";

// Revalidate every 5 minutes so status updates surface quickly
export const revalidate = 300;

// ── Tracking URL helper ────────────────────────────────────────────────────

function buildTrackingUrl(
  carrier: string | null,
  trackingNumber: string | null,
  customUrl: string | null,
): string | null {
  if (customUrl) {
    return customUrl.startsWith("http://") || customUrl.startsWith("https://")
      ? customUrl
      : `https://${customUrl}`;
  }
  if (!trackingNumber) return null;
  const c = (carrier ?? "").toLowerCase();
  if (c === "ups") return `https://www.ups.com/track?tracknum=${trackingNumber}`;
  if (c === "fedex") return `https://www.fedex.com/fedextrack/?trknbr=${trackingNumber}`;
  if (c === "usps") return `https://tools.usps.com/go/TrackAction?tLabels=${trackingNumber}`;
  return null;
}

// ── Status timeline ────────────────────────────────────────────────────────

type StatusStep = { key: OrderStatus; label: string; description: string };

const STANDARD_STEPS: StatusStep[] = [
  {
    key: "order_confirmed",
    label: "Order Confirmed",
    description: "Your order has been successfully placed and payment received. We’re preparing your piece with care.",
  },
  {
    key: "quality_control",
    label: "Quality Inspection",
    description: "Each piece is carefully inspected to ensure it meets our quality standards before moving forward.",
  },
  {
    key: "certifying",
    label: "Certification",
    description: "Your jade is undergoing authentication and certification for assurance and authenticity.",
  },
  {
    key: "inbound_shipping",
    label: "Arriving at Our Studio",
    description: "Your piece is currently in transit to our studio for final handling and preparation. ♡",
  },
  {
    key: "outbound_shipping",
    label: "On the Way to You",
    description: "Your order has been carefully packaged and is now on its way to you.",
  },
  {
    key: "delivered",
    label: "Delivered",
    description: "Your piece has arrived. We hope it brings you lasting beauty and meaning. ♡ ♡ ♡",
  },
];

const CUSTOM_STEPS: StatusStep[] = [
  {
    key: "order_confirmed",
    label: "Order Confirmed",
    description: "Your custom commission has been received and confirmed. We’re excited to begin crafting your piece.",
  },
  {
    key: "in_production",
    label: "In Production",
    description: "Your piece is being carefully handcrafted, with attention to every detail.",
  },
  {
    key: "polishing",
    label: "Finishing & Polishing",
    description: "The piece is undergoing final refinement to achieve its intended clarity, shape, and finish.",
  },
  {
    key: "quality_control",
    label: "Quality Inspection",
    description: "We are carefully reviewing your finished piece to ensure it meets our standards.",
  },
  {
    key: "certifying",
    label: "Certification",
    description: "Your jade is being authenticated and certified for complete peace of mind.",
  },
  {
    key: "inbound_shipping",
    label: "Arriving at Our Studio",
    description: "Your piece is on its way to our studio for final preparation before dispatch.",
  },
  {
    key: "outbound_shipping",
    label: "On the Way to You",
    description: "Your order has been securely packaged and is now on its way to you.",
  },
  {
    key: "delivered",
    label: "Delivered",
    description: "Your custom piece has arrived. Thank you for trusting us with something so personal. ♥ ♥ ♥",
  },
];

// order_created is a pre-confirmation state (admin/manual orders not yet confirmed)
const STANDARD_ORDER: OrderStatus[] = [
  "order_created", "order_confirmed", "quality_control",
  "certifying", "inbound_shipping", "outbound_shipping", "delivered", "order_cancelled", "order_refunded",
];

const CUSTOM_ORDER: OrderStatus[] = [
  "order_created", "order_confirmed", "in_production", "polishing",
  "quality_control", "certifying", "inbound_shipping", "outbound_shipping", "delivered", "order_cancelled", "order_refunded",
];

// Statuses that only exist in a custom order workflow
const CUSTOM_ONLY_STATUSES: OrderStatus[] = ["in_production", "polishing"];

function resolveIsCustom(orderType: string | null, currentStatus: OrderStatus): boolean {
  // Trust the order_type field first; fall back to checking if the current
  // status only exists in a custom workflow (guards against null/missing column)
  return orderType === "custom" || CUSTOM_ONLY_STATUSES.includes(currentStatus);
}

function getSteps(isCustom: boolean) {
  return isCustom ? CUSTOM_STEPS : STANDARD_STEPS;
}

function statusIndex(status: OrderStatus, isCustom: boolean): number {
  return (isCustom ? CUSTOM_ORDER : STANDARD_ORDER).indexOf(status);
}

// ── Data fetch ─────────────────────────────────────────────────────────────
async function getOrder(orderNumber: string) {
  const { data: order } = await supabaseAdmin
    .from("orders")
    .select(`
      id,
      order_number,
      created_at,
      amount_total,
      currency,
      order_status,
      order_type,
      source,
      cancellation_reason,
      capture_status,
      authorized_amount,
      estimated_delivery_date,
      customer_name,
      fee_breakdown,
      store_credit_used_cents,
      stripe_amount_cents,
      review_window_closed,
      order_items (
        id,
        product_id,
        product_name,
        option_label,
        price_usd,
        quantity,
        line_total,
        inventory_type
      ),
      shipments (
        id,
        shipment_number,
        fulfillment_type,
        status,
        carrier,
        tracking_number,
        tracking_url,
        estimated_delivery_start,
        estimated_delivery_end,
        shipped_at,
        delivered_at,
        shipment_events (
          id, event_key, label, description,
          event_time, is_current, is_completed, sort_order
        ),
        shipment_items (
          id, order_item_id
        )
      )
    `)
    .eq("order_number", orderNumber.toUpperCase())
    .maybeSingle();

  if (!order) return null;

  // Resolve product images and slugs for each item that has a product_id
  const productIds = (order.order_items as { product_id: string | null }[])
    .map((i) => i.product_id)
    .filter((id): id is string => !!id);

  type ProductMeta = { id: string; imageUrl: string; href: string };
  let productMeta: Record<string, ProductMeta> = {};

  if (productIds.length > 0) {
    const { data: products } = await supabaseAdmin
      .from("products")
      .select("id, images, slug, public_id")
      .in("id", productIds);

    const resolved = await Promise.all(
      (products ?? []).map(async (p) => {
        const imageUrl = await resolveFirstImageUrl(p.images as string[]) ?? "";
        const href = p.slug && p.public_id
          ? `/products/${p.slug}-${p.public_id}`
          : `/products/${p.public_id}`;
        return [p.id, { id: p.id, imageUrl, href }] as [string, ProductMeta];
      })
    );
    productMeta = Object.fromEntries(resolved);
  }

  // Fetch existing review (if any)
  const { data: review } = await supabaseAdmin
    .from("reviews")
    .select("rating, description, date_rated")
    .eq("order_id", order.id)
    .maybeSingle();

  // Sum what's actually been collected so far — independent of orders.status,
  // which just means "confirmed sale," not "fully paid." A manual/off-platform
  // order can be genuinely partially paid (a deposit, more owed later).
  const { data: paymentRows } = await supabaseAdmin
    .from("order_payments")
    .select("amount_paid_usd, payment_type")
    .eq("order_id", order.id)
    .in("payment_status", ["paid", "partially_refunded"]);
  // Refund rows (lib/stripe-refund-sync) are money sent back, not a missing
  // payment: leave them out, or a refunded order would show a balance due.
  const paidSoFarCents = Math.round(
    (paymentRows ?? []).filter((p) => !isRefundRow(p)).reduce((sum, p) => sum + Number(p.amount_paid_usd ?? 0), 0) * 100
  );

  return { ...order, productMeta, existingReview: review ?? null, paidSoFarCents };
}

// ── Metadata ───────────────────────────────────────────────────────────────
export async function generateMetadata({
  params,
}: {
  params: Promise<{ orderNumber: string }>;
}): Promise<Metadata> {
  const { orderNumber } = await params;
  return {
    title: `Order ${orderNumber.toUpperCase()}`,
    description: "Track your BingBing Jade order status.",
    robots: { index: false, follow: false },
  };
}

// ── Page ───────────────────────────────────────────────────────────────────
export default async function TrackOrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ orderNumber: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orderNumber } = await params;
  const order = await getOrder(orderNumber);

  if (!order) notFound();

  // Personal details (first name, carrier tracking) need the order's view key
  // or a staff session — the order number alone is guessable (lib/order-view-access.ts).
  const sp = await searchParams;
  const keyParam = typeof sp.k === "string" ? sp.k : null;
  const canSeePersonal =
    isValidOrderViewKey(order.order_number, keyParam) || (await getSessionUser().catch(() => null)) !== null;
  if (!canSeePersonal) {
    (order as Record<string, unknown>).customer_name = null;
    for (const sh of ((order as Record<string, unknown>).shipments as { tracking_number?: unknown; tracking_url?: unknown }[] | undefined) ?? []) {
      sh.tracking_number = null;
      sh.tracking_url = null;
    }
  }

  const currentStatus = order.order_status as OrderStatus;
  const isCustom = resolveIsCustom(order.order_type as string | null, currentStatus);
  const currentIdx = statusIndex(currentStatus, isCustom);
  const isDelivered = currentStatus === "delivered";
  const isPreConfirm = currentStatus === "order_created";
  const isAwaitingVendorConfirmation = currentStatus === "awaiting_vendor_confirmation";
  const isCancelled = currentStatus === "order_cancelled";
  const isRefunded = currentStatus === "order_refunded";
  const captureStatus = (order as Record<string, unknown>).capture_status as string | null;
  const authorizedAmount = (order as Record<string, unknown>).authorized_amount as number | null;
  const isAuthorizedNotCaptured = captureStatus === "authorized" || captureStatus === "authorization_pending";
  // True whenever the order has a manual-capture status AND money never actually
  // moved — covers not just the in-progress "authorized" state but also
  // authorization_canceled/expired/payment_failed/capture_failed, so a
  // cancelled-before-capture order never shows "Total paid" either.
  const wasNeverCharged = !!captureStatus && !["captured", "refunded", "partially_refunded"].includes(captureStatus);
  const statusSteps = getSteps(isCustom);
  const isLivestreamHold = order.source === "livestream" && isAuthorizedNotCaptured;
  // Ship Now: piece secured and confirmed, payment held for the 24-hour
  // change-of-mind window before an admin captures it.
  const orderItemTypes = (order.order_items ?? []) as { inventory_type?: string | null }[];
  const isShipNowHold = order.source !== "livestream" && isAuthorizedNotCaptured && !isAwaitingVendorConfirmation &&
    orderItemTypes.length > 0 && orderItemTypes.every((i) => i.inventory_type === "available_now");

  // Partially vs. fully paid — independent of the manual-capture states above,
  // which are about an authorization hold, not a genuine partial/deposit sale.
  const paidSoFarCents = (order as Record<string, unknown>).paidSoFarCents as number;
  const amountDueCents = Math.max(0, (order.amount_total ?? 0) - (order.store_credit_used_cents ?? 0));
  const isPartiallyPaid =
    !isAuthorizedNotCaptured && !wasNeverCharged &&
    paidSoFarCents > 0 && paidSoFarCents < amountDueCents - 1;
  const remainingCents = Math.max(0, amountDueCents - paidSoFarCents);

  const orderDate = new Date(order.created_at).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  const totalFormatted =
    order.amount_total != null
      ? `$${(order.amount_total / 100).toFixed(2)}`
      : "—";

  const items = (order.order_items ?? []) as {
    id: string;
    product_id: string | null;
    product_name: string;
    option_label: string | null;
    price_usd: number | null;
    quantity: number;
    line_total: number | null;
  }[];

  type RawShipment = {
    id: string;
    shipment_number: string | null;
    fulfillment_type: string | null;
    status: string;
    carrier: string | null;
    tracking_number: string | null;
    tracking_url: string | null;
    estimated_delivery_start: string | null;
    estimated_delivery_end: string | null;
    shipped_at: string | null;
    delivered_at: string | null;
    shipment_events: { id: string; event_key: string; label: string; description: string | null; event_time: string | null; is_current: boolean; is_completed: boolean; sort_order: number }[];
    shipment_items: { id: string; order_item_id: string }[];
  };
  const shipments = ((order as Record<string, unknown>).shipments as RawShipment[] | undefined) ?? [];

  const { productMeta, existingReview } = order;

  return (
    <div className="mx-auto max-w-2xl px-6 py-16">
      {/* Header */}
      <div className="mb-10">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-600 dark:text-emerald-400 mb-2">
          Order Tracking
        </p>
        <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-gray-100">
          {order.order_number}
        </h1>
        <p className="mt-1.5 text-sm text-gray-500 dark:text-gray-400">
          Placed on {orderDate}
          {order.customer_name && (
            <> · <span className="text-gray-600 dark:text-gray-300">{order.customer_name.split(" ")[0]}</span></>
          )}
        </p>
        {!canSeePersonal && <OrderViewAccessForm orderNumber={order.order_number} />}
      </div>

      {/* Availability confirmation in progress (Sourced for You, authorized not yet captured) */}
      {isAwaitingVendorConfirmation && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-5 py-4 mb-10 flex items-start gap-3">
          <div className="mt-0.5 w-2.5 h-2.5 rounded-full shrink-0 bg-amber-400 animate-pulse" />
          <div>
            <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">Availability Confirmation in Progress</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 leading-relaxed">
              We&apos;re confirming availability with our overseas sourcing partner. Your payment method has been
              authorized{authorizedAmount != null ? ` for $${(authorizedAmount / 100).toFixed(2)}` : ""} but has
              not been charged — it will only be finalized once the piece has been secured.
            </p>
          </div>
        </div>
      )}

      {/* Livestream piece secured, payment held during the 24-hour change-of-mind window */}
      {isLivestreamHold && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-5 py-4 mb-10 flex items-start gap-3">
          <div className="mt-0.5 w-2.5 h-2.5 rounded-full shrink-0 bg-amber-400" />
          <div>
            <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">Your Livestream Piece Is Secured</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 leading-relaxed">
              Your payment method has been
              authorized{authorizedAmount != null ? ` for $${(authorizedAmount / 100).toFixed(2)}` : ""} and will be
              finalized after the 24-hour cancellation window. If you wish to cancel, please email{" "}
              <a href="mailto:contact@bingbingjade.com" className="text-amber-700 dark:text-amber-300 hover:underline">contact@bingbingjade.com</a>
              {" "}within 24 hours for a full refund. After 24 hours, fees may apply.
            </p>
          </div>
        </div>
      )}

      {/* Ship Now piece secured, payment held during the 24-hour change-of-mind window */}
      {isShipNowHold && (
        <div className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 px-5 py-4 mb-10 flex items-start gap-3">
          <div className="mt-0.5 w-2.5 h-2.5 rounded-full shrink-0 bg-emerald-500" />
          <div>
            <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-300">Your Piece Is Secured</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 leading-relaxed">
              Your order is confirmed. Your payment method has been
              authorized{authorizedAmount != null ? ` for $${(authorizedAmount / 100).toFixed(2)}` : ""} and will be
              finalized after the 24-hour cancellation window. If you need to cancel or change your order, please email{" "}
              <a href="mailto:contact@bingbingjade.com" className="text-emerald-700 dark:text-emerald-300 hover:underline">contact@bingbingjade.com</a>
              {" "}within 24 hours and we&apos;ll release the hold at no charge.
            </p>
          </div>
        </div>
      )}

      {/* Pre-confirmation notice (no timeline yet) */}
      {isPreConfirm && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-5 py-4 mb-10 flex items-start gap-3">
          <div className="mt-0.5 w-2.5 h-2.5 rounded-full shrink-0 bg-amber-400 animate-pulse" />
          <div>
            <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">Awaiting Confirmation</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 leading-relaxed">
              Your order has been received and is awaiting confirmation from our team.
            </p>
          </div>
        </div>
      )}

      {/* Cancelled notice */}
      {isCancelled && (() => {
        const isPieceUnavailable = (order as Record<string, unknown>).cancellation_reason === "piece_unavailable";
        const isAuthorizationReleased = captureStatus === "authorization_canceled";
        return (
          <div className="rounded-xl border border-[#7c2d3e]/30 dark:border-[#9b3a50]/40 bg-[#fdf2f4] dark:bg-[#2a1018]/50 px-5 py-5 mb-10">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 shrink-0 w-5 h-5 rounded-full bg-[#f3d0d7] dark:bg-[#5c1a28]/60 flex items-center justify-center">
                <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-[#9b3a50] dark:text-[#c4748a]"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
              </div>
              <div className="flex-1">
                <p className="text-sm font-semibold text-[#7c2d3e] dark:text-[#c4748a] mb-2">Order Cancelled</p>

                {isPieceUnavailable ? (
                  <>
                    <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed mb-1.5">
                      We&apos;re truly sorry — our overseas sourcing partner confirmed this piece became unavailable
                      before we were able to fulfill your order.{" "}
                      {isAuthorizationReleased
                        ? "No payment was finalized — your card was only ever authorized, never charged, and that authorization has now been released. Depending on your bank, the pending hold may take a few business days to fully disappear from your statement."
                        : "We’ve processed your refund and it should return to your original payment method within a few business days."}
                    </p>
                    <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed">
                      If you still love this style, we&apos;d be happy to help source a similar piece for you, with photos and videos reviewed before purchase.
                    </p>
                    <Link
                      href="/custom-sourcing"
                      className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-[#7c2d3e] hover:bg-[#6b2535] text-white text-xs font-semibold px-4 py-2 transition-colors"
                    >
                      Help me find a similar piece
                      <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
                    </Link>
                  </>
                ) : (
                  <>
                    <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed mb-1.5">
                      {isAuthorizationReleased
                        ? "This order was cancelled per your request. No payment was finalized — your card was only ever authorized, never charged, and that authorization has now been released. Depending on your bank, the pending hold may take a few business days to fully disappear from your statement."
                        : "This order was cancelled per your request. We’ve processed your refund, and it should return to your original payment method within a few business days."}
                    </p>
                    <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed">
                      If you were still considering this piece or something similar, we&apos;d be happy to assist — including sourcing options, additional photos and videos, or helping you find the perfect fit. You can always reach us via our{" "}
                      <Link href="/contact" className="text-[#9b3a50] dark:text-[#c4748a] hover:underline">contact form</Link>
                      {" "}or WhatsApp — we&apos;re here whenever you&apos;re ready.
                    </p>
                    <Link
                      href="/products"
                      className="mt-4 inline-flex items-center gap-1.5 rounded-full bg-[#7c2d3e] hover:bg-[#6b2535] text-white text-xs font-semibold px-4 py-2 transition-colors"
                    >
                      Find a similar piece
                      <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
                    </Link>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Refunded notice */}
      {isRefunded && (
        <div className="rounded-xl border border-[#7c2d3e]/30 dark:border-[#9b3a50]/40 bg-[#fdf2f4] dark:bg-[#2a1018]/50 px-5 py-5 mb-10">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 shrink-0 w-5 h-5 rounded-full bg-[#f3d0d7] dark:bg-[#5c1a28]/60 flex items-center justify-center">
              <svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-[#9b3a50] dark:text-[#c4748a]"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </div>
            <div className="flex-1">
              <p className="text-sm font-semibold text-[#7c2d3e] dark:text-[#c4748a] mb-2">Order Refunded</p>
              <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed mb-1.5">
                This order has been refunded. If a refund was issued to your original payment method, it should
                appear within a few business days; if store credit was issued instead, you&apos;ll find it in a
                separate email we sent you.
              </p>
              <p className="text-sm text-gray-600 dark:text-gray-400 leading-relaxed">
                If you have any questions about this refund, please reach out via{" "}
                <Link href="/contact" className="text-[#9b3a50] dark:text-[#c4748a] hover:underline">contact form</Link>
                {" "}or WhatsApp — we&apos;re here to help.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Per-shipment timeline cards */}
      {!isPreConfirm && !isAwaitingVendorConfirmation && !isCancelled && !isRefunded && shipments.length > 0 && (
        <div className="mb-10 space-y-6">
          {shipments.map((shipment) => {
            const sortedEvents = [...shipment.shipment_events].sort((a, b) => a.sort_order - b.sort_order);
            const shipmentItems = shipment.shipment_items
              .map((si) => items.find((i) => i.id === si.order_item_id))
              .filter(Boolean) as typeof items;
            const isMixed = shipments.length > 1;

            return (
              <div key={shipment.id} className="rounded-xl border border-gray-200 dark:border-gray-800 overflow-hidden">
                {/* Card header */}
                <div className={`px-5 py-3 flex items-center justify-between ${
                  shipment.fulfillment_type === "available_now"
                    ? "bg-sky-50 dark:bg-sky-950/30 border-b border-sky-100 dark:border-sky-900"
                    : "bg-indigo-50 dark:bg-indigo-950/30 border-b border-indigo-100 dark:border-indigo-900"
                }`}>
                  <div>
                    {isMixed && (
                      <p className={`text-xs font-semibold uppercase tracking-wider ${
                        shipment.fulfillment_type === "available_now"
                          ? "text-sky-600 dark:text-sky-400"
                          : "text-indigo-600 dark:text-indigo-400"
                      }`}>
                        {shipment.fulfillment_type === "available_now" ? "Ship Now" : "Sourced for You"}
                      </p>
                    )}
                    {!isMixed && (
                      <p className="text-xs font-semibold uppercase tracking-[0.15em] text-gray-400 dark:text-gray-500">
                        Progress
                      </p>
                    )}
                    {shipmentItems.length > 0 && isMixed && (
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                        {shipmentItems.map((i) => i.product_name + (i.option_label ? ` — ${i.option_label}` : "")).join(", ")}
                      </p>
                    )}
                  </div>
                </div>

                {/* Estimated delivery window */}
                {(shipment.estimated_delivery_start || shipment.estimated_delivery_end) && (
                  <div className="px-5 py-2.5 border-b border-gray-100 dark:border-gray-800 bg-amber-50/50 dark:bg-amber-950/10">
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      <span className="font-medium text-gray-700 dark:text-gray-300">Est. Delivery: </span>
                      {shipment.estimated_delivery_start
                        ? new Date(shipment.estimated_delivery_start).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
                        : ""}
                      {shipment.estimated_delivery_start && shipment.estimated_delivery_end && " – "}
                      {shipment.estimated_delivery_end
                        ? new Date(shipment.estimated_delivery_end).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
                        : ""}
                    </p>
                  </div>
                )}

                {/* Tracking banner — shown when shipped or delivered */}
                {shipment.tracking_number && (() => {
                  const trackUrl = buildTrackingUrl(shipment.carrier, shipment.tracking_number, shipment.tracking_url);
                  if (!trackUrl) return null;
                  return (
                    <div className="px-5 py-3 border-b border-emerald-100 dark:border-emerald-900/40 bg-emerald-50 dark:bg-emerald-950/20 flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <p className="text-[14px] sm:text-[16px] font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-500 mb-0.5">
                          {shipment.carrier ?? "Tracking"}
                        </p>
                        <p className="text-[12px] sm:text-[15px] font-mono text-gray-500 dark:text-gray-400 truncate">{shipment.tracking_number}</p>
                      </div>
                      <a
                        href={trackUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold px-3.5 py-1.5 transition-colors"
                      >
                        Track package
                        <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                      </a>
                    </div>
                  );
                })()}

                {/* Events timeline */}
                <div className="px-5 py-4">
                  <ol className="relative">
                    {sortedEvents.map((ev, idx) => (
                      <li key={ev.id} className="flex gap-4 pb-6 last:pb-0">
                        <div className="flex flex-col items-center">
                          <div className="relative flex items-center justify-center shrink-0 w-3 h-3">
                            {ev.is_current && (
                              <span className="absolute inline-flex w-full h-full rounded-full bg-amber-400 opacity-60 animate-ping" />
                            )}
                            <div className={`w-3 h-3 rounded-full border-2 z-10 relative ${
                              ev.is_completed ? "bg-emerald-500 border-emerald-500" :
                              ev.is_current   ? "bg-amber-400 border-amber-400" :
                              "bg-white dark:bg-gray-950 border-gray-300 dark:border-gray-700"
                            }`} />
                          </div>
                          {idx < sortedEvents.length - 1 && (
                            <div className={`w-px flex-1 mt-1 ${ev.is_completed ? "bg-emerald-400 dark:bg-emerald-700" : "bg-gray-200 dark:bg-gray-800"}`} />
                          )}
                        </div>
                        <div className={`pb-1 flex-1 ${ev.is_current ? "rounded-lg border px-3 py-2 -mt-0.5 bg-amber-50 dark:bg-amber-950/25 border-amber-200 dark:border-amber-800/60" : ""}`}>
                          <div className="flex items-center gap-2">
                            <p className={`text-sm font-medium ${
                              ev.is_current   ? "text-amber-800 dark:text-amber-200" :
                              ev.is_completed ? "text-gray-600 dark:text-gray-400" :
                              "text-gray-400 dark:text-gray-600"
                            }`}>
                              {ev.label}
                            </p>
                            {ev.is_current && (
                              <span className="text-xs font-semibold bg-amber-400/20 text-amber-700 dark:text-amber-300 rounded-full px-2 py-0.5 leading-none">
                                Current
                              </span>
                            )}
                            {ev.is_completed && (
                              <svg className="text-emerald-500 shrink-0" xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                                <polyline points="20 6 9 17 4 12" />
                              </svg>
                            )}
                            {ev.event_time && (
                              <span className="text-xs text-gray-400 dark:text-gray-500 ml-auto">
                                {new Date(ev.event_time).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                              </span>
                            )}
                          </div>
                          {ev.is_current && ev.description && (
                            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 leading-relaxed">{ev.description}</p>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Fallback: old single timeline (when no shipments yet) — hidden during a
          livestream hold, since its first step says payment was received */}
      {!isPreConfirm && !isAwaitingVendorConfirmation && !isCancelled && !isRefunded && !isLivestreamHold && shipments.length === 0 && (
        <div className="mb-10">
          <h2 className="text-xs font-semibold uppercase tracking-[0.15em] text-gray-400 dark:text-gray-500 mb-5">
            Progress
          </h2>
          <OrderTimeline
            steps={statusSteps}
            currentStatus={currentStatus}
            isCustom={isCustom}
            statusOrder={isCustom ? CUSTOM_ORDER : STANDARD_ORDER}
          />
          {order.estimated_delivery_date && (
            <div className="rounded-xl border border-gray-200 dark:border-gray-800 px-5 py-4 mt-6">
              <p className="text-xs font-semibold uppercase tracking-[0.15em] text-gray-400 dark:text-gray-500 mb-1">
                Estimated Delivery
              </p>
              <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                {new Date(order.estimated_delivery_date).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" })}
              </p>
            </div>
          )}
        </div>
      )}

      {/* Order summary */}
      {items.length > 0 && (
        <div className="mb-8">
          <h2 className="text-xs font-semibold uppercase tracking-[0.15em] text-gray-400 dark:text-gray-500 mb-4">
            Order Summary
          </h2>
          <div className="divide-y divide-gray-100 dark:divide-gray-800 rounded-xl border border-gray-200 dark:border-gray-800 overflow-hidden">
            {items.map((item, i) => {
              const meta = item.product_id ? productMeta[item.product_id] : null;
              const price = item.line_total != null
                ? `$${item.line_total.toFixed(2)}`
                : item.price_usd != null
                ? `$${item.price_usd.toFixed(2)}`
                : "—";
              return (
                <div key={i} className="flex items-center gap-4 px-5 py-4">
                  {/* Thumbnail */}
                  <div className="w-14 h-14 rounded-lg overflow-hidden bg-emerald-50 dark:bg-emerald-950 shrink-0">
                    {meta?.imageUrl ? (
                      <Image
                        src={meta.imageUrl}
                        alt={item.product_name}
                        width={56}
                        height={56}
                        className="w-full h-full object-cover"
                        unoptimized
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-2xl">🪨</div>
                    )}
                  </div>
                  {/* Info */}
                  <div className="flex-1 min-w-0">
                    {meta?.href ? (
                      <Link href={meta.href} className="text-sm font-medium text-gray-900 dark:text-gray-100 hover:text-emerald-700 dark:hover:text-emerald-400 leading-snug transition-colors line-clamp-2">
                        {item.product_name}
                      </Link>
                    ) : (
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100 leading-snug">{item.product_name}</p>
                    )}
                    {item.option_label && (
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{item.option_label}</p>
                    )}
                    {item.quantity > 1 && (
                      <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">Qty: {item.quantity}</p>
                    )}
                  </div>
                  <p className="text-sm font-semibold text-gray-700 dark:text-gray-300 ml-4 shrink-0">{price}</p>
                </div>
              );
            })}
            <div className="bg-gray-50 dark:bg-gray-900 px-5 py-3.5 space-y-1.5">
              {(() => {
                const fb = order.fee_breakdown as { shipping?: number; tax?: number; paypal?: number; bnpl?: number; insurance?: number; discount?: number; other?: number; otherLabel?: string } | null;
                const itemsSubtotal = items.reduce((s, i) => s + (i.line_total ?? (i.price_usd ?? 0) * i.quantity), 0);
                const hasFees = fb && ((fb.shipping ?? 0) + (fb.tax ?? 0) + (fb.paypal ?? 0) + (fb.bnpl ?? 0) + (fb.insurance ?? 0) + (fb.discount ?? 0) + (fb.other ?? 0)) > 0;
                return (
                  <>
                    {hasFees && (
                      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                        <span>Subtotal</span><span>${itemsSubtotal.toFixed(2)}</span>
                      </div>
                    )}
                    {(fb?.shipping ?? 0) > 0 && (
                      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                        <span>Shipping</span><span>+${fb!.shipping!.toFixed(2)}</span>
                      </div>
                    )}
                    {(fb?.tax ?? 0) > 0 && (
                      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                        <span>Tax</span><span>+${fb!.tax!.toFixed(2)}</span>
                      </div>
                    )}
                    {(fb?.paypal ?? 0) > 0 && (
                      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                        <span>Transaction Fee</span><span>+${fb!.paypal!.toFixed(2)}</span>
                      </div>
                    )}
                    {(fb?.bnpl ?? 0) > 0 && (
                      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                        <span>Installment Fee</span><span>+${fb!.bnpl!.toFixed(2)}</span>
                      </div>
                    )}
                    {(fb?.insurance ?? 0) > 0 && (
                      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                        <span>Insurance</span><span>+${fb!.insurance!.toFixed(2)}</span>
                      </div>
                    )}
                    {(fb?.discount ?? 0) > 0 && (
                      <div className="flex justify-between text-xs text-emerald-600 dark:text-emerald-400">
                        <span>Discount</span><span>−${fb!.discount!.toFixed(2)}</span>
                      </div>
                    )}
                    {(fb?.other ?? 0) > 0 && (
                      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                        <span>{fb!.otherLabel ?? "Other"}</span><span>+${fb!.other!.toFixed(2)}</span>
                      </div>
                    )}
                    {(order.store_credit_used_cents ?? 0) > 0 && (
                      <div className="flex justify-between text-xs text-emerald-600 dark:text-emerald-400">
                        <span>Store credit applied</span><span>−${(order.store_credit_used_cents / 100).toFixed(2)}</span>
                      </div>
                    )}
                    <div className={`flex justify-between items-center ${hasFees ? "pt-1 border-t border-gray-200 dark:border-gray-700" : ""}`}>
                      <p className="text-sm text-gray-500 dark:text-gray-400">
                        {isAuthorizedNotCaptured
                          ? "Total (Authorized, Not Yet Charged)"
                          : wasNeverCharged
                            ? "Total (Not Charged)"
                            : isPartiallyPaid
                              ? "Total"
                              : "Total paid"}
                      </p>
                      <p className="text-sm font-bold text-gray-900 dark:text-gray-100">{totalFormatted}</p>
                    </div>
                    {isPartiallyPaid && (
                      <div className="flex justify-between items-center rounded-lg bg-amber-50 dark:bg-amber-950/30 px-3 py-2 mt-1">
                        <div>
                          <p className="text-xs font-medium text-amber-700 dark:text-amber-400">Partially Paid</p>
                          <p className="text-[11px] text-amber-600/80 dark:text-amber-400/70">
                            ${(paidSoFarCents / 100).toFixed(2)} of ${(amountDueCents / 100).toFixed(2)} paid
                          </p>
                        </div>
                        <p className="text-xs font-semibold text-amber-700 dark:text-amber-400">
                          ${(remainingCents / 100).toFixed(2)} remaining
                        </p>
                      </div>
                    )}
                    {(order.store_credit_used_cents ?? 0) > 0 && (order.stripe_amount_cents ?? 0) > 0 && (
                      <div className="flex justify-between items-center text-xs text-gray-400 dark:text-gray-500">
                        <span>Paid through Stripe</span>
                        <span>${(order.stripe_amount_cents / 100).toFixed(2)}</span>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* Reassurance note */}
      {!isCancelled && !isRefunded && (
        <div className="rounded-xl border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-900/60 px-5 py-4 text-sm text-gray-500 dark:text-gray-400 leading-relaxed mb-8">
          <p className="font-medium text-gray-700 dark:text-gray-300 mb-1">About your order timeline</p>
          <p>
            Authentic jadeite requires careful sourcing, independent certification, and international
            shipping — each step takes time. This page will reflect your order&apos;s progress. If you have
            questions at any point, please reach out via{" "}
            <Link
              href="/contact"
              className="text-emerald-600 dark:text-emerald-400 hover:underline"
            >
              our contact form
            </Link>{" "}
            or WhatsApp. We&apos;re always happy to provide a personal update.
          </p>
        </div>
      )}

      {/* Review form — delivered orders only, unless admin closed the review window */}
      {isDelivered && !order.review_window_closed && (
        <div id="review">
          <ReviewForm
            orderNumber={order.order_number}
            existingReview={existingReview}
          />
        </div>
      )}

      {/* Claims / returns — delivered orders only */}
      {isDelivered && <ClaimsSection orderNumber={order.order_number} />}

      {/* Actions */}
      <div className="flex flex-wrap gap-3">
        <Link
          href="/products"
          className="rounded-full border border-gray-200 dark:border-gray-700 px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:border-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors"
        >
          Browse Products
        </Link>
        <Link
          href="/contact"
          className="rounded-full border border-gray-200 dark:border-gray-700 px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:border-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors"
        >
          Contact Us
        </Link>
      </div>
    </div>
  );
}
