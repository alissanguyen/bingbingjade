"use client";

import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { analyticsOptedOut } from "@/lib/engagement/client";

/**
 * Vercel Web Analytics + Speed Insights, dropping every event while this
 * device has opted out of analytics (or sends GPC / Do Not Track). The check
 * runs per event, so the choice applies immediately without a reload.
 */
export function ConsentAwareAnalytics() {
  return (
    <>
      <Analytics beforeSend={(event) => (analyticsOptedOut() ? null : event)} />
      <SpeedInsights beforeSend={(event) => (analyticsOptedOut() ? null : event)} />
    </>
  );
}
