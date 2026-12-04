import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { generateReport } from "@/lib/sales-report/load";
import { parseReportQuery } from "@/lib/sales-report/query";
import { filterRows, summarize, geoBreakdown } from "@/lib/sales-report/summary";
import { itemizedCsv, summaryCsv, taxBreakdownCsv, taxReviewCsv, csvFilename } from "@/lib/sales-report/csv";
import { periodLabel } from "@/lib/sales-report/dates";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const KINDS = ["itemized", "summary", "tax", "wa", "refunds", "tax-review"] as const;
type Kind = (typeof KINDS)[number];

const FILE_KIND: Record<Kind, string> = {
  itemized: "itemized-sales",
  summary: "financial-summary",
  tax: "tax-summary",
  wa: "washington-transactions",
  refunds: "refunds",
  "tax-review": "tax-treatment-review",
};

// GET /api/admin/sales-report/export?kind=itemized&version=all|excl-zelle&from=…&to=…
// Always exports EVERY matching row (never paginated). Read-only.
export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!session || !isAdmin(session)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const kind = req.nextUrl.searchParams.get("kind") as Kind | null;
  if (!kind || !KINDS.includes(kind)) {
    return NextResponse.json({ error: `kind must be one of: ${KINDS.join(", ")}` }, { status: 400 });
  }

  let parsed;
  try {
    parsed = parseReportQuery(req.nextUrl.searchParams);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
  const { filters, version } = parsed;

  try {
    const report = await generateReport();
    const rows = filterRows(report.rows, filters);
    const period = periodLabel({ from: filters.from ?? null, to: filters.to ?? null });

    let csv: string;
    switch (kind) {
      case "itemized":
        csv = itemizedCsv(rows);
        break;
      case "wa":
        csv = itemizedCsv(rows.filter((r) => ["US", "USA"].includes((r.destination.country ?? "").toUpperCase()) && ["WA", "WASHINGTON"].includes((r.destination.state ?? "").toUpperCase())));
        break;
      case "refunds":
        csv = itemizedCsv(rows.filter((r) => ["refund", "store_credit_refund", "refund_failure", "chargeback", "dispute_reversal"].includes(r.type)));
        break;
      case "summary":
        csv = summaryCsv(summarize(rows), {
          period,
          version: version === "excl-zelle" ? "Excluding Zelle payments" : "All transactions",
          generatedAt: new Date().toISOString(),
          warnings: report.warnings.map((w) => w.message),
        });
        break;
      case "tax":
        csv = taxBreakdownCsv(geoBreakdown(rows));
        break;
      case "tax-review":
        csv = taxReviewCsv(rows);
        break;
    }

    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${csvFilename(FILE_KIND[kind], period, version)}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[sales-report/export] failed:", err);
    return NextResponse.json({ error: "Export failed — see server logs." }, { status: 500 });
  }
}
