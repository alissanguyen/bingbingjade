import Link from "next/link";
import Image from "next/image";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { engagementRetentionDays, engagementTrackingEnabled, phase2Features, PHASE2_FEATURES } from "@/lib/customer-platform/flags";
import { engagementConfig } from "@/lib/engagement/config";
import { engagementScope, engagementTables } from "@/lib/engagement/scope";
import { productThumbUrl } from "@/lib/storage";
import { productSlug } from "@/lib/slug";
import { RefreshButton } from "./RefreshButton";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Engagement", robots: { index: false, follow: false } };

const PAGE_SIZE = 25;
const SORTS = {
  popularity: { col: "popularity_score", label: "Popularity" },
  trending: { col: "trending_score", label: "Trending" },
  views: { col: "views_7d", label: "Views" },
  saves: { col: "active_saves", label: "Active saves" },
  carts: { col: "active_carts", label: "Active carts" },
  checkouts: { col: "checkout_starts_30d", label: "Checkout starts" },
} as const;
const WINDOWS = { "24h": "views_24h", "7d": "views_7d", "30d": "views_30d" } as const;
const EVENT_TYPES = ["product_view", "cart_add", "cart_remove", "cart_clear", "checkout_start", "save_add", "save_remove", "recommendation_view", "recommendation_click"] as const;

type StatRow = {
  product_id: string; views_24h: number; views_7d: number; views_30d: number; returning_viewers_30d: number;
  active_carts: number; active_saves: number; checkout_starts_30d: number; popularity_score: number; trending_score: number;
  is_popular: boolean; is_trending: boolean; computed_at: string;
  products: { name: string; status: string; is_published: boolean; images: string[] | null; slug: string; public_id: string; price_display_usd: number | null; sale_price_usd: number | null; show_price: boolean; effective_date: string | null } | null;
};

/** Request time (server component — evaluated once per request). */
function requestTime(): number {
  return Date.now();
}

function ago(iso: string | null | undefined): string {
  if (!iso) return "never";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

async function count(table: string, f: (q: any) => any = (q) => q): Promise<number | null> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const { count: n, error } = await f(supabaseAdmin.from(table).select("*", { count: "exact", head: true }));
  return error ? null : n ?? 0;
}

function Stat({ label, value, note }: { label: string; value: React.ReactNode; note?: string }) {
  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-800 p-4">
      <p className="text-[11px] uppercase tracking-wider text-gray-500">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value ?? "—"}</p>
      {note && <p className="mt-1 text-[11px] text-gray-400">{note}</p>}
    </div>
  );
}

