import { AdminBarServer } from "@/app/components/AdminBarServer";
import { loadInvestmentDataset } from "@/lib/inventory-investments/load";
import { InvestmentsNav } from "../_components/InvestmentsNav";
import { requireAdminPage } from "../_components/guard";
import { SelfSourcedBatchesClient, type BatchCard } from "./SelfSourcedBatchesClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Self-Sourced Batches — Inventory Investments", robots: "noindex, nofollow" };

export default async function SelfSourcedBatchesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requireAdminPage();
  const sp = await searchParams;
  const ds = await loadInvestmentDataset();
  const tripName = new Map(ds.trips.map((t) => [t.id, t.name]));
  const cards: BatchCard[] = ds.investments
    .filter((i) => i.method === "self_sourced_batch")
    .map((i) => ({
      id: i.id, name: i.name, code: i.code, vendor: i.vendor, country: i.country, purchaseDate: i.purchaseDate,
      status: i.batchStatus ?? "draft", archived: i.archived, tripName: i.tripId ? tripName.get(i.tripId) ?? null : null,
      investmentCents: i.investmentCents, items: i.itemsRecorded, sold: i.itemsSold, unlisted: i.itemsUnlisted,
      sellThroughPct: i.sellThroughPct, unallocatedCents: i.unallocatedCents, recovery: i.recovery, incomplete: i.incomplete,
      purchased: i.itemsPurchased, listed: i.itemsHistoricallyListed, soldListed: i.itemsSoldListed, soldWithoutListing: i.itemsSoldWithoutListing,
      unlistedCostCents: i.unlistedCostCents,
    }));
  return (
    <>
      <AdminBarServer />
      <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 py-8">
          <InvestmentsNav title="Self-Sourced Batches" subtitle="Groups you bought directly, with each piece's own price recorded" />
          <SelfSourcedBatchesClient
            cards={cards}
            trips={ds.trips.filter((t) => !t.archived_at).map((t) => ({ id: t.id, name: t.name }))}
            settings={{ cnyPerUsd: ds.settings.cnyPerUsd, vndPerUsd: ds.settings.vndPerUsd }}
            openCreate={sp.new === "1"}
            presetTripId={sp.trip ?? null}
          />
        </div>
      </div>
    </>
  );
}
