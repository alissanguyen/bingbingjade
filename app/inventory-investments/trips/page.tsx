import Link from "next/link";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { loadInvestmentDataset } from "@/lib/inventory-investments/load";
import { InvestmentsNav } from "../_components/InvestmentsNav";
import { requireAdminPage } from "../_components/guard";
import { Card, EmptyState, Pill, RecoveryBadge, fmtCents, fmtDate, fmtDays, fmtPct } from "../_components/ui";
import { NewTripForm } from "./NewTripForm";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sourcing Trips — Inventory Investments", robots: "noindex, nofollow" };

export default async function TripsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requireAdminPage();
  const sp = await searchParams;
  const ds = await loadInvestmentDataset();
  const trips = [...ds.tripSummaries].sort((a, b) => (b.trip.start_date ?? "").localeCompare(a.trip.start_date ?? ""));
  const active = trips.filter((t) => !t.trip.archived_at);
  const archived = trips.filter((t) => t.trip.archived_at);

  return (
    <>
      <AdminBarServer />
      <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-8 space-y-6">
          <InvestmentsNav title="Sourcing Trips" subtitle="What each buying trip cost, including travel, and how quickly it paid back" />
          <NewTripForm open={sp.new === "1"} />

          {active.length === 0 ? (
            <EmptyState icon="✈️" title="No sourcing trips yet.">Create a trip, then attach batches, individual items and travel expenses to it.</EmptyState>
          ) : (
            <Card title="Trip Comparison">
              <div className="overflow-x-auto -mx-5 px-5">
                <table className="w-full text-sm min-w-[900px]">
                  <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-400">
                    <th className="py-2 pr-2 font-medium">Trip</th>
                    <th className="py-2 px-2 font-medium text-right">Inventory</th>
                    <th className="py-2 px-2 font-medium text-right">Travel</th>
                    <th className="py-2 px-2 font-medium text-right">Items · Sold</th>
                    <th className="py-2 px-2 font-medium text-right">Revenue</th>
                    <th className="py-2 px-2 font-medium text-right">Contribution</th>
                    <th className="py-2 px-2 font-medium text-right">Inventory Recovery</th>
                    <th className="py-2 px-2 font-medium text-right">Full-Trip Recovery</th>
                    <th className="py-2 pl-2 font-medium text-right">Trip ROI</th>
                  </tr></thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                    {active.map((t) => (
                      <tr key={t.trip.id}>
                        <td className="py-2 pr-2">
                          <Link href={`/inventory-investments/trips/${t.trip.id}`} className="font-medium text-gray-900 dark:text-gray-100 hover:underline">{t.trip.name}</Link>
                          <span className="block text-xs text-gray-400">{fmtDate(t.trip.start_date)}{t.trip.end_date ? ` – ${fmtDate(t.trip.end_date)}` : ""}{t.trip.countries?.length ? ` · ${t.trip.countries.join(", ")}` : ""}</span>
                        </td>
                        <td className="py-2 px-2 text-right tabular-nums">{fmtCents(t.inventoryInvestmentCents)}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{fmtCents(t.travelExpenseCents)}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{t.metrics.itemsPurchased} · {t.metrics.itemsSold}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{fmtCents(t.metrics.realizedMerchandiseCents)}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{fmtCents(t.metrics.realizedContributionCents)}</td>
                        <td className="py-2 px-2 text-right">
                          <span className="tabular-nums">{fmtPct(t.inventoryRecovery.recoveryPct, 0)}</span>
                          <span className="block text-xs text-gray-400">{t.inventoryRecovery.firstBreakEvenDate ? `in ${fmtDays(t.inventoryRecovery.daysPurchaseToBreakEven)}` : <RecoveryBadge r={t.inventoryRecovery} />}</span>
                        </td>
                        <td className="py-2 px-2 text-right">
                          <span className="tabular-nums">{fmtPct(t.fullTripRecovery.recoveryPct, 0)}</span>
                          <span className="block text-xs text-gray-400">{t.fullTripRecovery.firstBreakEvenDate ? `in ${fmtDays(t.fullTripRecovery.daysPurchaseToBreakEven)}` : <RecoveryBadge r={t.fullTripRecovery} />}</span>
                        </td>
                        <td className="py-2 pl-2 text-right tabular-nums">{fmtPct(t.tripRoiPct, 0)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-gray-400 mt-3">Inventory recovery compares net sales proceeds with the trip&apos;s landed inventory cost. Full-trip recovery also counts the business share of travel expenses. Trip ROI is (realized contribution − travel) ÷ (inventory + travel).</p>
            </Card>
          )}

          {archived.length > 0 && (
            <Card title="Archived Trips">
              <ul className="text-sm space-y-1">{archived.map((t) => <li key={t.trip.id}><Link className="hover:underline" href={`/inventory-investments/trips/${t.trip.id}`}>{t.trip.name}</Link> <Pill>archived</Pill></li>)}</ul>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
