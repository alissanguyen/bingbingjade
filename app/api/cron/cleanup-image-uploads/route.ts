import { NextRequest, NextResponse } from "next/server";
import { cleanupAbandonedUploads } from "@/lib/product-images/server";

// GET /api/cron/cleanup-image-uploads — daily (vercel.json).
// Expires upload sessions untouched for IMAGE_UPLOAD_SESSION_TTL_HOURS
// (default 72) and deletes their files — only files no product or product
// option references, so published images can never be removed. Idempotent.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ttl = Number(process.env.IMAGE_UPLOAD_SESSION_TTL_HOURS) || 72;
  const result = await cleanupAbandonedUploads(Math.max(24, ttl));
  return NextResponse.json({ ttlHours: Math.max(24, ttl), ...result });
}
