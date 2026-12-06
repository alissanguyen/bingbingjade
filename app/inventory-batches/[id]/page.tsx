import { notFound, redirect } from "next/navigation";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveFirstImageUrl } from "@/lib/storage";
import { InventoryBatchDetailClient } from "./InventoryBatchDetailClient";
import { requireAdminPage } from "@/app/inventory-investments/_components/guard";
import { loadInvestmentDataset } from "@/lib/inventory-investments/load";
import { reconcileCosts } from "@/lib/inventory-investments/metrics";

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
      .select("id, product_id, assigned_inventory_cost_usd, item_expense_usd, allocation_method, notes, certificate_id, created_at, products(id, name, public_id, sku, slug, images, price_display_usd, sale_price_usd)")
      .eq("batch_id", id)
      .order("created_at"),
  ]);

  if (!batch) notFound();
  if (batch.sourcing_type === "self_sourced_batch") redirect(`/inventory-investments/batches/${id}`);

  // Resolve product thumbnails + public_id
  type RawItem = typeof items extends (infer T)[] | null ? T : never;
  const resolvedItems = await Promise.all(
    (items ?? []).map(async (item: RawItem) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const product = Array.isArray((item as any).products) ? (item as any).products[0] : (item as any).products;
      const imageUrl = product?.images ? await resolveFirstImageUrl(product.images as string[]) : null;
      return {
        ...item,
        productName: product?.name ?? null,
        productPublicId: product?.public_id ?? null,
        productSku: product?.sku ?? null,
        productSlug: product?.slug ?? null,
        productImageUrl: imageUrl,
        listPriceUsd: product?.price_display_usd != null ? Number(product.price_display_usd) : null,
        salePriceUsd: product?.sale_price_usd != null ? Number(product.sale_price_usd) : null,
      };
    })
  );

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

  const finalItems = resolvedItems.map((item) => ({
    ...item,
    isSold: item.product_id ? soldProductIds.has(item.product_id) : false,
  }));

  // Capital recovery + realized profitability from the shared engine.
  const ds = await loadInvestmentDataset();
  const inv = ds.investments.find((i) => i.key === `batch:${id}`) ?? null;
  const performance = inv ? { inv, reconciliation: reconcileCosts(inv, ds.items.filter((i) => i.batchId === id)) } : null;

  return (
    <>
      <AdminBarServer />
      <InventoryBatchDetailClient
        performance={performance}
        batch={batch}
        items={finalItems}
        revenue={revenue}
        soldCount={soldCount}
        totalCount={productIds.length}
      />
    </>
  );
}
