import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { generateReport } from "@/lib/sales-report/load";
import { parseReportQuery } from "@/lib/sales-report/query";
import { filterRows, summarize, geoBreakdown, filterOptions } from "@/lib/sales-report/summary";
import type { ReportRow } from "@/lib/sales-report/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const SORTABLE: Record<string, (r: ReportRow) => string | number | null> = {
  transactionDate: (r) => r.transactionDate,
  orderNumber: (r) => (r.orderNumber ? Number(r.orderNumber.replace(/\D/g, "")) || r.orderNumber : null),
  type: (r) => r.type,
  paymentMethod: (r) => r.paymentMethod,
  location: (r) => r.location,
  revenueExTax: (r) => r.revenueExTax,
  salesTax: (r) => r.salesTax,
  totalInclTax: (r) => r.totalInclTax,
  paymentIn: (r) => r.paymentIn,
  netProcessingFee: (r) => r.netProcessingFee,
  netCash: (r) => r.netCash,
};

// GET /api/admin/sales-report — dashboard data: summary metrics, geographic
// breakdown, refund/dispute summary, completeness warnings and ONE PAGE of
// transaction rows. Exports use /export, which is never paginated.
export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!session || !isAdmin(session)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let parsed;
  try {
    parsed = parseReportQuery(req.nextUrl.searchParams);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }

  const sp = req.nextUrl.searchParams;
  const page = Math.max(1, Number(sp.get("page") ?? 1) || 1);
  const pageSize = Math.min(200, Math.max(10, Number(sp.get("pageSize") ?? 50) || 50));
  const sortKey = SORTABLE[sp.get("sort") ?? ""] ? (sp.get("sort") as string) : "transactionDate";
  const dir = sp.get("dir") === "asc" ? 1 : -1;

  try {
    const report = await generateReport();
    const rows = filterRows(report.rows, parsed.filters);

    // Summary/geo are computed on the filters WITHOUT the free-text search,
    // so typing in the table's search box doesn't change the financial totals.
    const totalsRows = parsed.filters.q ? filterRows(report.rows, { ...parsed.filters, q: null }) : rows;
    const summary = summarize(totalsRows);
    const geo = geoBreakdown(totalsRows);

    const pick = SORTABLE[sortKey];
    const sorted = [...rows].sort((a, b) => {
      const av = pick(a), bv = pick(b);
      if (av === bv) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      return (av < bv ? -1 : 1) * dir;
    });

    const refundSummary = {
      refunds: totalsRows.filter((r) => r.type === "refund").length,
      storeCreditRefunds: totalsRows.filter((r) => r.type === "store_credit_refund").length,
      chargebacks: totalsRows.filter((r) => r.type === "chargeback").length,
      disputeReversals: totalsRows.filter((r) => r.type === "dispute_reversal").length,
      undatedRefunds: report.rows.filter((r) => !r.transactionDate && (r.type === "refund" || r.type === "store_credit_refund")).length,
    };

    return NextResponse.json({
      summary,
      geo,
      refundSummary,
      warnings: report.warnings,
      flaggedRows: totalsRows.filter((r) => r.flags.length > 0).length,
      syncInfo: report.syncInfo,
      stripeCacheAvailable: report.stripeCacheAvailable,
      filterOptions: filterOptions(report.rows),
      total: rows.length,
      page,
      pageSize,
      rows: sorted.slice((page - 1) * pageSize, page * pageSize),
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[sales-report] generation failed:", err);
    return NextResponse.json({ error: "Report generation failed — see server logs." }, { status: 500 });
  }
}
