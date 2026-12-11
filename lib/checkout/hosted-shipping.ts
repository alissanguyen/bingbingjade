/**
 * Shipping for Stripe-hosted Checkout.
 *
 * Hosted Checkout cannot change shipping rates after the customer types an
 * address (dynamic shipping updates exist only for embedded/custom UI modes).
 * So the cart asks for one thing up front — the destination country, preset
 * to the United States — and the Checkout Session is created with:
 *   - shipping_address_collection.allowed_countries = [that country], so the
 *     address Stripe collects can only be in that country, and
 *   - only that country's rate(s) as shipping options.
 * An international customer therefore can never complete checkout with the
 * complimentary U.S. option, and an unsupported country can't be selected.
 *
 * Rates are the existing ones from lib/shipping.ts (unchanged).
 */

import { ALLOWED_COUNTRIES, calculateShipping, getShippingZone } from "@/lib/shipping";

export const SHIPPING_TAX_CODE = "txcd_92010001"; // Stripe Tax: shipping
export const PRODUCT_TAX_CODE = "txcd_99999999";  // Stripe Tax: general tangible goods (same code the legacy WA calculation used)

export function isSupportedCountry(country: unknown): country is string {
  return typeof country === "string" && ALLOWED_COUNTRIES.some((c) => c.code === country);
}

/** Priority Sourcing replaces regular shipping for Sourced for You orders (legacy pricing, unchanged). */
export function prioritySourcingFeeDollars(itemCount: number): number {
  return 100 + Math.max(0, itemCount - 1) * 10;
}

export interface HostedShippingOption {
  shipping_rate_data: {
    type: "fixed_amount";
    display_name: string;
    fixed_amount: { amount: number; currency: "usd" };
    tax_behavior: "exclusive";
    tax_code: string;
    metadata: Record<string, string>;
  };
}

export function buildShippingOptions(params: {
  country: string;
  itemCount: number;
  hasSourcingItems: boolean;
}): HostedShippingOption[] {
  const zone = getShippingZone(params.country);
  const fee = calculateShipping(zone, params.itemCount);
  const domestic = zone === "domestic";

  const options: HostedShippingOption[] = [
    {
      shipping_rate_data: {
        type: "fixed_amount",
        display_name: domestic ? "Complimentary U.S. Shipping" : "International Shipping",
        fixed_amount: { amount: Math.round(fee * 100), currency: "usd" },
        tax_behavior: "exclusive",
        tax_code: SHIPPING_TAX_CODE,
        metadata: { kind: domestic ? "domestic_free" : "international", zone, country: params.country },
      },
    },
  ];

  if (params.hasSourcingItems) {
    options.push({
      shipping_rate_data: {
        type: "fixed_amount",
        display_name: "Priority Sourcing",
        fixed_amount: { amount: prioritySourcingFeeDollars(params.itemCount) * 100, currency: "usd" },
        tax_behavior: "exclusive",
        tax_code: SHIPPING_TAX_CODE,
        metadata: { kind: "priority_sourcing", zone, country: params.country },
      },
    });
  }
  return options;
}

/** Standard (cheapest) shipping in cents for a country — used for store-credit eligibility before Stripe. */
export function standardShippingCents(country: string, itemCount: number): number {
  return Math.round(calculateShipping(getShippingZone(country), itemCount) * 100);
}
