/**
 * POST /api/admin/listing-health/action
 *   { action, selection: {mode:"ids",ids} | {mode:"filter",filter}, params, preview: true }        → ActionPreview
 *   { action, selection, params, operationId, expected }                                          → ActionResult
 *
 * One request whatever the selection size. Eligibility and protections are
 * re-checked in the database under a row lock; nothing the browser sends can
 * bypass them. Admin only.
 */
import { revalidateTag } from "next/cache";
import type { NextRequest } from "next/server";
import { adminRoute } from "@/lib/listings/http";
import { BadRequestError, parseAction, previewAction, runAction } from "@/lib/listings/health";
import { REVIEW_COUNT_TAG } from "@/lib/listings/review-count";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function POST(req: NextRequest) {
  return adminRoute(async () => {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw new BadRequestError("Invalid request.");
    const { action, selection, params } = parseAction(body);
    if (body.preview === true) return previewAction(action, selection, params);
    const result = await runAction(action, selection, params, { operationId: String(body.operationId ?? ""), actor: "admin", expected: Number(body.expected) || 0 });
    if (result.done > 0) revalidateTag(REVIEW_COUNT_TAG, { expire: 0 });
    return result;
  });
}
