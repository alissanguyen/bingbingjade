import { AdminBarServer } from "@/app/components/AdminBarServer";
import { loadInvestmentDataset, aggregate, agingReport } from "@/lib/inventory-investments/load";
import { resolveFirstImageUrl } from "@/lib/storage";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { InvestmentsNav } from "../_components/InvestmentsNav";
import { requireAdminPage } from "../_components/guard";
import { ItemsClient, type ItemRow } from "./ItemsClient";
import { ItemsSummary } from "./ItemsSummary";

export const dynamic = "force-dynamic";
export const metadata = { title: "Individual Items — Inventory Investments", robots: "noindex, nofollow" };

export default async function IndividualItemsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requireAdminPage();
  const sp = await searchParams;
  const ds = await loadInvestmentDataset();
  const individual = ds.items.filter((i) => i.method === "individual");
  const summary = aggregate(ds.investments.filter((i) => i.method === "individual" && !i.archived));
  const aging = agingReport(individual);

  const productIds = individual.map((i) => i.productId).filter((x): x is string => !!x);
  const images = new Map<string, string | null>();
  if (productIds.length) {
    const { data } = await supabaseAdmin.from("products").select("id, images").in("id", productIds);
    await Promise.all((data ?? []).map(async (p) => images.set(p.id, p.images ? await resolveFirstImageUrl(p.images as string[]) : null)));
  }
  const tripName = new Map(ds.trips.map((t) => [t.id, t.name]));

  const rows: ItemRow[] = individual.map((i) => ({
    id: i.id,
    code: i.code,
    name: i.name,
    category: i.category,
    status: i.status,
    archived: i.archived,
    purchaseDate: i.purchaseDate,
    currency: i.currency,
    originalAmount: i.originalAmount,
    goodsCents: i.goodsCents,
    costBasis: i.costBasis,
    landedCents: i.landedCents,
    priceCents: i.status === "sold" ? null : i.projectedPriceCents,
    priceIsPlanned: i.currentPriceCents === null && i.plannedRetailCents !== null,
    soldCents: i.status === "sold" ? i.realizedMerchandiseCents : null,
    profitCents: i.status === "sold" ? i.realizedGrossProfitCents : i.projectedPriceCents !== null ? i.projectedPriceCents - i.landedCents : null,
    profitIsRealized: i.status === "sold",
    daysSincePurchase: i.daysSincePurchase,
    daysSinceListing: i.daysSinceListing,
    productId: i.productId,
    productName: i.productName,
    imageUrl: i.productId ? images.get(i.productId) ?? null : null,
    tripId: i.tripId,
    tripName: i.tripId ? tripName.get(i.tripId) ?? null : null,
    incomplete: i.incomplete,
  }));

  const { data: certRows } = await supabaseAdmin.from("inventory_batch_items").select("certificate_id").not("certificate_id", "is", null);

  return (
    <>
      <AdminBarServer />
      <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 py-8">
          <InvestmentsNav title="Self-Sourced Individual Items" subtitle="Pieces bought one at a time, each tracked as its own investment" />
          <div className="mb-5"><ItemsSummary agg={summary} aging={aging} /></div>
          <ItemsClient
            rows={rows}
            trips={ds.trips.filter((t) => !t.archived_at).map((t) => ({ id: t.id, name: t.name }))}
            settings={{ cnyPerUsd: ds.settings.cnyPerUsd, vndPerUsd: ds.settings.vndPerUsd, fixedSellingUsd: ds.settings.fixedSellingUsd }}
            existingCertificates={(certRows ?? []).map((c) => c.certificate_id as string)}
            openEntry={sp.new === "1" || sp.bulk === "1"}
          />
        </div>
      </div>
    </>
  );
}
