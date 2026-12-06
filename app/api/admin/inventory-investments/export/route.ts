/**
 * GET /api/admin/inventory-investments/export?kind=items|investments|template[&basis=received|purchase|listed]
 *
 * CSV downloads for reconciliation: per-unit costs (original currency,
 * historical rate, USD cost, landed cost, sale outcome) or per-investment
 * performance. `template` is the bulk-import template.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { loadInvestmentDataset } from "@/lib/inventory-investments/load";
import { importTemplateCsv, investmentsCsv, itemsCsv } from "@/lib/inventory-investments/csv";
import { isBreakEvenBasis } from "@/lib/inventory-investments/recovery";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const kind = req.nextUrl.searchParams.get("kind") ?? "items";
  const includeArchived = req.nextUrl.searchParams.get("archived") === "1";
  let body: string;
  let name: string;
  if (kind === "template") {
    body = importTemplateCsv();
    name = "inventory-import-template.csv";
  } else {
    const ds = await loadInvestmentDataset();
    const today = ds.today;
    if (kind === "investments") {
      const basisParam = req.nextUrl.searchParams.get("basis");
      body = investmentsCsv(ds.investments.filter((i) => includeArchived || !i.archived), isBreakEvenBasis(basisParam) ? basisParam : "received");
      name = `inventory-investments-${today}.csv`;
    } else {
      body = itemsCsv(ds.items.filter((i) => includeArchived || !i.archived));
      name = `inventory-units-${today}.csv`;
    }
  }
  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    },
  });
}
