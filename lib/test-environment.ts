/**
 * Where this deployment runs, and what it may change — SERVER-ONLY.
 *
 * Preview deployments share the PRODUCTION database (there is no staging
 * project). A "shared-data test deployment" is therefore restricted:
 *
 *   - mutating requests are refused except an explicit allowlist
 *     (middleware.ts → testDeploymentAllows);
 *   - only designated test customer accounts (customers.is_test_account)
 *     can sign in, and only they receive email;
 *   - Stripe never uses live keys (lib/stripe.ts);
 *   - engagement is written as test activity and read from the …_test
 *     aggregates (migration_153);
 *   - third-party analytics are not loaded.
 *
 * Classification uses VERCEL_ENV, which Vercel sets on the server and the
 * client cannot influence; NEXT_PUBLIC_* values are never trusted here.
 * Fail closed: anything not positively identified as Vercel production or a
 * local `next dev` / test run is treated as a restricted test deployment.
 * SHARED_DB_TEST_GUARD=on forces the restrictions (e.g. a local run against
 * the production database that should behave like Preview).
 */

export type DeploymentKind = "production" | "test" | "local";

type Env = Record<string, string | undefined>;

export function deploymentKind(env: Env = process.env): DeploymentKind {
  const forced = (env.SHARED_DB_TEST_GUARD ?? "").trim().toLowerCase();
  if (forced === "on" || forced === "true" || forced === "1") return "test";
  if (env.VERCEL_ENV === "production") return "production";
  if (!env.VERCEL_ENV && (env.NODE_ENV === "development" || env.NODE_ENV === "test")) return "local";
  return "test";
}

/** True on Preview (and any unidentified deployment): production data, restricted writes. */
export function isSharedDataTestDeployment(env: Env = process.env): boolean {
  return deploymentKind(env) === "test";
}

/**
 * Mutating requests a restricted deployment still accepts. Everything else
 * (checkout, Stripe webhooks, staff edits and uploads, admin actions, crons,
 * coupon and rewards links, unsubscribe) is refused with 403 before any
 * route code runs. Each allowed route enforces its own test-only rules:
 *   - customer sign-in: only designated test accounts (lib/customer-platform/test-accounts.ts)
 *   - /api/account/*: need a session, which only a test account can hold here
 *   - /api/engagement: recorded as test activity
 *   - /api/discovery, /api/products/cards, /api/products/interest: read-only
 *   - staff sign-in/out: for read-only smoke tests (no staff mutation is allowed)
 */
const TEST_DEPLOYMENT_MUTATIONS: { prefix: string; exact?: boolean }[] = [
  { prefix: "/api/customer-auth" },
  { prefix: "/api/account" },
  { prefix: "/api/engagement", exact: true },
  // Read-only POSTs (JSON bodies): discovery rows, product cards, social
  // proof. They write nothing but rate-limit counters and, on a test
  // deployment, the test aggregates.
  { prefix: "/api/discovery", exact: true },
  { prefix: "/api/products/cards", exact: true },
  { prefix: "/api/products/interest", exact: true },
  { prefix: "/api/approved/login", exact: true },
  { prefix: "/api/approved/logout", exact: true },
  { prefix: "/admin-login", exact: true }, // server action: adminLogin / adminLogout
];

/** Paths a restricted deployment refuses even for GET (they change state). */
const TEST_DEPLOYMENT_BLOCKED_ANY_METHOD = ["/api/cron", "/api/unsubscribe", "/api/rewards/verify", "/api/stripe", "/api/revalidate"];

function matches(pathname: string, prefix: string, exact?: boolean): boolean {
  return exact ? pathname === prefix : pathname === prefix || pathname.startsWith(prefix + "/");
}

export function testDeploymentAllows(method: string, pathname: string): boolean {
  if (TEST_DEPLOYMENT_BLOCKED_ANY_METHOD.some((p) => matches(pathname, p))) return false;
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return true;
  return TEST_DEPLOYMENT_MUTATIONS.some((r) => matches(pathname, r.prefix, r.exact));
}

export const TEST_DEPLOYMENT_REFUSAL =
  "This is a test deployment that shares the production database. This action is disabled here; test it locally.";
