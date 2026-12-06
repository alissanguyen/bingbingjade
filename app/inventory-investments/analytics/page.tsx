import { AdminBarServer } from "@/app/components/AdminBarServer";
import { loadInvestmentDataset } from "@/lib/inventory-investments/load";
import { InvestmentsNav } from "../_components/InvestmentsNav";
import { requireAdminPage } from "../_components/guard";
import { AnalyticsClient } from "./AnalyticsClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Analytics — Inventory Investments", robots: "noindex, nofollow" };

export default async function AnalyticsPage() {
  await requireAdminPage();
  const ds = await loadInvestmentDataset();
  // Timelines aren't needed for portfolio analytics — keep the payload small.
  const investments = ds.investments.map((i) => ({ ...i, recovery: { ...i.recovery, timeline: [] } }));
  return (
    <>
      <AdminBarServer />
      <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 py-8">
          <InvestmentsNav title="Analytics" subtitle="Compare sourcing methods, categories and trips; find capital tied up in aging stock" />
          <AnalyticsClient
            investments={investments}
            items={ds.items}
            trips={ds.trips.map((t) => ({ id: t.id, name: t.name }))}
            today={ds.today}
            tripSummaries={ds.tripSummaries.map((t) => ({
              id: t.trip.id, name: t.trip.name, start: t.trip.start_date, inventory: t.inventoryInvestmentCents, travel: t.travelExpenseCents,
              revenue: t.metrics.realizedMerchandiseCents, contribution: t.metrics.realizedContributionCents, roi: t.tripRoiPct,
              invPct: t.inventoryRecovery.recoveryPct, fullPct: t.fullTripRecovery.recoveryPct,
              invDays: t.inventoryRecovery.daysPurchaseToBreakEven, fullDays: t.fullTripRecovery.daysPurchaseToBreakEven, archived: !!t.trip.archived_at,
            }))}
          />
        </div>
      </div>
    </>
  );
}
