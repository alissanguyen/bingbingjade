/**
 * The "to review" badge on every admin page. Cached for 5 minutes (shared),
 * cleared by the action route; null until migration_142 is applied, so a
 * problem here can never break an admin page.
 */
import { unstable_cache } from "next/cache";
import { loadMetrics } from "./health";

export const REVIEW_COUNT_TAG = "listing-review-count";

const cached = unstable_cache(async () => (await loadMetrics()).due, ["listing-review-count-v1"], { revalidate: 300, tags: [REVIEW_COUNT_TAG] });

export const getReviewCount = (): Promise<number | null> => cached().catch(() => null);
