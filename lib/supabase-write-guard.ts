/**
 * Database write backstop for restricted test deployments — SERVER-ONLY.
 *
 * Preview shares the production database. middleware.ts refuses mutating
 * requests outside an allowlist, but that is route matching: a page that
 * writes while rendering, a server action, or a GET handler with a side
 * effect would not be caught by it. On a restricted deployment the service
 * client (lib/supabase-admin.ts) is therefore wrapped so that it can only
 * write to the tables and call the functions that approved customer-account
 * testing needs. Every other insert / update / upsert / delete, RPC and
 * storage upload or removal resolves to an error (nothing is sent to the
 * database), so it fails closed whatever route reached it.
 *
 * Reads are never restricted. Production and local runs use the plain client.
 */

/** Tables a restricted deployment may write (approved customer-account testing only). */
export const TEST_DEPLOYMENT_WRITABLE_TABLES: ReadonlySet<string> = new Set([
  // customer sign-in, sessions and own-account settings (test accounts only:
  // lib/customer-platform/session.ts refuses every other customer here)
  "customers",
  "customer_sessions",
  "customer_saved_products",
  "customer_saved_addresses",
  "customer_jade_preferences",
  "customer_recent_views",
  "customer_settings",
  "customer_account_requests",
  "email_subscribers",
  // engagement: written with is_test = true (lib/engagement/scope.ts)
  "engagement_events",
  "cart_interest",
  "engagement_aggregation_runs_test",
  // staff sign-in / sign-out for read-only smoke tests
  "staff_sessions",
  "approved_users",
  "audit_logs",
]);

/** Database functions a restricted deployment may call. */
export const TEST_DEPLOYMENT_CALLABLE_FUNCTIONS: ReadonlySet<string> = new Set([
  "customer_account_link", // sign-in (called without historical backfill here)
  "customer_auth_rate_check",
  "record_customer_recent_view",
  "customer_save_birthday", // test accounts only (session.ts); issuance stays refused
  "refresh_product_engagement_stats_test", // writes only the …_test aggregates
  // read-only (STABLE)
  "storefront_facet_counts",
  "listing_health_trend",
  "image_path_is_referenced",
]);

const WRITE_METHODS = new Set(["insert", "update", "upsert", "delete"]);
const STORAGE_WRITE_METHODS = new Set([
  "upload", "update", "remove", "move", "copy", "createSignedUploadUrl", "uploadToSignedUrl",
]);

export const TEST_DEPLOYMENT_WRITE_REFUSED = "TEST_DEPLOYMENT_WRITE_REFUSED";

function refusal(what: string) {
  return {
    message: `Refused on a test deployment (shared production database): ${what}`,
    code: TEST_DEPLOYMENT_WRITE_REFUSED,
    details: "",
    hint: "Test this locally.",
    name: "TestDeploymentWriteRefused",
  };
}

const warned = new Set<string>();
function warnOnce(what: string) {
  if (warned.has(what)) return;
  warned.add(what);
  console.warn(`[test-deployment] refused database write: ${what}`);
}

/**
 * A query that never reaches the database: any chained call returns itself,
 * and awaiting it yields a PostgREST-style error result.
 */
function refusedQuery(what: string): unknown {
  warnOnce(what);
  const result = { data: null, error: refusal(what), count: null, status: 403, statusText: "Forbidden" };
  const target = function () {} as unknown as object;
  const proxy: unknown = new Proxy(target, {
    get(_t, prop) {
      if (prop === "then") return (res?: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
      if (prop === "catch" || prop === "finally") return (fn: never) => (Promise.resolve(result) as Promise<unknown>)[prop](fn);
      return () => proxy;
    },
    apply() {
      return proxy;
    },
  });
  return proxy;
}

function bindAll<T extends object>(target: T, prop: string | symbol): unknown {
  const v = Reflect.get(target, prop, target);
  return typeof v === "function" ? v.bind(target) : v;
}

function guardQueryBuilder(builder: object, table: string): object {
  return new Proxy(builder, {
    get(target, prop) {
      if (typeof prop === "string" && WRITE_METHODS.has(prop)) {
        return () => refusedQuery(`${prop} on ${table}`);
      }
      return bindAll(target, prop);
    },
  });
}

function guardStorage(storage: object): object {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop !== "from") return bindAll(target, prop);
      return (bucket: string) => {
        const api = (target as { from: (b: string) => object }).from(bucket);
        return new Proxy(api, {
          get(t, p) {
            if (typeof p === "string" && STORAGE_WRITE_METHODS.has(p)) {
              return async () => {
                warnOnce(`storage ${p} in ${bucket}`);
                return { data: null, error: refusal(`storage ${p} in ${bucket}`) };
              };
            }
            return bindAll(t, p);
          },
        });
      };
    },
  });
}

/** Wraps a Supabase client so it can only make the writes listed above. */
export function guardTestDeploymentWrites<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === "from") {
        return (table: string) => {
          const builder = (target as unknown as { from: (t: string) => object }).from(table);
          return TEST_DEPLOYMENT_WRITABLE_TABLES.has(table) ? builder : guardQueryBuilder(builder, table);
        };
      }
      if (prop === "rpc") {
        return (fn: string, ...args: unknown[]) =>
          TEST_DEPLOYMENT_CALLABLE_FUNCTIONS.has(fn)
            ? (target as unknown as { rpc: (f: string, ...a: unknown[]) => unknown }).rpc(fn, ...args)
            : refusedQuery(`rpc ${fn}`);
      }
      if (prop === "schema") {
        return (name: string) => guardTestDeploymentWrites((target as unknown as { schema: (n: string) => object }).schema(name));
      }
      if (prop === "storage") {
        return guardStorage(Reflect.get(target, prop, target) as object);
      }
      return bindAll(target, prop);
    },
  }) as T;
}
