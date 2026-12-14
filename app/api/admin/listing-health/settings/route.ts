/** GET / PUT /api/admin/listing-health/settings — review policy. Admin only. */
import type { NextRequest } from "next/server";
import { adminRoute } from "@/lib/listings/http";
import { BadRequestError, loadSettings, parseSettings, saveSettings } from "@/lib/listings/health";

export const dynamic = "force-dynamic";

export function GET() {
  return adminRoute(loadSettings);
}

export function PUT(req: NextRequest) {
  return adminRoute(async () => {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) throw new BadRequestError("Invalid request.");
    await saveSettings(parseSettings(body));
    return loadSettings();
  });
}
