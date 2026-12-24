"use client";

import { useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { OrderStatus } from "@/types/orders";
import type { OrderRevenueBreakdown } from "@/lib/revenue";
import { IssueStoreCreditForm } from "@/app/components/IssueStoreCreditForm";
import { OrderReviewBanners } from "./OrderReviewBanners";
import type { OrderReviewFlags } from "@/lib/order-review";
import { ClaimsSummaryCard } from "./ClaimsSummaryCard";

// ── Types ─────────────────────────────────────────────────────────────────────

interface OrderItem {
  id: string;
  product_id: string | null;
  product_name: string;
  option_label: string | null;
  price_usd: number | null;
  quantity: number;
  line_total: number | null;
  inventory_type?: string | null;
}

interface InventoryProductOption {
  id: string;
  label: string;
  price_usd: number | null;
  sale_price_usd: number | null;
  status: string | null;
}

interface InventoryProduct {
  id: string;
  name: string;
  status: string | null;
  price_display_usd: number | null;
  sale_price_usd: number | null;
  images: string[] | null;
  product_options?: InventoryProductOption[] | null;
}

interface DraftItem {
  id: string;
  productId: string | null;
  productName: string;
  optionLabel: string;
  price: string;
  quantity: string;
  isNew?: boolean;
}

interface ShipmentEvent {
  id: string;
  event_key: string;
  label: string;
  description: string | null;
  event_time: string | null;
  is_current: boolean;
  is_completed: boolean;
  sort_order: number;
}

interface ShipmentItemRow {
  id: string;
  order_item_id: string;
}

interface Shipment {
  id: string;
  shipment_number: string | null;
  fulfillment_type: "available_now" | "sourced_for_you" | null;
  status: string;
  carrier: string | null;
  tracking_number: string | null;
  tracking_url: string | null;
  shipping_method: string | null;
  estimated_ship_date: string | null;
  estimated_delivery_start: string | null;
  estimated_delivery_end: string | null;
  shipped_at: string | null;
  delivered_at: string | null;
  shipment_events: ShipmentEvent[];
  shipment_items: ShipmentItemRow[];
}

interface ShippingAddress {
  recipient_name: string | null;
  address_line1: string;
  address_line2: string | null;
  city: string;
  state_or_region: string;
  postal_code: string;
  country: string;
  tax_id_last4?: string | null;
}

interface Order {
  id: string;
  order_number: string | null;
  customer_name: string | null;
  customer_email: string | null;
  customer_phone_snapshot: string | null;
  amount_total: number | null;
  currency: string;
  status: string;
  order_status: OrderStatus;
  source: string;
  order_type: "standard" | "custom";
  stripe_payment_intent_id: string | null;
  estimated_delivery_date: string | null;
  notes: string | null;
  created_at: string;
  inventory_expense_amount: number | null;
  inventory_expense_source: string | null;
  inventory_expense_notes: string | null;
  fee_breakdown: {
    shipping?: number;
    tax?: number;
    paypal?: number;
    bnpl?: number;
    insurance?: number;
    discount?: number;
    other?: number;
    otherLabel?: string;
  } | null;
  order_items: OrderItem[];
  shipping_address: ShippingAddress | null;
  shipping_address_json: ShippingAddress | null;
  shipments?: Shipment[];
  review_window_closed: boolean;
  // Manual-capture (Sourced for You authorization) fields — null for Ship Now
  // / legacy auto-capture orders.
  capture_status: string | null;
  authorized_amount: number | null;
  captured_amount: number | null;
  authorized_at: string | null;
  authorization_expires_at: string | null;
  captured_at: string | null;
  authorization_canceled_at: string | null;
  latest_stripe_status: string | null;
  capture_payment_method: string | null;
  authorization_expires_at_source?: "stripe" | "estimated" | null;
  // Post-authorization review (lib/order-review.ts)
  review_flags?: OrderReviewFlags | null;
  review_acknowledged_at?: string | null;
  discount_amount_cents?: number | null;
  checkout_flow?: string | null;
  // Store credit — distinct payment method, never mixed into fee_breakdown.discount
  store_credit_id: string | null;
  store_credit_used_cents: number;
  stripe_amount_cents: number | null;
}

// ── Constants ────────────────────────────────────────────────────────────────

const STATUS_LABELS: Record<OrderStatus, string> = {
  order_created: "Order Created",
  order_confirmed: "Confirmed",
  awaiting_vendor_confirmation: "Awaiting Vendor Confirmation",
  in_production: "In Production",
  polishing: "Finishing & Polishing",
  quality_control: "Quality Control",
  certifying: "Certifying",
  inbound_shipping: "Inbound Shipping",
  outbound_shipping: "Outbound Shipping",
  delivered: "Delivered",
  order_cancelled: "Cancelled",
  order_refunded: "Refunded",
};

const STATUS_COLORS: Record<OrderStatus, string> = {
  order_created: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400",
  order_confirmed: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
  awaiting_vendor_confirmation: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  in_production: "bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400",
  polishing: "bg-pink-100 text-pink-700 dark:bg-pink-900/30 dark:text-pink-400",
  quality_control: "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400",
  certifying: "bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-400",
  inbound_shipping: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  outbound_shipping: "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400",
  delivered: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
  order_cancelled: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  order_refunded: "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400",
};

const ALL_STATUSES: OrderStatus[] = [
  "order_created", "order_confirmed", "awaiting_vendor_confirmation", "in_production", "polishing",
  "quality_control", "certifying", "inbound_shipping", "outbound_shipping",
  "delivered", "order_cancelled", "order_refunded",
];

const EMAILABLE_STATUSES = new Set<OrderStatus>([
  "order_confirmed", "in_production", "polishing", "quality_control", "certifying",
  "inbound_shipping", "outbound_shipping", "delivered", "order_cancelled",
]);

// ── Manual-capture payment status (Sourced for You) ────────────────────────────

const CAPTURE_STATUS_LABELS: Record<string, string> = {
  authorization_pending: "Authorization Pending",
  authorized: "Authorized",
  captured: "Captured",
  authorization_canceled: "Authorization Released",
  authorization_expired: "Authorization Expired",
  capture_failed: "Capture Failed",
  payment_failed: "Payment Failed",
  refunded: "Refunded",
  partially_refunded: "Partially Refunded",
};

const CAPTURE_STATUS_COLORS: Record<string, string> = {
  authorization_pending: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400",
  authorized: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  captured: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
  authorization_canceled: "bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400",
  authorization_expired: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  capture_failed: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  payment_failed: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  refunded: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  partially_refunded: "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400",
};

const CAPTURE_PAYMENT_METHOD_LABELS: Record<string, string> = {
  card: "Card",
  klarna: "Klarna",
  afterpay_clearpay: "Afterpay/Clearpay",
  affirm: "Affirm",
  zip: "Zip",
  link: "Link",
};

/** "3d 4h", "5h 12m", "expired" — remaining time until an authorization deadline. */
function timeRemaining(expiresAt: string): string {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return "expired";
  const h = Math.floor(ms / 3_600_000);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h left`;
  return `${h}h ${Math.floor((ms % 3_600_000) / 60_000)}m left`;
}

// Deadline badge tier for a manual-capture authorization. Returns null when
// there's no deadline to show (already captured/released/etc).
function captureDeadlineBadge(
  expiresAt: string | null,
  captureStatus: string | null
): { label: string; color: string } | null {
  if (!expiresAt || captureStatus !== "authorized") return null;
  const hoursLeft = (new Date(expiresAt).getTime() - Date.now()) / (1000 * 60 * 60);
  if (hoursLeft <= 0) return { label: "Expired", color: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400" };
  if (hoursLeft < 24) return { label: "Urgent (<24h)", color: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400" };
  if (hoursLeft < 48) return { label: "Warning (<48h)", color: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400" };
  return { label: "Normal", color: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400" };
}

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function buildTrackingUrl(carrier: string | null, trackingNumber: string | null, customUrl: string | null): string | null {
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

function productThumb(images: string[] | null | undefined): string {
  const first = images?.[0];
  if (!first) return "";
  if (first.startsWith("http://") || first.startsWith("https://")) return first;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!supabaseUrl) return "";
  return `${supabaseUrl}/storage/v1/object/public/jade-images/${first.replace(/^\/+/, "")}`;
}

function inventoryPrice(product: InventoryProduct): number | null {
  const availableOption = product.product_options?.find((option) => option.status !== "sold");
  const option = availableOption ?? product.product_options?.[0];
  return option?.sale_price_usd ?? option?.price_usd ?? product.sale_price_usd ?? product.price_display_usd ?? null;
}

function shouldFillInventoryPrice(currentPrice: string, nextPrice: number | null): boolean {
  if (nextPrice == null) return false;
  const parsed = parseFloat(currentPrice);
  return !Number.isFinite(parsed) || parsed <= 0;
}

function InventoryProductPicker({
  value,
  products,
  loading,
  active,
  onFocus,
  onBlur,
  onChange,
  onSelect,
  inputClassName,
}: {
  value: string;
  products: InventoryProduct[];
  loading: boolean;
  active: boolean;
  onFocus: () => void;
  onBlur: () => void;
  onChange: (value: string) => void;
  onSelect: (product: InventoryProduct) => void;
  inputClassName: string;
}) {
  const query = value.trim().toLowerCase();
  const matches = products
    .filter((product) => product.status !== "draft" && product.status !== "archived")
    .filter((product) => !query || product.name.toLowerCase().includes(query))
    .slice(0, 20);

  return (
    <div className="relative">
      <input
        value={value}
        onFocus={onFocus}
        onBlur={onBlur}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Search inventory"
        className={inputClassName}
      />
      {active && (
        <div className="absolute left-0 right-0 top-full z-40 mt-1 max-h-72 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-900">
          {loading ? (
            <div className="px-3 py-2 text-xs text-gray-400">Loading inventory…</div>
          ) : matches.length > 0 ? (
            matches.map((product) => {
              const thumb = productThumb(product.images);
              return (
                <button
                  key={product.id}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onSelect(product)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-gray-50 dark:hover:bg-gray-800"
                >
                  <div className="h-9 w-9 shrink-0 overflow-hidden rounded-md bg-gray-100 dark:bg-gray-800">
                    {thumb ? (
                      <Image src={thumb} alt="" width={36} height={36} className="h-full w-full object-cover" unoptimized />
                    ) : (
                      <div className="h-full w-full" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-gray-900 dark:text-gray-100">{product.name}</p>
                    <p className="text-[11px] capitalize text-gray-400">{product.status ?? "inventory"}</p>
                  </div>
                </button>
              );
            })
          ) : (
            <div className="px-3 py-2 text-xs text-gray-400">No matching inventory items</div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Component ────────────────────────────────────────────────────────────────

/** One refund sent back to the customer (Stripe refund or claims cash refund). */
export interface OrderRefundLine {
  amountCents: number;
  date: string | null;
  reference: string | null;
  /** stripe = Stripe refund · manual = Zelle / other entered by hand · claim = claims cash refund · store_credit = credit given back (not cash) */
  source: "stripe" | "claim" | "manual" | "store_credit";
  label?: string;
  creditId?: string;
}

export function OrderDetailClient({
  order: initialOrder,
  productImages,
  productCogs,
  productLinks = {},
  revenue = null,
  refunds = [],
}: {
  order: Order;
  productImages: Record<string, string>;
  productCogs: Record<string, number>;
  productLinks?: Record<string, string>;
  // Canonical net-revenue breakdown (lib/revenue.ts) — null when the order
  // used no store credit, since new revenue then just equals amount_total.
  revenue?: OrderRevenueBreakdown | null;
  refunds?: OrderRefundLine[];
}) {
  const router = useRouter();
  const [refundSync, setRefundSync] = useState<{ busy: boolean; message: string | null; error: boolean }>({ busy: false, message: null, error: false });
  async function syncRefunds() {
    setRefundSync({ busy: true, message: null, error: false });
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/sync-refunds`, { method: "POST" });
      const j = await res.json();
      if (!res.ok) { setRefundSync({ busy: false, message: j.error ?? "Sync failed.", error: true }); return; }
      setRefundSync({
        busy: false, error: false,
        message: j.skipped === "no_original_payment" ? "Nothing recorded: this order has no payment row in the ledger, so its refunds are read from Stripe directly." : j.recorded ? `Recorded ${j.recorded} refund${j.recorded === 1 ? "" : "s"} from Stripe.` : j.refundedCents ? "Refunds already up to date." : "No refunds in Stripe for this order.",
      });
      router.refresh();
    } catch {
      setRefundSync({ busy: false, message: "Sync failed.", error: true });
    }
  }
  const [order, setOrder] = useState(initialOrder);
  const [revealedTaxId, setRevealedTaxId] = useState<string | null>(null);
  const [taxIdRevealLoading, setTaxIdRevealLoading] = useState(false);
  const [taxIdRevealError, setTaxIdRevealError] = useState<string | null>(null);

  async function handleRevealTaxId() {
    setTaxIdRevealLoading(true);
    setTaxIdRevealError(null);
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/reveal-tax-id`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        setTaxIdRevealError(data.error ?? "Unable to reveal tax ID.");
        return;
      }
      setRevealedTaxId(data.taxId);
    } catch {
      setTaxIdRevealError("Unable to reveal tax ID.");
    } finally {
      setTaxIdRevealLoading(false);
    }
  }
  const [itemImages, setItemImages] = useState(productImages);

  const [editStatus, setEditStatus] = useState<OrderStatus>(order.order_status);
  const [editDelivery, setEditDelivery] = useState(order.estimated_delivery_date ?? "");
  const [editNotes, setEditNotes] = useState(order.notes ?? "");
  const [orderType, setOrderType] = useState<"standard" | "custom">(order.order_type);
  const [sendEmail, setSendEmail] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: "ok" | "err"; msg: string } | null>(null);
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [editingEventDate, setEditingEventDate] = useState("");

  // Edit info state
  const [showIssueCredit, setShowIssueCredit] = useState(false);
  const [showEditInfo, setShowEditInfo] = useState(false);
  const [editName, setEditName] = useState(order.customer_name ?? "");
  const [editEmail, setEditEmail] = useState(order.customer_email ?? "");
  const [editPhone, setEditPhone] = useState(order.customer_phone_snapshot ?? "");
  const [editOrderNum, setEditOrderNum] = useState(order.order_number ?? "");
  const [editCreatedAt, setEditCreatedAt] = useState(order.created_at.slice(0, 10));
  const effectiveAddress = order.shipping_address ?? order.shipping_address_json;
  const [editShip, setEditShip] = useState({
    recipientName: effectiveAddress?.recipient_name ?? "",
    line1: effectiveAddress?.address_line1 ?? "",
    line2: effectiveAddress?.address_line2 ?? "",
    city: effectiveAddress?.city ?? "",
    state: effectiveAddress?.state_or_region ?? "",
    postal: effectiveAddress?.postal_code ?? "",
    country: effectiveAddress?.country ?? "US",
  });
  const [editFeeShipping, setEditFeeShipping] = useState(String(order.fee_breakdown?.shipping ?? ""));
  const [editFeeTax, setEditFeeTax] = useState(String(order.fee_breakdown?.tax ?? ""));
  const [editFeePaypal, setEditFeePaypal] = useState(String(order.fee_breakdown?.paypal ?? ""));
  const [editFeeBnpl, setEditFeeBnpl] = useState(String(order.fee_breakdown?.bnpl ?? ""));
  const [editFeeInsurance, setEditFeeInsurance] = useState(String(order.fee_breakdown?.insurance ?? ""));
  const [editFeeDiscount, setEditFeeDiscount] = useState(String(order.fee_breakdown?.discount ?? ""));
  const [editFeeOther, setEditFeeOther] = useState(String(order.fee_breakdown?.other ?? ""));
  const [editFeeOtherLabel, setEditFeeOtherLabel] = useState(order.fee_breakdown?.otherLabel ?? "");
  const [savingInfo, setSavingInfo] = useState(false);

  // Inventory expense state
  const [expenseSource, setExpenseSource] = useState(order.inventory_expense_source ?? "");
  const [expenseAmount, setExpenseAmount] = useState(order.inventory_expense_amount != null ? String(order.inventory_expense_amount) : "");
  const [expenseNotes, setExpenseNotes] = useState(order.inventory_expense_notes ?? "");
  const [savingExpense, setSavingExpense] = useState(false);

  async function handleSaveExpense() {
    setSavingExpense(true);
    try {
      const res = await fetch(`/api/admin/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inventoryExpenseSource: expenseSource || null,
          inventoryExpenseAmount: expenseSource === "manual" || expenseSource === "batch_allocated"
            ? (parseFloat(expenseAmount) || 0)
            : null,
          inventoryExpenseNotes: expenseNotes.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Save failed."); return; }
      setOrder((prev) => ({
        ...prev,
        inventory_expense_source: data.order?.inventory_expense_source ?? (expenseSource || null),
        inventory_expense_amount: data.order?.inventory_expense_amount ?? null,
        inventory_expense_notes:  data.order?.inventory_expense_notes  ?? (expenseNotes.trim() || null),
      }));
      showToast("ok", "Inventory expense saved.");
    } finally {
      setSavingExpense(false);
    }
  }

  // Inline item editing state
  const [editingItems, setEditingItems] = useState(false);
  const [draftItems, setDraftItems] = useState<DraftItem[]>([]);
  const [deletedItemIds, setDeletedItemIds] = useState<string[]>([]);
  const [savingItems, setSavingItems] = useState(false);
  const [activeInlinePicker, setActiveInlinePicker] = useState<number | null>(null);

  // Modal item editing state (shared with Edit Order Info modal)
  const [editModalItems, setEditModalItems] = useState<DraftItem[]>([]);
  const [editModalDeletedIds, setEditModalDeletedIds] = useState<string[]>([]);
  const [activeModalPicker, setActiveModalPicker] = useState<number | null>(null);
  const [inventoryProducts, setInventoryProducts] = useState<InventoryProduct[]>([]);
  const [inventoryLoading, setInventoryLoading] = useState(false);

  // Shipments state
  const [shipments, setShipments] = useState<Shipment[]>((initialOrder.shipments ?? []) as Shipment[]);
  const [shipmentDrafts, setShipmentDrafts] = useState<Record<string, { carrier: string; tracking_number: string; tracking_url: string; estimated_delivery_start: string; estimated_delivery_end: string }>>({});

  // Add tracking (no-shipment orders)
  const [newTracking, setNewTracking] = useState({ carrier: "UPS", tracking_number: "", tracking_url: "", estimated_delivery_start: "", estimated_delivery_end: "" });
  const [savingNewShipment, setSavingNewShipment] = useState(false);
  const [savingShipment, setSavingShipment] = useState<string | null>(null);
  const [advancingShipment, setAdvancingShipment] = useState<string | null>(null);
  const [revertingShipment, setRevertingShipment] = useState<string | null>(null);

  // Cancel modal state
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelReason, setCancelReason] = useState<"piece_unavailable" | "customer_cancelled">("customer_cancelled");
  const [restoreItems, setRestoreItems] = useState(false);

  // Delete modal state
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);

  function getShipmentDraft(id: string, shipment: Shipment) {
    return shipmentDrafts[id] ?? {
      carrier: shipment.carrier ?? "",
      tracking_number: shipment.tracking_number ?? "",
      tracking_url: shipment.tracking_url ?? "",
      estimated_delivery_start: shipment.estimated_delivery_start ?? "",
      estimated_delivery_end: shipment.estimated_delivery_end ?? "",
    };
  }

  async function handleSaveShipment(shipmentId: string) {
    const draft = shipmentDrafts[shipmentId];
    if (!draft) return;
    setSavingShipment(shipmentId);
    try {
      const res = await fetch(`/api/admin/shipments/${shipmentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          carrier: draft.carrier || null,
          tracking_number: draft.tracking_number || null,
          tracking_url: draft.tracking_url || null,
          estimated_delivery_start: draft.estimated_delivery_start || null,
          estimated_delivery_end: draft.estimated_delivery_end || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Save failed"); return; }
      setShipments((prev) => prev.map((s) => s.id === shipmentId ? { ...s, ...data.shipment } : s));
      setShipmentDrafts((prev) => { const n = { ...prev }; delete n[shipmentId]; return n; });
      showToast("ok", "Shipment saved");
    } finally {
      setSavingShipment(null);
    }
  }

  async function handleAdvanceEvent(shipmentId: string) {
    setAdvancingShipment(shipmentId);
    try {
      const res = await fetch(`/api/admin/shipments/${shipmentId}/advance-event`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Advance failed"); return; }
      setShipments((prev) =>
        prev.map((s) =>
          s.id === shipmentId
            ? { ...s, ...data.shipment, shipment_events: data.events, shipment_items: s.shipment_items }
            : s
        )
      );
      if (data.newOrderStatus) {
        setOrder((prev) => ({ ...prev, order_status: data.newOrderStatus }));
        setEditStatus(data.newOrderStatus);
      }
    } finally {
      setAdvancingShipment(null);
    }
  }

  async function handleRevertEvent(shipmentId: string) {
    setRevertingShipment(shipmentId);
    try {
      const res = await fetch(`/api/admin/shipments/${shipmentId}/revert-event`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Revert failed"); return; }
      setShipments((prev) =>
        prev.map((s) =>
          s.id === shipmentId
            ? { ...s, ...data.shipment, shipment_events: data.events, shipment_items: s.shipment_items }
            : s
        )
      );
      if (data.newOrderStatus) {
        setOrder((prev) => ({ ...prev, order_status: data.newOrderStatus }));
        setEditStatus(data.newOrderStatus);
      }
    } finally {
      setRevertingShipment(null);
    }
  }

  async function handleCreateShipment() {
    if (!newTracking.tracking_number.trim()) { showToast("err", "Tracking number is required."); return; }
    setSavingNewShipment(true);
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/shipments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          carrier: newTracking.carrier || null,
          tracking_number: newTracking.tracking_number.trim() || null,
          tracking_url: newTracking.tracking_url.trim() || null,
          estimated_delivery_start: newTracking.estimated_delivery_start || null,
          estimated_delivery_end: newTracking.estimated_delivery_end || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Failed to add tracking"); return; }
      setShipments((prev) => [...prev, { ...data.shipment, shipment_events: [], shipment_items: [] }]);
      showToast("ok", "Tracking added");
    } finally {
      setSavingNewShipment(false);
    }
  }

  function showToast(type: "ok" | "err", msg: string) {
    setToast({ type, msg });
    setTimeout(() => setToast(null), 4000);
  }

  async function ensureInventoryProducts() {
    if (inventoryLoading || inventoryProducts.length > 0) return;
    setInventoryLoading(true);
    try {
      const res = await fetch("/api/admin/products?excludeDrafts=1");
      const data = await res.json();
      if (!res.ok) {
        showToast("err", data.error ?? "Inventory failed to load");
        return;
      }
      setInventoryProducts((data.products ?? []) as InventoryProduct[]);
    } finally {
      setInventoryLoading(false);
    }
  }

  function applyInventorySelection(
    product: InventoryProduct,
    idx: number,
    setItems: Dispatch<SetStateAction<DraftItem[]>>
  ) {
    const price = inventoryPrice(product);
    const thumb = productThumb(product.images);
    if (thumb) {
      setItemImages((prev) => ({ ...prev, [product.id]: thumb }));
    }
    setItems((prev) => prev.map((item, itemIdx) => {
      if (itemIdx !== idx) return item;
      return {
        ...item,
        productId: product.id,
        productName: product.name,
        optionLabel: "",
        price: shouldFillInventoryPrice(item.price, price) && price != null ? String(price) : item.price,
      };
    }));
  }

  async function handleSave() {
    // If status is being changed to cancelled, require a reason via the modal
    if (editStatus === "order_cancelled" && order.order_status !== "order_cancelled") {
      setCancelReason("customer_cancelled");
      setRestoreItems(false);
      setShowCancelModal(true);
      return;
    }
    // Refunded must go through the Refund action below — it issues the actual
    // Stripe refund and restores store credit; a raw status edit would mark
    // the order refunded without moving any money.
    if (editStatus === "order_refunded" && order.order_status !== "order_refunded") {
      setEditStatus(order.order_status);
      showToast("err", "Use \"Refund via Stripe\" or \"Mark as Refunded\" below instead.");
      return;
    }
    setSaving(true);
    try {
      const statusChanged = editStatus !== order.order_status;
      const res = await fetch(`/api/admin/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderStatus: editStatus,
          estimatedDeliveryDate: editDelivery || null,
          notes: editNotes || null,
          orderType: orderType,
          sendEmail: statusChanged && sendEmail,
        }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Save failed"); return; }
      setOrder((prev) => ({ ...prev, ...data.order }));
      showToast("ok", statusChanged && sendEmail ? "Saved — customer notified" : "Saved");
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveInfo() {
    setSavingInfo(true);
    try {
      const fees: Record<string, unknown> = {};
      if (parseFloat(editFeeShipping) > 0) fees.shipping = parseFloat(editFeeShipping);
      if (parseFloat(editFeeTax) > 0) fees.tax = parseFloat(editFeeTax);
      if (parseFloat(editFeePaypal) > 0) fees.paypal = parseFloat(editFeePaypal);
      if (parseFloat(editFeeBnpl) > 0) fees.bnpl = parseFloat(editFeeBnpl);
      if (parseFloat(editFeeInsurance) > 0) fees.insurance = parseFloat(editFeeInsurance);
      if (parseFloat(editFeeDiscount) > 0) fees.discount = parseFloat(editFeeDiscount);
      if (parseFloat(editFeeOther) > 0) {
        fees.other = parseFloat(editFeeOther);
        if (editFeeOtherLabel.trim()) fees.otherLabel = editFeeOtherLabel.trim();
      }

      const existingModalItems = editModalItems.filter((d) => !d.isNew).map((d) => ({
        id: d.id,
        product_id: d.productId,
        product_name: d.productName.trim(),
        option_label: d.optionLabel.trim() || null,
        price_usd: parseFloat(d.price) || 0,
        quantity: parseInt(d.quantity) || 1,
      }));
      const newModalItems = editModalItems.filter((d) => d.isNew).map((d) => ({
        product_id: d.productId,
        product_name: d.productName.trim(),
        option_label: d.optionLabel.trim() || null,
        price_usd: parseFloat(d.price) || 0,
        quantity: parseInt(d.quantity) || 1,
      }));

      const body: Record<string, unknown> = {
        customerName: editName,
        customerEmail: editEmail,
        customerPhone: editPhone || null,
        orderNumber: editOrderNum,
        createdAt: editCreatedAt || null,
        feeBreakdown: Object.keys(fees).length > 0 ? fees : null,
        orderItems: existingModalItems,
        ...(newModalItems.length > 0 ? { newItems: newModalItems } : {}),
        ...(editModalDeletedIds.length > 0 ? { deleteItemIds: editModalDeletedIds } : {}),
      };
      if (editShip.line1.trim()) {
        body.shippingAddress = {
          recipientName: editShip.recipientName || undefined,
          line1: editShip.line1,
          line2: editShip.line2 || undefined,
          city: editShip.city,
          state: editShip.state,
          postal: editShip.postal,
          country: editShip.country || "US",
        };
      }
      const res = await fetch(`/api/admin/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Save failed"); return; }
      const newFees = Object.keys(fees).length > 0 ? fees as typeof order.fee_breakdown : null;
      setOrder((prev) => ({
        ...prev,
        customer_name: editName || null,
        customer_email: editEmail || null,
        customer_phone_snapshot: editPhone || null,
        order_number: editOrderNum || null,
        created_at: editCreatedAt ? `${editCreatedAt}T00:00:00.000Z` : prev.created_at,
        fee_breakdown: newFees,
        ...(data.order?.amount_total !== undefined ? { amount_total: data.order.amount_total } : {}),
        ...(data.order?.order_items ? { order_items: data.order.order_items } : {}),
        shipping_address: editShip.line1.trim() ? {
          recipient_name: editShip.recipientName || null,
          address_line1: editShip.line1,
          address_line2: editShip.line2 || null,
          city: editShip.city,
          state_or_region: editShip.state,
          postal_code: editShip.postal,
          country: editShip.country || "US",
        } : prev.shipping_address,
        shipping_address_json: editShip.line1.trim() ? {
          recipient_name: editShip.recipientName || null,
          address_line1: editShip.line1,
          address_line2: editShip.line2 || null,
          city: editShip.city,
          state_or_region: editShip.state,
          postal_code: editShip.postal,
          country: editShip.country || "US",
        } : prev.shipping_address_json,
      }));
      setShowEditInfo(false);
      showToast("ok", "Order info updated");
    } finally {
      setSavingInfo(false);
    }
  }

  async function handleSaveItems() {
    setSavingItems(true);
    try {
      const existingItems = draftItems
        .filter((d) => !d.isNew)
        .map((d) => ({
          id: d.id,
          product_id: d.productId,
          product_name: d.productName.trim(),
          option_label: d.optionLabel.trim() || null,
          price_usd: parseFloat(d.price) || 0,
          quantity: parseInt(d.quantity) || 1,
        }));
      const newItems = draftItems
        .filter((d) => d.isNew)
        .map((d) => ({
          product_id: d.productId,
          product_name: d.productName.trim(),
          option_label: d.optionLabel.trim() || null,
          price_usd: parseFloat(d.price) || 0,
          quantity: parseInt(d.quantity) || 1,
        }));
      const res = await fetch(`/api/admin/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderItems: existingItems,
          newItems: newItems.length > 0 ? newItems : undefined,
          deleteItemIds: deletedItemIds.length > 0 ? deletedItemIds : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Save failed"); return; }
      // Re-fetch updated items from the response
      setOrder((prev) => ({
        ...prev,
        amount_total: data.order?.amount_total ?? prev.amount_total,
        order_items: data.order?.order_items ?? prev.order_items,
      }));
      setEditingItems(false);
      setDeletedItemIds([]);
      showToast("ok", "Items updated");
    } finally {
      setSavingItems(false);
    }
  }

  async function handleCancel() {
    setShowCancelModal(false);
    setActionLoading("cancel");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sendEmail: true, reason: cancelReason, restoreItems }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Cancel failed"); return; }
      setOrder((prev) => ({ ...prev, ...data.order }));
      setEditStatus("order_cancelled");
      showToast("ok", restoreItems ? "Order cancelled — items restored to available" : "Order cancelled — customer notified");
    } finally {
      setActionLoading(null);
    }
  }

  async function handleRefund() {
    if (!confirm("Issue a full Stripe refund?")) return;
    setActionLoading("refund");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/refund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Refund failed"); return; }
      setOrder((prev) => ({ ...prev, ...data.order }));
      setEditStatus("order_refunded");
      showToast("ok", "Refund issued via Stripe");
    } finally {
      setActionLoading(null);
    }
  }

  async function handleMarkPaid() {
    setActionLoading("mark-paid");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paidStatus: "paid" }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Failed"); return; }
      setOrder((prev) => ({ ...prev, status: "paid" }));
      showToast("ok", "Order marked as paid");
    } finally {
      setActionLoading(null);
    }
  }

  async function handleMarkRefunded() {
    if (!confirm("Mark this order as refunded in the database? Only use this if the refund was already issued outside of this admin panel.")) return;
    setActionLoading("mark-refunded");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/refund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manual: true }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Failed"); return; }
      setOrder((prev) => ({ ...prev, ...data.order }));
      setEditStatus("order_refunded");
      showToast("ok", "Order marked as refunded");
    } finally {
      setActionLoading(null);
    }
  }

  // Ship Now: piece in hand, confirmed at checkout; payment held for the
  // 24-hour change-of-mind window. Capture sends no customer email.
  const isShipNowHold = order.source !== "livestream" && order.order_items.length > 0 &&
    order.order_items.every((i) => i.inventory_type === "available_now");

  async function handleCapturePayment() {
    const captureMsg = isShipNowHold
      ? "Capture payment now? This charges the customer's authorized card and starts fulfillment. No email is sent (the customer was already confirmed at checkout)."
      : "Capture payment now? This charges the customer's authorized card and begins fulfillment.";
    const blacklisted = (order.review_flags?.blacklist?.length ?? 0) > 0;
    if (blacklisted) {
      // Explicit, separate confirmation for a blacklisted customer.
      if (!confirm("BLACKLISTED CUSTOMER — this customer matches a blacklist record.\n\nApprove this order and capture payment anyway?")) return;
    } else if (order.review_flags?.discountAbuse) {
      if (!confirm("Potential first-order discount abuse was flagged on this order.\n\n" + captureMsg)) return;
    } else if (!confirm(captureMsg)) return;
    setActionLoading("capture-payment");
    try {
      const post = (ack: boolean) => fetch(`/api/admin/orders/${order.id}/capture-payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acknowledgeBlacklist: ack }),
      });
      let res = await post(blacklisted);
      let data = await res.json();
      if (res.status === 409 && data.requiresAcknowledgement) {
        // The server's fresh blacklist check found a match this page didn't show.
        setOrder((prev) => ({ ...prev, review_flags: { version: 1, severity: "blacklist", checkedAt: new Date().toISOString(), discountAbuse: prev.review_flags?.discountAbuse ?? null, blacklist: data.blacklist ?? [] } }));
        if (!confirm("BLACKLISTED CUSTOMER — a blacklist match was just found for this customer.\n\nApprove this order and capture payment anyway?")) return;
        res = await post(true);
        data = await res.json();
      }
      if (!res.ok) { showToast("err", data.error ?? "Capture failed"); return; }
      setOrder((prev) => ({ ...prev, ...data.order }));
      setEditStatus(data.order?.order_status ?? "order_confirmed");
      showToast("ok", data.alreadyCaptured ? "Payment was already captured" : "Payment captured — fulfillment started");
    } finally {
      setActionLoading(null);
    }
  }

  async function handleReleaseAuthorization() {
    const confirmMsg = order.source === "livestream"
      ? "Release this authorization? The order will be cancelled and the livestream piece marked cancelled — no refund is issued since nothing was charged. No email is sent to the buyer."
      : isShipNowHold
        ? "Customer cancelled? Releasing the authorization cancels the order, puts the piece back on sale and emails the customer a cancellation confirmation — nothing was charged, so there is no refund and no Stripe fee."
        : "Release this authorization? The order will be cancelled and the customer notified — no refund is issued since nothing was charged.";
    if (!confirm(confirmMsg)) return;
    setActionLoading("release-authorization");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/release-authorization`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Release failed"); return; }
      setOrder((prev) => ({ ...prev, ...data.order }));
      setEditStatus("order_cancelled");
      showToast("ok", data.alreadyReleased ? "Authorization was already released" : "Authorization released — customer notified");
    } finally {
      setActionLoading(null);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      const res = await fetch(`/api/admin/orders/${order.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json();
        showToast("err", data.error ?? "Delete failed");
        return;
      }
      router.push("/orders-admin");
    } finally {
      setDeleting(false);
    }
  }

  async function handleToggleReviewWindow() {
    setActionLoading("review-window");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewWindowClosed: !order.review_window_closed }),
      });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Update failed"); return; }
      setOrder(data.order);
      showToast("ok", order.review_window_closed ? "Review window reopened" : "Review window closed");
    } catch {
      showToast("err", "Something went wrong");
    } finally {
      setActionLoading(null);
    }
  }

  async function handleResend() {
    setActionLoading("resend");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/resend-confirmation`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Resend failed"); return; }
      showToast("ok", "Confirmation email resent");
    } finally {
      setActionLoading(null);
    }
  }

  async function handleSaveEventDate(eventId: string, dateValue: string) {
    setEditingEventId(null);
    const event_time = dateValue ? new Date(dateValue + "T12:00:00").toISOString() : null;
    const res = await fetch(`/api/admin/shipments/events/${eventId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event_time }),
    });
    if (!res.ok) { showToast("err", "Failed to update date"); return; }
    setShipments((prev) => prev.map((s) => ({
      ...s,
      shipment_events: s.shipment_events.map((e) =>
        e.id === eventId ? { ...e, event_time: event_time } : e
      ),
    })));
  }

  async function handlePreviewEmail() {
    setActionLoading("preview");
    try {
      const res = await fetch(`/api/admin/orders/${order.id}/resend-confirmation`);
      const data = await res.json();
      if (!res.ok) { showToast("err", data.error ?? "Preview failed"); return; }
      setPreviewHtml(data.html);
    } finally {
      setActionLoading(null);
    }
  }

  // Covers both terminal outcomes — cancelled (never completed as a sale) and
  // refunded (completed, then fully unwound) — gating actions that only make
  // sense for a still-live order (Mark as Paid, Cancel Order).
  const isCancelled = order.order_status === "order_cancelled" || order.order_status === "order_refunded";
  const total = order.order_items.reduce((s, i) => s + (i.line_total ?? (i.price_usd ?? 0) * i.quantity), 0);
  const displayTotal = (order.amount_total != null ? order.amount_total / 100 : total).toFixed(2);

  return (
    <>
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      {/* Toast */}
      {toast && (
        <div className={`fixed bottom-4 left-4 right-4 sm:left-auto sm:right-4 sm:w-auto z-50 px-4 py-3 rounded-lg shadow-lg text-sm font-medium text-center sm:text-left ${
          toast.type === "ok" ? "bg-emerald-700 text-white" : "bg-red-600 text-white"
        }`}>
          {toast.msg}
        </div>
      )}

      <div className="mx-auto max-w-5xl px-4 sm:px-6 py-5 sm:py-8">
        {/* Back */}
        <button
          onClick={() => router.push("/orders-admin")}
          className="flex items-center gap-1.5 text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 mb-5 transition-colors"
        >
          <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="15 18 9 12 15 6" />
          </svg>
          All Orders
        </button>

        <OrderReviewBanners
          flags={order.review_flags ?? null}
          acknowledgedAt={order.review_acknowledged_at ?? null}
          discountAmountCents={order.discount_amount_cents ?? 0}
        />

        {/* Order header */}
        <div className="mb-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="text-xl sm:text-2xl font-bold font-mono text-gray-900 dark:text-gray-100 truncate">
                {order.order_number ?? "No Order #"}
              </h1>
              <p className="text-xs text-gray-400 mt-0.5">{fmtDate(order.created_at)} · {order.source}</p>
            </div>
            <div className="text-right shrink-0">
              <p className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-gray-100">
                ${displayTotal}
              </p>
              <p className="text-xs text-gray-400 uppercase">{order.currency}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 mt-3">
            <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${STATUS_COLORS[order.order_status]}`}>
              {STATUS_LABELS[order.order_status]}
            </span>
            <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${
              order.status === "paid" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400" :
              order.status === "refunded" ? "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400" :
              "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400"
            }`}>
              {order.status}
            </span>
            {orderType === "custom" && (
              <span className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-400">
                Custom Order
              </span>
            )}
          </div>
        </div>

        {/* Two-column grid — management panel renders first in DOM (shown first on mobile) */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-5">

          {/* RIGHT column — Manage + Actions (order-first on mobile) */}
          <div className="lg:col-start-3 space-y-4 order-first lg:order-last">

            {/* Manage Order */}
            <div className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 px-4 py-4 space-y-4">
              <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Manage Order</h2>

              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Order Status</label>
                <select
                  value={editStatus}
                  onChange={(e) => {
                    const s = e.target.value as OrderStatus;
                    setEditStatus(s);
                    setSendEmail(EMAILABLE_STATUSES.has(s) && s !== order.order_status);
                  }}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  {ALL_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Estimated Delivery Date</label>
                <input
                  type="date"
                  value={editDelivery}
                  onChange={(e) => setEditDelivery(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
                {editDelivery && editDelivery !== (order.estimated_delivery_date ?? "") && (
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">Customer will be emailed the new date on save.</p>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Internal Notes</label>
                <textarea
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  rows={3}
                  placeholder="Admin-only notes…"
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-emerald-500 resize-none"
                />
              </div>

              {/* Order type */}
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Order Type</label>
                <select
                  value={orderType}
                  onChange={async (e) => {
                    const val = e.target.value as "standard" | "custom";
                    setOrderType(val);
                    await fetch(`/api/admin/orders/${order.id}`, {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ orderType: val }),
                    });
                  }}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="standard">Standard Order</option>
                  <option value="custom">Custom Order</option>
                </select>
              </div>

              {EMAILABLE_STATUSES.has(editStatus) && editStatus !== order.order_status && (
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={sendEmail}
                    onChange={(e) => setSendEmail(e.target.checked)}
                    className="rounded text-emerald-600 focus:ring-emerald-500"
                  />
                  <span className="text-sm text-gray-600 dark:text-gray-300">Notify customer via email</span>
                </label>
              )}

              <button
                onClick={handleSave}
                disabled={saving}
                className="w-full rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white py-2.5 text-sm font-medium transition-colors"
              >
                {saving ? "Saving…" : "Save Changes"}
              </button>
            </div>

            {/* Inventory Expense */}
            <div className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 px-4 py-4 space-y-3">
              <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Inventory Expense</h2>

              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Cost Source</label>
                <select
                  value={expenseSource}
                  onChange={(e) => setExpenseSource(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="">— Not set —</option>
                  <option value="manual">Manual entry</option>
                  <option value="batch_allocated">Batch allocated</option>
                  <option value="legacy_import_price">Legacy import price</option>
                  <option value="none">No cost (N/A)</option>
                </select>
              </div>

              {(expenseSource === "manual" || expenseSource === "batch_allocated") && (
                <div>
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Amount (USD)</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
                    <input
                      type="number" min="0" step="0.01"
                      value={expenseAmount}
                      onChange={(e) => setExpenseAmount(e.target.value)}
                      placeholder="0.00"
                      className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm pl-7 pr-3 py-2 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Notes</label>
                <input
                  value={expenseNotes}
                  onChange={(e) => setExpenseNotes(e.target.value)}
                  placeholder="Optional"
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <button
                onClick={handleSaveExpense}
                disabled={savingExpense}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60 text-gray-700 dark:text-gray-300 py-2 text-sm font-medium transition-colors"
              >
                {savingExpense ? "Saving…" : "Save Expense"}
              </button>
            </div>

            {/* Payment — manual-capture (authorized at checkout) orders only */}
            {order.capture_status && (() => {
              const deadlineBadge = captureDeadlineBadge(order.authorization_expires_at, order.capture_status);
              // A deadline Stripe reported (card capture_before) is authoritative;
              // an estimated one only warns — the server re-checks Stripe on capture.
              const pastDeadline = deadlineBadge?.label === "Expired";
              const isExpired = order.capture_status === "authorization_expired" || (pastDeadline && order.authorization_expires_at_source !== "estimated");
              const canCapture = order.capture_status === "authorized" && !isExpired;
              const canRelease = order.capture_status === "authorized" || order.capture_status === "authorization_expired";
              return (
                <div className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 px-4 py-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Payment</h2>
                    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${CAPTURE_STATUS_COLORS[order.capture_status] ?? "bg-gray-100 text-gray-600"}`}>
                      {CAPTURE_STATUS_LABELS[order.capture_status] ?? order.capture_status}
                    </span>
                  </div>

                  <div className="space-y-1.5 text-sm">
                    {order.capture_payment_method && (
                      <div className="flex justify-between">
                        <span className="text-gray-500 dark:text-gray-400">Payment method</span>
                        <span className="font-medium text-gray-900 dark:text-gray-100">
                          {CAPTURE_PAYMENT_METHOD_LABELS[order.capture_payment_method] ?? order.capture_payment_method}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between">
                      <span className="text-gray-500 dark:text-gray-400">Authorized amount</span>
                      <span className="font-medium text-gray-900 dark:text-gray-100">
                        {order.authorized_amount != null ? `$${(order.authorized_amount / 100).toFixed(2)}` : "—"}
                      </span>
                    </div>
                    {order.captured_amount != null && (
                      <div className="flex justify-between">
                        <span className="text-gray-500 dark:text-gray-400">Captured amount</span>
                        <span className="font-medium text-gray-900 dark:text-gray-100">${(order.captured_amount / 100).toFixed(2)}</span>
                      </div>
                    )}
                    {order.authorization_expires_at && (
                      <div className="flex justify-between items-center">
                        <span className="text-gray-500 dark:text-gray-400">Capture deadline</span>
                        <span className="flex items-center gap-1.5">
                          <span className="font-medium text-gray-900 dark:text-gray-100">{fmtDate(order.authorization_expires_at)}</span>
                          {order.capture_status === "authorized" && (
                            <span className="text-xs text-gray-500 dark:text-gray-400">({timeRemaining(order.authorization_expires_at)}{order.authorization_expires_at_source === "estimated" ? ", estimated" : ""})</span>
                          )}
                          {deadlineBadge && (
                            <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${deadlineBadge.color}`}>
                              {deadlineBadge.label}
                            </span>
                          )}
                        </span>
                      </div>
                    )}
                    {order.latest_stripe_status && (
                      <div className="flex justify-between">
                        <span className="text-gray-500 dark:text-gray-400">PaymentIntent status</span>
                        <span className="font-mono text-xs text-gray-700 dark:text-gray-300">{order.latest_stripe_status}</span>
                      </div>
                    )}
                  </div>

                  <button
                    onClick={handleCapturePayment}
                    disabled={!!actionLoading || !canCapture}
                    className="w-full rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed text-white py-2.5 text-sm font-medium transition-colors"
                  >
                    {actionLoading === "capture-payment" ? "Capturing…" : order.source === "livestream" || isShipNowHold ? "Capture Payment (after 24h window)" : "Confirm Available & Capture Payment"}
                  </button>

                  <button
                    onClick={handleReleaseAuthorization}
                    disabled={!!actionLoading || !canRelease}
                    className="w-full rounded-lg border border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50 disabled:cursor-not-allowed text-red-600 dark:text-red-400 py-2.5 text-sm font-medium transition-colors"
                  >
                    {actionLoading === "release-authorization" ? "Releasing…" : order.source === "livestream" || isShipNowHold ? "Customer Cancelled — Release Authorization" : "Piece Unavailable — Release Authorization"}
                  </button>

                  {isExpired && order.capture_status === "authorized" && (
                    <p className="text-xs text-red-600 dark:text-red-400">
                      This authorization has passed its expiration — capture is disabled. Verify status on Stripe or release the authorization.
                    </p>
                  )}
                  {pastDeadline && !isExpired && order.capture_status === "authorized" && (
                    <p className="text-xs text-amber-600 dark:text-amber-400">
                      Past the estimated authorization window for this payment method. Capture will be verified against Stripe and refused if the hold has lapsed.
                    </p>
                  )}
                  {order.capture_status === "authorization_expired" && (
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      The hold expired before capture. The piece, any store credit and any coupon redemption were released automatically. To proceed, ask the customer to check out again.
                    </p>
                  )}
                </div>
              );
            })()}

            {/* Claims / Returns */}
            <ClaimsSummaryCard orderId={order.id} />

            {/* Actions */}
            <div className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 px-4 py-4 space-y-2">
              <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-3">Actions</h2>

              <button
                onClick={() => {
                  setEditName(order.customer_name ?? "");
                  setEditEmail(order.customer_email ?? "");
                  setEditPhone(order.customer_phone_snapshot ?? "");
                  setEditOrderNum(order.order_number ?? "");
                  setEditCreatedAt(order.created_at.slice(0, 10));
                  setEditFeeShipping(String(order.fee_breakdown?.shipping ?? ""));
                  setEditFeeTax(String(order.fee_breakdown?.tax ?? ""));
                  setEditFeePaypal(String(order.fee_breakdown?.paypal ?? ""));
                  setEditFeeBnpl(String(order.fee_breakdown?.bnpl ?? ""));
                  setEditFeeInsurance(String(order.fee_breakdown?.insurance ?? ""));
                  setEditFeeDiscount(String(order.fee_breakdown?.discount ?? ""));
                  setEditFeeOther(String(order.fee_breakdown?.other ?? ""));
                  setEditFeeOtherLabel(order.fee_breakdown?.otherLabel ?? "");
                  setEditShip({
                    recipientName: effectiveAddress?.recipient_name ?? "",
                    line1: effectiveAddress?.address_line1 ?? "",
                    line2: effectiveAddress?.address_line2 ?? "",
                    city: effectiveAddress?.city ?? "",
                    state: effectiveAddress?.state_or_region ?? "",
                    postal: effectiveAddress?.postal_code ?? "",
                    country: effectiveAddress?.country ?? "US",
                  });
                  setEditModalItems(order.order_items.map((i) => ({
                    id: i.id,
                    productId: i.product_id,
                    productName: i.product_name,
                    optionLabel: i.option_label ?? "",
                    price: String(i.price_usd ?? ""),
                    quantity: String(i.quantity),
                  })));
                  setEditModalDeletedIds([]);
                  void ensureInventoryProducts();
                  setShowEditInfo(true);
                }}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 text-gray-700 dark:text-gray-300 py-2.5 text-sm font-medium transition-colors"
              >
                Edit Order Info
              </button>

              <div className="flex gap-2">
                <button
                  onClick={handlePreviewEmail}
                  disabled={!!actionLoading}
                  className="flex-1 rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60 text-gray-700 dark:text-gray-300 py-2.5 text-sm font-medium transition-colors"
                >
                  {actionLoading === "preview" ? "Loading…" : "Preview Email"}
                </button>
                <button
                  onClick={handleResend}
                  disabled={!!actionLoading}
                  className="flex-1 rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60 text-gray-700 dark:text-gray-300 py-2.5 text-sm font-medium transition-colors"
                >
                  {actionLoading === "resend" ? "Sending…" : "Resend Email"}
                </button>
              </div>

              {/* Legacy paid/refund controls — hidden for manual-capture orders, which
                  use the dedicated Payment section's Capture/Release buttons instead. */}
              {!order.capture_status && order.status === "unpaid" && !isCancelled && (
                <button
                  onClick={handleMarkPaid}
                  disabled={!!actionLoading}
                  className="w-full rounded-lg border border-emerald-300 dark:border-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 disabled:opacity-60 text-emerald-700 dark:text-emerald-400 py-2.5 text-sm font-medium transition-colors"
                >
                  {actionLoading === "mark-paid" ? "Saving…" : "Mark as Paid"}
                </button>
              )}

              {!order.capture_status && order.status !== "refunded" && order.stripe_payment_intent_id && (
                <button
                  onClick={handleRefund}
                  disabled={!!actionLoading}
                  className="w-full rounded-lg border border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-60 text-red-600 dark:text-red-400 py-2.5 text-sm font-medium transition-colors"
                >
                  {actionLoading === "refund" ? "Refunding…" : "Refund via Stripe"}
                </button>
              )}

              {!order.capture_status && order.status !== "refunded" && (
                <button
                  onClick={handleMarkRefunded}
                  disabled={!!actionLoading}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60 text-gray-600 dark:text-gray-400 py-2.5 text-sm font-medium transition-colors"
                >
                  {actionLoading === "mark-refunded" ? "Saving…" : "Mark as Refunded"}
                </button>
              )}

              {/* Manual-capture orders that HAVE been captured can still be refunded
                  via the standard Stripe refund flow. */}
              {order.capture_status === "captured" && (
                <button
                  onClick={handleRefund}
                  disabled={!!actionLoading}
                  className="w-full rounded-lg border border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-60 text-red-600 dark:text-red-400 py-2.5 text-sm font-medium transition-colors"
                >
                  {actionLoading === "refund" ? "Refunding…" : "Refund via Stripe"}
                </button>
              )}

              {!isCancelled && (
                <button
                  onClick={() => { setCancelReason("customer_cancelled"); setRestoreItems(false); setShowCancelModal(true); }}
                  disabled={actionLoading === "cancel"}
                  className="w-full rounded-lg border border-red-200 dark:border-red-800/50 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-60 text-red-600 dark:text-red-400 py-2.5 text-sm font-medium transition-colors"
                >
                  {actionLoading === "cancel" ? "Cancelling…" : "Cancel Order"}
                </button>
              )}

              {order.customer_email && (
                <button
                  onClick={() => setShowIssueCredit(true)}
                  className="w-full rounded-lg border border-emerald-300 dark:border-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 text-emerald-700 dark:text-emerald-400 py-2.5 text-sm font-medium transition-colors"
                >
                  Issue Store Credit
                </button>
              )}

              {order.order_status === "delivered" && (
                <button
                  onClick={handleToggleReviewWindow}
                  disabled={!!actionLoading}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60 text-gray-600 dark:text-gray-400 py-2.5 text-sm font-medium transition-colors"
                >
                  {actionLoading === "review-window" ? "Saving…" : order.review_window_closed ? "Reopen Review Window" : "Close Review Window"}
                </button>
              )}

              <div className="pt-1 border-t border-gray-100 dark:border-gray-800">
                <button
                  onClick={() => { setDeleteConfirmText(""); setShowDeleteModal(true); }}
                  className="w-full rounded-lg border border-red-300 dark:border-red-700 hover:bg-red-50 dark:hover:bg-red-900/20 text-red-700 dark:text-red-400 py-2.5 text-sm font-medium transition-colors"
                >
                  Delete Order
                </button>
              </div>
            </div>
          </div>

          {/* LEFT column — Items, Customer, Shipping (order-last on mobile) */}
          <div className="lg:col-span-2 space-y-4 order-last lg:order-first">

            {/* Items */}
            <div className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 overflow-hidden">
              <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-800 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                  Items ({order.order_items.length})
                </h2>
                {!editingItems ? (
                  <button
                    onClick={() => {
                      setDraftItems(order.order_items.map((i) => ({
                        id: i.id,
                        productId: i.product_id,
                        productName: i.product_name,
                        optionLabel: i.option_label ?? "",
                        price: String(i.price_usd ?? ""),
                        quantity: String(i.quantity),
                      })));
                      setDeletedItemIds([]);
                      void ensureInventoryProducts();
                      setEditingItems(true);
                    }}
                    className="text-xs text-gray-400 hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors"
                  >
                    Edit items
                  </button>
                ) : (
                  <div className="flex gap-3">
                    <button onClick={() => { setEditingItems(false); setDeletedItemIds([]); }} className="text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors">Cancel</button>
                    <button onClick={handleSaveItems} disabled={savingItems} className="text-xs text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50 transition-colors">
                      {savingItems ? "Saving…" : "Save"}
                    </button>
                  </div>
                )}
              </div>
              <div className="divide-y divide-gray-50 dark:divide-gray-800">
                {(editingItems ? draftItems : order.order_items.map((item) => ({
                  id: item.id,
                  productId: item.product_id,
                  productName: item.product_name,
                  optionLabel: item.option_label ?? "",
                  price: String(item.price_usd ?? ""),
                  quantity: String(item.quantity),
                })) as DraftItem[]).map((draft, idx) => {
                  const item = order.order_items.find((i) => i.id === draft.id);
                  const productId = draft.productId ?? item?.product_id ?? null;
                  const imgSrc = productId ? itemImages[productId] : "";
                  const productHref = productId ? (productLinks[productId] ?? null) : null;
                  const cogs = productId ? productCogs[productId] : undefined;
                  const lineTotal = ((parseFloat(draft.price) || 0) * (parseInt(draft.quantity) || 1)).toFixed(2);
                  return (
                    <div key={draft.id} className="flex gap-3 px-4 py-3 items-start">
                      {!editingItems && (
                        <div className="w-14 h-14 rounded-lg overflow-hidden bg-gray-100 dark:bg-gray-800 shrink-0 mt-0.5">
                          {imgSrc ? (
                            productHref ? (
                              <a href={productHref} target="_blank" rel="noopener noreferrer" className="block w-full h-full">
                                <Image src={imgSrc} alt={draft.productName} width={56} height={56} className="w-full h-full object-cover hover:opacity-80 transition-opacity" unoptimized />
                              </a>
                            ) : (
                              <Image src={imgSrc} alt={draft.productName} width={56} height={56} className="w-full h-full object-cover" unoptimized />
                            )
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-gray-300 dark:text-gray-600">
                              <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                                <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" />
                              </svg>
                            </div>
                          )}
                        </div>
                      )}
                      <div className="flex-1 min-w-0">
                        {editingItems ? (
                          <div className="space-y-1.5">
                            <InventoryProductPicker
                              value={draft.productName}
                              products={inventoryProducts}
                              loading={inventoryLoading}
                              active={activeInlinePicker === idx}
                              onFocus={() => {
                                setActiveInlinePicker(idx);
                                void ensureInventoryProducts();
                              }}
                              onBlur={() => setTimeout(() => setActiveInlinePicker(null), 120)}
                              onChange={(value) => setDraftItems((prev) => prev.map((d, i) => i === idx ? { ...d, productName: value } : d))}
                              onSelect={(product) => {
                                applyInventorySelection(product, idx, setDraftItems);
                                setActiveInlinePicker(null);
                              }}
                              inputClassName="w-full rounded border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2 py-1 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                            />
                            <input
                              value={draft.optionLabel}
                              onChange={(e) => setDraftItems((prev) => prev.map((d, i) => i === idx ? { ...d, optionLabel: e.target.value } : d))}
                              placeholder="Option / variant (optional)"
                              className="w-full rounded border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2 py-1 text-gray-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                            />
                            <div className="flex gap-2 items-center">
                              <div className="relative w-24">
                                <span className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs">$</span>
                                <input
                                  type="number" inputMode="decimal" min="0" step="0.01"
                                  value={draft.price}
                                  onChange={(e) => setDraftItems((prev) => prev.map((d, i) => i === idx ? { ...d, price: e.target.value } : d))}
                                  className="w-full rounded border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs pl-5 pr-2 py-1 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                                />
                              </div>
                              <span className="text-xs text-gray-400">×</span>
                              <input
                                type="number" inputMode="numeric" min="1"
                                value={draft.quantity}
                                onChange={(e) => setDraftItems((prev) => prev.map((d, i) => i === idx ? { ...d, quantity: e.target.value } : d))}
                                className="w-12 rounded border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2 py-1 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                              />
                              <span className="text-xs text-gray-600 dark:text-gray-400 ml-1">${lineTotal}</span>
                              <button
                                type="button"
                                onClick={() => {
                                  if (!draft.isNew) setDeletedItemIds((prev) => [...prev, draft.id]);
                                  setDraftItems((prev) => prev.filter((_, i) => i !== idx));
                                }}
                                className="ml-auto text-xs text-red-400 hover:text-red-600 dark:hover:text-red-400 transition-colors"
                              >
                                Remove
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <p className="text-sm font-medium text-gray-900 dark:text-gray-100 leading-snug line-clamp-2">{draft.productName}</p>
                            {draft.optionLabel && <p className="text-xs text-gray-400 mt-0.5">{draft.optionLabel}</p>}
                            {cogs != null && <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">COGS ${cogs.toFixed(2)}</p>}
                            {parseInt(draft.quantity) > 1 && <p className="text-xs text-gray-400">×{draft.quantity}</p>}
                          </>
                        )}
                      </div>
                      {!editingItems && (
                        <p className="text-sm font-semibold text-gray-800 dark:text-gray-200 shrink-0 ml-2">${lineTotal}</p>
                      )}
                    </div>
                  );
                })}
                {editingItems && (
                  <div className="px-4 py-2">
                    <button
                      type="button"
                      onClick={() => {
                        void ensureInventoryProducts();
                        setDraftItems((prev) => [...prev, { id: `new-${Date.now()}`, productId: null, productName: "", optionLabel: "", price: "", quantity: "1", isNew: true }]);
                      }}
                      className="text-xs text-emerald-700 dark:text-emerald-400 hover:underline"
                    >
                      + Add item
                    </button>
                  </div>
                )}
              </div>
              <div className="border-t border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-900/60 px-4 py-3 space-y-1.5">
                <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                  <span>Items subtotal</span>
                  <span>${total.toFixed(2)}</span>
                </div>
                {(order.fee_breakdown?.shipping ?? 0) > 0 && (
                  <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                    <span>Shipping</span><span>+${order.fee_breakdown!.shipping!.toFixed(2)}</span>
                  </div>
                )}
                {(order.fee_breakdown?.tax ?? 0) > 0 && (
                  <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                    <span>Tax</span><span>+${order.fee_breakdown!.tax!.toFixed(2)}</span>
                  </div>
                )}
                {(order.fee_breakdown?.paypal ?? 0) > 0 && (
                  <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                    <span>Transaction Fee</span><span>+${order.fee_breakdown!.paypal!.toFixed(2)}</span>
                  </div>
                )}
                {(order.fee_breakdown?.bnpl ?? 0) > 0 && (
                  <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                    <span>Installment Fee</span><span>+${order.fee_breakdown!.bnpl!.toFixed(2)}</span>
                  </div>
                )}
                {(order.fee_breakdown?.insurance ?? 0) > 0 && (
                  <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                    <span>Insurance</span><span>+${order.fee_breakdown!.insurance!.toFixed(2)}</span>
                  </div>
                )}
                {(order.fee_breakdown?.discount ?? 0) > 0 && (
                  <div className="flex justify-between text-xs text-emerald-600 dark:text-emerald-400">
                    <span>Discount</span><span>−${order.fee_breakdown!.discount!.toFixed(2)}</span>
                  </div>
                )}
                {(order.fee_breakdown?.other ?? 0) > 0 && (
                  <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
                    <span>{order.fee_breakdown!.otherLabel ?? "Other"}</span>
                    <span>+${order.fee_breakdown!.other!.toFixed(2)}</span>
                  </div>
                )}
                {order.store_credit_used_cents > 0 && (
                  <div className="flex justify-between text-xs text-emerald-600 dark:text-emerald-400">
                    <span>Store credit applied</span><span>−${(order.store_credit_used_cents / 100).toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between items-center pt-1 border-t border-gray-200 dark:border-gray-700">
                  <span className="text-sm font-semibold text-gray-600 dark:text-gray-400">
                    {order.store_credit_used_cents > 0 ? "Order Value" : "Total"}
                  </span>
                  <span className="text-sm font-bold text-gray-900 dark:text-gray-100">
                    ${displayTotal} {order.currency.toUpperCase()}
                  </span>
                </div>
                {order.store_credit_used_cents > 0 && (
                  <div className="flex justify-between items-center text-xs text-gray-500 dark:text-gray-400">
                    <span>New payment (via {order.source.charAt(0).toUpperCase() + order.source.slice(1)})</span>
                    <span className="font-medium text-emerald-700 dark:text-emerald-400">
                      {revenue != null ? `$${(revenue.netRevenueCents / 100).toFixed(2)}` : "—"}
                    </span>
                  </div>
                )}
                {refunds.map((r, i) => (
                  <div key={`${r.reference ?? "refund"}-${i}`} className={`flex justify-between items-center text-xs ${r.source === "store_credit" ? "text-amber-600 dark:text-amber-400" : "text-red-500 dark:text-red-400"}`}>
                    <span>
                      {r.source === "store_credit" ? "Refunded as store credit" : "Refunded"}
                      {r.date ? ` ${new Date(r.date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}` : ""}
                      <span className="text-gray-400">
                        {" · "}
                        {r.source === "claim" ? "claim" : r.source === "stripe" ? "Stripe" : r.source === "manual" ? (r.label ?? "manual") : (r.label ?? "store credit")}
                      </span>
                      {r.creditId && (
                        <a href={`/store-credits-admin/${r.creditId}`} className="ml-1 underline text-gray-400 hover:text-gray-600">{r.reference ?? "view"}</a>
                      )}
                    </span>
                    <span>−${(r.amountCents / 100).toFixed(2)}</span>
                  </div>
                ))}
                {revenue != null && (refunds.length > 0 || revenue.reconciliation != null || order.order_status === "order_cancelled" || order.order_status === "order_refunded") && (
                  <div className="mt-1 pt-1 border-t border-gray-100 dark:border-gray-800 space-y-0.5 text-xs">
                    {revenue.monetaryRefundCents > 0 && (
                      <div className="flex justify-between text-gray-500 dark:text-gray-400"><span>Money refunded</span><span>−${(revenue.monetaryRefundCents / 100).toFixed(2)}</span></div>
                    )}
                    {revenue.storeCreditRefundCents > 0 && (
                      <div className="flex justify-between text-gray-500 dark:text-gray-400"><span>Store credit refunded <span className="text-gray-400">(not cash)</span></span><span>−${(revenue.storeCreditRefundCents / 100).toFixed(2)}</span></div>
                    )}
                    <div className="flex justify-between font-semibold text-gray-700 dark:text-gray-300">
                      <span>Net sales</span>
                      <span>{revenue.netSalesCents != null ? `$${(revenue.netSalesCents / 100).toFixed(2)}` : "needs review"}</span>
                    </div>
                    <div className="flex justify-between text-gray-500 dark:text-gray-400">
                      <span>Cash kept <span className="text-gray-400">(received ${(revenue.cashCollectedCents / 100).toFixed(2)})</span></span>
                      <span>${(revenue.netCashCents / 100).toFixed(2)}</span>
                    </div>
                  </div>
                )}
                {revenue?.reconciliation && (
                  <div className="mt-1 rounded-md bg-red-50 dark:bg-red-900/20 px-2 py-1.5 text-xs text-red-700 dark:text-red-300">
                    {revenue.reconciliation.code === "refund_sync_needed"
                      ? `This order's ledger and Stripe differ by $${(revenue.reconciliation.cents / 100).toFixed(2)} in refunds. Use "Sync refunds from Stripe".`
                      : `Needs manual reconciliation: cancelled with $${(revenue.reconciliation.cents / 100).toFixed(2)} paid, and no refund, store credit or kept amount on record.`}
                  </div>
                )}
                {order.stripe_payment_intent_id && (
                  <div className="pt-1 flex items-center gap-2">
                    <button type="button" onClick={syncRefunds} disabled={refundSync.busy}
                      className="text-xs text-gray-500 dark:text-gray-400 underline hover:text-gray-700 dark:hover:text-gray-200 disabled:opacity-50">
                      {refundSync.busy ? "Checking Stripe…" : "Sync refunds from Stripe"}
                    </button>
                    {refundSync.message && <span className={`text-xs ${refundSync.error ? "text-red-500" : "text-gray-400"}`}>{refundSync.message}</span>}
                  </div>
                )}
                {order.store_credit_id && (
                  <div className="pt-1">
                    <a href={`/store-credits-admin/${order.store_credit_id}`} className="text-xs text-emerald-700 dark:text-emerald-400 hover:underline">
                      View store credit used on this order &rarr;
                    </a>
                  </div>
                )}
              </div>
            </div>

            {/* Add tracking — for orders with no shipments yet */}
            {shipments.length === 0 && (
              <div className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 overflow-hidden">
                <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-800">
                  <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Add Tracking</h2>
                </div>
                <div className="px-4 py-4 space-y-3">
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[10px] font-medium text-gray-400 dark:text-gray-500 mb-0.5">Carrier</label>
                      <select
                        value={newTracking.carrier}
                        onChange={(e) => setNewTracking((p) => ({ ...p, carrier: e.target.value }))}
                        className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2.5 py-1.5 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      >
                        <option value="UPS">UPS</option>
                        <option value="FedEx">FedEx</option>
                        <option value="USPS">USPS</option>
                        <option value="">Other</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] font-medium text-gray-400 dark:text-gray-500 mb-0.5">Tracking #</label>
                      <input
                        type="text"
                        value={newTracking.tracking_number}
                        onChange={(e) => setNewTracking((p) => ({ ...p, tracking_number: e.target.value }))}
                        placeholder="Tracking number"
                        className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2.5 py-1.5 text-gray-800 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-medium text-gray-400 dark:text-gray-500 mb-0.5">Est. Delivery From</label>
                      <input
                        type="date"
                        value={newTracking.estimated_delivery_start}
                        onChange={(e) => setNewTracking((p) => ({ ...p, estimated_delivery_start: e.target.value }))}
                        className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2.5 py-1.5 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-medium text-gray-400 dark:text-gray-500 mb-0.5">Est. Delivery To</label>
                      <input
                        type="date"
                        value={newTracking.estimated_delivery_end}
                        onChange={(e) => setNewTracking((p) => ({ ...p, estimated_delivery_end: e.target.value }))}
                        className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2.5 py-1.5 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="block text-[10px] font-medium text-gray-400 dark:text-gray-500 mb-0.5">
                        Custom URL <span className="font-normal">(optional — auto-generated for UPS/FedEx/USPS)</span>
                      </label>
                      <input
                        type="url"
                        value={newTracking.tracking_url}
                        onChange={(e) => setNewTracking((p) => ({ ...p, tracking_url: e.target.value }))}
                        placeholder="https://… (only needed for other carriers)"
                        className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2.5 py-1.5 text-gray-800 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      />
                      {(() => {
                        const resolvedUrl = buildTrackingUrl(newTracking.carrier, newTracking.tracking_number, newTracking.tracking_url || null);
                        if (!resolvedUrl) return null;
                        return (
                          <a href={resolvedUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[10px] text-emerald-600 dark:text-emerald-400 hover:underline mt-1">
                            Preview tracking link ↗
                          </a>
                        );
                      })()}
                    </div>
                  </div>
                  <div className="flex justify-end pt-1">
                    <button
                      onClick={handleCreateShipment}
                      disabled={savingNewShipment || !newTracking.tracking_number.trim()}
                      className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50"
                    >
                      {savingNewShipment ? "Saving…" : "Save tracking info"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Shipments */}
            {shipments.length > 0 && (
              <div className="space-y-4">
                {shipments.map((shipment) => {
                  const draft = getShipmentDraft(shipment.id, shipment);
                  const hasDraft = !!shipmentDrafts[shipment.id];
                  const sortedEvents = [...(shipment.shipment_events ?? [])].sort((a, b) => a.sort_order - b.sort_order);
                  const currentIdx = sortedEvents.findIndex((e) => e.is_current);
                  const currentEvent = currentIdx >= 0 ? sortedEvents[currentIdx] : undefined;
                  const isLastEvent = currentIdx >= 0 && currentIdx === sortedEvents.length - 1;
                  const itemNames = (shipment.shipment_items ?? [])
                    .map((si) => {
                      const oi = order.order_items.find((i) => i.id === si.order_item_id);
                      return oi ? oi.product_name + (oi.option_label ? ` — ${oi.option_label}` : "") : null;
                    })
                    .filter(Boolean) as string[];

                  return (
                    <div key={shipment.id} className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 overflow-hidden">
                      {/* Header */}
                      <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-800 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                            {shipment.shipment_number ?? "Shipment"}
                          </h2>
                          <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${
                            shipment.fulfillment_type === "available_now"
                              ? "bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-400"
                              : "bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-400"
                          }`}>
                            {shipment.fulfillment_type === "available_now" ? "Ship Now" : "Sourced for You"}
                          </span>
                        </div>
                        <div className="flex items-center gap-3">
                          {currentEvent && currentIdx > 0 && (
                            <button
                              onClick={() => handleRevertEvent(shipment.id)}
                              disabled={revertingShipment === shipment.id}
                              className="text-xs font-medium text-gray-400 hover:text-amber-600 dark:hover:text-amber-400 hover:underline disabled:opacity-50"
                            >
                              {revertingShipment === shipment.id ? "Reverting…" : "← Revert"}
                            </button>
                          )}
                          {!isLastEvent && (
                            <button
                              onClick={() => handleAdvanceEvent(shipment.id)}
                              disabled={advancingShipment === shipment.id}
                              className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50"
                            >
                              {advancingShipment === shipment.id ? "Advancing…" : "Advance →"}
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="px-4 py-3 space-y-4">
                        {/* Items in shipment */}
                        {itemNames.length > 0 && (
                          <div className="text-xs text-gray-500 dark:text-gray-400 space-y-0.5">
                            {itemNames.map((n, i) => <p key={i}>{n}</p>)}
                          </div>
                        )}

                        {/* Event timeline */}
                        <ol className="space-y-1.5">
                          {sortedEvents.map((ev) => (
                            <li key={ev.id} className="flex items-start gap-2">
                              <div className={`mt-0.5 w-2.5 h-2.5 rounded-full shrink-0 ${
                                ev.is_completed ? "bg-emerald-500" :
                                ev.is_current   ? "bg-amber-400 animate-pulse" :
                                "bg-gray-200 dark:bg-gray-700"
                              }`} />
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <p className={`text-xs font-medium ${
                                  ev.is_current   ? "text-amber-700 dark:text-amber-300" :
                                  ev.is_completed ? "text-gray-500 dark:text-gray-400" :
                                  "text-gray-400 dark:text-gray-600"
                                }`}>
                                  {ev.label}
                                  {ev.is_current && <span className="ml-1.5 text-[10px] bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 px-1.5 py-0.5 rounded-full">Current</span>}
                                </p>
                                {(ev.is_completed || ev.is_current) && (
                                  editingEventId === ev.id ? (
                                    <input
                                      type="date"
                                      autoFocus
                                      defaultValue={ev.event_time ? new Date(ev.event_time).toISOString().slice(0, 10) : ""}
                                      className="text-[11px] bg-white dark:bg-gray-800 border border-emerald-400 rounded px-1 py-0.5 text-gray-700 dark:text-gray-200 focus:outline-none"
                                      onChange={(e) => setEditingEventDate(e.target.value)}
                                      onBlur={() => handleSaveEventDate(ev.id, editingEventDate || (ev.event_time ? new Date(ev.event_time).toISOString().slice(0, 10) : ""))}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                                        if (e.key === "Escape") setEditingEventId(null);
                                      }}
                                    />
                                  ) : (
                                    <button
                                      onClick={() => {
                                        setEditingEventDate(ev.event_time ? new Date(ev.event_time).toISOString().slice(0, 10) : "");
                                        setEditingEventId(ev.id);
                                      }}
                                      className="text-[10px] text-gray-400 hover:text-emerald-600 dark:hover:text-emerald-400 font-normal hover:underline"
                                      title="Click to edit date"
                                    >
                                      {ev.event_time
                                        ? new Date(ev.event_time).toLocaleDateString("en-US", { month: "short", day: "numeric" })
                                        : <span className="italic opacity-60">set date</span>
                                      }
                                    </button>
                                  )
                                )}
                              </div>
                            </li>
                          ))}
                        </ol>

                        {/* Tracking fields */}
                        <div className="grid grid-cols-2 gap-2 pt-1 border-t border-gray-100 dark:border-gray-800">
                          {[
                            { key: "carrier", label: "Carrier", placeholder: "e.g. FedEx" },
                            { key: "tracking_number", label: "Tracking #", placeholder: "Tracking number" },
                            { key: "estimated_delivery_start", label: "Est. Delivery From", placeholder: "YYYY-MM-DD", type: "date" },
                            { key: "estimated_delivery_end", label: "Est. Delivery To", placeholder: "YYYY-MM-DD", type: "date" },
                          ].map(({ key, label, placeholder, type }) => (
                            <div key={key}>
                              <label className="block text-[10px] font-medium text-gray-400 dark:text-gray-500 mb-0.5">{label}</label>
                              <input
                                type={type ?? "text"}
                                value={draft[key as keyof typeof draft]}
                                onChange={(e) => setShipmentDrafts((prev) => ({
                                  ...prev,
                                  [shipment.id]: { ...draft, [key]: e.target.value },
                                }))}
                                placeholder={placeholder}
                                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2.5 py-1.5 text-gray-800 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                              />
                            </div>
                          ))}
                          <div className="col-span-2">
                            <label className="block text-[10px] font-medium text-gray-400 dark:text-gray-500 mb-0.5">
                              Custom Tracking URL <span className="font-normal">(optional — leave blank to auto-generate from carrier)</span>
                            </label>
                            <input
                              type="url"
                              value={draft.tracking_url}
                              onChange={(e) => setShipmentDrafts((prev) => ({
                                ...prev,
                                [shipment.id]: { ...draft, tracking_url: e.target.value },
                              }))}
                              placeholder="https://… (only needed for non-standard carriers)"
                              className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs px-2.5 py-1.5 text-gray-800 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                            />
                            {(() => {
                              const resolvedUrl = buildTrackingUrl(
                                draft.carrier || shipment.carrier,
                                draft.tracking_number || shipment.tracking_number,
                                draft.tracking_url || null,
                              );
                              if (!resolvedUrl) return null;
                              return (
                                <a
                                  href={resolvedUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 text-[10px] text-emerald-600 dark:text-emerald-400 hover:underline mt-1"
                                >
                                  Preview tracking link ↗
                                </a>
                              );
                            })()}
                          </div>
                          {hasDraft && (
                            <div className="col-span-2 flex justify-end">
                              <button
                                onClick={() => handleSaveShipment(shipment.id)}
                                disabled={savingShipment === shipment.id}
                                className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50"
                              >
                                {savingShipment === shipment.id ? "Saving…" : "Save tracking info"}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Customer */}
            <div className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 px-4 py-4">
              <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-3">Customer</h2>
              <div className="space-y-1">
                <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{order.customer_name ?? "—"}</p>
                {order.customer_email && (
                  <a href={`mailto:${order.customer_email}`} className="text-sm text-emerald-600 dark:text-emerald-400 hover:underline block truncate">
                    {order.customer_email}
                  </a>
                )}
                {order.customer_phone_snapshot && (
                  <a href={`tel:${order.customer_phone_snapshot}`} className="text-sm text-gray-500 dark:text-gray-400 hover:underline block">
                    {order.customer_phone_snapshot}
                  </a>
                )}
                {order.stripe_payment_intent_id && (
                  <p className="text-xs text-gray-400 font-mono pt-1 truncate">pi: {order.stripe_payment_intent_id}</p>
                )}
              </div>
            </div>

            {/* Shipping address */}
            {effectiveAddress ? (
              <div className="bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 px-4 py-4">
                <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-3">Shipping Address</h2>
                <address className="not-italic text-sm text-gray-600 dark:text-gray-300 space-y-0.5">
                  {effectiveAddress.recipient_name && (
                    <p className="font-medium">{effectiveAddress.recipient_name}</p>
                  )}
                  <p>{effectiveAddress.address_line1}</p>
                  {effectiveAddress.address_line2 && <p>{effectiveAddress.address_line2}</p>}
                  <p>{effectiveAddress.city}, {effectiveAddress.state_or_region} {effectiveAddress.postal_code}</p>
                  <p>{effectiveAddress.country}</p>
                </address>
                {effectiveAddress.tax_id_last4 && (
                  <div className="mt-3 pt-3 border-t border-gray-100 dark:border-gray-800">
                    <p className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Recipient Tax ID</p>
                    {revealedTaxId ? (
                      <p className="text-sm font-mono text-gray-700 dark:text-gray-200">{revealedTaxId}</p>
                    ) : (
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-mono text-gray-500 dark:text-gray-400">•••• {effectiveAddress.tax_id_last4}</p>
                        <button
                          type="button"
                          onClick={handleRevealTaxId}
                          disabled={taxIdRevealLoading}
                          className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline disabled:opacity-50"
                        >
                          {taxIdRevealLoading ? "Revealing…" : "Reveal"}
                        </button>
                      </div>
                    )}
                    {taxIdRevealError && <p className="text-xs text-red-600 dark:text-red-400 mt-1">{taxIdRevealError}</p>}
                    {revealedTaxId && <p className="text-[11px] text-gray-400 mt-1">This view was logged for audit purposes.</p>}
                  </div>
                )}
              </div>
            ) : order.capture_status ? (
              // Manual-capture (Sourced for You) order with no address on file —
              // flag it so the team catches this before confirming/capturing,
              // since fulfillment can't proceed without a shipping address.
              <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 px-4 py-4">
                <h2 className="text-sm font-semibold text-amber-800 dark:text-amber-300 mb-1">⚠ Missing Shipping Address</h2>
                <p className="text-xs text-amber-700 dark:text-amber-400 leading-relaxed">
                  This order has no shipping address on file. Resolve this — via Edit Order Info or by contacting the
                  customer — before confirming availability and capturing payment.
                </p>
              </div>
            ) : null}

            {/* Public track page link */}
            {order.order_number && (
              <Link
                href={`/orders/${order.order_number}`}
                target="_blank"
                className="inline-flex items-center gap-1.5 text-sm text-emerald-600 dark:text-emerald-400 hover:underline"
              >
                View customer tracking page
                <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
                </svg>
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>

    {/* Edit Order Info Modal */}
    {showEditInfo && (
      <div
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 sm:px-4"
        onClick={(e) => { if (e.target === e.currentTarget) setShowEditInfo(false); }}
      >
        <div className="w-full sm:max-w-lg bg-white dark:bg-gray-900 rounded-t-2xl sm:rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90dvh]">
          <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 dark:border-gray-800 shrink-0">
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Edit Order Info</h2>
              <p className="text-xs text-gray-400 mt-0.5">No email will be sent unless you use &quot;Resend Confirmation&quot;.</p>
            </div>
            <button onClick={() => setShowEditInfo(false)} className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors">
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>

          <div className="overflow-y-auto px-5 py-5 space-y-4 flex-1">
            {/* Items */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">Items</p>
                <button type="button"
                  onClick={() => {
                    void ensureInventoryProducts();
                    setEditModalItems((prev) => [...prev, { id: `new-${Date.now()}`, productId: null, productName: "", optionLabel: "", price: "", quantity: "1", isNew: true }]);
                  }}
                  className="text-[11px] text-emerald-600 dark:text-emerald-400 hover:underline">+ Add item</button>
              </div>
              {editModalItems.map((item, idx) => (
                <div key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] gap-1.5 items-center">
                  <InventoryProductPicker
                    value={item.productName}
                    products={inventoryProducts}
                    loading={inventoryLoading}
                    active={activeModalPicker === idx}
                    onFocus={() => {
                      setActiveModalPicker(idx);
                      void ensureInventoryProducts();
                    }}
                    onBlur={() => setTimeout(() => setActiveModalPicker(null), 120)}
                    onChange={(value) => setEditModalItems((prev) => prev.map((d, i) => i === idx ? { ...d, productName: value } : d))}
                    onSelect={(product) => {
                      applyInventorySelection(product, idx, setEditModalItems);
                      setActiveModalPicker(null);
                    }}
                    inputClassName="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  <div className="relative w-24">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">$</span>
                    <input type="number" inputMode="decimal" min="0" step="0.01"
                      value={item.price}
                      onChange={(e) => setEditModalItems((prev) => prev.map((d, i) => i === idx ? { ...d, price: e.target.value } : d))}
                      placeholder="0.00"
                      className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm pl-6 pr-2 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                  <input type="number" inputMode="numeric" min="1"
                    value={item.quantity}
                    onChange={(e) => setEditModalItems((prev) => prev.map((d, i) => i === idx ? { ...d, quantity: e.target.value } : d))}
                    className="w-12 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-2 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 text-center"
                  />
                  <button type="button"
                    onClick={() => {
                      if (!item.isNew) setEditModalDeletedIds((prev) => [...prev, item.id]);
                      setEditModalItems((prev) => prev.filter((_, i) => i !== idx));
                    }}
                    className="text-gray-300 dark:text-gray-600 hover:text-red-500 dark:hover:text-red-400 transition-colors px-1"
                  >
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                </div>
              ))}
            </div>

            <hr className="border-gray-100 dark:border-gray-800" />

            {/* Order number + date */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Order Number (BBJ-XXXX)</label>
                <input
                  value={editOrderNum}
                  onChange={(e) => setEditOrderNum(e.target.value.toUpperCase())}
                  placeholder="BBJ-0001"
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Order Date</label>
                <input
                  type="date"
                  value={editCreatedAt}
                  onChange={(e) => setEditCreatedAt(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
            </div>

            <hr className="border-gray-100 dark:border-gray-800" />

            {/* Customer */}
            <div className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">Customer</p>
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Name</label>
                <input value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="Full name"
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Email</label>
                <input type="email" value={editEmail} onChange={(e) => setEditEmail(e.target.value)} placeholder="email@example.com"
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Phone</label>
                <input type="tel" value={editPhone} onChange={(e) => setEditPhone(e.target.value)} placeholder="+1 555 000 0000"
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
            </div>

            <hr className="border-gray-100 dark:border-gray-800" />

            {/* Shipping address */}
            <div className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">Shipping Address</p>
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Recipient Name</label>
                <input value={editShip.recipientName} onChange={(e) => setEditShip((s) => ({ ...s, recipientName: e.target.value }))}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Address Line 1</label>
                <input value={editShip.line1} onChange={(e) => setEditShip((s) => ({ ...s, line1: e.target.value }))}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Address Line 2</label>
                <input value={editShip.line2} onChange={(e) => setEditShip((s) => ({ ...s, line2: e.target.value }))}
                  className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">City</label>
                  <input value={editShip.city} onChange={(e) => setEditShip((s) => ({ ...s, city: e.target.value }))}
                    className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">State / Region</label>
                  <input value={editShip.state} onChange={(e) => setEditShip((s) => ({ ...s, state: e.target.value }))}
                    className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Postal Code</label>
                  <input value={editShip.postal} onChange={(e) => setEditShip((s) => ({ ...s, postal: e.target.value }))}
                    className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Country</label>
                  <input value={editShip.country} onChange={(e) => setEditShip((s) => ({ ...s, country: e.target.value }))}
                    className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                </div>
              </div>
            </div>

            <hr className="border-gray-100 dark:border-gray-800" />

            {/* Fees */}
            <div className="space-y-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">Fees &amp; Adjustments</p>
              <div className="grid grid-cols-2 gap-3">
                {[
                  { label: "Shipping", val: editFeeShipping, set: setEditFeeShipping, prefix: "$" },
                  { label: "Tax", val: editFeeTax, set: setEditFeeTax, prefix: "$" },
                  { label: "Transaction Fee", val: editFeePaypal, set: setEditFeePaypal, prefix: "$" },
                  { label: "Installment Fee", val: editFeeBnpl, set: setEditFeeBnpl, prefix: "$" },
                  { label: "Insurance", val: editFeeInsurance, set: setEditFeeInsurance, prefix: "$" },
                  { label: "Discount", val: editFeeDiscount, set: setEditFeeDiscount, prefix: "−$" },
                  { label: "Other", val: editFeeOther, set: setEditFeeOther, prefix: "$" },
                ].map(({ label, val, set, prefix }) => (
                  <div key={label}>
                    <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">{label}</label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">{prefix}</span>
                      <input type="number" inputMode="decimal" min="0" step="0.01" value={val}
                        onChange={(e) => set(e.target.value)} placeholder="0.00"
                        className={`w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm pr-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 ${prefix === "−$" ? "pl-9" : "pl-7"}`} />
                    </div>
                  </div>
                ))}
                {parseFloat(editFeeOther) > 0 && (
                  <div className="col-span-2">
                    <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Other Fee Label</label>
                    <input value={editFeeOtherLabel} onChange={(e) => setEditFeeOtherLabel(e.target.value)}
                      placeholder="e.g. Insurance, Handling…"
                      className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="shrink-0 flex gap-3 px-5 py-4 border-t border-gray-100 dark:border-gray-800">
            <button onClick={() => setShowEditInfo(false)}
              className="flex-1 rounded-xl border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 py-2.5 text-sm font-medium hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
              Cancel
            </button>
            <button onClick={handleSaveInfo} disabled={savingInfo}
              className="flex-1 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white py-2.5 text-sm font-semibold transition-colors">
              {savingInfo ? "Saving…" : "Save Info"}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* Issue Store Credit Modal */}
    {showIssueCredit && (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4 py-8 overflow-y-auto"
        onClick={(e) => { if (e.target === e.currentTarget) setShowIssueCredit(false); }}
      >
        <div className="w-full max-w-3xl bg-white dark:bg-gray-900 rounded-2xl shadow-2xl overflow-hidden my-auto">
          <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 dark:border-gray-800">
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Issue Store Credit</h2>
            <button
              onClick={() => setShowIssueCredit(false)}
              className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
          <div className="p-5 max-h-[75vh] overflow-y-auto">
            <IssueStoreCreditForm
              prefill={{
                customerEmail: order.customer_email ?? undefined,
                sourceOrderId: order.id,
                sourceOrderNumber: order.order_number ?? undefined,
                currency: order.currency,
              }}
              onIssued={() => { setShowIssueCredit(false); showToast("ok", "Store credit issued"); }}
              onCancel={() => setShowIssueCredit(false)}
            />
          </div>
        </div>
      </div>
    )}

    {/* Cancel Order Modal */}
    {showCancelModal && (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4"
        onClick={(e) => { if (e.target === e.currentTarget) setShowCancelModal(false); }}
      >
        <div className="w-full max-w-md bg-white dark:bg-gray-900 rounded-2xl shadow-2xl overflow-hidden">
          <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 dark:border-gray-800">
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Cancel Order</h2>
            <button
              onClick={() => setShowCancelModal(false)}
              className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div className="px-5 py-5 space-y-4">
            <div>
              <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">Reason for Cancellation</label>
              <select
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value as "piece_unavailable" | "customer_cancelled")}
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2.5 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-red-400"
              >
                <option value="customer_cancelled">Customer request / other reason</option>
                <option value="piece_unavailable">Piece became unavailable</option>
              </select>
            </div>

            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={restoreItems}
                onChange={(e) => setRestoreItems(e.target.checked)}
                className="mt-0.5 rounded text-emerald-600 focus:ring-emerald-500"
              />
              <span className="text-sm text-gray-700 dark:text-gray-300">
                Restore item(s) to <span className="font-medium">Available</span>
                <span className="block text-xs text-gray-400 mt-0.5">Re-lists the linked products as available in the shop.</span>
              </span>
            </label>
          </div>

          <div className="flex gap-3 px-5 py-4 border-t border-gray-100 dark:border-gray-800">
            <button
              onClick={() => setShowCancelModal(false)}
              className="flex-1 rounded-xl border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 py-2.5 text-sm font-medium hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
            >
              Keep Order
            </button>
            <button
              onClick={handleCancel}
              className="flex-1 rounded-xl bg-red-600 hover:bg-red-700 text-white py-2.5 text-sm font-semibold transition-colors"
            >
              Confirm Cancellation
            </button>
          </div>
        </div>
      </div>
    )}
    {showDeleteModal && (
      <div
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4"
        onClick={(e) => { if (e.target === e.currentTarget) setShowDeleteModal(false); }}
      >
        <div className="w-full max-w-md bg-white dark:bg-gray-900 rounded-2xl shadow-2xl overflow-hidden">
          <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 dark:border-gray-800">
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Delete Order</h2>
            <button
              onClick={() => setShowDeleteModal(false)}
              className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div className="px-5 py-5 space-y-4">
            <p className="text-sm text-gray-600 dark:text-gray-400">
              This will permanently delete order <span className="font-mono font-semibold text-gray-900 dark:text-gray-100">{order.order_number ?? order.id}</span> and all its items, shipments, and tracking events. This cannot be undone.
            </p>
            <div>
              <label className="block text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5">
                Type <span className="font-mono font-semibold text-gray-700 dark:text-gray-300">DELETE</span> to confirm
              </label>
              <input
                type="text"
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                placeholder="DELETE"
                className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm px-3 py-2.5 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-red-400 font-mono"
              />
            </div>
          </div>

          <div className="flex gap-3 px-5 py-4 border-t border-gray-100 dark:border-gray-800">
            <button
              onClick={() => setShowDeleteModal(false)}
              className="flex-1 rounded-xl border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 py-2.5 text-sm font-medium hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={handleDelete}
              disabled={deleteConfirmText !== "DELETE" || deleting}
              className="flex-1 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white py-2.5 text-sm font-semibold transition-colors"
            >
              {deleting ? "Deleting…" : "Delete Permanently"}
            </button>
          </div>
        </div>
      </div>
    )}
    {previewHtml && (
      <div
        className="fixed inset-0 z-50 flex flex-col bg-black/70"
        onClick={(e) => { if (e.target === e.currentTarget) setPreviewHtml(null); }}
      >
        <div className="flex items-center justify-between px-4 py-3 bg-gray-900 border-b border-gray-700 shrink-0">
          <p className="text-sm font-medium text-gray-200">Email Preview — {order.customer_email}</p>
          <div className="flex items-center gap-3">
            <button
              onClick={() => {
                setPreviewHtml(null);
                handleResend();
              }}
              className="px-4 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-sm font-medium transition-colors"
            >
              Send Now
            </button>
            <button
              onClick={() => setPreviewHtml(null)}
              className="text-gray-400 hover:text-white transition-colors text-xl leading-none"
              aria-label="Close"
            >
              ✕
            </button>
          </div>
        </div>
        <iframe
          srcDoc={previewHtml}
          sandbox="allow-same-origin"
          className="flex-1 w-full bg-white"
          title="Email preview"
        />
      </div>
    )}
    </>
  );
}
