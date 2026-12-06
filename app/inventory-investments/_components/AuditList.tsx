import { fmtDate } from "./ui";

export interface AuditRow {
  id: string;
  action: string;
  previous_value: unknown;
  new_value: unknown;
  metadata: unknown;
  created_at: string;
}

const HIDDEN = new Set(["updated_at", "client_row_id"]);

function changes(prev: unknown, next: unknown): string[] {
  if (!next || typeof next !== "object" || Array.isArray(next)) return [];
  const p = (prev && typeof prev === "object" ? prev : {}) as Record<string, unknown>;
  return Object.entries(next as Record<string, unknown>)
    .filter(([k, v]) => !HIDDEN.has(k) && JSON.stringify(p[k] ?? null) !== JSON.stringify(v ?? null))
    .slice(0, 8)
    .map(([k, v]) => `${k.replace(/_/g, " ")}: ${p[k] === undefined || p[k] === null ? "—" : String(p[k])} → ${v === null || v === undefined ? "—" : typeof v === "object" ? "…" : String(v)}`);
}

/** Change history from audit_logs (before → after, with the admin's reason). */
export function AuditList({ rows }: { rows: AuditRow[] }) {
  if (rows.length === 0) return <p className="text-sm text-gray-400 dark:text-gray-500">No recorded changes yet.</p>;
  return (
    <ul className="space-y-2">
      {rows.map((r) => {
        const reason = r.metadata && typeof r.metadata === "object" ? (r.metadata as Record<string, unknown>).reason : null;
        const diff = changes(r.previous_value, r.new_value);
        return (
          <li key={r.id} className="text-xs border-l-2 border-gray-200 dark:border-gray-700 pl-3">
            <p className="text-gray-700 dark:text-gray-300">
              <span className="font-medium">{r.action.split(".").pop()?.replace(/_/g, " ")}</span>
              <span className="text-gray-400"> · {fmtDate(r.created_at)} {new Date(r.created_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })} · admin</span>
            </p>
            {diff.length > 0 && <p className="text-gray-500 dark:text-gray-400 break-words">{diff.join(" · ")}</p>}
            {typeof reason === "string" && reason && <p className="text-gray-500 dark:text-gray-400 italic">Reason: {reason}</p>}
          </li>
        );
      })}
    </ul>
  );
}
