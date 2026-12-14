import { redirect } from "next/navigation";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { loadMetrics, loadSettings, NotInstalledError, parseFilter } from "@/lib/listings/health";
import type { HealthMetrics, ReviewSettings } from "@/lib/listings/types";
import { ListingHealthClient } from "./ListingHealthClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Listing Health", robots: { index: false } };

async function load(): Promise<[HealthMetrics, ReviewSettings] | null> {
  try {
    return await Promise.all([loadMetrics(), loadSettings()]);
  } catch (e) {
    if (e instanceof NotInstalledError) return null;
    throw e;
  }
}

export default async function ListingHealthPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  if (!isAdmin(await getSessionUser())) redirect("/admin-login");
  const [params, data, vendors] = await Promise.all([
    searchParams,
    load(),
    supabaseAdmin.from("vendors").select("id, name").order("name").then(({ data: v }) => (v ?? []) as { id: string; name: string }[]),
  ]);

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      <AdminBarServer />
      <div className="mx-auto max-w-[1400px] px-4 sm:px-6 py-8">
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Listing Health</h1>
        <p className="mt-0.5 mb-6 text-sm text-gray-500 dark:text-gray-400">
          Confirm which supplier pieces are still available, take down the ones that aren&apos;t, and bring owned stock back to the top.
        </p>
        {data ? (
          <ListingHealthClient initialMetrics={data[0]} initialSettings={data[1]} initialFilter={parseFilter(params)} vendors={vendors} />
        ) : (
          <p className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-5 py-4 text-sm text-amber-800 dark:text-amber-300">
            Listing Health needs a database update. Run <code>supabase/migration_142.sql</code> in the Supabase SQL editor, then reload this page. Nothing else is affected.
          </p>
        )}
      </div>
    </div>
  );
}
