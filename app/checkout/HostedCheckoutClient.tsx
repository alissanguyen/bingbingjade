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
  "w-full rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2.5 text-sm text-stone-100 placeholder:text-stone-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/60";

export function HostedCheckoutClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { items, removeFromCart, clearCart } = useCart();

  const [soldKeys, setSoldKeys] = useState<Set<string>>(new Set());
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
        supabase.from("products").select("id, status").in("id", productIds),
        optionIds.length ? supabase.from("product_options").select("id, status").in("id", optionIds) : Promise.resolve({ data: [] as { id: string; status: string }[] }),
      ]);
      const p = new Map((products ?? []).map((r: { id: string; status: string }) => [r.id, r.status]));
      const o = new Map((options ?? []).map((r: { id: string; status: string }) => [r.id, r.status]));
      setSoldKeys(new Set(items.filter((i) => (i.optionId ? o.get(i.optionId) === "sold" : p.get(i.productId) === "sold")).map(itemKey)));
    })().catch(() => {});
  }, [items]);

  const available = useMemo(() => items.filter((i) => !soldKeys.has(itemKey(i))), [items, soldKeys]);
  const subtotal = available.reduce((s, i) => s + i.price, 0);
  const subtotalCents = Math.round(subtotal * 100);
  const depositCredit = available.reduce((s, i) => s + (i.depositPaidAmountUsd ?? 0), 0);
  const isUS = country === "US";
  const taxIdRequired = requiresTaxId(country);
  const needsAddress = !!creditPreview || depositCredit > 0;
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
    if (available.length === 0 || loading) return;
    if (taxIdRequired && !taxId.trim()) { setError("A tax ID is required for customs in your country."); return; }
    if (creditPreview?.forfeit && !forfeitAck) { setError("Please confirm the store credit terms below."); return; }
    setLoading(true);
    setError(null);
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
      <div className="min-h-screen bg-[#0d0d0d] flex flex-col items-center justify-center px-6 text-center">
        <p className="font-serif text-2xl text-stone-100">Your cart is empty</p>
        <Link href="/products" className="mt-6 rounded-full border border-emerald-500/40 px-6 py-2.5 text-sm text-emerald-300 hover:bg-emerald-500/10">Browse the collection</Link>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#0d0d0d] text-stone-200">
      <div className="mx-auto w-full max-w-lg px-4 pb-40 pt-8 sm:pt-14">
        <p className="text-[11px] uppercase tracking-[0.3em] text-emerald-400/80">Checkout</p>
        <h1 className="mt-2 font-serif text-3xl text-stone-50">Your order</h1>

        {/* Items */}
        <ul className="mt-6 divide-y divide-white/5 rounded-2xl border border-white/10 bg-white/[0.02]">
          {items.map((item) => {
            const sold = soldKeys.has(itemKey(item));
            return (
              <li key={itemKey(item)} className="flex gap-4 p-4">
                <div className="h-20 w-20 shrink-0 overflow-hidden rounded-xl bg-white/5">
                  {item.thumbnail && <Image src={item.thumbnail} alt="" width={80} height={80} className="h-full w-full object-cover" unoptimized />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-stone-100">{item.productName}</p>
                  {item.optionLabel && <p className="text-xs text-stone-500">{item.optionLabel}</p>}
                  {sold ? (
                    <p className="mt-1 text-xs text-red-400">No longer available</p>
                  ) : (
                    <p className="mt-1 text-sm text-stone-300">
                      {item.originalPrice && item.originalPrice > item.price && <span className="mr-2 text-stone-500 line-through">{usd(item.originalPrice)}</span>}
                      {usd(item.price)}
                    </p>
                  )}
                  {(item.depositPaidAmountUsd ?? 0) > 0 && <p className="text-xs text-emerald-400">Deposit paid: {usd(item.depositPaidAmountUsd!)}</p>}
                </div>
                <button onClick={() => removeFromCart(item.productId, item.optionId)} className="self-start text-xs text-stone-500 hover:text-stone-300" aria-label={`Remove ${item.productName}`}>Remove</button>
              </li>
            );
          })}
        </ul>

        {/* Destination */}
        <div className="mt-5">
          <label htmlFor="country" className="text-xs uppercase tracking-wider text-stone-500">Shipping to</label>
          <select id="country" value={country} onChange={(e) => changeCountry(e.target.value)} className={`${inputCls} mt-1.5`}>
            {ALLOWED_COUNTRIES.map((c) => <option key={c.code} value={c.code} className="bg-[#111]">{c.name}</option>)}
          </select>
          {taxIdRequired && (
            <input value={taxId} onChange={(e) => setTaxId(e.target.value)} placeholder="Tax ID (required for customs)" className={`${inputCls} mt-2`} autoComplete="off" />
          )}
        </div>

        {/* Summary */}
        <div className="mt-5 space-y-2 rounded-2xl border border-white/10 bg-white/[0.02] p-4 text-sm">
          <div className="flex justify-between"><span className="text-stone-400">Subtotal</span><span className="text-stone-100">{usd(subtotal)}</span></div>
          {discountPreview && <div className="flex justify-between text-emerald-400"><span>{discountPreview.message}</span><span>−{usd(discountPreview.amountCents / 100)}</span></div>}
          {depositCredit > 0 && <div className="flex justify-between text-emerald-400"><span>Reservation deposit</span><span>−{usd(depositCredit)}</span></div>}
          {creditPreview && <div className="flex justify-between text-emerald-400"><span>Store credit {creditPreview.masked}</span><span>−{usd(creditPreview.eligibleCents / 100)}</span></div>}
          <div className="flex justify-between"><span className="text-stone-400">Shipping</span><span className="text-stone-300">{isUS ? "Complimentary" : "Calculated next"}</span></div>
          <div className="flex justify-between"><span className="text-stone-400">Tax</span><span className="text-stone-300">Calculated next, if applicable</span></div>
          {(discountPreview || creditPreview || depositCredit > 0) && (
            <div className="flex justify-between border-t border-white/10 pt-2 font-medium"><span className="text-stone-300">Estimated before shipping &amp; tax</span><span className="text-stone-50">{usd(estimate)}</span></div>
          )}
        </div>

        <div className="mt-3 space-y-1.5 text-xs leading-relaxed text-stone-400">
          {isUS && <p>✦ Complimentary shipping within the United States.</p>}
          <p>✦ Shipping protection is included with every order.</p>
        </div>

        {/* Codes & credits — collapsed by default */}
        <div className="mt-5 rounded-2xl border border-white/10">
          <button onClick={() => setShowExtras((v) => !v)} aria-expanded={showExtras} className="flex w-full items-center justify-between px-4 py-3 text-sm text-stone-300">
            <span>Discount, referral code or store credit</span>
            <span className="text-stone-500">{showExtras ? "−" : "+"}</span>
          </button>
          {showExtras && (
            <div className="space-y-4 border-t border-white/10 p-4">
              <div>
                <div className="flex gap-2">
                  <input value={discountCode} onChange={(e) => { setDiscountCode(e.target.value); setDiscountPreview(null); }} placeholder="Discount or referral code" className={inputCls} autoCapitalize="characters" />
                  <button onClick={applyDiscount} className="shrink-0 rounded-lg border border-white/15 px-4 text-sm text-stone-200 hover:bg-white/5">Apply</button>
                </div>
                {discountError && <p className="mt-1.5 text-xs text-red-400">{discountError}</p>}
              </div>
              <div>
                <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" placeholder="Email (only for store credit or account rewards)" className={inputCls} autoComplete="email" />
                <p className="mt-1 text-[11px] text-stone-500">Otherwise you&apos;ll enter your email securely on the next page.</p>
              </div>
              <div>
                <div className="flex gap-2">
                  <input value={storeCreditCode} onChange={(e) => { setStoreCreditCode(e.target.value); setCreditPreview(null); }} placeholder="Store credit code" className={inputCls} autoCapitalize="characters" />
                  <button onClick={applyStoreCredit} disabled={!storeCreditCode.trim() || !email.trim()} className="shrink-0 rounded-lg border border-white/15 px-4 text-sm text-stone-200 hover:bg-white/5 disabled:opacity-40">Apply</button>
                </div>
                {creditError && <p className="mt-1.5 text-xs text-red-400">{creditError}</p>}
                {creditPreview?.forfeit && (
                  <label className="mt-2 flex gap-2 text-xs text-amber-300">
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
          <div className="mt-5 space-y-2 rounded-2xl border border-white/10 p-4">
            <p className="text-sm text-stone-300">Shipping address</p>
            <p className="text-[11px] text-stone-500">Needed here to apply your credit correctly to tax.</p>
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

        {error && <div role="alert" className="mt-5 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</div>}

        {!isLiveMode && !adminUnlocked && (
          <div className="mt-5 flex gap-2">
            <input type="password" value={adminPassword} onChange={(e) => setAdminPassword(e.target.value)} placeholder="Beta access" className={inputCls} />
            <button onClick={handleAdminUnlock} className="shrink-0 rounded-lg border border-white/15 px-4 text-sm">Unlock</button>
          </div>
        )}

        <p className="mt-6 text-center text-xs text-stone-500">
          Prefer Zelle or wire? <Link href="/contact" className="text-emerald-400 underline underline-offset-2">Contact us</Link> before checking out.
        </p>
      </div>

      {/* Sticky CTA (mobile-first) */}
      <div className="fixed inset-x-0 bottom-0 border-t border-white/10 bg-[#0d0d0d]/95 px-4 pb-[max(env(safe-area-inset-bottom),1rem)] pt-3 backdrop-blur">
        <div className="mx-auto max-w-lg">
          <button
            onClick={proceed}
            disabled={loading || available.length === 0 || (!isLiveMode && !adminUnlocked)}
            className="w-full rounded-full bg-emerald-600 py-3.5 text-sm font-semibold tracking-wide text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
          >
            {loading ? "Preparing secure checkout…" : "Proceed to Secure Checkout"}
          </button>
          <p className="mt-2 text-center text-[11px] text-stone-500">
            🔒 Secure checkout by Stripe. Your card is authorized now and charged only after we confirm your order.
          </p>
        </div>
      </div>
    </div>
  );
}
