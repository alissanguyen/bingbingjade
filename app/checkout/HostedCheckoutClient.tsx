"use client";

/**
 * Simplified checkout (NEXT_PUBLIC_CHECKOUT_FLOW=hosted): a short order
 * summary, then Stripe-hosted Checkout collects email, name, address,
 * payment, wallets/Link/BNPL and tax. The server (/api/stripe/hosted-checkout)
 * prices everything — the amounts shown here are previews only.
 *
 * Shown on this page only when genuinely needed:
 *   - destination country (so Stripe only offers that country's shipping —
 *     an international buyer can never select complimentary U.S. shipping),
 *   - a customs tax ID for the few countries that require one,
 *   - an email, only to apply a store credit or an email-linked reward,
 *   - a shipping address, only when store credit or a reservation deposit is
 *     applied (payments must not reduce the sales-tax base).
 */

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCart } from "@/app/components/CartContext";
import { trackEngagement } from "@/lib/engagement/client";
import { supabase } from "@/lib/supabase";
import { ALLOWED_COUNTRIES } from "@/lib/shipping";
import { requiresTaxId } from "@/lib/tax-id-countries";
import type { CartItem } from "@/types/cart";

const HOLD_REF_KEY = "bbj_checkout_hold_ref";
const COUNTRY_KEY = "bbj_checkout_country";
const isLiveMode = process.env.NEXT_PUBLIC_CHECKOUT_MODE === "live";

