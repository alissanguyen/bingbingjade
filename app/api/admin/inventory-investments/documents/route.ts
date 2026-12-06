/**
 * POST /api/admin/inventory-investments/documents
 *   { entity_type: "item"|"batch"|"trip", entity_id, file_name, content_type, size_bytes, doc_type?, notes? }
 *   → creates the document row and returns a short-lived signed upload URL
 *     for the private `inventory-documents` bucket. The browser uploads the
 *     file straight to storage (no file bytes pass through this route).
 *
 * Documents are never public: the bucket is private and downloads go
 * through GET /documents/[id], which re-checks admin and issues a
 * 5-minute signed URL.
 */
import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { auditInventory } from "@/lib/inventory-investments/service";

export const dynamic = "force-dynamic";

const INVENTORY_DOCUMENTS_BUCKET = "inventory-documents";
const MAX_BYTES = 25 * 1024 * 1024;
const ALLOWED_TYPES = /^(application\/pdf|image\/(jpeg|png|webp|heic|heif)|text\/csv|application\/vnd\.openxmlformats-officedocument\.(spreadsheetml\.sheet|wordprocessingml\.document))$/;
const DOC_TYPES = ["invoice", "receipt", "payment_confirmation", "remittance", "certificate", "customs", "shipping_invoice", "image", "other"];
const ENTITY_TABLE: Record<string, string> = { item: "inventory_batch_items", batch: "inventory_batches", trip: "sourcing_trips" };

export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const entityType = String(body.entity_type ?? "");
  const entityId = String(body.entity_id ?? "");
  const fileName = String(body.file_name ?? "").trim();
  const contentType = String(body.content_type ?? "");
  const size = Number(body.size_bytes ?? 0);
  const docType = DOC_TYPES.includes(String(body.doc_type)) ? String(body.doc_type) : "other";

  if (!ENTITY_TABLE[entityType]) return NextResponse.json({ error: "Invalid entity type." }, { status: 400 });
  if (!fileName) return NextResponse.json({ error: "File name is required." }, { status: 400 });
  if (!ALLOWED_TYPES.test(contentType)) return NextResponse.json({ error: "Upload a PDF, image, CSV, XLSX or DOCX file." }, { status: 400 });
  if (!Number.isFinite(size) || size <= 0 || size > MAX_BYTES) return NextResponse.json({ error: "Files must be under 25 MB." }, { status: 400 });

  const { data: entity } = await supabaseAdmin.from(ENTITY_TABLE[entityType]).select("id").eq("id", entityId).maybeSingle();
  if (!entity) return NextResponse.json({ error: "Record not found." }, { status: 404 });

  const safeName = fileName.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-100);
  const path = `${entityType}/${entityId}/${randomUUID()}-${safeName}`;
  const { data: signed, error: signErr } = await supabaseAdmin.storage.from(INVENTORY_DOCUMENTS_BUCKET).createSignedUploadUrl(path);
  if (signErr || !signed) return NextResponse.json({ error: "Could not prepare upload — is the inventory-documents bucket created (migration_134)?" }, { status: 500 });

  const { data: doc, error } = await supabaseAdmin
    .from("inventory_documents")
    .insert({
      entity_type: entityType, entity_id: entityId, doc_type: docType, storage_path: path, file_name: fileName.slice(0, 200),
      content_type: contentType, size_bytes: size, notes: typeof body.notes === "string" ? body.notes.trim() || null : null,
    })
    .select("*")
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await auditInventory("inventory_document.added", `inventory_${entityType}`, entityId, null, { id: doc.id, file_name: doc.file_name, doc_type: docType });
  return NextResponse.json({ document: doc, uploadUrl: signed.signedUrl }, { status: 201 });
}
