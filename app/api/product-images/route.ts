/**
 * /api/product-images — background product-image uploads (see lib/product-images/server.ts).
 *
 * POST { action: "slot", sessionId, imageId, context, productId?, kind: "source"|"raw", revision, displayOrder?, crop?, logoPlacement? }
 *   → { signedUrl, path, bucket }  browser PUTs the bytes straight to Storage
 * POST { action: "raw-done", imageId }
 * POST { action: "process", imageId, revision, sourcePath, logoPlacement, category }
 *   → { wmPath, revision }  watermarked with the existing sharp pipeline
 * POST { action: "remove", imageId }
 * POST { action: "discard", sessionId }   drop a whole unsaved session (incl. raw originals)
 * POST { action: "clean-sources", wmPaths } → { sources: { [wmPath]: sourcePath } }
 *   the clean original behind each published image (re-crop / re-apply logo on /edit)
 * GET  ?session=<id>  → { rows }  for draft recovery
 * GET  ?session=<id>&raw=1 → { files: [{ id, url }] }  signed downloads of the
 *      session's untouched originals (restoring a listing on another device)
 *
 * Auth: any logged-in admin / partner / catalog contributor, same as
 * /api/upload-image. Service-role access stays on the server; the browser
 * only ever receives single-use signed upload URLs.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser } from "@/lib/approved-auth";
import {
  getCleanSources,
  getRawDownloadUrls,
  getSessionRows,
  markRawUploaded,
  processImage,
  removeImages,
  requestUploadSlot,
} from "@/lib/product-images/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60; // sharp on a large source can take a few seconds

function out(r: { ok: boolean; status?: number; error?: string } & Record<string, unknown>) {
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status ?? 500 });
  const { ok: _ok, ...rest } = r;
  void _ok;
  return NextResponse.json(rest);
}

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const sessionId = req.nextUrl.searchParams.get("session") ?? "";
  if (req.nextUrl.searchParams.get("raw") === "1") return out(await getRawDownloadUrls(session, sessionId));
  return out(await getSessionRows(session, sessionId));
}

export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }

  switch (body.action) {
    case "slot":
      return out(await requestUploadSlot(session, {
        sessionId: String(body.sessionId ?? ""),
        imageId: String(body.imageId ?? ""),
        context: body.context as "add" | "edit",
        productId: (body.productId as string | null | undefined) ?? null,
        kind: body.kind === "raw" ? "raw" : "source",
        revision: Number(body.revision),
        displayOrder: typeof body.displayOrder === "number" ? body.displayOrder : undefined,
        crop: (body.crop as Record<string, unknown> | null | undefined),
        logoPlacement: body.logoPlacement as never,
      }));
    case "raw-done":
      return out(await markRawUploaded(session, String(body.imageId ?? "")));
    case "process":
      return out(await processImage(session, {
        imageId: String(body.imageId ?? ""),
        revision: Number(body.revision),
        sourcePath: String(body.sourcePath ?? ""),
        logoPlacement: body.logoPlacement as never,
        category: typeof body.category === "string" ? body.category : "",
      }));
    case "remove":
      return out(await removeImages(session, { imageId: String(body.imageId ?? "") }));
    case "discard":
      return out(await removeImages(session, { sessionId: String(body.sessionId ?? "") }, { includeRaw: true }));
    case "clean-sources":
      return out(await getCleanSources(session, body.wmPaths));
    default:
      return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }
}