export default async function EngagementAdminPage({ searchParams }: { searchParams: Promise<{ sort?: string; window?: string; page?: string; filter?: string }> }) {
  if (!isAdmin(await getSessionUser())) redirect("/admin-login");
  const sp = await searchParams;
  const sortKey = (sp.sort && sp.sort in SORTS ? sp.sort : "popularity") as keyof typeof SORTS;
  const win = (sp.window && sp.window in WINDOWS ? sp.window : "7d") as keyof typeof WINDOWS;
  const filter = sp.filter === "available" ? "available" : "all";
  const page = Math.max(1, Number(sp.page ?? "1") || 1);
  const cfg = engagementConfig();
  const features = phase2Features();
  const now = requestTime();
  const since = (h: number) => new Date(now - h * 3600_000).toISOString();

  // Public deployments show genuine activity only; a test deployment shows
  // only test activity (lib/engagement/scope.ts, migration_153).
  const scope = engagementScope();
  const t = engagementTables(scope);
  const testOnly = scope === "test";

  const sortCol = sortKey === "views" ? WINDOWS[win] : SORTS[sortKey].col;
  let tq = supabaseAdmin
    .from(t.stats)
    .select("*, products!inner(name, status, is_published, images, slug, public_id, price_display_usd, sale_price_usd, show_price, effective_date)", { count: "exact" })
    .order(sortCol, { ascending: false })
    .order("product_id")
    .range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1);
  if (filter === "available") tq = tq.in("products.status", ["available", "on_sale"]).eq("products.is_published", true);

  const [table, runs, eventCounts, events24h, savedActive, savedCustomersRows, cartsActive, prefsCount, birthdays, consents, popularN, trendingN, pairs] = await Promise.all([
    tq,
    supabaseAdmin.from(t.runs).select("trigger, status, started_at, finished_at, products_updated, affinity_pairs, events_considered, identities_excluded, error_code").order("started_at", { ascending: false }).limit(8),
    Promise.all(EVENT_TYPES.map(async (et) => [et, await count("engagement_events", (q) => q.eq("event_type", et).eq("is_test", testOnly).gte("occurred_at", since(24 * 30)))] as const)),
    count("engagement_events", (q) => q.eq("is_test", testOnly).gte("occurred_at", since(24))),
    count("customer_saved_products", (q) => q.is("removed_at", null)),
    supabaseAdmin.from("customer_saved_products").select("customer_id").is("removed_at", null).limit(10000),
    count("cart_interest", (q) => q.eq("is_test", testOnly).is("removed_at", null).gte("last_activity_at", since(cfg.cart_active_hours))),
    count("customer_jade_preferences"),
    count("customer_settings", (q) => q.not("birth_month", "is", null)),
    count("customer_settings", (q) => q.or("notify_new_arrivals.eq.true,notify_bangle_size.eq.true,notify_price_drops.eq.true,notify_availability.eq.true,notify_birthday.eq.true,notify_exclusive_offers.eq.true")),
    count(t.stats, (q) => q.eq("is_popular", true)),
    count(t.stats, (q) => q.eq("is_trending", true)),
    count(t.affinity),
  ]);

  const rows = (table.data ?? []) as unknown as StatRow[];
  const total = table.count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const lastOk = (runs.data ?? []).find((r) => r.status === "ok");
  const lastFail = (runs.data ?? []).find((r) => r.status === "failed");
  const freshMin = lastOk?.finished_at ? (now - Date.parse(lastOk.finished_at)) / 60000 : null;
  const fresh = freshMin != null && freshMin <= cfg.stats_fresh_minutes;
  const customersWithSaves = new Set((savedCustomersRows.data ?? []).map((r) => r.customer_id)).size;
  const qs = (o: Record<string, string | number>) => `?${new URLSearchParams({ sort: sortKey, window: win, filter, page: "1", ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)])) })}`;

  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6 py-10 space-y-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-700">Admin</p>
          <h1 className="text-2xl font-semibold">Engagement & data health</h1>
          {testOnly && (
            <p className="mt-2 inline-block rounded-md bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-900">
              Test deployment: test activity only (…_test aggregates). Genuine statistics are never shown or changed here.
            </p>
          )}
          <p className="mt-1 text-sm text-gray-500 max-w-2xl">{testOnly ? "Test" : "Genuine"}, deduplicated activity only. Event counts are submissions after deduplication; “distinct” figures count pseudonymous browser ids or signed-in customers — not verified individual people.</p>
        </div>
        <RefreshButton />
      </div>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">Status</h2>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Stat label="Event collection" value={engagementTrackingEnabled() ? "On" : "Off"} note="ENGAGEMENT_TRACKING_ENABLED" />
          <Stat label="Aggregates" value={lastOk ? ago(lastOk.finished_at) : "never run"} note={fresh ? "Fresh — social proof may show" : "Stale — social proof hidden"} />
          <Stat label="Last failure" value={lastFail ? ago(lastFail.started_at) : "none"} note={lastFail?.error_code ?? undefined} />
          <Stat label="Events (24 h)" value={events24h} />
        </div>
        <p className="text-xs text-gray-500">
          Phase 2 features on: {PHASE2_FEATURES.filter((f) => features.has(f)).join(", ") || "none"} · Off: {PHASE2_FEATURES.filter((f) => !features.has(f)).join(", ") || "none"}
        </p>
        <p className="text-xs text-gray-500">
          Enough data for customers: popular {popularN ?? 0}/{cfg.popular_min_products} needed · trending {trendingN ?? 0}/{cfg.trending_min_products} needed · affinity pairs {pairs ?? 0}
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">Last 30 days (events)</h2>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          {eventCounts.map(([t, n]) => <Stat key={t} label={t.replace(/_/g, " ")} value={n} />)}
        </div>
        <h2 className="text-sm font-semibold pt-4">Customers & current state</h2>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <Stat label="Active saved pieces" value={savedActive} />
          <Stat label="Customers with saves" value={customersWithSaves} />
          <Stat label="Active cart interest" value={cartsActive} note={`shopper×product, last ${cfg.cart_active_hours} h`} />
          <Stat label="Preference profiles" value={prefsCount} />
          <Stat label="Birthdays on file" value={birthdays} />
          <Stat label="Notification opt-ins" value={consents} note="customers with ≥1 category on" />
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <h2 className="font-semibold mr-2">Products</h2>
          <span className="text-gray-500">Sort:</span>
          {Object.entries(SORTS).map(([k, v]) => <Link key={k} href={qs({ sort: k })} className={k === sortKey ? "font-semibold text-emerald-700" : "text-gray-600 hover:underline"}>{v.label}</Link>)}
          <span className="text-gray-500 ml-3">Views window:</span>
          {Object.keys(WINDOWS).map((w) => <Link key={w} href={qs({ window: w })} className={w === win ? "font-semibold text-emerald-700" : "text-gray-600 hover:underline"}>{w}</Link>)}
          <span className="text-gray-500 ml-3">Show:</span>
          <Link href={qs({ filter: "all" })} className={filter === "all" ? "font-semibold text-emerald-700" : "text-gray-600 hover:underline"}>All</Link>
          <Link href={qs({ filter: "available" })} className={filter === "available" ? "font-semibold text-emerald-700" : "text-gray-600 hover:underline"}>Available</Link>
        </div>
        {rows.length === 0 ? (
          <p className="text-sm text-gray-500">No product has engagement yet. Rows appear once genuine activity is collected and aggregated.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-gray-800">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 dark:bg-gray-900 text-left text-[11px] uppercase tracking-wider text-gray-500">
                <tr>
                  <th className="p-2">Product</th><th className="p-2">Status</th><th className="p-2">Listed</th><th className="p-2 text-right">Price</th>
                  <th className="p-2 text-right">Views {win}</th><th className="p-2 text-right">Returning</th><th className="p-2 text-right">Saves</th><th className="p-2 text-right">Carts</th>
                  <th className="p-2 text-right">Checkouts</th><th className="p-2 text-right">Popularity</th><th className="p-2 text-right">Trending</th><th className="p-2">Updated</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const p = r.products;
                  const price = p ? (p.sale_price_usd ?? p.price_display_usd) : null;
                  return (
                    <tr key={r.product_id} className="border-t border-gray-100 dark:border-gray-800">
                      <td className="p-2">
                        <div className="flex items-center gap-2 min-w-56">
                          <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded bg-gray-100">
                            {p?.images?.[0] && <Image src={productThumbUrl(p.images[0])} alt="" fill unoptimized sizes="40px" className="object-cover" />}
                          </div>
                          <div className="min-w-0">
                            {p ? <Link href={`/products/${productSlug(p)}`} className="font-medium hover:underline line-clamp-1">{p.name}</Link> : "—"}
                            <p className="text-[10px] text-gray-400 font-mono">{r.product_id}</p>
                          </div>
                        </div>
                      </td>
                      <td className="p-2 whitespace-nowrap">{p ? `${p.status}${p.is_published ? "" : " (unpublished)"}` : "—"}</td>
                      <td className="p-2 whitespace-nowrap">{p?.effective_date ? new Date(p.effective_date).toLocaleDateString() : "—"}</td>
                      <td className="p-2 text-right tabular-nums">{price != null ? `$${Number(price).toLocaleString()}` : "—"}{p && !p.show_price ? " (hidden)" : ""}</td>
                      <td className="p-2 text-right tabular-nums">{r[WINDOWS[win]]}</td>
                      <td className="p-2 text-right tabular-nums">{r.returning_viewers_30d}</td>
                      <td className="p-2 text-right tabular-nums">{r.active_saves}</td>
                      <td className="p-2 text-right tabular-nums">{r.active_carts}</td>
                      <td className="p-2 text-right tabular-nums">{r.checkout_starts_30d}</td>
                      <td className="p-2 text-right tabular-nums">{Number(r.popularity_score).toFixed(1)}{r.is_popular ? " ★" : ""}</td>
                      <td className="p-2 text-right tabular-nums">{Number(r.trending_score).toFixed(1)}{r.is_trending ? " ↑" : ""}</td>
                      <td className="p-2 whitespace-nowrap text-gray-500">{ago(r.computed_at)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex items-center gap-4 text-sm">
          {page > 1 && <Link href={qs({ page: page - 1 })} className="hover:underline">← Previous</Link>}
          <span className="text-gray-500">Page {page} of {pages} · {total} products with signals</span>
          {page < pages && <Link href={qs({ page: page + 1 })} className="hover:underline">Next →</Link>}
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Recent aggregation runs</h2>
        <ul className="text-xs text-gray-600 dark:text-gray-400 space-y-1 font-mono">
          {(runs.data ?? []).map((r, i) => (
            <li key={i}>{r.started_at} · {r.trigger} · {r.status}{r.status === "ok" ? ` · ${r.products_updated} products · ${r.affinity_pairs} pairs · ${r.events_considered} events · ${r.identities_excluded} excluded ids` : ` · ${r.error_code ?? ""}`}</li>
          ))}
          {(runs.data ?? []).length === 0 && <li>No runs yet (needs migration_151 and either the cron or a storefront request).</li>}
        </ul>
        <p className="text-xs text-gray-500">Raw events are retained {engagementRetentionDays()} days by the daily customer-data-retention cron.</p>
      </section>
    </div>
  );
}
