import { notFound } from "next/navigation";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { loadInvestmentDataset, ITEM_COLUMNS } from "@/lib/inventory-investments/load";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveFirstImageUrl } from "@/lib/storage";
import { productSlug } from "@/lib/slug";
import { InvestmentsNav } from "../../_components/InvestmentsNav";
import { requireAdminPage } from "../../_components/guard";
import { ItemDetailClient } from "./ItemDetailClient";
import { aiConfig } from "@/lib/inventory-investments/ai/provider";

export const dynamic = "force-dynamic";
export const metadata = { title: "Inventory Item — Admin", robots: "noindex, nofollow" };

export default async function ItemDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;

  const [ds, { data: raw }, { data: expenses }, { data: documents }, { data: audit }] = await Promise.all([
    loadInvestmentDataset(),
    supabaseAdmin.from("inventory_batch_items").select(ITEM_COLUMNS + ", disposition_notes").eq("id", id).maybeSingle(),
    supabaseAdmin.from("inventory_item_expenses").select("*").eq("item_id", id).order("created_at"),
    supabaseAdmin.from("inventory_documents").select("*").eq("entity_type", "item").eq("entity_id", id).order("created_at", { ascending: false }),
    supabaseAdmin.from("audit_logs").select("id, action, previous_value, new_value, metadata, created_at").eq("entity_id", id).order("created_at", { ascending: false }).limit(50),
  ]);
  const item = ds.items.find((i) => i.id === id);
  if (!raw || !item) notFound();

  const investment = item.batchId ? ds.investments.find((i) => i.key === `batch:${item.batchId}`) : ds.investments.find((i) => i.key === `item:${id}`);
  let product: { id: string; name: string; imageUrl: string | null; publicUrl: string | null; status: string | null; priceCents: number | null } | null = null;
  if (item.productId) {
    const { data: p } = await supabaseAdmin.from("products").select("id, name, slug, public_id, images, status, is_published").eq("id", item.productId).maybeSingle();
    if (p) {
      product = {
        id: p.id,
        name: p.name,
        imageUrl: p.images ? await resolveFirstImageUrl(p.images as string[]) : null,
        publicUrl: p.is_published && p.slug && p.public_id ? `/products/${productSlug({ slug: p.slug, public_id: p.public_id })}` : null,
        status: p.status,
        priceCents: item.currentPriceCents,
      };
    }
  }
  const batch = item.batchId ? ds.batches.find((b) => b.id === item.batchId) ?? null : null;

  return (
    <>
      <AdminBarServer />
      <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 py-8">
          <InvestmentsNav title={item.name} subtitle={`${item.code ?? ""}${batch ? ` · in ${batch.name}` : " · individual item"}`} />
          <ItemDetailClient
            item={item}
            raw={raw as unknown as Record<string, unknown>}
            recovery={investment && investment.method === "individual" ? investment.recovery : null}
            batch={batch ? { id: batch.id, name: batch.name, type: batch.sourcing_type ?? "supplier_batch", currency: batch.default_currency ?? null, rate: batch.default_exchange_rate != null ? Number(batch.default_exchange_rate) : null } : null}
            product={product}
            expenses={expenses ?? []}
            documents={documents ?? []}
            audit={audit ?? []}
            trips={ds.trips.filter((t) => !t.archived_at || t.id === item.tripId).map((t) => ({ id: t.id, name: t.name }))}
            selfSourcedBatches={ds.batches.filter((b) => b.sourcing_type === "self_sourced_batch" && !b.archived_at).map((b) => ({ id: b.id, name: b.name }))}
            settings={ds.settings}
            ai={{ enabled: aiConfig().enabled, reason: aiConfig().reason }}
          />
        </div>
      </div>
    </>
  );
}
