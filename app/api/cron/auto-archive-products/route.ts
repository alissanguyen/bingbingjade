/**
 * Retired. This job archived anything published for 30+ days, which
 * contradicts Listing Health (app/admin/products/review): listings are
 * reviewed at 60 days and only an admin removes one.
 *
 * It is no longer scheduled in vercel.json. The route stays, doing nothing,
 * so an external scheduler that still calls it can't archive the catalog.
 */
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json({ archived: 0, retired: true });
}
