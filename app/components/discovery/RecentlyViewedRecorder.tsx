"use client";

import { useEffect } from "react";
import { usePhase2 } from "@/app/components/saved/SavedProvider";
import { recordLocalRecent, signedInHint } from "@/lib/customer-platform/local-lists";
import { engagementOptedOut } from "@/lib/engagement/client";

/**
 * Adds the current product to "Recently Viewed": on the account (server, for
 * signed-in customers who haven't opted out) or in this browser (guests).
 * A signed-in customer's views are never written to browser storage.
 */
export function RecentlyViewedRecorder({ productId, published }: { productId: string; published: boolean }) {
  const { features } = usePhase2();
  useEffect(() => {
    if (!features.recent || !published) return;
    if (signedInHint() && features.accountRecent) {
      fetch("/api/account/recently-viewed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product_id: productId }),
        keepalive: true,
      }).catch(() => undefined);
      return;
    }
    if (signedInHint()) return;
    if (engagementOptedOut()) return; // the browser-level opt-out covers local history too
    recordLocalRecent(productId);
  }, [features.recent, features.accountRecent, productId, published]);
  return null;
}
