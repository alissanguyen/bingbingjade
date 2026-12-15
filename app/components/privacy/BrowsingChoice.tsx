"use client";

import { useState, useSyncExternalStore } from "react";
import { browserPrivacySignal, engagementOptedOut, optInToEngagement, optOutOfEngagement } from "@/lib/engagement/client";
import { clearLocalRecent } from "@/lib/customer-platform/local-lists";

const noSubscribe = () => () => undefined;

/**
 * Device-level analytics choice for every visitor (no account needed).
 * Scope: BingBing Jade browsing statistics, Google Analytics and Vercel Web
 * Analytics / Speed Insights on this browser. Turning it off also deletes
 * this browser's visitor id and its local Recently Viewed list. It does not
 * affect essential cookies (cart, sign-in), Saved Pieces, or account data.
 */
export function BrowsingChoice() {
  const initial = useSyncExternalStore(
    noSubscribe,
    () => (browserPrivacySignal() ? "signal" : engagementOptedOut() ? "off" : "on"),
    () => null,
  );
  const [override, setOverride] = useState<"on" | "off" | null>(null);
  const state = override ?? initial;
  if (state === null) return null;
  return (
    <div className="mt-3 rounded-xl border border-gray-200 dark:border-gray-800 px-4 py-3 space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Analytics on this device:{" "}
          <span className="font-semibold">{state === "on" ? "on" : "off"}</span>
          {state === "signal" && " (your browser sends a Global Privacy Control or Do Not Track signal)"}
        </p>
        {state !== "signal" && (
          <button
            type="button"
            aria-pressed={state === "on"}
            onClick={() => {
              if (state === "on") {
                optOutOfEngagement();
                clearLocalRecent();
                setOverride("off");
              } else {
                optInToEngagement();
                setOverride("on");
              }
            }}
            className="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800"
          >
            {state === "on" ? "Turn off" : "Turn on"}
          </button>
        )}
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        Covers BingBing Jade browsing statistics, Google Analytics and Vercel Analytics in this browser, and clears this browser&rsquo;s
        Recently Viewed list. It doesn&rsquo;t affect your cart, sign-in, Saved Pieces or account. Signed-in customers can also switch off
        account browsing history under Recently Viewed.
      </p>
    </div>
  );
}
