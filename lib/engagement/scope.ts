/**
 * Which engagement data this deployment reads and writes — SERVER-ONLY.
 *
 *   public: production and local development. Reads the public aggregates,
 *           which never include test activity (migration_153).
 *   test:   a restricted test deployment (Preview). Writes every event as
 *           test activity and reads ONLY the …_test aggregates, so testers
 *           can see social proof, popularity, trending and affinity built
 *           from their own test activity while public statistics stay clean.
 *
 * Decided from the server environment only; nothing the client sends can
 * select the test scope. The scope is also part of every cache key, so test
 * results can never be served from a public cache entry (or vice versa).
 */
import { isSharedDataTestDeployment } from "../test-environment";
import { isTestCustomer } from "../customer-platform/test-accounts";

export type EngagementScope = "public" | "test";

export function engagementScope(): EngagementScope {
  return isSharedDataTestDeployment() ? "test" : "public";
}

export const ENGAGEMENT_TABLES = {
  public: {
    stats: "product_engagement_stats",
    affinity: "product_affinity",
    runs: "engagement_aggregation_runs",
    refresh: "refresh_product_engagement_stats",
  },
  test: {
    stats: "product_engagement_stats_test",
    affinity: "product_affinity_test",
    runs: "engagement_aggregation_runs_test",
    refresh: "refresh_product_engagement_stats_test",
  },
} as const;

export function engagementTables(scope: EngagementScope = engagementScope()) {
  return ENGAGEMENT_TABLES[scope];
}

/**
 * is_test for activity being recorded now, or null when it can't be decided
 * (then nothing is recorded — fail closed). Test deployment: always test.
 * Elsewhere: test when the signed-in customer is a designated test account.
 */
export async function activityIsTest(customerId: string | null): Promise<boolean | null> {
  if (engagementScope() === "test") return true;
  if (!customerId) return false;
  return isTestCustomer(customerId);
}
