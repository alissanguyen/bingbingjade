"use client";

import { useEffect, useState, useRef, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCart } from "@/app/components/CartContext";
import { supabase } from "@/lib/supabase";
import { obfuscatedPrice, requiresInquiry } from "@/lib/price";
import { ALLOWED_COUNTRIES, getShippingZone, calculateShipping, calculateStripeFee, calculateBnplFee } from "@/lib/shipping";
import { requiresTaxId } from "@/lib/tax-id-countries";
import { Elements, AddressElement } from "@stripe/react-stripe-js";
import type { StripeAddressElementChangeEvent } from "@stripe/stripe-js";
import { loadCheckoutPrefill, type CheckoutPrefill } from "@/lib/customer-platform/checkout-prefill";
import { trackEngagement } from "@/lib/engagement/client";
import { stripePromise } from "@/lib/stripe-client";

const isLiveMode = process.env.NEXT_PUBLIC_CHECKOUT_MODE === "live";

function fmtPrice(price: number): string {
  return requiresInquiry(price) ? obfuscatedPrice(price) : `$${price.toFixed(2)}`;
}

function XIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

export function CheckoutClient() {
  const { items, removeFromCart, clearCart, drawerOpen } = useCart();
  const router = useRouter();
  const ctaRef = useRef<HTMLElement>(null);
  const insuranceAckRef = useRef<HTMLDivElement>(null);

  // Availability
  const [soldKeys, setSoldKeys] = useState<Set<string>>(new Set());
  const [staleKeys, setStaleKeys] = useState<Set<string>>(new Set());
  const [quickShipIds, setQuickShipIds] = useState<Set<string>>(new Set());
  const [availabilityChecked, setAvailabilityChecked] = useState(false);

  // Shipping — Priority Sourcing upgrade (only for sourced_for_you items)
  const [prioritySourcing, setPrioritySourcing] = useState(false);

  // Shipping insurance (5% of item subtotal)
  const [shippingInsurance, setShippingInsurance] = useState(false);
  const [insuranceDeclinedAcknowledged, setInsuranceDeclinedAcknowledged] = useState(false);
  const [insuranceAckError, setInsuranceAckError] = useState(false);

  // Payment method selection
  const [paymentMethod, setPaymentMethod] = useState<"standard" | "bnpl" | null>(null);

  // Discount
  const [discountCode, setDiscountCode] = useState("");
  const [appliedDiscount, setAppliedDiscount] = useState<{
    source: string;
    amountCents: number;
    message: string;
  } | null>(null);
  const [discountError, setDiscountError] = useState<string | null>(null);
  const [discountLoading, setDiscountLoading] = useState(false);

  // Store credit — a payment method, tracked entirely separately from the
  // promotional discount above (never combined server-side either).
  const [storeCreditCode, setStoreCreditCode] = useState("");
  const [appliedStoreCredit, setAppliedStoreCredit] = useState<{
    codeMasked: string;
    availableBalanceCents: number;
    eligibleAmountCents: number;
    remainingAfterCents: number;
    willForfeitRemainder: boolean;
    conditions: string[];
  } | null>(null);
  const [storeCreditError, setStoreCreditError] = useState<string | null>(null);
  const [storeCreditLoading, setStoreCreditLoading] = useState(false);
  const [storeCreditForfeitAck, setStoreCreditForfeitAck] = useState(false);
  const storeCreditForfeitRef = useRef<HTMLDivElement>(null);


  // Admin unlock (beta mode)
  const [adminPassword, setAdminPassword] = useState("");
  const [adminUnlocked, setAdminUnlocked] = useState(isLiveMode);
  const [showAdminInput, setShowAdminInput] = useState(false);
  const [adminError, setAdminError] = useState(false);

  // Shipping address (Stripe Address Element)
  const [addressValue, setAddressValue] = useState<StripeAddressElementChangeEvent["value"] | null>(null);
  const [taxId, setTaxId] = useState("");
  const [taxAmountCents, setTaxAmountCents] = useState(0);
  const [taxCalculationId, setTaxCalculationId] = useState<string | null>(null);
  const [taxLoading, setTaxLoading] = useState(false);

  // Dark mode detection for Stripe Elements appearance
  const [isDark, setIsDark] = useState(false);
  useEffect(() => {
    const update = () => setIsDark(document.documentElement.classList.contains("dark"));
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  // Pre-fill referral code from ?ref= landing (stored in localStorage by RefCapture)
  useEffect(() => {
    try {
      const storedRef = localStorage.getItem("bingbing_ref");
      if (storedRef && !discountCode) setDiscountCode(storedRef);
    } catch { /* localStorage unavailable */ }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Customer email
  const [customerEmail, setCustomerEmail] = useState("");

  // Signed-in customers: suggest their verified email + default saved
  // address. Guests make no request; every field stays editable.
  const [prefillAddress, setPrefillAddress] = useState<CheckoutPrefill["address"]>(null);
  useEffect(() => {
    let cancelled = false;
    loadCheckoutPrefill().then((p) => {
      if (cancelled) return;
      if (p.email) setCustomerEmail((cur) => cur || p.email!);
      if (p.address && ALLOWED_COUNTRIES.some((c) => c.code === p.address!.country)) setPrefillAddress(p.address);
    });
    return () => { cancelled = true; };
  }, []);

  // Submit
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Mobile sticky bar — visible when CTA is scrolled off-screen
  const [showStickyBar, setShowStickyBar] = useState(false);

  useEffect(() => {
    const el = ctaRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => setShowStickyBar(!entry.isIntersecting),
      { threshold: 0 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [availabilityChecked]);

  // Check live availability on mount
  useEffect(() => {
    if (items.length === 0) {
      setAvailabilityChecked(true);
      return;
    }
    async function checkAvailability() {
      const productIds = [...new Set(items.map((i) => i.productId))];
      const optionIds = items.map((i) => i.optionId).filter((id): id is string => id !== null);

      const [{ data: products }, { data: options }] = await Promise.all([
        supabase.from("products").select("id, status, is_published, quick_ship").in("id", productIds),
        optionIds.length > 0
          ? supabase.from("product_options").select("id, status").in("id", optionIds)
          : Promise.resolve({ data: [] }),
      ]);

      // Delisted or archived pieces can't be bought either; treat them like sold ones.
      const productStatus = new Map(products?.map((p: { id: string; status: string; is_published: boolean }) =>
        [p.id, p.status === "archived" || (!p.is_published && process.env.NODE_ENV !== "development") ? "sold" : p.status]) ?? []);
      setQuickShipIds(new Set(products?.filter((p: { id: string; status: string; quick_ship: boolean }) => p.quick_ship).map((p: { id: string; status: string; quick_ship: boolean }) => p.id) ?? []));
      const optionStatus = new Map((options ?? []).map((o: { id: string; status: string }) => [o.id, o.status]));

      const sold = new Set<string>();
      const stale = new Set<string>();
      for (const item of items) {
        const key = `${item.productId}-${item.optionId}`;
        if (item.optionId !== null) {
          if (optionStatus.get(item.optionId) === "sold" || (optionStatus.has(item.optionId) && productStatus.get(item.productId) === "sold")) {
            sold.add(key);
          } else if (!optionStatus.has(item.optionId)) {
            if (productStatus.get(item.productId) === "sold") sold.add(key);
            else stale.add(key);
          }
        } else {
          if (productStatus.get(item.productId) === "sold") sold.add(key);
        }
      }
      setSoldKeys(sold);
      setStaleKeys(stale);
      setAvailabilityChecked(true);
    }
    checkAvailability();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Redirect if cart is empty after check
  useEffect(() => {
    if (availabilityChecked && items.length === 0) {
      router.replace("/products");
    }
  }, [availabilityChecked, items.length, router]);

  const availableItems = items.filter(
    (i) => !soldKeys.has(`${i.productId}-${i.optionId}`) && !staleKeys.has(`${i.productId}-${i.optionId}`)
  );
  const soldItems = items.filter((i) => soldKeys.has(`${i.productId}-${i.optionId}`));
  const staleItems = items.filter((i) => staleKeys.has(`${i.productId}-${i.optionId}`));

  // Group available items by fulfillment type
  const getItemFulfillmentType = (item: (typeof items)[number]) =>
    item.fulfillmentType ?? (quickShipIds.has(item.productId) || item.quickShip ? "available_now" : "sourced_for_you");
  const availableNowItems = availableItems.filter((i) => getItemFulfillmentType(i) === "available_now");
  const sourcedForYouItems = availableItems.filter((i) => getItemFulfillmentType(i) === "sourced_for_you");
  const isMixedCart = availableNowItems.length > 0 && sourcedForYouItems.length > 0;
  const hasSourcingItems = sourcedForYouItems.length > 0;

  // Derive shippingAddress from Address Element value
  const shippingAddress = addressValue
    ? {
        name: addressValue.name,
        country: addressValue.address.country,
        line1: addressValue.address.line1,
        line2: addressValue.address.line2 ?? "",
        city: addressValue.address.city,
        state: addressValue.address.state ?? "",
        postal: addressValue.address.postal_code,
      }
    : { name: "", country: "", line1: "", line2: "", city: "", state: "", postal: "" };

  // BNPL eligibility: US-only. Klarna/Afterpay/Affirm all support Stripe's
  // manual-capture authorize-then-capture flow, so this applies equally to
  // Ship Now and Sourced for You — no special-casing needed here.
  const bnplEligible = shippingAddress.country === "US";
  useEffect(() => {
    if (paymentMethod === "bnpl" && !bnplEligible) setPaymentMethod("standard");
  }, [bnplEligible, paymentMethod]);

  // Pricing
  const subtotal = availableItems.reduce((s, i) => s + i.price, 0);
  const originalTotal = availableItems.reduce((s, i) => s + (i.originalPrice ?? i.price), 0);
  const totalSavings = originalTotal - subtotal;
  const zone = shippingAddress.country ? getShippingZone(shippingAddress.country) : null;
  const isPriority = prioritySourcing && hasSourcingItems;
  const shipping = availableItems.length > 0 && zone != null
    ? (isPriority ? 100 + (availableItems.length - 1) * 10 : calculateShipping(zone, availableItems.length))
    : null;
  const discountDollars = appliedDiscount ? appliedDiscount.amountCents / 100 : 0;
  const discountedSubtotal = Math.max(0, subtotal - discountDollars);
  // Insurance is 5% of item subtotal (before discount — covers declared item value)
  const insuranceFee = shippingInsurance && availableItems.length > 0
    ? Math.round(subtotal * 0.05 * 100) / 100
    : 0;
  const taxAmount = taxAmountCents / 100;

  // Reservation deposit: collected separately, applied as a credit here.
  // Fee is intentionally calculated on the PRE-deposit subtotal.
  const reservationDepositTotal = availableItems.reduce((s, i) => s + (i.depositPaidAmountUsd ?? 0), 0);

  const subtotalForFeeCents = shipping != null
    ? Math.round((discountedSubtotal + insuranceFee + shipping + taxAmount) * 100)
    : null;
  // Everything owed except the processing fee: the store-credit cap (store
  // credit never pays a processing fee). Mirrors app/api/stripe/checkout.
  const totalExFeeCents = shipping != null
    ? Math.max(0, Math.round((discountedSubtotal - reservationDepositTotal + insuranceFee + shipping + taxAmount) * 100))
    : null;

  // Store credit never recomputes tax, shipping or insurance. It does lower the
  // processing fee: the part it covers is never charged through Stripe, so the
  // fee is grossed up on the fee base less the credit (none if it covers all).
  const storeCreditCents = appliedStoreCredit ? appliedStoreCredit.eligibleAmountCents : 0;
  const storeCreditDollars = storeCreditCents / 100;
  const feeFor = (baseCents: number) => paymentMethod === "bnpl" ? calculateBnplFee(baseCents) : calculateStripeFee(baseCents, zone!);
  const txFeeCents = subtotalForFeeCents != null && zone != null && totalExFeeCents != null
    ? (storeCreditCents <= 0
        ? feeFor(subtotalForFeeCents)
        : storeCreditCents >= totalExFeeCents ? 0 : feeFor(subtotalForFeeCents - storeCreditCents))
    : null;
  const txFee = txFeeCents != null ? txFeeCents / 100 : null;
  const grandTotal = totalExFeeCents != null && txFeeCents != null
    ? (totalExFeeCents + txFeeCents) / 100
    : null;
  const finalGrandTotal = grandTotal != null ? Math.max(0, Math.round((grandTotal - storeCreditDollars) * 100) / 100) : null;

  const addressComplete = addressValue !== null;
  const taxIdRequired = !!shippingAddress.country && requiresTaxId(shippingAddress.country);
  const taxIdComplete = !taxIdRequired || taxId.trim().length > 0;

  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail.trim());
  const canCheckout = availableItems.length > 0 && !isMixedCart && adminUnlocked && emailValid && addressComplete && taxIdComplete && paymentMethod !== null;

  // Stable key — only changes when the address or item prices genuinely differ.
  // Avoids the re-render loop caused by availableItems being a new array ref each render.
  const taxKey = useMemo(() => {
    const isWA =
      addressValue?.address.country === "US" &&
      addressValue?.address.state?.toUpperCase() === "WA";
    if (!isWA || !addressValue) return null;
    const available = items.filter(
      (i) =>
        !soldKeys.has(`${i.productId}-${i.optionId}`) &&
        !staleKeys.has(`${i.productId}-${i.optionId}`)
    );
    if (available.length === 0) return null;
    const priceKey = available.map((i) => `${i.productId}:${i.price}`).join(",");
    // Shipping and insurance are both taxable in WA (RCW 82.08.010 / WAC 458-20-110),
    // so a change to either must retrigger this preview, not just item prices.
    return `${addressValue.address.postal_code}|${priceKey}|ship:${shipping ?? 0}|ins:${insuranceFee}`;
  }, [addressValue, items, soldKeys, staleKeys, shipping, insuranceFee]);

  // Track the last key we successfully fetched — prevents duplicate calls.
  const lastFetchedKeyRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (taxKey === null) {
      setTaxAmountCents(0);
      setTaxCalculationId(null);
      lastFetchedKeyRef.current = null;
      return;
    }
    // Already fetched for this exact combination — skip.
    if (taxKey === lastFetchedKeyRef.current) return;
    lastFetchedKeyRef.current = taxKey;

    let cancelled = false;
    setTaxLoading(true);

    fetch("/api/stripe/calculate-tax", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: items
          .filter(
            (i) =>
              !soldKeys.has(`${i.productId}-${i.optionId}`) &&
              !staleKeys.has(`${i.productId}-${i.optionId}`)
          )
          .map((i) => ({ price: i.price })),
        shippingCents: Math.round((shipping ?? 0) * 100),
        insuranceCents: Math.round(insuranceFee * 100),
        shippingAddress: {
          line1: addressValue!.address.line1,
          city: addressValue!.address.city,
          state: "WA",
          postal_code: addressValue!.address.postal_code,
          country: "US",
        },
      }),
    })
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled) {
          setTaxAmountCents(data.taxAmountCents ?? 0);
          setTaxCalculationId(data.calculationId ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTaxAmountCents(0);
          setTaxCalculationId(null);
        }
      })
      .finally(() => {
        if (!cancelled) setTaxLoading(false);
      });

    return () => { cancelled = true; };
  }, [taxKey]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleRemove(productId: string, optionId: string | null) {
    removeFromCart(productId, optionId);
    setAppliedDiscount(null);
    setDiscountError(null);
    setAppliedStoreCredit(null);
    setStoreCreditError(null);
  }

  async function applyDiscount() {
    if (!discountCode.trim()) {
      setDiscountError("Please enter a discount or referral code.");
      return;
    }
    setDiscountLoading(true);
    setDiscountError(null);
    setAppliedDiscount(null);
    try {
      const subtotalCents = Math.round(subtotal * 100);
      const res = await fetch("/api/validate-discount", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discountCode: discountCode.trim(), subtotalCents }),
      });
      const data = await res.json();
      if (data.valid) {
        setAppliedDiscount({ source: data.source, amountCents: data.discountAmountCents, message: data.displayMessage });
      } else {
        setDiscountError(data.error ?? "No discount available for this code.");
      }
    } catch {
      setDiscountError("Could not verify the code. Please try again.");
    } finally {
      setDiscountLoading(false);
    }
  }

  async function applyStoreCredit() {
    if (!storeCreditCode.trim()) {
      setStoreCreditError("Please enter a store credit code.");
      return;
    }
    if (!emailValid) {
      setStoreCreditError("Enter your email above before applying a store credit code.");
      return;
    }
    if (totalExFeeCents == null) {
      setStoreCreditError("Enter your shipping address first so we can calculate your order total.");
      return;
    }
    setStoreCreditLoading(true);
    setStoreCreditError(null);
    setAppliedStoreCredit(null);
    try {
      const res = await fetch("/api/validate-store-credit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: storeCreditCode.trim(),
          customerEmail: customerEmail.trim(),
          merchandiseSubtotalCents: Math.round(discountedSubtotal * 100),
          orderTotalCents: totalExFeeCents,
          items: availableItems.map((i) => ({ productId: i.productId, fulfillmentType: getItemFulfillmentType(i) })),
          discountCodeApplied: appliedDiscount !== null,
          otherStoreCreditApplied: false,
        }),
      });
      const data = await res.json();
      if (data.valid) {
        setAppliedStoreCredit({
          codeMasked: data.codeMasked,
          availableBalanceCents: data.availableBalanceCents,
          eligibleAmountCents: data.eligibleAmountCents,
          remainingAfterCents: data.remainingAfterCents,
          willForfeitRemainder: data.willForfeitRemainder,
          conditions: data.conditions ?? [],
        });
      } else {
        setStoreCreditError(data.error ?? "This store credit could not be applied.");
      }
    } catch {
      setStoreCreditError("Could not verify the code. Please try again.");
    } finally {
      setStoreCreditLoading(false);
    }
  }

  function removeStoreCredit() {
    setAppliedStoreCredit(null);
    setStoreCreditCode("");
    setStoreCreditError(null);
  }

  async function handleAdminUnlock() {
    const res = await fetch("/api/stripe/verify-admin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: adminPassword }),
    });
    if (res.ok) {
      setAdminUnlocked(true);
      setShowAdminInput(false);
      setAdminError(false);
    } else {
      setAdminError(true);
    }
  }

  async function handleCheckout() {
    if (!canCheckout) return;
    if (!shippingInsurance && !insuranceDeclinedAcknowledged) {
      setInsuranceAckError(true);
      insuranceAckRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (appliedStoreCredit?.willForfeitRemainder && !storeCreditForfeitAck) {
      storeCreditForfeitRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    setInsuranceAckError(false);
    setLoading(true);
    setError(null);
    trackEngagement({ type: "checkout_start", metadata: { item_count: items.length, flow: "legacy" } });
    try {
      const res = await fetch("/api/stripe/checkout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(adminUnlocked && !isLiveMode ? { "x-admin-password": adminPassword } : {}),
        },
        body: JSON.stringify({
          items: availableItems,
          expedited: prioritySourcing && hasSourcingItems,
          shippingInsurance,
          shippingInsuranceDeclinedAcknowledged: !shippingInsurance && insuranceDeclinedAcknowledged,
          customerEmail: customerEmail.trim(),
          discountCode: discountCode.trim() || undefined,
          storeCreditCode: storeCreditCode.trim() || undefined,
          taxAmountCents: taxAmountCents > 0 ? taxAmountCents : undefined,
          taxCalculationId: taxCalculationId || undefined,
          paymentMethod: paymentMethod ?? "standard",
          // The server re-derives the actual deposit credit itself from the
          // matched reservation's payment history — it never trusts a
          // client-supplied amount for this.
          shippingAddress: {
            name: shippingAddress.name.trim(),
            line1: shippingAddress.line1.trim(),
            ...(shippingAddress.line2.trim() ? { line2: shippingAddress.line2.trim() } : {}),
            city: shippingAddress.city.trim(),
            ...(shippingAddress.state.trim() ? { state: shippingAddress.state.trim() } : {}),
            postal: shippingAddress.postal.trim(),
            country: shippingAddress.country,
          },
          ...(taxIdRequired ? { taxId: taxId.trim() } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Something went wrong. Please try again.");
        return;
      }
      if (data.zeroBalance) {
        clearCart();
        router.push(data.redirectUrl);
        return;
      }
      window.location.href = data.url;
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  if (!availabilityChecked) {
    return (
      <div className="min-h-screen bg-[#faf9f7] dark:bg-[#0d0d0d] flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="w-5 h-5 rounded-full border-2 border-emerald-600 border-t-transparent animate-spin" />
          <p className="text-[12px] sm:text-[16px] tracking-widest uppercase text-stone-400">Verifying your cart</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#faf9f7] dark:bg-gray-950">

      {/* ── Brand header ────────────────────────────────────────── */}
      <div className="bg-white dark:bg-gray-950 border-b border-stone-200/70 dark:border-gray-800/70">
        {/* Thin emerald accent line */}
        <div className="bg-linear-to-r from-emerald-700 via-emerald-500 to-emerald-700 opacity-80 h-full" />
        <div className="mx-auto max-w-7xl px-5 sm:px-8 py-7 sm:py-9">
          <Link
            href="/products"
            className="inline-flex items-center gap-1.5 text-[12px] sm:text-[16px] tracking-widest uppercase text-stone-400 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors mb-6"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
            Continue Shopping
          </Link>
          <p className="text-[14px] sm:text-sm uppercase tracking-[0.3em] text-emerald-700 dark:text-emerald-500 font-semibold mb-3 sm:mb-6">
            Secure Checkout
          </p>
          <h1 className="text-2xl sm:text-[2rem] font-semibold tracking-tight text-stone-900 dark:text-gray-100 leading-tight">
            Review Your Order
          </h1>
          <p className="mt-2 text-[12px] sm:text-sm text-stone-400 dark:text-gray-500">
            Confirm your selection before completing your purchase.
          </p>
        </div>
      </div>

      {/* ── Body ────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-7xl px-4 sm:px-8 py-8 sm:py-12 pb-32 lg:pb-12">
        <div className="lg:grid lg:grid-cols-[1fr_500px] lg:gap-10 xl:gap-14 items-start">

          {/* ── LEFT: Pure item gallery ───────────────────────── */}
          <div>
            {/* Section label */}
            <div className="flex items-center justify-between mb-6 text-[12px] sm:text-sm">
              <p className="text-[12px] sm:text-sm uppercase tracking-[0.25em] font-semibold text-stone-400 dark:text-gray-500">
                Your Selection
                {availableItems.length > 0 && (
                  <span className="ml-1.5 font-normal">· {availableItems.length} {availableItems.length === 1 ? "piece" : "pieces"}</span>
                )}
              </p>
              {items.length > 0 && (
                <button
                  onClick={() => { clearCart(); router.push("/products"); }}
                  className="text-stone-400 dark:text-gray-500 hover:text-red-500 dark:hover:text-red-400 transition-colors tracking-wide"
                >
                  Clear all
                </button>
              )}
            </div>

            {/* Mixed cart — blocked */}
            {isMixedCart && (
              <div className="mb-4 rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-[12px] sm:text-sm text-red-700 dark:text-red-300 leading-relaxed">
                <strong>Ship Now</strong> and <strong>Sourced for You</strong> items require separate checkout because sourced items must first be confirmed with our overseas partner. Please remove one group from your cart to continue.
              </div>
            )}

            {/* Sourced for You — authorization disclosure */}
            {!isMixedCart && hasSourcingItems && (
              <div className="mb-4 rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/30 px-4 py-3 text-[12px] sm:text-sm text-indigo-700 dark:text-indigo-300 leading-relaxed">
                For one-of-a-kind <strong>Sourced for You</strong> pieces, your payment method will be authorized while we confirm availability. Your payment will only be finalized once the piece has been secured.
              </div>
            )}

            {/* Available items — grouped by fulfillment type */}
            {(() => {
              const renderItemCard = (item: (typeof availableItems)[number]) => {
                const productPath = item.productSlug
                  ? `/products/${item.productSlug}-${item.productPublicId}`
                  : `/products/${item.productPublicId}`;
                const isOnSale = item.originalPrice != null;
                const isAvailableNow = getItemFulfillmentType(item) === "available_now";
                return (
                  <div
                    key={`${item.productId}-${item.optionId}`}
                    className="group bg-white dark:bg-gray-900 rounded-2xl border border-stone-200/80 dark:border-gray-800/80 p-4 sm:p-5 flex gap-4 sm:gap-5 shadow-sm shadow-stone-100 dark:shadow-none"
                  >
                    <Link href={productPath} className="shrink-0">
                      <div className="w-18 h-18 sm:w-28 sm:h-28 rounded-xl overflow-hidden bg-stone-100 dark:bg-gray-800">
                        {item.thumbnail ? (
                          <Image
                            src={item.thumbnail}
                            alt={item.productName}
                            width={96}
                            height={96}
                            className="w-full h-full object-cover transition-opacity group-hover:opacity-90"
                            unoptimized
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-stone-300 dark:text-gray-600">
                            <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                              <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" />
                            </svg>
                          </div>
                        )}
                      </div>
                    </Link>
                    <div className="flex-1 min-w-0 flex flex-col justify-between">
                      <div>
                        <Link
                          href={productPath}
                          className="block text-[12px] sm:text-base font-medium text-stone-900 dark:text-gray-100 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors line-clamp-2 leading-snug"
                        >
                          {item.productName}
                        </Link>
                        {item.optionLabel && (
                          <p className="text-[12px] sm:text-[16px] text-stone-400 dark:text-gray-500 mt-1 tracking-wide">{item.optionLabel}</p>
                        )}
                        {isAvailableNow && (
                          <div
                            className="inline-flex items-center gap-1 bg-sky-200/65 dark:bg-sky-900 border border-sky-300/60 dark:border-sky-400/60 text-sky-600 dark:text-sky-300 text-[10px] sm:text-[14px] font-semibold px-2 py-0.5 rounded-full mt-1"
                            style={{ boxShadow: "0 0 6px 1px rgba(56,189,248,0.3)" }}
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-sky-400 shadow-[0_0_4px_1px_rgba(56,189,248,0.8)]" />
                            Ship Now
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-3">
                        <span className={`text-[15px] sm:text-base font-semibold tracking-tight ${isOnSale ? "text-amber-600 dark:text-amber-400" : "text-emerald-800 dark:text-emerald-400"}`}>
                          {fmtPrice(item.price)}
                        </span>
                        {isOnSale && item.originalPrice != null && (
                          <>
                            <span className="text-[12px] sm:text-base text-stone-400 line-through">{fmtPrice(item.originalPrice)}</span>
                            <span className="inline-flex items-center bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-400 text-[10px] sm:text-[16px] font-semibold px-1.5 py-0.5 rounded-full">
                              −{Math.round((1 - item.price / item.originalPrice) * 100)}%
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                    <button
                      onClick={() => handleRemove(item.productId, item.optionId)}
                      aria-label={`Remove ${item.productName}`}
                      className="self-start mt-1 p-1.5 rounded-lg text-stone-300 dark:text-gray-600 hover:text-red-500 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/20 transition-colors shrink-0"
                    >
                      <XIcon />
                    </button>
                  </div>
                );
              };

              return (
                <div className="space-y-3 mt-6">
                  {isMixedCart && availableNowItems.length > 0 && (
                    <div className="flex items-center gap-2 pt-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-sky-400 shadow-[0_0_4px_1px_rgba(56,189,248,0.8)]" />
                      <span className="text-[13px] sm:text-[15px] font-semibold uppercase tracking-wider text-sky-600 dark:text-sky-400">Ship Now</span>
                      <span className="text-[10px] sm:text-[14px] text-stone-400">· Ships in 2–5 business days</span>
                    </div>
                  )}
                  {availableNowItems.map(renderItemCard)}

                  {isMixedCart && sourcedForYouItems.length > 0 && (
                    <div className="flex items-center gap-2 pt-2">
                      <span className="w-1.5 h-1.5 rounded-full bg-indigo-400" />
                      <span className="text-[13px] sm:text-[15px] font-semibold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">Sourced for You</span>
                      <span className="text-[10px] sm:text-[14px] text-stone-400">· Arrives in 2–4 weeks</span>
                    </div>
                  )}
                  {sourcedForYouItems.map(renderItemCard)}
                </div>
              );
            })()}

            {/* Sold items */}
            {soldItems.length > 0 && (
              <div className="mt-3 space-y-2">
                {soldItems.map((item) => (
                  <div key={`sold-${item.productId}-${item.optionId}`} className="bg-white dark:bg-gray-900 rounded-2xl border border-red-200 dark:border-red-900/60 p-4 flex gap-4 opacity-75">
                    <div className="w-16 h-16 rounded-xl overflow-hidden bg-stone-100 dark:bg-gray-800 shrink-0">
                      {item.thumbnail && (
                        <Image src={item.thumbnail} alt={item.productName} width={64} height={64} className="w-full h-full object-cover grayscale opacity-40" unoptimized />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-stone-500 dark:text-gray-400 line-clamp-1">{item.productName}</p>
                      {item.optionLabel && <p className="text-[12px] sm:text-[16px] text-stone-400 mt-0.5">{item.optionLabel}</p>}
                      <p className="text-[12px] sm:text-[16px] text-red-500 dark:text-red-400 mt-1.5">This piece is no longer available.</p>
                    </div>
                    <button onClick={() => removeFromCart(item.productId, item.optionId)} className="self-center text-[12px] text-red-400 hover:text-red-600 transition-colors font-medium shrink-0">
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Stale items */}
            {staleItems.length > 0 && (
              <div className="mt-3 space-y-2">
                {staleItems.map((item) => {
                  const productPath = item.productSlug
                    ? `/products/${item.productSlug}-${item.productPublicId}`
                    : `/products/${item.productPublicId}`;
                  return (
                    <div key={`stale-${item.productId}-${item.optionId}`} className="bg-white dark:bg-gray-900 rounded-2xl border border-amber-200 dark:border-amber-800/60 p-4 flex gap-4">
                      <div className="w-16 h-16 rounded-xl overflow-hidden bg-stone-100 dark:bg-gray-800 shrink-0">
                        {item.thumbnail && (
                          <Image src={item.thumbnail} alt={item.productName} width={64} height={64} className="w-full h-full object-cover opacity-50" unoptimized />
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-stone-500 dark:text-gray-400 line-clamp-1">{item.productName}</p>
                        {item.optionLabel && <p className="text-[12px] sm:text-[16px] text-stone-400 mt-0.5">{item.optionLabel}</p>}
                        <p className="text-[12px] sm:text-[16px] text-amber-600 dark:text-amber-400 mt-1.5">
                          Updated —{" "}
                          <Link href={productPath} className="underline underline-offset-2">re-add from product page</Link>.
                        </p>
                      </div>
                      <button onClick={() => removeFromCart(item.productId, item.optionId)} className="self-center text-[12px] text-amber-500 hover:text-amber-700 transition-colors font-medium shrink-0">
                        Remove
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Admin unlock — only in beta mode */}
            {!isLiveMode && (
              <div className="mt-6 rounded-2xl border border-dashed border-stone-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-5 py-4">
                {adminUnlocked ? (
                  <p className="text-[12px] sm:text-base text-emerald-600 dark:text-emerald-400 font-medium flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                    Admin access granted — checkout is unlocked.
                  </p>
                ) : !showAdminInput ? (
                  <button
                    onClick={() => setShowAdminInput(true)}
                    className="text-[12px] sm:text-[16px] text-stone-300 dark:text-gray-700 hover:text-stone-400 transition-colors"
                  >
                    Admin access
                  </button>
                ) : (
                  <div className="space-y-2">
                    <p className="text-[12px] sm:text-[16px] text-stone-400 font-medium">Enter admin password to unlock checkout</p>
                    <div className="flex gap-2">
                      <input
                        type="password"
                        value={adminPassword}
                        onChange={(e) => { setAdminPassword(e.target.value); setAdminError(false); }}
                        onKeyDown={(e) => { if (e.key === "Enter") handleAdminUnlock(); }}
                        placeholder="Password"
                        className={`flex-1 rounded-xl border px-4 py-2.5 text-sm bg-white dark:bg-gray-900 text-stone-900 dark:text-gray-100 outline-none focus:ring-2 focus:ring-emerald-500 ${adminError ? "border-red-400" : "border-stone-200 dark:border-gray-700"}`}
                      />
                      <button
                        onClick={handleAdminUnlock}
                        className="rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white px-4 py-2.5 text-sm font-medium transition-colors"
                      >
                        Unlock
                      </button>
                    </div>
                    {adminError && <p className="text-[12px] sm:text-[16px] text-red-500">Incorrect password.</p>}
                  </div>
                )}
              </div>
            )}

            {/* Sale savings callout */}
            {totalSavings > 0 && (
              <div className="mt-5 flex items-center gap-2.5 px-4 py-3 rounded-xl bg-emerald-100/80 dark:bg-emerald-950/40 border border-emerald-300/50 dark:border-emerald-900/50">
                <span className="text-emerald-600 dark:text-emerald-400 shrink-0">
                  <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                </span>
                <p className="text-[12px] sm:text-base text-emerald-700 dark:text-emerald-400 font-medium">
                  You save <span className="font-bold">{fmtPrice(totalSavings)}</span> with current sale pricing.
                </p>
              </div>
            )}
          </div>{/* end LEFT */}

          {/* ── RIGHT: Summary + action ───────────────────────── */}
          <div className="mt-8 lg:mt-0 lg:sticky lg:top-24">
            <div className="rounded-2xl border border-stone-200/80 dark:border-gray-800/80 bg-white dark:bg-gray-900 overflow-hidden shadow-lg shadow-stone-100/80 dark:shadow-none">

              {/* Card header */}
              <div className="p-4 pb-0 sm:p-6 border-b border-stone-100 dark:border-gray-800">
                <p className="text-[14px] sm:text-base uppercase tracking-[0.25em] font-semibold text-stone-400 dark:text-gray-500">
                  Order Summary
                </p>
                {/* Free US shipping callout */}
                {(!zone || zone === "domestic") && (
                  <div className="mt-3 mb-1 flex items-center gap-1.5 text-[11px] sm:text-xs font-medium text-emerald-700 dark:text-emerald-400">
                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M5 12h14M12 5l7 7-7 7" />
                    </svg>
                    Free standard U.S. shipping. 
                  </div>
                )}
              </div>

              <div className="p-4 sm:px-5 sm:py-4 space-y-4">

                {/* Subtotal row */}
                <div className="flex items-center justify-between">
                  <span className="text-[13px] sm:text-sm text-stone-500 dark:text-gray-400">
                    Subtotal{availableItems.length > 0 ? ` · ${availableItems.length} ${availableItems.length === 1 ? "piece" : "pieces"}` : ""}
                  </span>
                  <div className="flex items-center gap-2">
                    {totalSavings > 0 && (
                      <span className="text-sm text-stone-400 line-through">{fmtPrice(originalTotal)}</span>
                    )}
                    <span className={`text-sm font-semibold ${totalSavings > 0 ? "text-amber-600 dark:text-amber-400" : "text-emerald-700 dark:text-emerald-500"}`}>
                      {availableItems.length > 0 ? fmtPrice(subtotal) : "—"}
                    </span>
                  </div>
                </div>

                {/* ── Discount field ──────────────────────── */}
                <div className="rounded-xl border border-stone-200 dark:border-gray-700 bg-stone-50 dark:bg-gray-900/40 p-2.5 sm:p-3.5 space-y-2.5">
                  <p className="text-[11px] sm:text-[15px] uppercase tracking-[0.2em] font-semibold text-stone-400 dark:text-gray-500">
                    Discount or Referral Code
                  </p>
                  <div className="flex gap-2">
                    <input
                      id="discount"
                      type="text"
                      autoComplete="off"
                      value={discountCode}
                      onChange={(e) => {
                        setDiscountCode(e.target.value.toUpperCase());
                        setAppliedDiscount(null);
                        setDiscountError(null);
                      }}
                      onKeyDown={(e) => { if (e.key === "Enter") applyDiscount(); }}
                      placeholder="Enter code"
                      className="text-[11px] sm:text-[14px] flex-1 rounded-lg border border-stone-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 sm:px-3 py-2 text-sm font-mono text-stone-900 dark:text-gray-100 placeholder-stone-400 dark:placeholder-gray-600 outline-none focus:ring-2 focus:ring-emerald-500 transition-shadow w-full"
                    />
                    <button
                      type="button"
                      onClick={applyDiscount}
                      disabled={discountLoading}
                      className="text-[11px] sm:text-[15px] rounded-lg border border-emerald-700 text-emerald-700 dark:border-emerald-600 dark:text-emerald-400 hover:bg-emerald-700 hover:text-white dark:hover:bg-emerald-700 dark:hover:text-white disabled:opacity-40 px-2 sm:px-4 py-2 text-sm font-medium transition-colors shrink-0"
                    >
                      {discountLoading ? "…" : "Apply"}
                    </button>
                  </div>
                  {appliedDiscount && (
                    <p className="text-[12px] sm:text-[16px] text-emerald-700 dark:text-emerald-400 font-medium flex items-center gap-1.5">
                      <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
                      {appliedDiscount.message}
                    </p>
                  )}
                  {discountError && (
                    <p className="text-[12px] text-red-500 dark:text-red-400">{discountError}</p>
                  )}
                </div>

                {/* ── Store credit field ──────────────────────── */}
                <div className="rounded-xl border border-stone-200 dark:border-gray-700 bg-stone-50 dark:bg-gray-900/40 p-2.5 sm:p-3.5 space-y-2.5">
                  <p className="text-[11px] sm:text-[15px] uppercase tracking-[0.2em] font-semibold text-stone-400 dark:text-gray-500">
                    Store Credit Code
                  </p>
                  {!appliedStoreCredit ? (
                    <>
                      <div className="flex gap-2">
                        <input
                          id="store-credit"
                          type="text"
                          autoComplete="off"
                          value={storeCreditCode}
                          onChange={(e) => {
                            setStoreCreditCode(e.target.value.toUpperCase());
                            setStoreCreditError(null);
                          }}
                          onKeyDown={(e) => { if (e.key === "Enter") applyStoreCredit(); }}
                          placeholder="BBJ-SC-XXXX-XXXX"
                          className="text-[11px] sm:text-[14px] flex-1 rounded-lg border border-stone-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 sm:px-3 py-2 text-sm font-mono text-stone-900 dark:text-gray-100 placeholder-stone-400 dark:placeholder-gray-600 outline-none focus:ring-2 focus:ring-emerald-500 transition-shadow w-full"
                        />
                        <button
                          type="button"
                          onClick={applyStoreCredit}
                          disabled={storeCreditLoading}
                          className="text-[11px] sm:text-[15px] rounded-lg border border-emerald-700 text-emerald-700 dark:border-emerald-600 dark:text-emerald-400 hover:bg-emerald-700 hover:text-white dark:hover:bg-emerald-700 dark:hover:text-white disabled:opacity-40 px-2 sm:px-4 py-2 text-sm font-medium transition-colors shrink-0"
                        >
                          {storeCreditLoading ? "…" : "Apply"}
                        </button>
                      </div>
                      {storeCreditError && (
                        <p className="text-[12px] text-red-500 dark:text-red-400">{storeCreditError}</p>
                      )}
                    </>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <p className="text-[12px] sm:text-[16px] text-emerald-700 dark:text-emerald-400 font-medium flex items-center gap-1.5">
                          <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
                          {appliedStoreCredit.codeMasked}
                        </p>
                        <button
                          type="button"
                          onClick={removeStoreCredit}
                          className="text-[11px] text-stone-400 hover:text-red-500 dark:hover:text-red-400 underline underline-offset-2 transition-colors"
                        >
                          Remove
                        </button>
                      </div>
                      <div className="text-[11px] sm:text-[13px] text-stone-600 dark:text-gray-400 space-y-0.5">
                        <p>Store credit available: {fmtPrice(appliedStoreCredit.availableBalanceCents / 100)}</p>
                        <p>Applied to this order: −{fmtPrice(appliedStoreCredit.eligibleAmountCents / 100)}</p>
                        <p>Remaining after purchase: {fmtPrice(appliedStoreCredit.remainingAfterCents / 100)}</p>
                      </div>
                      {appliedStoreCredit.conditions.length > 0 && (
                        <ul className="text-[10px] sm:text-[12px] text-stone-400 dark:text-gray-500 list-disc list-inside space-y-0.5">
                          {appliedStoreCredit.conditions.map((c, i) => <li key={i}>{c}</li>)}
                        </ul>
                      )}
                      {appliedStoreCredit.willForfeitRemainder && (
                        <div
                          ref={storeCreditForfeitRef}
                          className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 p-2.5 space-y-1.5"
                        >
                          <p className="text-[11px] sm:text-[13px] text-amber-800 dark:text-amber-300 font-medium">
                            This credit is single use. The remaining {fmtPrice(appliedStoreCredit.remainingAfterCents / 100)} will be forfeited after this purchase.
                          </p>
                          <label className="flex items-start gap-2 text-[11px] sm:text-[13px] text-amber-700 dark:text-amber-400 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={storeCreditForfeitAck}
                              onChange={(e) => setStoreCreditForfeitAck(e.target.checked)}
                              className="mt-0.5"
                            />
                            I understand the remaining balance will be forfeited.
                          </label>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* ── Priority Sourcing toggle (only for sourced_for_you items) ── */}
                {hasSourcingItems && (
                  <div className="flex items-center justify-between py-0.5">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <span className="text-[12px] sm:text-sm text-stone-700 dark:text-gray-300">Expedited Shipping</span>
                        <a
                          href="/faq#expedited-sourcing"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[8px] sm:text-[12px] text-stone-400 hover:text-emerald-600 dark:hover:text-emerald-400 underline underline-offset-2 transition-colors"
                        >
                          learn more
                        </a>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPrioritySourcing((v) => !v)}
                      role="switch"
                      aria-checked={prioritySourcing}
                      className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2 ${prioritySourcing ? "bg-emerald-600" : "bg-stone-200 dark:bg-gray-700"}`}
                    >
                      <span className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow transition-transform duration-200 ${prioritySourcing ? "translate-x-4" : "translate-x-0"}`} />
                    </button>
                  </div>
                )}

                {/* ── Shipping insurance toggle ────────────── */}
                {availableItems.length > 0 && (
                  <div className="flex items-center justify-between py-0.5">
                    <div>
                      <p className="text-[12px] sm:text-sm text-stone-700 dark:text-gray-300">Shipping Insurance
                        <a
                          href="/faq#shipping-insurance"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ml-1 text-[8px] sm:text-[12px] text-stone-400 hover:text-emerald-600 dark:hover:text-emerald-400 underline underline-offset-2 transition-colors"
                        >
                          learn more
                        </a></p>
                      <p className="text-[10px] sm:text-[15px] text-stone-400 dark:text-gray-500 mt-0.5">
                        5% of item value
                      </p>
                      {subtotal > 5000 && (
                        <p className="text-[10px] sm:text-[11px] text-emerald-600 dark:text-emerald-400 mt-0.5 tracking-wide font-medium">
                          Advised for orders of this value
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const next = !shippingInsurance;
                        setShippingInsurance(next);
                        if (next) {
                          setInsuranceDeclinedAcknowledged(false);
                          setInsuranceAckError(false);
                        }
                      }}
                      role="switch"
                      aria-checked={shippingInsurance}
                      className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-2 ${shippingInsurance ? "bg-emerald-600" : "bg-stone-200 dark:bg-gray-700"}`}
                    >
                      <span className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow transition-transform duration-200 ${shippingInsurance ? "translate-x-4" : "translate-x-0"}`} />
                    </button>
                  </div>
                )}

                {/* ── Insurance declined acknowledgement ──────────── */}
                {!shippingInsurance && availableItems.length > 0 && (
                  <div ref={insuranceAckRef} className={`rounded-lg border px-3 py-2.5 space-y-2 transition-colors ${insuranceAckError ? "border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/30" : "border-amber-200 dark:border-amber-800/60 bg-amber-50/60 dark:bg-amber-950/20"}`}>
                    <label className="flex items-start gap-2.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={insuranceDeclinedAcknowledged}
                        onChange={(e) => {
                          setInsuranceDeclinedAcknowledged(e.target.checked);
                          if (e.target.checked) setInsuranceAckError(false);
                        }}
                        className="mt-0.5 shrink-0 accent-amber-600"
                      />
                      <span className="text-[11px] sm:text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
                        I understand I am declining shipping insurance. If my package is lost, stolen, misdelivered, or damaged during transit, any recovery or compensation may be limited to what is available from the shipping carrier.
                      </span>
                    </label>
                    {insuranceAckError && (
                      <p className="text-[11px] sm:text-xs text-amber-700 dark:text-amber-400 font-semibold pl-[22px]">
                        Required
                      </p>
                    )}
                  </div>
                )}

                {/* ── Email ───────────────────────────────────────── */}
                {availableItems.length > 0 && (
                  <div className="rounded-xl border border-stone-200 dark:border-gray-700 bg-stone-50 dark:bg-gray-900/40 p-2.5 sm:p-3.5 space-y-2">
                    <p className="text-[11px] sm:text-[15px] uppercase tracking-[0.2em] font-semibold text-stone-400 dark:text-gray-500">
                      Email
                    </p>
                    <input
                      type="email"
                      autoComplete="email"
                      value={customerEmail}
                      onChange={(e) => setCustomerEmail(e.target.value)}
                      placeholder="you@example.com"
                      className="w-full rounded-lg border border-stone-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-[13px] text-stone-900 dark:text-gray-100 placeholder-stone-400 dark:placeholder-gray-600 outline-none focus:ring-2 focus:ring-emerald-500 transition-shadow"
                    />
                    <p className="text-[11px] sm:text-[12px] text-stone-400 dark:text-gray-500">
                      We use this to send you your order confirmation.
                    </p>
                  </div>
                )}

                {/* ── Shipping address (Stripe Address Element) ─── */}
                {availableItems.length > 0 && (
                  <div className="rounded-xl border border-stone-200 dark:border-gray-700 bg-stone-50 dark:bg-gray-900/40 p-2.5 sm:p-3.5 space-y-2.5">
                    <p className="text-[11px] sm:text-[15px] uppercase tracking-[0.2em] font-semibold text-stone-400 dark:text-gray-500">
                      Shipping Address
                    </p>
                    <Elements
                      stripe={stripePromise}
                      options={{
                        appearance: isDark
                          ? {
                              variables: {
                                colorPrimary: "#34d399",
                                colorBackground: "#111827",
                                colorText: "#f3f4f6",
                                colorDanger: "#f87171",
                                fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
                                borderRadius: "8px",
                                fontSizeBase: "13px",
                              },
                              rules: {
                                ".Input": { border: "1px solid #374151", boxShadow: "none", backgroundColor: "#111827", color: "#f3f4f6" },
                                ".Input:focus": { border: "1px solid #34d399", boxShadow: "0 0 0 2px rgba(52,211,153,0.2)", outline: "none" },
                                ".Label": { color: "#9ca3af", fontSize: "11px", fontWeight: "600", letterSpacing: "0.1em", textTransform: "uppercase" },
                                ".Error": { color: "#f87171" },
                              },
                            }
                          : {
                              variables: {
                                colorPrimary: "#059669",
                                colorBackground: "#ffffff",
                                colorText: "#1c1917",
                                colorDanger: "#ef4444",
                                fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
                                borderRadius: "8px",
                                fontSizeBase: "13px",
                              },
                              rules: {
                                ".Input": { border: "1px solid #e7e5e4", boxShadow: "none", backgroundColor: "#ffffff", color: "#1c1917" },
                                ".Input:focus": { border: "1px solid #059669", boxShadow: "0 0 0 2px rgba(5,150,105,0.2)", outline: "none" },
                                ".Label": { color: "#78716c", fontSize: "11px", fontWeight: "600", letterSpacing: "0.1em", textTransform: "uppercase" },
                                ".Error": { color: "#ef4444" },
                              },
                            },
                      }}
                    >
                      <AddressElement
                        // Remount once when a saved default address arrives
                        // (before the customer has completed the form).
                        key={prefillAddress && !addressValue ? "prefilled" : "blank"}
                        options={{
                          mode: "shipping",
                          allowedCountries: ALLOWED_COUNTRIES.map((c) => c.code),
                          fields: { phone: "never" },
                          ...(prefillAddress
                            ? {
                                defaultValues: {
                                  name: prefillAddress.name,
                                  address: {
                                    line1: prefillAddress.line1,
                                    line2: prefillAddress.line2 || null,
                                    city: prefillAddress.city,
                                    state: prefillAddress.state || null,
                                    postal_code: prefillAddress.postal || null,
                                    country: prefillAddress.country,
                                  },
                                },
                              }
                            : {}),
                        }}
                        onChange={(e) => setAddressValue(e.complete ? e.value : null)}
                      />
                    </Elements>
                    {taxIdRequired && (
                      <div className="mt-3">
                        <label className="block text-[11px] sm:text-[13px] uppercase tracking-[0.1em] font-semibold text-stone-500 dark:text-gray-400 mb-1.5">
                          Recipient Tax ID
                        </label>
                        <input
                          type="text"
                          value={taxId}
                          onChange={(e) => setTaxId(e.target.value)}
                          placeholder="e.g. CPF, RFC, RUT — required for customs"
                          className="w-full rounded-lg border border-stone-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2.5 text-[13px] text-stone-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 focus:border-emerald-500"
                        />
                        <p className="mt-1.5 text-[11px] sm:text-[13px] text-stone-500 dark:text-gray-400">
                          Required for customs clearance when shipping to this country. Stored encrypted.
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {/* ── Payment method selection ───────────────────────── */}
                {availableItems.length > 0 && (
                  <div className="rounded-xl border border-stone-200 dark:border-gray-700 bg-stone-50 dark:bg-gray-900/40 p-2.5 sm:p-3.5 space-y-2">
                    <p className="text-[11px] sm:text-[15px] uppercase tracking-[0.2em] font-semibold text-stone-400 dark:text-gray-500">
                      Payment Method
                    </p>
                    {/* Standard */}
                    <label className={`flex items-start gap-3 p-3 rounded-lg border-2 cursor-pointer transition-all ${paymentMethod === "standard" ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30" : "border-stone-200 dark:border-gray-700 hover:border-stone-300 dark:hover:border-gray-600"}`}>
                      <input type="radio" name="paymentMethod" value="standard" checked={paymentMethod === "standard"} onChange={() => setPaymentMethod("standard")} className="mt-0.5 accent-emerald-600" />
                      <div>
                        <p className="text-[13px] sm:text-sm font-semibold text-stone-800 dark:text-gray-200">Standard</p>
                        <p className="text-[11px] sm:text-[13px] text-stone-500 dark:text-gray-400 mt-0.5">Pay in full via credit or debit card</p>
                      </div>
                    </label>
                    {/* BNPL */}
                    {bnplEligible ? (
                      <label className={`flex items-start gap-3 p-3 rounded-lg border-2 cursor-pointer transition-all ${paymentMethod === "bnpl" ? "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/30" : "border-stone-200 dark:border-gray-700 hover:border-stone-300 dark:hover:border-gray-600"}`}>
                        <input type="radio" name="paymentMethod" value="bnpl" checked={paymentMethod === "bnpl"} onChange={() => setPaymentMethod("bnpl")} className="mt-0.5 accent-emerald-600" />
                        <div>
                          <p className="text-[13px] sm:text-sm font-semibold text-stone-800 dark:text-gray-200">Pay in installments</p>
                          <p className="text-[11px] sm:text-[13px] text-stone-500 dark:text-gray-400 mt-0.5">Klarna, Afterpay — subject to eligibility at checkout</p>
                        </div>
                      </label>
                    ) : (
                      <div className="flex items-start gap-3 p-3 rounded-lg border-2 border-stone-100 dark:border-gray-800 opacity-50">
                        <input type="radio" disabled className="mt-0.5" />
                        <div>
                          <p className="text-[13px] sm:text-sm font-semibold text-stone-500 dark:text-gray-500">Pay in installments</p>
                          <p className="text-[11px] sm:text-[13px] text-stone-400 dark:text-gray-600 mt-0.5">
                            Only available for US shipping addresses
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* ── Line items ───────────────────────────── */}
                <div className="border-t border-stone-100 dark:border-gray-800 pt-4 space-y-2.5">
                  {discountDollars > 0 && (
                    <div className="flex justify-between text-sm">
                      <span className="text-[14px] sm:text-sm text-emerald-700 dark:text-emerald-400">Discount applied</span>
                      <span className="font-medium text-emerald-700 dark:text-emerald-400">−{fmtPrice(discountDollars)}</span>
                    </div>
                  )}

                  {reservationDepositTotal > 0 && (
                    <div className="flex justify-between text-sm">
                      <span className="text-[14px] sm:text-sm text-purple-700 dark:text-purple-400">Deposit paid</span>
                      <span className="font-medium text-purple-700 dark:text-purple-400">−{fmtPrice(reservationDepositTotal)}</span>
                    </div>
                  )}

                  {insuranceFee > 0 && (
                    <div className="flex justify-between text-sm">
                      <span className="text-[14px] sm:text-sm text-stone-500 dark:text-gray-400">Shipping Insurance · 5%</span>
                      <span className="text-[14px] sm:text-sm font-medium text-stone-900 dark:text-gray-100">{fmtPrice(insuranceFee)}</span>
                    </div>
                  )}

                  <div className="flex justify-between text-sm">
                    <span className="text-[12px] sm:text-sm text-stone-500 dark:text-gray-400">
                      {isPriority ? "Expedited Shipping" : "Shipping"}
                      {availableItems.length > 1 ? ` · ${availableItems.length} pieces` : ""}
                    </span>
                    <span className="text-[12px] sm:text-sm font-medium text-stone-900 dark:text-gray-100">
                      {shipping === 0
                        ? <span className="text-emerald-600 dark:text-emerald-400 font-semibold">Free</span>
                        : shipping != null ? fmtPrice(shipping) : "—"}
                    </span>
                  </div>

                  <div className="flex justify-between text-sm">
                    <span className="text-[12px] sm:text-sm text-stone-500 dark:text-gray-400">
                      {paymentMethod === "bnpl" ? "Installment Fee" : "Transaction Fee"}
                    </span>
                    <span className="text-[12px] sm:text-sm font-medium text-stone-900 dark:text-gray-100">
                      {txFee != null ? fmtPrice(txFee) : "—"}
                    </span>
                  </div>

                  {taxAmountCents > 0 && (
                    <div className="flex justify-between text-sm">
                      <span className="text-[12px] sm:text-sm text-stone-500 dark:text-gray-400">
                        Washington State Tax {taxLoading && <span className="text-stone-400">(updating…)</span>}
                      </span>
                      <span className="text-[12px] sm:text-sm font-medium text-stone-900 dark:text-gray-100">
                        {fmtPrice(taxAmountCents / 100)}
                      </span>
                    </div>
                  )}
                  {taxLoading && taxAmountCents === 0 && (
                    <div className="flex justify-between text-sm">
                      <span className="text-[12px] sm:text-sm text-stone-500 dark:text-gray-400">Washington State Tax</span>
                      <span className="text-[12px] sm:text-sm text-stone-400">Calculating…</span>
                    </div>
                  )}
                  {storeCreditDollars > 0 && (
                    <div className="flex justify-between text-sm">
                      <span className="text-[14px] sm:text-sm text-emerald-700 dark:text-emerald-400">Store credit applied</span>
                      <span className="font-medium text-emerald-700 dark:text-emerald-400">−{fmtPrice(storeCreditDollars)}</span>
                    </div>
                  )}
                </div>

                {/* ── Grand total ──────────────────────────── */}
                <div className="border-t-2 border-stone-900 dark:border-gray-700 pt-4 flex items-center justify-between">
                  <span className="text-[13px] sm:text-[16px] uppercase tracking-[0.15em] font-semibold text-stone-500 dark:text-gray-400">Total</span>
                  <span className="text-[16px] sm:text-lg font-semibold tracking-tight text-emerald-600 dark:text-emerald-500">
                    {finalGrandTotal != null ? fmtPrice(finalGrandTotal) : "—"}
                  </span>
                </div>

                {/* Notes */}
                <div className="text-[12px] sm:text-[16px] text-amber-600 dark:text-amber-500 space-y-1 leading-relaxed bg-amber-500/15 p-2 sm:p-4 rounded-lg border-1">
                  <p>Item might sell while in cart. Availability confirmed at time of purchase.</p>
                  <p>
                    <span className="text-orange-700 dark:text-orange-600 font-semibold italic">Prefer Zelle or Wire?</span>{" "}
                    Transaction fee <span className="font-bold text-emerald-600">waived</span> — reach out before checking out.
                  </p>
                </div>

                {/* Error */}
                {error && (
                  <div className="rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 px-4 py-3 text-sm text-red-600 dark:text-red-400">
                    {error}
                  </div>
                )}

                {/* CTA */}
                {adminUnlocked ? (
                  <button
                    ref={ctaRef as React.RefObject<HTMLButtonElement>}
                    type="button"
                    onClick={handleCheckout}
                    disabled={loading || !canCheckout}
                    className="text-[14px] sm:text-sm w-full rounded-full bg-emerald-800 hover:bg-emerald-700 active:bg-emerald-900 disabled:opacity-40 disabled:cursor-not-allowed text-white py-4 text-sm font-semibold tracking-wide transition-colors shadow-md shadow-emerald-900/20"
                  >
                    {loading ? "Redirecting to payment…" : "Complete Purchase"}
                  </button>
                ) : (
                  <div
                    ref={ctaRef as React.RefObject<HTMLDivElement & HTMLButtonElement>}
                    className="text-[14px] sm:text-sm w-full rounded-full bg-stone-200 dark:bg-gray-800 text-stone-400 dark:text-gray-500 py-4 text-sm font-semibold text-center cursor-not-allowed"
                  >
                    Checkout Unavailable
                  </div>
                )}

                <Link
                  href="/products"
                  className="block text-center text-[12px] sm:text-sm text-stone-400 dark:text-gray-500 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors"
                >
                  ← Continue Shopping
                </Link>

              </div>{/* end card body */}

              {/* Trust badges */}
              <div className="border-t border-stone-100 dark:border-gray-800 px-6 py-5 space-y-4 bg-stone-50/50 dark:bg-gray-900/20">
                {[
                  {
                    icon: (
                      <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
                      </svg>
                    ),
                    title: "Secured by Stripe",
                    body: "Your payment is encrypted end-to-end. We never store your card details.",
                  },
                  {
                    icon: (
                      <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                      </svg>
                    ),
                    title: "Authenticity Guaranteed",
                    body: "Natural Type A Jadeite — untreated, certified, backed by our lifetime guarantee.",
                  },
                  {
                    icon: (
                      <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
                      </svg>
                    ),
                    title: "Orders Processed within 1-2 Business Days",
                    body: "Each order is carefully packaged. Expedited options available.",
                  },
                ].map((badge) => (
                  <div key={badge.title} className="flex items-start gap-3">
                    <span className="text-emerald-600 dark:text-emerald-500 shrink-0 mt-1">{badge.icon}</span>
                    <div>
                      <p className="text-[12px] sm:text-[17px] font-semibold text-stone-700 dark:text-gray-300">{badge.title}</p>
                      <p className="text-[11px] sm:text-[15px] text-stone-400 dark:text-gray-500 mt-0.5">{badge.body}</p>
                    </div>
                  </div>
                ))}
              </div>

            </div>{/* end summary card */}
          </div>{/* end RIGHT */}

        </div>
      </div>

      {/* ── Mobile sticky bottom bar ─────────────────────────── */}
      {/* Shows when the main CTA scrolls off-screen on mobile */}
      <div
        className={`lg:hidden fixed bottom-0 inset-x-0 transition-transform duration-300 ease-in-out ${drawerOpen ? "z-20" : "z-50"} ${showStickyBar && canCheckout ? "translate-y-0" : "translate-y-full"
          }`}
      >
        {/* Gradient fade above the bar */}
        <div className="h-8 bg-gradient-to-t from-[#faf9f7] dark:from-[#0d0d0d] to-transparent pointer-events-none" />
        <div className="bg-white/95 dark:bg-gray-900/95 backdrop-blur-md border-t border-stone-200 dark:border-gray-800 px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
          <div className="flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-[10px] uppercase tracking-[0.2em] text-stone-400 dark:text-gray-500">Total</p>
              <p className="text-lg font-bold text-stone-900 dark:text-gray-100 tracking-tight">
                {finalGrandTotal != null ? fmtPrice(finalGrandTotal) : "—"}
              </p>
            </div>
            <button
              type="button"
              onClick={handleCheckout}
              disabled={loading || !canCheckout}
              className="rounded-full bg-emerald-800 hover:bg-emerald-700 active:bg-emerald-900 disabled:opacity-50 text-white px-6 py-3 text-sm font-semibold transition-colors shadow-md shadow-emerald-900/20 shrink-0"
            >
              {loading ? "Processing…" : "Complete Purchase"}
            </button>
          </div>
        </div>
      </div>

    </div>
  );
}
