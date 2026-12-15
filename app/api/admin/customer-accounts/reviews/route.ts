import { NextRequest } from "next/server";
import { adminJson, listAccountRequests, listLinkReviews, requireCustomerAccountAdmin } from "@/lib/customer-platform/admin";

export const dynamic = "force-dynamic";

// GET /api/admin/customer-accounts/reviews — identity reviews + customer requests.
export async function GET(req: NextRequest) {
  const denied = await requireCustomerAccountAdmin(req, { mutation: false });
  if (denied) return denied;
  const status = req.nextUrl.searchParams.get("status") === "all" ? "all" : "open";
  const [reviews, requests] = await Promise.all([listLinkReviews(status), listAccountRequests(status)]);
  return adminJson({ reviews, requests });
}
