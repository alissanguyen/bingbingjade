"use client";

import { useCallback, useEffect, useState } from "react";
import { btnSecondary, Card, Pill } from "@/app/inventory-investments/_components/ui";
import { VIEWS, type HealthView } from "@/lib/listings/types";

interface State {
  enabled: boolean; reason: string | null; stale: boolean;
  latest: { generatedAt: string; summary: { headline: string; summary: string; limitations: string[]; priorities: { title: string; explanation: string; level: "high" | "medium" | "low"; view: HealthView }[] } } | null;
}

/** Optional. Loads the last saved summary; only the button calls the AI. Nothing else on the page depends on it. */
export function AiSummary({ onOpen }: { onOpen: (view: HealthView) => void }) {
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (init?: RequestInit) => {
    try {
      const res = await fetch("/api/admin/listing-health/ai", init);
      const data = await res.json();
      if (res.ok) { setState(data); setError(null); } else setError(data.error ?? "The summary is unavailable.");
    } catch {
      setError("The summary is unavailable right now. Everything else on this page still works.");
    }
  }, []);
  useEffect(() => { void Promise.resolve().then(() => load()); }, [load]);

  async function generate() {
    setBusy(true);
    await load({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force: !!state?.latest }) });
    setBusy(false);
  }

  const latest = state?.latest;
  return (
    <Card
      title="AI summary"
      className="mb-6"
      actions={state?.enabled !== false && <button type="button" className={btnSecondary} disabled={busy || (!state && !error)} onClick={generate}>{busy ? "Writing…" : latest ? "Regenerate" : "Generate summary"}</button>}
    >
      {error && <p className="text-sm text-amber-700 dark:text-amber-400">{error}</p>}
      {state && !state.enabled && !latest && <p className="text-sm text-gray-500 dark:text-gray-400">{state.reason}</p>}
      {state?.enabled && !latest && !error && <p className="text-sm text-gray-500 dark:text-gray-400">Get a plain-language read on the catalog and what to review first.</p>}
      {latest && (
        <div className="space-y-3 text-sm text-gray-700 dark:text-gray-300">
          {latest.summary.headline && <p className="font-medium text-gray-900 dark:text-gray-100">{latest.summary.headline}</p>}
          <p className="max-w-3xl whitespace-pre-line leading-relaxed">{latest.summary.summary}</p>
          {latest.summary.priorities.length > 0 && (
            <ol className="max-w-3xl space-y-2">
              {latest.summary.priorities.map((p, i) => (
                <li key={i}>
                  <span className="font-medium text-gray-900 dark:text-gray-100">{p.title}</span>{" "}
                  <Pill tone={p.level === "high" ? "red" : p.level === "medium" ? "amber" : "gray"}>{p.level}</Pill>
                  <p>{p.explanation} <button type="button" className="text-emerald-600 dark:text-emerald-400 hover:underline" onClick={() => onOpen(p.view)}>Open {VIEWS[p.view].toLowerCase()}</button></p>
                </li>
              ))}
            </ol>
          )}
          {latest.summary.limitations.length > 0 && <p className="max-w-3xl text-xs text-gray-400">{latest.summary.limitations.join(" ")}</p>}
          <p className="text-xs text-gray-400">
            Written {new Date(latest.generatedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}.
            {state?.stale && " The numbers have changed since then."}
          </p>
        </div>
      )}
    </Card>
  );
}
