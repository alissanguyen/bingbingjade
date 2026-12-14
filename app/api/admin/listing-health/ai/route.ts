/**
 * GET  /api/admin/listing-health/ai            → latest stored summary (never calls the model)
 * POST /api/admin/listing-health/ai { force? } → generate, or reuse when the numbers haven't changed
 * Admin only. Read-only for all business data.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { aiErrorResponse } from "@/lib/inventory-investments/ai/http";
import { NotInstalledError } from "@/lib/listings/health";
import { generateSummary, summaryState } from "@/lib/listings/ai";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

async function run(fn: () => Promise<unknown>) {
  if (!isAdmin(await getSessionUser())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await fn());
  } catch (e) {
    if (e instanceof NotInstalledError) return NextResponse.json({ error: e.message }, { status: 503 });
    return aiErrorResponse(e);
  }
}

export const GET = () => run(summaryState);
export const POST = (req: NextRequest) => run(async () => generateSummary((await req.json().catch(() => null))?.force === true));
