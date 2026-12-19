import { notFound, redirect } from "next/navigation";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { InventoryBatchDetailClient } from "./InventoryBatchDetailClient";
import { requireAdminPage } from "@/app/inventory-investments/_components/guard";
import { loadInvestmentDataset } from "@/lib/inventory-investments/load";
import { BATCH_ITEM_ALLOCATION_SELECT, BATCH_ITEM_SELECT, shapeBatchItem, type BatchItemRow } from "@/lib/inventory-investments/batch-items";
import { reconcileCosts } from "@/lib/inventory-investments/metrics";
import { aiConfig } from "@/lib/inventory-investments/ai/provider";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;
  const { data } = await supabaseAdmin.from("inventory_batches").select("name").eq("id", id).single();
  return { title: data?.name ? `${data.name} — Inventory` : "Batch — Admin" };
}

export default async function InventoryBatchDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;

  const [{ data: batch }, { data: items }] = await Promise.all([
    supabaseAdmin.from("inventory_batches").select("*").eq("id", id).single(),
    supabaseAdmin
      .from("inventory_batch_items")
      .select(BATCH_ITEM_SELECT)
      .eq("batch_id", id)
      .is("archived_at", null)
      .order("created_at"),
  ]);

  if (!batch) notFound();
  if (batch.sourcing_type === "self_sourced_batch") redirect(`/inventory-investments/batches/${id}`);

  // Unlinked units are real inventory: they're shaped the same way, just without product fields.
  const shaped = await Promise.all(((items ?? []) as unknown as BatchItemRow[]).map(shapeBatchItem));
  // Allocation fields (migration_136); absent before it's applied, then the page works without them.
  const { data: allocRows } = await supabaseAdmin.from("inventory_batch_items").select(BATCH_ITEM_ALLOCATION_SELECT).eq("batch_id", id).is("archived_at", null);
  const allocById = new Map(((allocRows ?? []) as unknown as { id: string }[]).map((r) => [r.id, r]));
  const resolvedItems = shaped.map((i) => ({ ...i, ...(allocById.get(i.id) ?? {}) }));

  // Revenue: sum order_items.price_usd for non-cancelled orders containing batch products
  const productIds = resolvedItems.map((i) => i.product_id).filter((id): id is string => !!id);

  let revenue = 0;
  let soldCount = 0;
  let soldProductIds = new Set<string>();

  if (productIds.length > 0) {
    // Fetch order items for these products
    const [{ data: orderItemsData }, { data: productStatusData }] = await Promise.all([
      supabaseAdmin
        .from("order_items")
        .select("product_id, price_usd, quantity, order_id")
        .in("product_id", productIds),
      supabaseAdmin
        .from("products")
        .select("id, status")
        .in("id", productIds),
    ]);

    soldProductIds = new Set(
      (productStatusData ?? []).filter((p) => p.status === "sold").map((p) => p.id)
    );
    soldCount = soldProductIds.size;

    // Filter to non-cancelled orders
    const orderIds = [...new Set((orderItemsData ?? []).map((i) => i.order_id).filter(Boolean))];
    if (orderIds.length > 0) {
      const { data: ordersData } = await supabaseAdmin
        .from("orders")
        .select("id")
        .in("id", orderIds)
        .neq("order_status", "order_cancelled")
        .neq("order_status", "order_refunded");

      const validOrderIds = new Set((ordersData ?? []).map((o) => o.id));
      revenue = (orderItemsData ?? [])
        .filter((i) => i.order_id && validOrderIds.has(i.order_id))
        .reduce((sum, i) => sum + (Number(i.price_usd) ?? 0) * (Number(i.quantity) ?? 1), 0);
    }
  }

  // Capital recovery + realized profitability from the shared engine.
  const ds = await loadInvestmentDataset();
  const inv = ds.investments.find((i) => i.key === `batch:${id}`) ?? null;

  // What each sold unit actually brought in (Sales & Tax engine): merchandise
  // after discounts and refunds, then net of processing fees. The listed price
  // includes the embedded pricing buffer, so it overstates the sale.
  const engineById = new Map(ds.items.filter((i) => i.batchId === id).map((i) => [i.id, i]));

  const finalItems = resolvedItems.map((item) => {
    const isSold = item.product_id ? soldProductIds.has(item.product_id) : false;
    const c = engineById.get(item.id);
    const hasSale = isSold && !!c && (c.saleCount > 0 || c.realizedMerchandiseCents !== 0);
    return {
      ...item,
      isSold,
      soldMerchandiseUsd: hasSale ? c!.realizedMerchandiseCents / 100 : null,
      soldFeeAdjustmentUsd: hasSale ? c!.feeAdjustmentCents / 100 : null,
      soldNetProceedsUsd: hasSale ? (c!.netProceedsCents - c!.dispositionRecoveryCents) / 100 : null,
    };
  });

  // Prefer engine figures; keep the list-price sum only as a fallback.
  const sales = inv
    ? {
        merchandiseUsd: [...engineById.values()].reduce((s, i) => s + i.realizedMerchandiseCents, 0) / 100,
        feeAdjustmentUsd: [...engineById.values()].reduce((s, i) => s + i.feeAdjustmentCents, 0) / 100,
        netProceedsUsd: [...engineById.values()].reduce((s, i) => s + i.netProceedsCents - i.dispositionRecoveryCents, 0) / 100,
      }
    : { merchandiseUsd: revenue, feeAdjustmentUsd: 0, netProceedsUsd: revenue };
  const performance = inv ? { inv, reconciliation: reconcileCosts(inv, ds.items.filter((i) => i.batchId === id)) } : null;

  return (
    <>
      <AdminBarServer />
      <InventoryBatchDetailClient
        performance={performance}
        batch={batch}
        items={finalItems}
        defaultItemExpenseUsd={ds.settings.fixedSellingUsd}
        ai={{ enabled: aiConfig().enabled, reason: aiConfig().reason }}
        revenue={sales.netProceedsUsd}
        sales={sales}
        soldCount={soldCount}
        totalCount={productIds.length}
      />
    </>
  );
}
