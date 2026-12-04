/**
 * Sales & Tax Report — shared types.
 *
 * Money is ALWAYS integer cents in this module. `null` means "this value is
 * not recorded anywhere we can read" and is deliberately distinct from 0
 * ("recorded, and it was zero"). Never coalesce one into the other.
 *
 * Sign convention for every money field on a ReportRow: positive = value
 * coming in to the business (or, for expense columns, an expense incurred),
 * negative = value going out (or an expense reversed). Every numeric column
 * therefore sums correctly across rows in Excel / Google Sheets.
 */

export type Cents = number;

export type TxnType =
  | "sale"
  | "deposit"
  | "additional_payment"
  | "refund"
  | "store_credit_refund"
  | "refund_failure"
  | "chargeback"
  | "dispute_reversal"
  | "account_fee"
  | "unlinked_payment";

export const TXN_TYPE_LABEL: Record<TxnType, string> = {
  sale: "Sale",
  deposit: "Deposit",
  additional_payment: "Additional Payment",
  refund: "Refund",
  store_credit_refund: "Refund (Store Credit)",
  refund_failure: "Refund Reversal (Failed Refund)",
  chargeback: "Chargeback",
  dispute_reversal: "Dispute Reversal",
  account_fee: "Stripe Account Fee",
  unlinked_payment: "Unlinked Payment",
};

/** Canonical payment-channel keys (used for filtering, incl. the "exclude Zelle" version). */
export type PaymentMethodKey =
  | "stripe"
  | "zelle"
  | "paypal"
  | "bank_transfer"
  | "cash"
  | "store_credit"
  | "other"
  | "unknown";

export const PAYMENT_METHOD_LABEL: Record<PaymentMethodKey, string> = {
  stripe: "Stripe",
  zelle: "Zelle",
  paypal: "PayPal",
  bank_transfer: "Wire / Bank Transfer",
  cash: "Cash",
  store_credit: "Store Credit",
  other: "Other",
  unknown: "Unknown",
};

export type TaxableFlag = "Yes" | "No" | "Unknown" | "N/A";

export interface Destination {
  country: string | null;
  state: string | null;
  city: string | null;
  postal: string | null;
}

export interface ReportRow {
  /** Stable, unique financial-event id — prevents duplicate rows. */
  eventId: string;

  orderId: string | null;
  orderNumber: string | null;
  transactionId: string | null;
  originalOrderDate: string | null; // ISO instant
  transactionDate: string | null; // ISO instant; null = no dated record exists
  type: TxnType;
  orderStatusKey: string | null;
  orderStatus: string;
  paymentStatus: string;
  paymentMethodKey: PaymentMethodKey;
  paymentMethod: string;
  refundMethod: string | null;
  currency: string;

  products: string;
  skus: string;
  quantity: number | null;

  location: string | null;
  destination: Destination;

  // ── Revenue components (signed) ─────────────────────────────────────
  productSubtotal: Cents | null; // sale rows only — before discounts
  discount: Cents | null; // sale rows only — positive = amount taken off
  productRevenue: Cents | null; // after discount; negative on refunds
  shipping: Cents | null;
  insurance: Cents | null;
  customerFeeCharged: Cents | null;
  customerFeeRefunded: Cents | null; // negative
  netCustomerFee: Cents | null;
  otherRevenue: Cents | null; // revenue we can't attribute to a component (see flags)
  revenueExTax: Cents | null;

  // ── Tax ─────────────────────────────────────────────────────────────
  taxable: TaxableFlag;
  taxableAmount: Cents | null;
  salesTax: Cents | null; // positive collected, negative refunded
  taxJurisdiction: string | null;
  taxRate: string | null;

  totalInclTax: Cents | null;

  // ── Tenders that aren't new cash ─────────────────────────────────────
  storeCreditUsed: Cents;
  depositsApplied: Cents;

  // ── Cash & processor ─────────────────────────────────────────────────
  paymentIn: Cents; // cash received
  paymentOut: Cents; // cash refunded (negative)
  stripeFee: Cents | null; // positive expense
  otherProcessorFee: Cents | null; // positive expense
  feeReversal: Cents | null; // negative (expense reduced)
  netProcessingFee: Cents | null;
  feeRecoveryDiff: Cents | null;
  disputeAmount: Cents; // negative chargeback, positive reversal
  disputeFee: Cents; // positive fee, negative fee reversal
  retainedFee: Cents | null; // restocking / cancellation / transaction fee kept on a refund
  netCash: Cents | null;
  netProceedsExTax: Cents | null;

  // ── Refund detail ────────────────────────────────────────────────────
  refundId: string | null;
  refundDate: string | null;
  refundReason: string | null;
  refundedProduct: Cents | null;
  refundedShipping: Cents | null;
  refundedTax: Cents | null;
  totalRefund: Cents | null;

  /** Reconciliation / completeness problems on this row. */
  flags: string[];
  note: string;

  /** True when this row was reconciled against Stripe's balance-transaction ledger. */
  stripeReconciled: boolean;
}

export interface ReportWarning {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  count?: number;
  orderNumbers?: string[];
}

export interface ReportFilters {
  /** Inclusive start, YYYY-MM-DD in America/Los_Angeles. */
  from?: string | null;
  /** Inclusive end, YYYY-MM-DD in America/Los_Angeles. */
  to?: string | null;
  countries?: string[];
  states?: string[];
  paymentMethods?: PaymentMethodKey[];
  excludePaymentMethods?: PaymentMethodKey[];
  types?: TxnType[];
  orderStatuses?: string[];
  paymentStatuses?: string[];
  taxable?: TaxableFlag | null;
  q?: string | null;
  /** Include rows with no transaction date (only ever true when no date range is set). */
  includeUndated?: boolean;
}
