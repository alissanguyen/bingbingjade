/**
 * URL query → report filters. Shared by the JSON route and the CSV export
 * route so the dashboard and every export apply exactly the same rules.
 */

import type { PaymentMethodKey, ReportFilters, TaxableFlag, TxnType } from "./types";
import { TXN_TYPE_LABEL, PAYMENT_METHOD_LABEL } from "./types";

export type ReportVersion = "all" | "excl-zelle";

const YMD = /^\d{4}-\d{2}-\d{2}$/;

function list(sp: URLSearchParams, key: string): string[] {
  return sp.getAll(key).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
}

export function parseReportQuery(sp: URLSearchParams): { filters: ReportFilters; version: ReportVersion } {
  const from = sp.get("from");
  const to = sp.get("to");
  if (from && !YMD.test(from)) throw new Error("from must be YYYY-MM-DD");
  if (to && !YMD.test(to)) throw new Error("to must be YYYY-MM-DD");

  const version: ReportVersion = sp.get("version") === "excl-zelle" ? "excl-zelle" : "all";
  const validMethods = new Set(Object.keys(PAYMENT_METHOD_LABEL));
  const validTypes = new Set(Object.keys(TXN_TYPE_LABEL));
  const taxable = sp.get("taxable");

  const filters: ReportFilters = {
    from: from || null,
    to: to || null,
    countries: list(sp, "country"),
    states: list(sp, "state"),
    paymentMethods: list(sp, "method").filter((m) => validMethods.has(m)) as PaymentMethodKey[],
    excludePaymentMethods: version === "excl-zelle" ? ["zelle"] : [],
    types: list(sp, "type").filter((t) => validTypes.has(t)) as TxnType[],
    orderStatuses: list(sp, "orderStatus"),
    paymentStatuses: list(sp, "paymentStatus"),
    taxable: taxable === "Yes" || taxable === "No" || taxable === "Unknown" ? (taxable as TaxableFlag) : null,
    q: sp.get("q"),
    includeUndated: sp.get("undated") !== "0",
  };
  return { filters, version };
}
