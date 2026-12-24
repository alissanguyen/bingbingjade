"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { useCart } from "@/app/components/CartContext";
import { usePhase2 } from "./SavedProvider";
import { getCategoryLabel } from "@/app/products/categories";
import { productThumbUrl } from "@/lib/storage";
import { formatUsd } from "@/lib/catalog/effective-price";
import type { PublicCard } from "@/lib/catalog/public-cards";

export type SavedViewItem = {
  key: string;
  productId: string | null;
  savedId?: string;
  card: PublicCard | null;
  snapshot?: { name: string | null; image: string | null; category: string | null };
  savedAt?: string | number | null;
  priceDrop?: { from: number; to: number } | null;
};

function fmtDate(v: string | number | null | undefined): string | null {
  if (v == null || v === 0) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

const AVAIL_LABEL: Record<PublicCard["availability"], string> = {
  available: "Available",
  reserved: "On hold for another customer",
  sold: "Sold — found its home",
  unavailable: "No longer available",
};

export function SavedPiecesView({ items: initial, mode, variant = "saved" }: { items: SavedViewItem[]; mode: "account" | "guest"; variant?: "saved" | "history" }) {
  const [items, setItems] = useState(initial);
  // A server refresh (e.g. after merging guest saves) brings a new list: show it.
  const [shownInitial, setShownInitial] = useState(initial);
  if (initial !== shownInitial) {
    setShownInitial(initial);
    setItems(initial);
  }
  const [error, setError] = useState<string | null>(null);
  const { setSaved } = usePhase2();
  const { addToCart, items: cartItems } = useCart();

  const available = items.filter((i) => i.card?.availability === "available");
  const unavailable = items.filter((i) => i.card?.availability !== "available");

  async function remove(item: SavedViewItem) {
    setError(null);
    if (item.productId) {
      if (!(await setSaved(item.productId, false))) return setError("We couldn't remove that piece. Please try again.");
    } else if (mode === "account" && item.savedId) {
      const res = await fetch("/api/account/saved", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ saved_id: item.savedId }) });
      if (!res.ok) return setError("We couldn't remove that piece. Please try again.");
    }
    setItems((cur) => cur.filter((i) => i.key !== item.key));
  }

  function add(card: PublicCard) {
    if (!card.simplePurchase || card.price == null || !card.publicId) return;
    addToCart({
      productId: card.id,
      productPublicId: card.publicId,
      productName: card.name,
      productSlug: card.slug,
      optionId: null,
      optionLabel: null,
      price: card.price,
      originalPrice: card.compareAt,
      thumbnail: card.images[0] ?? null,
      quickShip: card.quickShip,
      fulfillmentType: card.quickShip ? "available_now" : "sourced_for_you",
      campaignEventId: null,
      reservationId: null,
      depositPaidAmountUsd: null,
    });
  }

  const row = (item: SavedViewItem) => {
    const c = item.card;
    const name = c?.name ?? item.snapshot?.name ?? "A saved piece";
    const image = c?.images[0] ?? item.snapshot?.image ?? null;
    const category = c?.category ?? item.snapshot?.category ?? null;
    const isAvailable = c?.availability === "available";
    const inCart = !!c && cartItems.some((ci) => ci.productId === c.id);
    const saved = fmtDate(item.savedAt ?? null);
    return (
      <li key={item.key} className="flex gap-4 rounded-2xl border border-gray-100 dark:border-gray-800 p-3 sm:p-4">
        <div className="relative w-24 h-24 sm:w-28 sm:h-28 shrink-0 overflow-hidden rounded-xl bg-gradient-to-br from-emerald-50 to-emerald-100 dark:from-emerald-950 dark:to-emerald-900">
          {image && <Image src={productThumbUrl(image)} alt={name} fill unoptimized sizes="112px" className={`object-cover ${isAvailable ? "" : "opacity-60 grayscale-[30%]"}`} />}
        </div>
        <div className="min-w-0 flex-1">
          {category && <p className="text-[10px] sm:text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">{getCategoryLabel(category)}</p>}
          {c && c.availability !== "unavailable" ? (
            <Link href={c.href} className="block font-semibold text-sm sm:text-base text-gray-900 dark:text-gray-100 hover:text-emerald-700 dark:hover:text-emerald-400 leading-snug">{name}</Link>
          ) : (
            <p className="font-semibold text-sm sm:text-base text-gray-900 dark:text-gray-100 leading-snug">{name}</p>
          )}
          {c && (c.textures.length > 0 || c.size) && (
            <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{[c.textures.join(" · "), c.size ? `${c.size}mm${c.isOval ? " (oval)" : ""}` : "", c.quickShip ? "Ready to Ship" : "Sourced For You"].filter(Boolean).join(" · ")}</p>
          )}
          <p className="mt-1 text-sm">
            {isAvailable ? (
              <>
                <span className={`font-medium ${c?.onSale ? "text-amber-600 dark:text-amber-400" : "text-gray-800 dark:text-gray-200"}`}>{c?.price != null ? formatUsd(c.price) : "Inquire for Pricing"}</span>
                {c?.compareAt != null && <span className="ml-2 text-xs text-gray-400 line-through">{formatUsd(c.compareAt)}</span>}
              </>
            ) : (
              <span className="text-xs text-gray-500 dark:text-gray-400">{c ? AVAIL_LABEL[c.availability] : AVAIL_LABEL.unavailable}</span>
            )}
          </p>
          {isAvailable && item.priceDrop && (
            <p className="mt-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              Price reduced since you saved this piece: {formatUsd(item.priceDrop.from)} → {formatUsd(item.priceDrop.to)}
            </p>
          )}
          {saved && <p className="mt-1 text-[11px] text-gray-400 dark:text-gray-500">Saved {saved}</p>}
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs sm:text-sm">
            {isAvailable && c?.simplePurchase && (
              <button type="button" onClick={() => add(c)} disabled={inCart} className="font-medium text-emerald-700 dark:text-emerald-400 hover:underline disabled:no-underline disabled:text-gray-400">
                {inCart ? "In your cart" : "Add to cart"}
              </button>
            )}
            {c && c.availability !== "unavailable" && <Link href={c.href} className="text-gray-600 dark:text-gray-300 hover:underline">View piece</Link>}
            {!isAvailable && category && (
              <Link href={`/products?category=${encodeURIComponent(category)}`} className="text-gray-600 dark:text-gray-300 hover:underline">Discover similar pieces</Link>
            )}
            {!isAvailable && <Link href="/custom-sourcing" className="text-gray-600 dark:text-gray-300 hover:underline">Ask us to source one</Link>}
            {variant === "saved" && <button type="button" onClick={() => void remove(item)} className="text-gray-400 hover:text-red-600 dark:hover:text-red-400">Remove</button>}
          </div>
        </div>
      </li>
    );
  };

  if (items.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-gray-200 dark:border-gray-800 px-6 py-12 text-center">
        <p className="font-semibold text-gray-900 dark:text-gray-100">No saved pieces yet</p>
        <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">Tap the heart on any piece you love to keep it here.</p>
        <Link href="/products" className="mt-5 inline-block rounded-full bg-emerald-700 px-6 py-2.5 text-sm font-medium text-white hover:bg-emerald-800">Explore the collection</Link>
      </div>
    );
  }

  return (
    <div className="space-y-10">
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      <section aria-labelledby="saved-available">
        <h2 id="saved-available" className="mb-4 text-xs font-semibold uppercase tracking-[0.2em] text-gray-400 dark:text-gray-500">{variant === "history" ? "Still available" : "Available Pieces"} ({available.length})</h2>
        {available.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">None of your saved pieces are currently available.</p>
        ) : (
          <ul className="grid gap-4 md:grid-cols-2">{available.map(row)}</ul>
        )}
      </section>
      {unavailable.length > 0 && (
        <section aria-labelledby="saved-unavailable">
          <h2 id="saved-unavailable" className="mb-4 text-xs font-semibold uppercase tracking-[0.2em] text-gray-400 dark:text-gray-500">{variant === "history" ? "No longer available" : "Unavailable Pieces"} ({unavailable.length})</h2>
          <ul className="grid gap-4 md:grid-cols-2">{unavailable.map(row)}</ul>
        </section>
      )}
    </div>
  );
}
