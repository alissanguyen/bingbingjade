import { notFound, redirect } from "next/navigation";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { loadInvestmentDataset } from "@/lib/inventory-investments/load";
import { reconcileCosts } from "@/lib/inventory-investments/metrics";
import { aiConfig } from "@/lib/inventory-investments/ai/provider";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { InvestmentsNav } from "../../_components/InvestmentsNav";
import { requireAdminPage } from "../../_components/guard";
import { SelfSourcedBatchDetailClient } from "./SelfSourcedBatchDetailClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Self-Sourced Batch — Inventory Investments", robots: "noindex, nofollow" };

export default async function SelfSourcedBatchDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  await requireAdminPage();
  const { id } = await params;
  const sp = await searchParams;
  const ds = await loadInvestmentDataset();
  const batch = ds.batches.find((b) => b.id === id);
  if (!batch) notFound();
  if (batch.sourcing_type !== "self_sourced_batch") redirect(`/inventory-batches/${id}`);
  const inv = ds.investments.find((i) => i.key === `batch:${id}`)!;
  const items = ds.items.filter((i) => i.batchId === id);

  const itemIds = items.map((i) => i.id);
  const [{ data: documents }, { data: audit }, { data: certRows }, { data: manualRows }] = await Promise.all([
    supabaseAdmin.from("inventory_documents").select("*").eq("entity_type", "batch").eq("entity_id", id).order("created_at", { ascending: false }),
    supabaseAdmin.from("audit_logs").select("id, action, previous_value, new_value, metadata, created_at").eq("entity_id", id).order("created_at", { ascending: false }).limit(50),
    supabaseAdmin.from("inventory_batch_items").select("certificate_id").not("certificate_id", "is", null),
    itemIds.length ? supabaseAdmin.from("inventory_batch_items").select("id, manual_shared_allocation_usd").in("id", itemIds) : Promise.resolve({ data: [] as { id: string; manual_shared_allocation_usd: number | null }[] }),
  ]);

  return (
    <>
      <AdminBarServer />
      <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-8">
          <InvestmentsNav title={batch.name} subtitle={`Self-sourced batch${batch.batch_code ? ` · ${batch.batch_code}` : ""}`} />
          <SelfSourcedBatchDetailClient
            batch={batch}
            inv={inv}
            items={items}
            reconciliation={reconcileCosts(inv, items)}
            manualAllocations={Object.fromEntries((manualRows ?? []).map((r) => [r.id, r.manual_shared_allocation_usd]))}
            documents={documents ?? []}
            audit={audit ?? []}
            trips={ds.trips.filter((t) => !t.archived_at || t.id === batch.sourcing_trip_id).map((t) => ({ id: t.id, name: t.name }))}
            settings={ds.settings}
            existingCertificates={(certRows ?? []).map((c) => c.certificate_id as string)}
            openAdd={sp.add === "1" || items.length === 0}
            ai={{ enabled: aiConfig().enabled, reason: aiConfig().reason }}
          />
        </div>
      </div>
    </>
  );
}
