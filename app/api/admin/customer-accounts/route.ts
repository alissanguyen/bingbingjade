import { NextRequest } from "next/server";
import { accountSummaryCounts, adminJson, listAccountOverview, requireCustomerAccountAdmin, type OverviewQuery } from "@/lib/customer-platform/admin";

export const dynamic = "force-dynamic";

// GET /api/admin/customer-accounts — accounts & lifetime spend (admin only).
export async function GET(req: NextRequest) {
  const denied = await requireCustomerAccountAdmin(req, { mutation: false });
  if (denied) return denied;
  const sp = req.nextUrl.searchParams;
  const pick = <T extends string>(v: string | null, allowed: readonly T[]): T | "" => (allowed.includes(v as T) ? (v as T) : "");
  const query: OverviewQuery = {
    search: sp.get("search") ?? "",
    activated: pick(sp.get("activated"), ["yes", "no"] as const),
    purchases: pick(sp.get("purchases"), ["with", "without"] as const),
    accountStatus: pick(sp.get("account_status"), ["active", "restricted", "closed"] as const),
    sort: sp.get("sort") ?? "net_desc",
    page: Number.parseInt(sp.get("page") ?? "1", 10) || 1,
    pageSize: 50,
  };
  try {
    const [list, counts] = await Promise.all([listAccountOverview(query), sp.get("counts") === "1" ? accountSummaryCounts() : Promise.resolve(null)]);
    return adminJson({ ...list, counts });
  } catch {
    return adminJson({ error: "Could not load accounts. Has migration 146 been applied?" }, 500);
  }
}
