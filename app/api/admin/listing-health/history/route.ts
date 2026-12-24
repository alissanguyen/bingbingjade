/** GET /api/admin/listing-health/history?productId= — lifecycle events for one product. Admin only. */
import type { NextRequest } from "next/server";
import { adminRoute } from "@/lib/listings/http";
import { loadHistory } from "@/lib/listings/health";

export const dynamic = "force-dynamic";

export function GET(req: NextRequest) {
  return adminRoute(async () => ({ events: await loadHistory(req.nextUrl.searchParams.get("productId") ?? "") }));
}
