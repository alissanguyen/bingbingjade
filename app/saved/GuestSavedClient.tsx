"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { usePhase2 } from "@/app/components/saved/SavedProvider";
import { SavedPiecesView, type SavedViewItem } from "@/app/components/saved/SavedPiecesView";
import { getLocalSaved } from "@/lib/customer-platform/local-lists";
import type { PublicCard } from "@/lib/catalog/public-cards";

export function GuestSavedClient() {
  const { mode, features } = usePhase2();
  const router = useRouter();
  const [items, setItems] = useState<SavedViewItem[] | null>(null);

  useEffect(() => {
    if (mode === "account") {
      router.replace("/account/saved");
      return;
    }
    if (mode !== "guest") return;
    const local = getLocalSaved();
    // Always resolve asynchronously (an empty list skips the network).
    const load = local.length === 0 ? Promise.resolve({ cards: [] as PublicCard[] }) : fetch("/api/products/cards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: local.map((l) => l.id) }),
    })
      .then((r) => (r.ok ? (r.json() as Promise<{ cards: PublicCard[] }>) : { cards: [] as PublicCard[] }));
    load
      .then((data) => {
        const byId = new Map(data.cards.map((c) => [c.id, c]));
        // Pieces that are no longer public simply drop out of the guest view.
        setItems(local.filter((l) => byId.has(l.id)).map((l) => ({ key: l.id, productId: l.id, card: byId.get(l.id)!, savedAt: l.savedAt || null })));
      })
      .catch(() => setItems([]));
  }, [mode, router]);

  return (
    <div className="mt-6">
      <p className="mb-8 text-sm text-gray-500 dark:text-gray-400">
        Saved on this device.{" "}
        {features.accountsEnabled && (
          <>
            <Link href="/login?next=/account/saved" className="underline underline-offset-2 text-emerald-700 dark:text-emerald-400">Sign in</Link> to keep your collection across devices.
          </>
        )}
      </p>
      {items === null ? <div className="h-40 animate-pulse rounded-2xl bg-gray-50 dark:bg-gray-900" /> : <SavedPiecesView items={items} mode="guest" />}
    </div>
  );
}
