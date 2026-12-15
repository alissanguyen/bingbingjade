import Link from "next/link";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { productSlug } from "@/lib/slug";
import { isUuid } from "@/lib/customer-platform/saved";
import { getCustomerSettings, getJadePreferences } from "@/lib/customer-platform/customer-settings-server";
import { NOTIFICATION_CATEGORIES, formatBirthday } from "@/lib/customer-platform/customer-settings";
import { BUDGET_PRESETS, preferenceCompletion } from "@/lib/customer-platform/preferences";
import { CATEGORY_LABELS, COLOR_LABELS } from "@/lib/catalog/taxonomy";

/**
 * Admin-only (page.tsx renders it only for an admin session — partners and
 * employees never receive this data): what the customer explicitly chose to
 * share — preferences, birthday, notification consent and Saved Pieces (for
 * manually prepared private / birthday offers). Browsing history (Recently
 * Viewed, raw engagement events) is deliberately NOT shown to staff.
 */
const list = (v: string[] | null, labels?: Record<string, string>) =>
  v === null ? <span className="text-gray-400">not provided</span> : v.length === 0 ? "No preference" : v.map((x) => labels?.[x] ?? x).join(", ");
const d = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");

export async function CustomerPreferencesPanel({ customerId }: { customerId: string }) {
  if (!isUuid(customerId)) return null;
  let prefs: Awaited<ReturnType<typeof getJadePreferences>>;
  let settings: Awaited<ReturnType<typeof getCustomerSettings>>;
  try {
    [prefs, settings] = await Promise.all([getJadePreferences(customerId), getCustomerSettings(customerId)]);
  } catch {
    return null; // migration_151 not applied yet
  }
  const [{ data: saved }, { count: savedCount }] = await Promise.all([
    supabaseAdmin.from("customer_saved_products").select("product_id, saved_at, saved_price_usd, snapshot_name, products(name, slug, public_id, status)")
      .eq("customer_id", customerId).is("removed_at", null).order("saved_at", { ascending: false }).limit(50),
    supabaseAdmin.from("customer_saved_products").select("id", { count: "exact", head: true })
      .eq("customer_id", customerId).is("removed_at", null),
  ]);
  const { answered, total } = preferenceCompletion(prefs);
  const budget = prefs?.budget_preset === "custom"
    ? `$${prefs.budget_min_usd ?? "…"} – $${prefs.budget_max_usd ?? "…"}`
    : BUDGET_PRESETS.find((b) => b.value === prefs?.budget_preset)?.label ?? null;
  const notifyOn = NOTIFICATION_CATEGORIES.filter((c) => settings[c.key]).map((c) => c.label);

  return (
    <section className="max-w-6xl mx-auto px-4 sm:px-6 pt-6">
      <div className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 grid gap-6 md:grid-cols-3 text-sm">
        <div className="space-y-1.5">
          <h2 className="font-semibold">Jade preferences <span className="text-xs font-normal text-gray-500">({answered}/{total} answered{prefs?.updated_at ? ` · updated ${d(prefs.updated_at)}` : ""})</span></h2>
          {!prefs ? <p className="text-gray-400">Not provided</p> : (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-gray-500">Types</dt><dd>{list(prefs.categories, CATEGORY_LABELS)}</dd>
              <dt className="text-gray-500">Colors</dt><dd>{list(prefs.colors, COLOR_LABELS)}</dd>
              <dt className="text-gray-500">Texture</dt><dd>{list(prefs.textures)}</dd>
              <dt className="text-gray-500">Bangle</dt>
              <dd>{prefs.bangle_size_status === "known" ? `${prefs.bangle_size_min_mm}–${prefs.bangle_size_max_mm} mm${prefs.bangle_shapes?.length ? ` (${prefs.bangle_shapes.join("/")})` : ""}` : prefs.bangle_size_status ?? <span className="text-gray-400">not provided</span>}</dd>
              <dt className="text-gray-500">Bracelet</dt>
              <dd>{[prefs.wrist_circumference_cm ? `wrist ${prefs.wrist_circumference_cm} cm` : "", prefs.bead_size_min_mm || prefs.bead_size_max_mm ? `beads ${prefs.bead_size_min_mm ?? "…"}–${prefs.bead_size_max_mm ?? "…"} mm` : ""].filter(Boolean).join(" · ") || "—"}</dd>
              <dt className="text-gray-500">Budget</dt><dd>{budget ?? <span className="text-gray-400">not provided</span>}</dd>
              <dt className="text-gray-500">Fulfillment</dt><dd>{prefs.fulfillment?.replace(/_/g, " ") ?? "—"}</dd>
              <dt className="text-gray-500">Style</dt><dd>{prefs.wear_style ?? "—"}</dd>
              {prefs.dream_piece && (<><dt className="text-gray-500">Dream</dt><dd className="whitespace-pre-wrap break-words">{prefs.dream_piece}</dd></>)}
            </dl>
          )}
        </div>
        <div className="space-y-1.5">
          <h2 className="font-semibold">Birthday & notifications</h2>
          <p className="text-xs">
            Birthday: {formatBirthday(settings.birth_month, settings.birth_day) ?? <span className="text-gray-400">not provided</span>}
            {settings.birthday_first_provided_at && <span className="text-gray-500"> · first given {d(settings.birthday_first_provided_at)} · changed {settings.birthday_change_count}×{settings.birthday_locked_at ? " · locked" : ""}</span>}
          </p>
          <p className="text-xs">Opted in: {notifyOn.length ? `${notifyOn.join("; ")} (${settings.notify_frequency})` : <span className="text-gray-400">nothing</span>}</p>
          {settings.notify_consent_updated_at && <p className="text-xs text-gray-500">Consent updated {d(settings.notify_consent_updated_at)} via {settings.notify_consent_source}</p>}
          <p className="text-xs">Browsing personalisation: {settings.personalization_opt_out ? "opted out" : "allowed"}</p>
        </div>
        <div className="space-y-1.5">
          <h2 className="font-semibold">Saved pieces ({savedCount ?? 0}){(savedCount ?? 0) > 50 ? <span className="text-xs font-normal text-gray-500"> · newest 50</span> : null}</h2>
          {(saved ?? []).length === 0 ? <p className="text-xs text-gray-400">None</p> : (
            <ul className="text-xs space-y-1">
              {(saved ?? []).map((s, i) => {
                const p = (Array.isArray(s.products) ? s.products[0] : s.products) as { name: string; slug: string | null; public_id: string | null; status: string } | null;
                const name = p?.name ?? (s.snapshot_name as string | null) ?? "—";
                return (
                  <li key={(s.product_id as string | null) ?? i} className="flex justify-between gap-2">
                    <span className="truncate">
                      {p?.slug && p.public_id ? <Link href={`/products/${productSlug({ slug: p.slug, public_id: p.public_id })}`} className="hover:underline">{name}</Link> : name}
                      {p && p.status !== "available" && p.status !== "on_sale" && <span className="text-gray-400"> ({p.status})</span>}
                    </span>
                    <span className="shrink-0 text-gray-500">{d(s.saved_at as string)}{s.saved_price_usd != null ? ` · saved at $${Number(s.saved_price_usd).toLocaleString()}` : ""}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
