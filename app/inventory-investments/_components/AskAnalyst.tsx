"use client";

import { useState } from "react";
import Link from "next/link";
import { METRIC_DEFINITIONS, type MetricId } from "@/lib/inventory-investments/metric-definitions";
import { Card, Pill, btnPrimary, inputCls } from "./ui";

const SUGGESTED = [
  "How well is my inventory performing?",
  "How much money is tied up in unsold inventory?",
  "How much money is tied up in unlisted inventory?",
  "Why is my reported gross margin so high?",
  "Which batches performed the best?",
  "Which batches are struggling?",
  "Which products should I promote next?",
  "Which jade categories generate the highest profit margins?",
  "Which jade categories recover capital the fastest?",
  "Is self-sourced inventory performing better than supplier batches?",
  "Was my overseas sourcing trip financially successful?",
  "What operational bottlenecks are slowing inventory sales?",
  "How has my inventory performance changed this quarter?",
  "Should I focus on selling existing inventory before purchasing more?",
  "Am I buying too much inventory?",
  "Explain these financial metrics like I'm a beginner.",
];

interface AnswerResult {
  answer: { answer: string; metric_ids: MetricId[]; entity_refs: string[]; scope: string; period: string; limitations: string[]; data_needed: string[] };
  entities: Record<string, { name: string; href: string | null }>;
  tools_used: string[];
  as_of: string;
}
interface Turn { question: string; result?: AnswerResult; error?: string; cached?: boolean; rejected?: number }

/** "Ask your inventory analyst" — read-only Q&A grounded in the app's analytics. */
export function AskAnalyst({ enabled, disabledReason }: { enabled: boolean; disabledReason: string | null }) {
  const [q, setQ] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);

  async function ask(question: string) {
    const text = question.trim();
    if (busy || text.length < 3) return;
    setBusy(true);
    setQ("");
    setTurns((t) => [{ question: text }, ...t]);
    try {
      const res = await fetch("/api/admin/inventory-investments/ai/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: text }) });
      const data = await res.json();
      setTurns((t) => t.map((x, i) => (i === 0 ? (res.ok ? { ...x, result: data.answer.result, cached: data.cached, rejected: data.answer.rejected_claims } : { ...x, error: data.error ?? "The analyst couldn't answer." }) : x)));
    } catch {
      setTurns((t) => t.map((x, i) => (i === 0 ? { ...x, error: "Couldn't reach the analyst." } : x)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={<span className="flex items-center gap-2">Ask Your Inventory Analyst<Pill tone="violet">AI</Pill></span>}>
      {!enabled ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">Unavailable: {disabledReason}</p>
      ) : (
        <div className="space-y-4">
          <form onSubmit={(e) => { e.preventDefault(); void ask(q); }} className="flex gap-2">
            <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={500} placeholder="Ask anything about your inventory, e.g. which batches are slow to sell?" className={inputCls} aria-label="Question" />
            <button type="submit" className={btnPrimary} disabled={busy || q.trim().length < 3}>{busy ? "Thinking…" : "Ask"}</button>
          </form>
          <div className="flex flex-wrap gap-1.5">
            {SUGGESTED.map((s) => (
              <button key={s} disabled={busy} onClick={() => void ask(s)} className="rounded-full border border-gray-200 dark:border-gray-700 px-2.5 py-1 text-xs text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">{s}</button>
            ))}
          </div>
          <p className="text-[11px] text-gray-400">Answers use only figures calculated by the app, through read-only lookups. The analyst can&apos;t see customer details or change anything. It can&apos;t judge cash on hand or affordability: those need data this app doesn&apos;t hold.</p>

          {turns.map((t, i) => (
            <div key={turns.length - i} className="border-t border-gray-100 dark:border-gray-800 pt-3">
              <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{t.question}</p>
              {!t.result && !t.error && <p className="text-sm text-gray-400 mt-1 animate-pulse">Looking up your figures…</p>}
              {t.error && <p className="text-sm text-red-500 mt-1">{t.error}</p>}
              {t.result && (
                <div className="mt-1.5 space-y-2">
                  <div className="space-y-2 text-sm text-gray-700 dark:text-gray-300 leading-relaxed">
                    {t.result.answer.answer.split(/\n{2,}/).map((p, k) => <p key={k}>{p}</p>)}
                  </div>
                  {t.result.answer.data_needed.length > 0 && (
                    <div className="rounded-lg bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
                      To answer fully, the analyst would need: {t.result.answer.data_needed.join("; ")}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {t.result.answer.metric_ids.map((m) => <Pill key={m} title={METRIC_DEFINITIONS[m]?.plain}>{METRIC_DEFINITIONS[m]?.label ?? m}</Pill>)}
                    {t.result.answer.entity_refs.map((r) => {
                      const e = t.result!.entities[r];
                      return e?.href ? <Link key={r} href={e.href} className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">{e.name}</Link> : null;
                    })}
                  </div>
                  <p className="text-[11px] text-gray-400">
                    Scope: {t.result.answer.scope || "portfolio"} · Period: {t.result.answer.period || "lifetime"} · Data as of {t.result.as_of}
                    {t.cached ? " · reused earlier answer (data unchanged)" : ""}
                    {t.rejected ? ` · ${t.rejected} unverified statement${t.rejected === 1 ? "" : "s"} removed` : ""}
                  </p>
                  {t.result.answer.limitations.length > 0 && (
                    <ul className="list-disc pl-4 text-[11px] text-gray-500 dark:text-gray-400 space-y-0.5">{t.result.answer.limitations.map((l, k) => <li key={k}>{l}</li>)}</ul>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
