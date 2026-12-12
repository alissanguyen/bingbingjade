/**
 * /api/listing-drafts — unsaved Add Product listings, shared across the
 * devices of one login (see lib/listing-drafts/server.ts, migration_141).
 *
 * GET    ?key=add|employee-add            → { drafts }  newest first, open, ≤ 7 days
 * PUT    { key, sessionId, device, meta } → { saved }
 * DELETE { sessionId, reason: "discarded"|"empty" }
 *
 * Auth: the same logins that can upload listing images. Each login only
 * ever sees and changes its own drafts.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser } from "@/lib/approved-auth";
import { closeDraft, listDrafts, saveDraft } from "@/lib/listing-drafts/server";

export const dynamic = "force-dynamic";

function out(r: { ok: boolean; status?: number; error?: string } & Record<string, unknown>) {
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status ?? 500 });
  const { ok: _ok, ...rest } = r;
  void _ok;
  return NextResponse.json(rest, { headers: { "Cache-Control": "no-store" } });
}

async function body(req: NextRequest): Promise<Record<string, unknown> | null> {
  try {
    const b = await req.json();
    return b && typeof b === "object" ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return out(await listDrafts(session, req.nextUrl.searchParams.get("key")));
}

export async function PUT(req: NextRequest) {
  const session = await getSessionUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const b = await body(req);
  if (!b) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  return out(await saveDraft(session, { key: b.key, sessionId: b.sessionId, device: b.device, meta: b.meta }));
}

export async function DELETE(req: NextRequest) {
  const session = await getSessionUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const b = await body(req);
  if (!b) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  return out(await closeDraft(session, b.sessionId, b.reason === "empty" ? "empty" : "discarded"));
}
