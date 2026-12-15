"use client";

import { useCallback, useEffect, useState } from "react";

type StaffSessionRow = {
  id: string;
  staff_type: "admin" | "approved";
  user_agent: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
  approved_users: { id: string; full_name: string; role: string } | null;
};

const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Admin: active staff sign-ins, with per-session, per-person and global revoke. */
export function StaffSessionsPanel() {
  const [rows, setRows] = useState<StaffSessionRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/staff-sessions", { cache: "no-store" });
    const data = (await res.json().catch(() => ({}))) as { sessions?: StaffSessionRow[]; error?: string };
    if (!res.ok) { setMessage(data.error ?? "Could not load sessions."); return; }
    setRows(data.sessions ?? []);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function act(payload: Record<string, unknown>, confirmText: string) {
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/staff-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as { revoked?: number; error?: string };
      setMessage(res.ok ? `Signed out ${data.revoked ?? 0} session(s).` : data.error ?? "Failed.");
      await load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mb-10 rounded-xl border border-gray-200 dark:border-gray-700 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Active staff sign-ins</h2>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Changing a password, suspending or deactivating an account signs that person out everywhere automatically.
          </p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => act({ action: "revoke_all", keepCurrent: true }, "Sign out every staff session except this one?")}
          className="rounded-lg border border-red-300 px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:text-red-400"
        >
          Sign out all other sessions
        </button>
      </div>
      {message && <p role="status" className="mt-3 text-sm text-gray-700 dark:text-gray-300">{message}</p>}
      {rows === null ? (
        <p className="mt-4 text-sm text-gray-400">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="mt-4 text-sm text-gray-400">No active sessions.</p>
      ) : (
        <ul className="mt-4 divide-y divide-gray-100 dark:divide-gray-800">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <div>
                <span className="font-medium text-gray-900 dark:text-gray-100">
                  {r.staff_type === "admin" ? "Admin" : r.approved_users?.full_name ?? "Staff"}
                </span>
                {r.approved_users && <span className="ml-1 text-gray-400">({r.approved_users.role === "partner" ? "partner" : "employee"})</span>}
                {r.current && <span className="ml-2 rounded bg-emerald-100 px-1.5 py-0.5 text-xs text-emerald-800">this browser</span>}
                <div className="text-xs text-gray-500">
                  {r.user_agent ?? "Unknown browser"} · signed in {fmt(r.created_at)} · last active {fmt(r.last_seen_at)}
                </div>
              </div>
              <div className="flex gap-2">
                {!r.current && (
                  <button type="button" disabled={busy} onClick={() => act({ action: "revoke", id: r.id }, "Sign out this session?")}
                    className="rounded border border-gray-300 px-2 py-1 text-xs hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600">
                    Sign out
                  </button>
                )}
                {r.approved_users && (
                  <button type="button" disabled={busy} onClick={() => act({ action: "revoke_user", userId: r.approved_users!.id }, `Sign out every session of ${r.approved_users!.full_name}?`)}
                    className="rounded border border-gray-300 px-2 py-1 text-xs hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600">
                    Sign out everywhere
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
