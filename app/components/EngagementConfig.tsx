"use client";

import { setEngagementEnabled } from "@/lib/engagement/client";

/**
 * Rendered once in the root layout; turns the browser queue on only when the
 * server flag is on. Set during render (idempotent module flag) rather than
 * in an effect so page-level effects that fire on first mount already see it.
 */
export function EngagementConfig({ enabled }: { enabled: boolean }) {
  setEngagementEnabled(enabled);
  return null;
}
