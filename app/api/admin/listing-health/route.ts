/**
 * GET /api/admin/listing-health?view=due&page=1&sort=…&category=…&q=… → { total, rows, pageSize }
 * GET /api/admin/listing-health?metrics=1                              → HealthMetrics
 * Admin only. Read only.
 */
import type { NextRequest } from "next/server";
import { adminRoute } from "@/lib/listings/http";
import { loadMetrics, loadPage, PAGE_SIZE, parseFilter, parseSort } from "@/lib/listings/health";

export const dynamic = "force-dynamic";

export function GET(req: NextRequest) {
  return adminRoute(async () => {
    const p = Object.fromEntries(req.nextUrl.searchParams);
    if (p.metrics) return loadMetrics();
    const filter = parseFilter(p);
    const page = Math.max(1, Math.floor(Number(p.page)) || 1);
    return { ...(await loadPage(filter, parseSort(p.sort, filter.view), page)), pageSize: PAGE_SIZE };
  });
}
