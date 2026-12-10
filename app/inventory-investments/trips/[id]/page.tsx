import { notFound } from "next/navigation";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { loadInvestmentDataset } from "@/lib/inventory-investments/load";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { InvestmentsNav } from "../../_components/InvestmentsNav";
import { requireAdminPage } from "../../_components/guard";
import { TripDetailClient } from "./TripDetailClient";
import { aiConfig } from "@/lib/inventory-investments/ai/provider";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sourcing Trip — Inventory Investments", robots: "noindex, nofollow" };

export default async function TripDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;
  const ds = await loadInvestmentDataset();
  const summary = ds.tripSummaries.find((t) => t.trip.id === id);
  if (!summary) notFound();

  const investments = ds.investments.filter((i) => i.tripId === id);
  const expenses = ds.tripExpenses.filter((e) => e.sourcing_trip_id === id).sort((a, b) => (a.expense_date ?? "").localeCompare(b.expense_date ?? ""));
  const [{ data: documents }, { data: audit }, { data: unlinkedExpenses }] = await Promise.all([
    supabaseAdmin.from("inventory_documents").select("*").eq("entity_type", "trip").eq("entity_id", id).order("created_at", { ascending: false }),
    supabaseAdmin.from("audit_logs").select("id, action, previous_value, new_value, metadata, created_at").eq("entity_id", id).order("created_at", { ascending: false }).limit(50),
    // Existing expenses dated around the trip that aren't linked yet — link instead of re-entering.
    summary.trip.start_date
      ? supabaseAdmin.from("business_expenses").select("id, expense_date, vendor, amount_usd, category, notes")
          .is("sourcing_trip_id", null)
          .gte("expense_date", new Date(Date.parse(summary.trip.start_date) - 30 * 86_400_000).toISOString().slice(0, 10))
          .lte("expense_date", new Date(Date.parse(summary.trip.end_date ?? summary.trip.start_date) + 14 * 86_400_000).toISOString().slice(0, 10))
          .order("expense_date").limit(50)
      : Promise.resolve({ data: [] as { id: string; expense_date: string; vendor: string | null; amount_usd: number; category: string; notes: string | null }[] }),
  ]);

  // Unassigned purchases that could be attached to this trip.
  const attachable = [
    ...ds.batches.filter((b) => !b.sourcing_trip_id && !b.archived_at).map((b) => ({ kind: "batch" as const, id: b.id, name: `${b.name} (${b.sourcing_type === "self_sourced_batch" ? "self-sourced batch" : "supplier batch"})` })),
    ...ds.items.filter((i) => i.method === "individual" && !i.tripId && !i.archived).map((i) => ({ kind: "item" as const, id: i.id, name: `${i.name} (${i.code})` })),
  ];

  return (
    <>
      <AdminBarServer />
      <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-8">
          <InvestmentsNav title={summary.trip.name} subtitle="Sourcing trip" />
          <TripDetailClient
            summary={summary}
            investments={investments}
            expenses={expenses}
            unlinkedExpenses={unlinkedExpenses ?? []}
            attachable={attachable}
            documents={documents ?? []}
            audit={audit ?? []}
            ai={{ enabled: aiConfig().enabled, reason: aiConfig().reason }}
          />
        </div>
      </div>
    </>
  );
}
