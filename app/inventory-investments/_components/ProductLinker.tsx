"use client";

import { useEffect, useState } from "react";
import { btnDanger, btnSecondary, fmtCents, inputCls, Pill } from "./ui";

interface Result {
  id: string;
  name: string;
  public_id: string | null;
  sku: string | null;
  status: string | null;
  is_published: boolean | null;
  price_usd: number | null;
  image_url: string | null;
  linked_inventory_code: string | null;
}

/**
 * Search existing products and link one to an inventory unit. Products that
 * already back another investment are shown but can't be picked — the same
 * physical piece must never carry two acquisition costs.
 */
export function ProductLinker({ onLink, currentProductId, onUnlink, busy }: {
  onLink: (productId: string) => void;
  onUnlink?: (reason: string) => void;
  currentProductId: string | null;
  busy?: boolean;
}) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Result[]>([]);
  const [loading, setLoading] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [reason, setReason] = useState("");

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setResults([]); return; }
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/admin/inventory-investments/product-search?q=${encodeURIComponent(term)}`, { signal: ctrl.signal });
        const data = await res.json();
        setResults(data.products ?? []);
      } catch { /* aborted */ } finally { setLoading(false); }
    }, 300);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [q]);

  return (
    <div className="space-y-3">
      {currentProductId && onUnlink && (
        confirmUnlink ? (
          <div className="rounded-lg border border-red-200 dark:border-red-900 p-3 space-y-2">
            <p className="text-xs text-gray-600 dark:text-gray-300">Unlinking removes this listing&apos;s sales from this investment&apos;s numbers. The product itself isn&apos;t changed.</p>
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (kept in the audit log)" className={inputCls} />
            <div className="flex gap-2">
              <button className={btnDanger} disabled={busy} onClick={() => { onUnlink(reason); setConfirmUnlink(false); setReason(""); }}>Unlink product</button>
              <button className={btnSecondary} onClick={() => setConfirmUnlink(false)}>Cancel</button>
            </div>
          </div>
        ) : (
          <button className={btnDanger} onClick={() => setConfirmUnlink(true)}>Unlink / correct product…</button>
        )
      )}
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={currentProductId ? "Search to link a different product…" : "Search products by name, SKU, public ID or certificate…"} className={inputCls} />
      {loading && <p className="text-xs text-gray-400">Searching…</p>}
      {results.length > 0 && (
        <ul className="divide-y divide-gray-100 dark:divide-gray-800 rounded-lg border border-gray-200 dark:border-gray-800 max-h-72 overflow-y-auto">
          {results.map((p) => {
            const taken = !!p.linked_inventory_code && p.id !== currentProductId;
            return (
              <li key={p.id} className="flex items-center gap-3 px-3 py-2">
                {p.image_url ? <img src={p.image_url} alt="" className="w-10 h-10 rounded object-cover" /> : <span className="w-10 h-10 rounded bg-gray-100 dark:bg-gray-800" />}
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-gray-900 dark:text-gray-100 truncate">{p.name}</p>
                  <p className="text-xs text-gray-400">{p.public_id ?? p.sku} · {p.status}{p.is_published === false ? " (draft)" : ""} · {p.price_usd !== null ? fmtCents(Math.round(p.price_usd * 100)) : "no price"}</p>
                </div>
                {p.id === currentProductId ? <Pill tone="emerald">Linked</Pill>
                  : taken ? <Pill tone="amber" title="Already backs another inventory record">{p.linked_inventory_code}</Pill>
                  : <button className={btnSecondary} disabled={busy} onClick={() => { onLink(p.id); setQ(""); setResults([]); }}>Link</button>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