function getHoldRef(): string {
  try {
    const existing = localStorage.getItem(HOLD_REF_KEY);
    if (existing && /^[A-Za-z0-9_-]{16,80}$/.test(existing)) return existing;
    const ref = crypto.randomUUID().replace(/-/g, "");
    localStorage.setItem(HOLD_REF_KEY, ref);
    return ref;
  } catch {
    return crypto.randomUUID().replace(/-/g, "");
  }
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const itemKey = (i: CartItem) => `${i.productId}-${i.optionId}`;

const inputCls =
  "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800/60 px-3 py-2.5 text-sm text-gray-900 dark:text-gray-100 placeholder:text-gray-400 dark:placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/60";

export function HostedCheckoutClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { items, removeFromCart, clearCart } = useCart();

  const [soldKeys, setSoldKeys] = useState<Set<string>>(new Set());
  const [quickShipIds, setQuickShipIds] = useState<Set<string>>(new Set());
  const [country, setCountry] = useState("US");
  const [taxId, setTaxId] = useState("");

  const [showExtras, setShowExtras] = useState(false);
  const [discountCode, setDiscountCode] = useState("");
  const [discountPreview, setDiscountPreview] = useState<{ amountCents: number; message: string } | null>(null);
  const [discountError, setDiscountError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [storeCreditCode, setStoreCreditCode] = useState("");
  const [creditPreview, setCreditPreview] = useState<{ eligibleCents: number; masked: string; forfeit: boolean } | null>(null);
  const [creditError, setCreditError] = useState<string | null>(null);
  const [forfeitAck, setForfeitAck] = useState(false);
  const [address, setAddress] = useState({ name: "", line1: "", line2: "", city: "", state: "", postal: "" });

  const [adminPassword, setAdminPassword] = useState("");
  const [adminUnlocked, setAdminUnlocked] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Restore country; prefill a referral code captured from ?ref=.
  useEffect(() => {
    try {
      const c = localStorage.getItem(COUNTRY_KEY);
      if (c && ALLOWED_COUNTRIES.some((x) => x.code === c)) setCountry(c);
      const ref = localStorage.getItem("bingbing_ref");
      if (ref) { setDiscountCode(ref); setShowExtras(true); }
    } catch { /* storage unavailable */ }
  }, []);

  // Returning from Stripe via "back": free this browser's hold right away
  // instead of waiting for the session to expire.
  useEffect(() => {
    const cancelled = searchParams.get("cancelled");
    if (!cancelled) return;
    fetch("/api/stripe/hosted-checkout/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: cancelled, holdRef: getHoldRef() }),
    }).catch(() => {});
    router.replace("/checkout");
  }, [searchParams, router]);

  // Live availability (display only — the server re-checks and holds).
  useEffect(() => {
    if (items.length === 0) return;
    (async () => {
      const productIds = [...new Set(items.map((i) => i.productId))];
      const optionIds = items.map((i) => i.optionId).filter((x): x is string => !!x);
      const [{ data: products }, { data: options }] = await Promise.all([
        supabase.from("products").select("id, status, is_published, quick_ship").in("id", productIds),
        optionIds.length ? supabase.from("product_options").select("id, status").in("id", optionIds) : Promise.resolve({ data: [] as { id: string; status: string }[] }),
      ]);
      // Delisted or archived pieces can't be bought either; show them like sold ones.
      const gone = (r: { status: string; is_published: boolean }) => r.status === "sold" || r.status === "archived" || (!r.is_published && process.env.NODE_ENV !== "development");
      const unavailable = new Set((products ?? []).filter(gone).map((r: { id: string }) => r.id));
      setQuickShipIds(new Set((products ?? []).filter((r: { quick_ship?: boolean }) => r.quick_ship).map((r: { id: string }) => r.id)));
      const o = new Map((options ?? []).map((r: { id: string; status: string }) => [r.id, r.status]));
      setSoldKeys(new Set(items.filter((i) => unavailable.has(i.productId) || (!!i.optionId && o.get(i.optionId) === "sold")).map(itemKey)));
    })().catch(() => {});
  }, [items]);

  const available = useMemo(() => items.filter((i) => !soldKeys.has(itemKey(i))), [items, soldKeys]);
  const subtotal = available.reduce((s, i) => s + i.price, 0);
  const subtotalCents = Math.round(subtotal * 100);
  const depositCredit = available.reduce((s, i) => s + (i.depositPaidAmountUsd ?? 0), 0);
  const isUS = country === "US";
  const taxIdRequired = requiresTaxId(country);
  const needsAddress = !!creditPreview || depositCredit > 0;
  const fulfillmentOf = (i: CartItem) => i.fulfillmentType ?? (quickShipIds.has(i.productId) || i.quickShip ? "available_now" : "sourced_for_you");
  const hasShipNow = available.some((i) => fulfillmentOf(i) === "available_now");
  const hasSourced = available.some((i) => fulfillmentOf(i) === "sourced_for_you");
  const isMixedCart = hasShipNow && hasSourced;
  const estimate = Math.max(0, subtotal - (discountPreview?.amountCents ?? 0) / 100 - depositCredit - (creditPreview?.eligibleCents ?? 0) / 100);

  function changeCountry(c: string) {
    setCountry(c);
    try { localStorage.setItem(COUNTRY_KEY, c); } catch { /* ignore */ }
  }

  async function applyDiscount() {
    setDiscountError(null);
    setDiscountPreview(null);
    if (!discountCode.trim() && !email.trim()) return;
    const res = await fetch("/api/validate-discount", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ discountCode: discountCode.trim() || undefined, customerEmail: email.trim() || undefined, subtotalCents }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.valid) setDiscountPreview({ amountCents: data.discountAmountCents, message: data.displayMessage ?? "Discount applied" });
    else if (discountCode.trim()) setDiscountError(data.error ?? "This code isn't valid.");
  }

  async function applyStoreCredit() {
    setCreditError(null);
    setCreditPreview(null);
    setForfeitAck(false);
    const res = await fetch("/api/validate-store-credit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: storeCreditCode.trim(),
        customerEmail: email.trim(),
        merchandiseSubtotalCents: subtotalCents,
        orderTotalCents: Math.max(0, subtotalCents - (discountPreview?.amountCents ?? 0)),
        items: available.map((i) => ({ productId: i.productId, fulfillmentType: i.fulfillmentType ?? "available_now" })),
        discountCodeApplied: !!discountCode.trim(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.valid) setCreditPreview({ eligibleCents: data.eligibleAmountCents, masked: data.codeMasked, forfeit: !!data.willForfeitRemainder });
    else setCreditError(data.error ?? "This store credit could not be applied.");
  }

  async function handleAdminUnlock() {
    const res = await fetch("/api/stripe/verify-admin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: adminPassword }),
    });
    setAdminUnlocked(res.ok);
  }

  async function proceed() {
    if (available.length === 0 || loading || isMixedCart) return;
    if (taxIdRequired && !taxId.trim()) { setError("A tax ID is required for customs in your country."); return; }
    if (creditPreview?.forfeit && !forfeitAck) { setError("Please confirm the store credit terms below."); return; }
    setLoading(true);
    setError(null);
    trackEngagement({ type: "checkout_start", metadata: { item_count: available.length, flow: "hosted" } });
    try {
      const res = await fetch("/api/stripe/hosted-checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(adminUnlocked && !isLiveMode ? { "x-admin-password": adminPassword } : {}) },
        body: JSON.stringify({
          items: available,
          country,
          holdRef: getHoldRef(),
          discountCode: discountCode.trim() || undefined,
          storeCreditCode: creditPreview ? storeCreditCode.trim() : undefined,
          email: email.trim() || undefined,
          taxId: taxIdRequired ? taxId.trim() : undefined,
          shippingAddress: needsAddress ? { ...address, country } : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.needsEmail || data.needsAddress) setShowExtras(true);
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

  if (items.length === 0) {
    return (
      <div className="min-h-screen bg-white dark:bg-gray-950 flex flex-col items-center justify-center px-6 text-center">
        <p className="font-serif text-2xl text-gray-900 dark:text-stone-100">Your cart is empty</p>
        <Link href="/products" className="mt-6 rounded-full border border-emerald-600/40 dark:border-emerald-500/40 px-6 py-2.5 text-sm text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-500/10">Browse the collection</Link>
      </div>
    );
  }

  const card = "rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900";
  const canProceed = !loading && available.length > 0 && !isMixedCart && (isLiveMode || adminUnlocked);
  const proceedButton = (
    <button
      onClick={proceed}
      disabled={!canProceed}
      className="w-full rounded-full bg-emerald-700 py-3.5 text-sm font-semibold tracking-wide text-white transition-colors hover:bg-emerald-600 disabled:opacity-50"
    >
      {loading ? "Preparing secure checkout…" : "Proceed to Secure Checkout"}
    </button>
  );

  return (
    <div className="min-h-screen bg-white dark:bg-gray-950 text-gray-800 dark:text-gray-200">
      <div className="mx-auto max-w-7xl px-4 sm:px-8 pt-8 sm:pt-12 pb-40 lg:pb-16">
        <p className="text-[11px] sm:text-xs uppercase tracking-[0.3em] text-emerald-700 dark:text-emerald-400">Secure checkout</p>
        <h1 className="mt-2 font-serif text-3xl sm:text-4xl text-gray-900 dark:text-gray-50">Your cart</h1>

        <div className="mt-8 sm:px-0 lg:grid lg:grid-cols-[1fr_460px] lg:gap-10 xl:gap-14 items-start">
          {/* ── LEFT: items ───────────────────────────────────── */}
          <div>
            <div className="mb-5 flex items-center justify-between">
              <p className="text-xs sm:text-sm uppercase tracking-[0.25em] font-semibold text-gray-500 dark:text-gray-400">
                Your selection<span className="ml-1.5 font-normal">· {available.length} {available.length === 1 ? "piece" : "pieces"}</span>
              </p>
              <button onClick={() => { clearCart(); router.push("/products"); }} className="text-xs sm:text-sm text-gray-500 dark:text-gray-400 hover:text-red-500 dark:hover:text-red-400 transition-colors">
                Clear all
              </button>
            </div>

            {isMixedCart && (
              <div className="mb-4 rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-sm text-red-700 dark:text-red-300">
                <strong>Ship Now</strong> and <strong>Sourced for You</strong> pieces need separate checkouts, since sourced pieces are first confirmed with our overseas partner. Please remove one group to continue.
              </div>
            )}
            {!isMixedCart && hasSourced && (
              <div className="mb-4 rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/30 px-4 py-3 text-sm text-indigo-700 dark:text-indigo-300">
                For one-of-a-kind <strong>Sourced for You</strong> pieces, your payment method is authorized while we confirm availability, and charged only once the piece is secured.
              </div>
            )}

            <div className="space-y-3">
              {items.map((item) => {
                const sold = soldKeys.has(itemKey(item));
                const href = item.productSlug ? `/products/${item.productSlug}-${item.productPublicId}` : `/products/${item.productPublicId}`;
                const onSale = item.originalPrice != null && item.originalPrice > item.price;
                return (
                  <div key={itemKey(item)} className={`${card} group flex gap-4 sm:gap-5 p-4 sm:p-5 ${sold ? "opacity-60" : ""}`}>
                    <Link href={href} className="shrink-0">
                      <div className="h-20 w-20 sm:h-28 sm:w-28 overflow-hidden rounded-xl bg-gray-100 dark:bg-gray-800">
                        {item.thumbnail && <Image src={item.thumbnail} alt={item.productName} width={112} height={112} className="h-full w-full object-cover transition-opacity group-hover:opacity-90" unoptimized />}
                      </div>
                    </Link>
                    <div className="min-w-0 flex-1 flex flex-col justify-between">
                      <div>
                        <Link href={href} className="block text-[15px] sm:text-base font-medium text-gray-900 dark:text-gray-100 hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors line-clamp-2">
                          {item.productName}
                        </Link>
                        {item.optionLabel && <p className="mt-1 text-xs sm:text-sm text-gray-500 dark:text-gray-400">{item.optionLabel}</p>}
                        {!sold && fulfillmentOf(item) === "available_now" && (
                          <span className="mt-1.5 inline-flex items-center gap-1 rounded-full border border-sky-300/60 dark:border-sky-400/60 bg-sky-100 dark:bg-sky-900 px-2 py-0.5 text-[11px] sm:text-xs font-semibold text-sky-700 dark:text-sky-300">
                            <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                            Ship Now
                          </span>
                        )}
                        {(item.depositPaidAmountUsd ?? 0) > 0 && <p className="mt-1 text-xs text-emerald-700 dark:text-emerald-400">Deposit paid: {usd(item.depositPaidAmountUsd!)}</p>}
                      </div>
                      {sold ? (
                        <p className="mt-3 text-sm text-red-600 dark:text-red-400">No longer available</p>
                      ) : (
                        <div className="mt-3 flex items-center gap-2">
                          <span className={`text-base font-semibold ${onSale ? "text-amber-600 dark:text-amber-400" : "text-emerald-700 dark:text-emerald-400"}`}>{usd(item.price)}</span>
                          {onSale && <span className="text-sm text-gray-400 line-through">{usd(item.originalPrice!)}</span>}
                        </div>
                      )}
                    </div>
                    <button
                      onClick={() => removeFromCart(item.productId, item.optionId)}
                      aria-label={`Remove ${item.productName}`}
                      className="self-start rounded-lg p-1.5 text-gray-400 dark:text-gray-500 hover:text-red-500 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/20 transition-colors"
                    >
                      <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* ── RIGHT: summary ────────────────────────────────── */}
          <div className="mt-8 lg:mt-0 lg:sticky lg:top-24">
            <div className={`${card} overflow-hidden`}>
              <div className="border-b border-gray-100 dark:border-gray-800 px-5 sm:px-6 pt-5 sm:pt-6 pb-4">
                <p className="text-sm sm:text-base uppercase tracking-[0.25em] font-semibold text-gray-500 dark:text-gray-400">Order summary</p>
                {isUS && (
                  <p className="mt-3 flex items-center gap-1.5 text-xs sm:text-sm font-medium text-emerald-700 dark:text-emerald-400">
                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12h14M12 5l7 7-7 7" /></svg>
                    Free shipping within the United States.
                  </p>
                )}
              </div>

              <div className="space-y-4 px-5 sm:px-6 py-5">
                {/* Destination */}
                <div>
                  <label htmlFor="country" className="text-xs uppercase tracking-wider text-gray-500 dark:text-gray-400">Shipping to</label>
                  <select id="country" value={country} onChange={(e) => changeCountry(e.target.value)} className={`${inputCls} mt-1.5`}>
                    {ALLOWED_COUNTRIES.map((c) => <option key={c.code} value={c.code} className="bg-white dark:bg-gray-900">{c.name}</option>)}
                  </select>
                  {taxIdRequired && (
                    <input value={taxId} onChange={(e) => setTaxId(e.target.value)} placeholder="Tax ID (required for customs)" className={`${inputCls} mt-2`} autoComplete="off" />
                  )}
                </div>

                {/* Totals */}
                <div className="space-y-2 ">
                  <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400 text-[12px] sm:text-sm">Subtotal · {available.length} {available.length === 1 ? "piece" : "pieces"}</span><span className="font-medium text-emerald-700 dark:text-emerald-400">{usd(subtotal)}</span></div>
                  {discountPreview && <div className="flex justify-between text-emerald-700 dark:text-emerald-400 text-sm"><span>{discountPreview.message}</span><span>−{usd(discountPreview.amountCents / 100)}</span></div>}
                  {depositCredit > 0 && <div className="flex justify-between text-emerald-700 dark:text-emerald-400 text-[12px] sm:text-sm"><span>Reservation deposit</span><span>−{usd(depositCredit)}</span></div>}
                  {creditPreview && <div className="flex justify-between text-emerald-700 dark:text-emerald-400 text-[12px] sm:text-sm"><span>Store credit {creditPreview.masked}</span><span>−{usd(creditPreview.eligibleCents / 100)}</span></div>}
                  <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400 text-[12px] sm:text-sm">Shipping</span><span className="text-gray-700 dark:text-gray-300 text-[12px] sm:text-sm">{isUS ? "Free" : "Calculated at next step"}</span></div>
                  <div className="flex justify-between"><span className="text-gray-500 dark:text-gray-400 text-[12px] sm:text-sm">Tax</span><span className="text-gray-700 dark:text-gray-300 text-[12px] sm:text-sm">Calculated at next step, if applicable</span></div>
                  {(discountPreview || creditPreview || depositCredit > 0) && (
                    <div className="flex justify-between border-t border-gray-100 dark:border-gray-800 pt-2 font-medium"><span className="text-gray-700 dark:text-gray-300">Estimated before shipping &amp; tax</span><span className="text-gray-900 dark:text-gray-50">{usd(estimate)}</span></div>
                  )}
                </div>

                {/* Codes & credits — collapsed by default */}
                <div className="rounded-xl border border-gray-200 dark:border-gray-800">
                  <button onClick={() => setShowExtras((v) => !v)} aria-expanded={showExtras} className="flex w-full items-center justify-between px-4 py-3 text-sm text-gray-700 dark:text-gray-300">
                    <span>Discount, referral code or store credit</span>
                    <span className="text-gray-400">{showExtras ? "−" : "+"}</span>
                  </button>
                  {showExtras && (
                    <div className="space-y-4 border-t border-gray-200 dark:border-gray-800 p-4">
                      <div>
                        <div className="flex gap-2">
                          <input value={discountCode} onChange={(e) => { setDiscountCode(e.target.value); setDiscountPreview(null); }} placeholder="Discount or referral code" className={inputCls + " text-[12px] sm:text-sm"} autoCapitalize="characters" />
                          <button onClick={applyDiscount} className="shrink-0 rounded-lg border border-emerald-600/50 px-4 text-sm text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10">Apply</button>
                        </div>
                        {discountError && <p className="mt-1.5 text-xs text-red-600 dark:text-red-400">{discountError}</p>}
                      </div>
                      <div>
                        <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" placeholder="Email (only for store credit/rewards)" className={inputCls + " text-[12px] sm:text-sm"} autoComplete="email" />
                        <p className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">Otherwise you&apos;ll enter your email securely on the next page.</p>
                      </div>
                      <div>
                        <div className="flex gap-2">
                          <input value={storeCreditCode} onChange={(e) => { setStoreCreditCode(e.target.value); setCreditPreview(null); }} placeholder="Store credit code" className={inputCls + " text-[12px] sm:text-sm"} autoCapitalize="characters" />
                          <button onClick={applyStoreCredit} disabled={!storeCreditCode.trim() || !email.trim()} className="shrink-0 rounded-lg border border-emerald-600/50 px-4 text-sm text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 disabled:opacity-40">Apply</button>
                        </div>
                        {creditError && <p className="mt-1.5 text-xs text-red-600 dark:text-red-400">{creditError}</p>}
                        {creditPreview?.forfeit && (
                          <label className="mt-2 flex gap-2 text-xs text-amber-700 dark:text-amber-300">
                            <input type="checkbox" checked={forfeitAck} onChange={(e) => setForfeitAck(e.target.checked)} />
                            I understand any unused balance on this single-use credit will be forfeited.
                          </label>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Address — only when a credit/deposit is applied */}
                {needsAddress && (
                  <div className="space-y-2 rounded-xl border border-gray-200 dark:border-gray-800 p-4">
                    <p className="text-sm text-gray-700 dark:text-gray-300">Shipping address</p>
                    <p className="text-[11px] text-gray-500 dark:text-gray-400">Needed here to apply your credit correctly to tax.</p>
                    <input value={address.name} onChange={(e) => setAddress({ ...address, name: e.target.value })} placeholder="Full name" className={inputCls} autoComplete="name" />
                    <input value={address.line1} onChange={(e) => setAddress({ ...address, line1: e.target.value })} placeholder="Address" className={inputCls} autoComplete="address-line1" />
                    <input value={address.line2} onChange={(e) => setAddress({ ...address, line2: e.target.value })} placeholder="Apt, suite, unit (optional)" className={inputCls} autoComplete="address-line2" />
                    <div className="grid grid-cols-2 gap-2">
                      <input value={address.city} onChange={(e) => setAddress({ ...address, city: e.target.value })} placeholder="City" className={inputCls} autoComplete="address-level2" />
                      <input value={address.state} onChange={(e) => setAddress({ ...address, state: e.target.value })} placeholder={isUS ? "State (e.g. WA)" : "State / region"} className={inputCls} autoComplete="address-level1" />
                    </div>
                    <input value={address.postal} onChange={(e) => setAddress({ ...address, postal: e.target.value })} placeholder="Postal code" className={inputCls} autoComplete="postal-code" />
                  </div>
                )}

                {error && <div role="alert" className="rounded-xl border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300">{error}</div>}

                {!isLiveMode && !adminUnlocked && (
                  <div className="flex gap-2">
                    <input type="password" value={adminPassword} onChange={(e) => setAdminPassword(e.target.value)} placeholder="Beta access" className={inputCls} />
                    <button onClick={handleAdminUnlock} className="shrink-0 rounded-lg border border-gray-300 dark:border-gray-700 px-4 text-sm">Unlock</button>
                  </div>
                )}

                <div className="hidden lg:block space-y-2">
                  {proceedButton}
                </div>

                <p className="text-center text-xs text-gray-500 dark:text-gray-400">
                  Prefer Zelle or wire for a discount? <Link href="/contact" className="text-emerald-700 dark:text-emerald-400 underline underline-offset-2">Contact us</Link>.
                </p>
              </div>

              {/* Trust badges */}
              <div className="space-y-4 border-t border-gray-100 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-900/40 px-5 sm:px-6 py-5">
                {TRUST_BADGES.map((b) => (
                  <div key={b.title} className="flex items-start gap-3">
                    <span className="mt-1 shrink-0 text-emerald-600 dark:text-emerald-500">{b.icon}</span>
                    <div>
                      <p className="text-[12px] sm:text-[17px] font-medium text-gray-800 dark:text-gray-200">{b.title}</p>
                      <p className="mt-0.5 text-[11px] sm:text-[15px] text-gray-500 dark:text-gray-400">{b.body}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Sticky CTA — mobile / tablet */}
      <div className="lg:hidden fixed inset-x-0 bottom-0 z-30 border-t border-gray-200 dark:border-gray-800 bg-white/95 dark:bg-gray-950/95 px-4 pb-[max(env(safe-area-inset-bottom),1rem)] pt-3 backdrop-blur">
        <div className="mx-auto max-w-lg">
          {proceedButton}
        </div>
      </div>
    </div>
  );
}

const iconProps = { xmlns: "http://www.w3.org/2000/svg", width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };

const TRUST_BADGES = [
  {
    icon: <svg {...iconProps}><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>,
    title: "Secured by Stripe",
    body: "Your payment is encrypted end-to-end. We never store your card details.",
  },
  {
    icon: <svg {...iconProps}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>,
    title: "Authenticity Guaranteed",
    body: "Natural Type A Jadeite — untreated, certified, backed by our lifetime guarantee.",
  },
  {
    icon: <svg {...iconProps}><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" /></svg>,
    title: "Orders Processed within 1-2 Business Days",
    body: "Each order is carefully packaged. Expedited options available.",
  },
];
