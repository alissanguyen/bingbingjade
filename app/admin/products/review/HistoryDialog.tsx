"use client";

import { useEffect, useState } from "react";
import { btnSecondary } from "@/app/inventory-investments/_components/ui";
import { DELIST_REASONS, type DelistReason } from "@/lib/listings/types";

interface Event { id: string; action: string; reason: string | null; note: string | null; actor: string; bulk_operation_id: string | null; created_at: string }

const LABEL: Record<string, string> = {
  confirm: "Availability confirmed", delist: "Delisted", relist: "Relisted", snooze: "Review snoozed", exempt: "Exempted from review",
  unexempt: "Exemption removed", refresh: "Placement refreshed", snooze_refresh: "Refresh reminder snoozed", mark_sold: "Marked sold",
};

export function HistoryDialog({ productId, name, onClose }: { productId: string; name: string; onClose: () => void }) {
  const [events, setEvents] = useState<Event[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/admin/listing-health/history?productId=${productId}`)
      .then(async (r) => { if (!r.ok) throw new Error(); return r.json(); })
      .then((d) => { if (live) setEvents(d.events); })
      .catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [productId]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={`History of ${name}`} className="w-full sm:max-w-md max-h-[80vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-white dark:bg-gray-900 p-5 shadow-xl">
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">History</h2>
        <p className="text-sm text-gray-500 dark:text-gray-400 line-clamp-1">{name}</p>
        <div className="mt-4 space-y-3 text-sm text-gray-700 dark:text-gray-300">
          {error && <p className="text-red-600 dark:text-red-400">Couldn&apos;t load the history.</p>}
          {!error && !events && <p className="text-gray-400">Loading…</p>}
          {events?.length === 0 && <p className="text-gray-500 dark:text-gray-400">No review activity yet.</p>}
          {events?.map((e) => (
            <div key={e.id}>
              <p className="font-medium text-gray-900 dark:text-gray-100">{LABEL[e.action] ?? e.action}</p>
              {e.reason && <p>{DELIST_REASONS[e.reason as DelistReason] ?? e.reason}</p>}
              {e.note && <p className="whitespace-pre-line">{e.note}</p>}
              <p className="text-xs text-gray-400">{new Date(e.created_at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })} by {e.actor}</p>
            </div>
          ))}
        </div>
        <div className="mt-4 flex justify-end"><button type="button" className={btnSecondary} onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}
