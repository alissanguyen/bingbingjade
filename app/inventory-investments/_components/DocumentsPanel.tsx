"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { btnSecondary, fmtDate, inputCls } from "./ui";

export interface DocumentRow {
  id: string;
  doc_type: string;
  file_name: string;
  size_bytes: number | null;
  notes: string | null;
  created_at: string;
}

const DOC_TYPES = [
  ["invoice", "Vendor invoice"], ["receipt", "Purchase receipt"], ["payment_confirmation", "Payment confirmation"],
  ["remittance", "Remittance receipt"], ["certificate", "Certificate"], ["customs", "Customs document"],
  ["shipping_invoice", "Shipping invoice"], ["image", "Item image"], ["other", "Other"],
] as const;

/** Private purchase documentation. Files go straight to a private bucket via a signed upload URL. */
export function DocumentsPanel({ entityType, entityId, documents }: { entityType: "item" | "batch" | "trip"; entityId: string; documents: DocumentRow[] }) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [docType, setDocType] = useState("receipt");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/inventory-investments/documents", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entity_type: entityType, entity_id: entityId, file_name: file.name, content_type: file.type, size_bytes: file.size, doc_type: docType }),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "Upload failed."); return; }
      const put = await fetch(data.uploadUrl, { method: "PUT", headers: { "Content-Type": file.type }, body: file });
      if (!put.ok) {
        await fetch(`/api/admin/inventory-investments/documents/${data.document.id}`, { method: "DELETE" });
        setError("Upload to storage failed — nothing was saved.");
        return;
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    try {
      await fetch(`/api/admin/inventory-investments/documents/${id}`, { method: "DELETE" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <select value={docType} onChange={(e) => setDocType(e.target.value)} className={`${inputCls} w-auto`}>
          {DOC_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <button className={btnSecondary} disabled={busy} onClick={() => fileRef.current?.click()}>{busy ? "Uploading…" : "Upload file"}</button>
        <input ref={fileRef} type="file" className="hidden" accept=".pdf,image/*,.csv,.xlsx,.docx" onChange={upload} />
        <span className="text-xs text-gray-400">Private, admin-only. PDF, image, CSV, XLSX or DOCX up to 25 MB.</span>
      </div>
      {error && <p className="text-xs text-red-500">{error}</p>}
      {documents.length === 0 ? (
        <p className="text-sm text-gray-400 dark:text-gray-500">No documents attached.</p>
      ) : (
        <ul className="divide-y divide-gray-100 dark:divide-gray-800">
          {documents.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-3 py-2 text-sm">
              <a href={`/api/admin/inventory-investments/documents/${d.id}`} target="_blank" rel="noreferrer" className="min-w-0 hover:underline">
                <span className="block text-gray-900 dark:text-gray-100 truncate">{d.file_name}</span>
                <span className="block text-xs text-gray-400">{DOC_TYPES.find(([v]) => v === d.doc_type)?.[1] ?? d.doc_type} · {fmtDate(d.created_at)}{d.size_bytes ? ` · ${Math.ceil(d.size_bytes / 1024)} KB` : ""}</span>
              </a>
              <button className="text-xs text-gray-400 hover:text-red-500" disabled={busy} onClick={() => remove(d.id)}>Remove</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
