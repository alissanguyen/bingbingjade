/**
 * GET    /api/admin/inventory-investments/documents/[id] — redirect to a 5-minute signed download URL.
 * DELETE /api/admin/inventory-investments/documents/[id] — remove the file and its record.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { auditInventory } from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

const BUCKET = "inventory-documents";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const { data: doc } = await supabaseAdmin.from("inventory_documents").select("storage_path, file_name").eq("id", id).maybeSingle();
  if (!doc) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const { data } = await supabaseAdmin.storage.from(BUCKET).createSignedUrl(doc.storage_path, 300, { download: doc.file_name });
  if (!data?.signedUrl) return NextResponse.json({ error: "File missing from storage (upload may not have finished)." }, { status: 404 });
  const res = NextResponse.redirect(data.signedUrl);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const { data: doc } = await supabaseAdmin.from("inventory_documents").select("*").eq("id", id).maybeSingle();
  if (!doc) return NextResponse.json({ error: "Not found." }, { status: 404 });
  await supabaseAdmin.storage.from(BUCKET).remove([doc.storage_path]);
  const { error } = await supabaseAdmin.from("inventory_documents").delete().eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("inventory_document.removed", `inventory_${doc.entity_type}`, doc.entity_id, { id: doc.id, file_name: doc.file_name }, null);
  return NextResponse.json({ ok: true });
}
