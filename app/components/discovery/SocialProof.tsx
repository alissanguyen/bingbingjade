"use client";

import { useEffect, useState } from "react";
import { usePhase2 } from "@/app/components/saved/SavedProvider";
import { currentVisitorId } from "@/lib/engagement/client";

type Indicator = { kind: "cart" | "views" | "saves"; text: string };

const ICONS: Record<Indicator["kind"], React.ReactNode> = {
  cart: <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4zM3 6h18M16 10a4 4 0 0 1-8 0" />,
  views: <><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></>,
  saves: <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />,
};

/**
 * Genuine, aggregated interest for an available piece (max two lines). The
 * server decides what may be shown; below-threshold or stale data returns
 * nothing and this renders nothing. Interest is NOT a reservation.
 */
export function SocialProof({ productId }: { productId: string }) {
  const { features } = usePhase2();
  const [items, setItems] = useState<Indicator[]>([]);

  useEffect(() => {
    if (!features.socialProof) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const res = await fetch("/api/products/interest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ product_id: productId, visitor_id: currentVisitorId() }),
          cache: "no-store",
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { indicators?: Indicator[] };
        if (!cancelled) setItems((data.indicators ?? []).slice(0, 2));
      } catch {
        /* optional */
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [features.socialProof, productId]);

  if (items.length === 0) return null;
  return (
    <ul className="mt-3 space-y-1.5" aria-label="Shopper interest">
      {items.map((i) => (
        <li key={i.kind} className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-emerald-600/80 dark:text-emerald-400/80 shrink-0">
            {ICONS[i.kind]}
          </svg>
          {i.text}
        </li>
      ))}
    </ul>
  );
}
