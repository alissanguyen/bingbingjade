"use client";

import Link from "next/link";
import { useState } from "react";
import {
  CATALOG_CATEGORIES, CATALOG_COLORS, CATALOG_TEXTURES, CATEGORY_LABELS, COLOR_LABELS, COLOR_SWATCHES,
} from "@/lib/catalog/taxonomy";
import {
  BUDGET_PRESETS, DREAM_PIECE_MAX, FULFILLMENT_OPTIONS, WEAR_STYLE_OPTIONS, type JadePreferences,
} from "@/lib/customer-platform/preferences";

type ListKey = "categories" | "colors" | "textures" | "bangle_shapes";

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
        active
          ? "border-emerald-600 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300"
          : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:border-emerald-300"
      }`}
    >
      {children}
    </button>
  );
}

function Section({ title, help, children }: { title: string; help?: React.ReactNode; children: React.ReactNode }) {
  return (
    <fieldset className="border-t border-gray-100 dark:border-gray-800 pt-6">
      <legend className="text-sm font-semibold text-gray-900 dark:text-gray-100">{title}</legend>
      {help && <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{help}</p>}
      <div className="mt-3">{children}</div>
    </fieldset>
  );
}

const numStr = (v: number | null) => (v == null ? "" : String(v));

export function PreferencesForm({ initial }: { initial: JadePreferences }) {
  const [p, setP] = useState<JadePreferences>(initial);
  const [sizeMin, setSizeMin] = useState(numStr(initial.bangle_size_min_mm));
  const [sizeMax, setSizeMax] = useState(numStr(initial.bangle_size_max_mm));
  const [beadMin, setBeadMin] = useState(numStr(initial.bead_size_min_mm));
  const [beadMax, setBeadMax] = useState(numStr(initial.bead_size_max_mm));
  const [wrist, setWrist] = useState(numStr(initial.wrist_circumference_cm));
  const [budgetMin, setBudgetMin] = useState(initial.budget_preset === "custom" ? numStr(initial.budget_min_usd) : "");
  const [budgetMax, setBudgetMax] = useState(initial.budget_preset === "custom" ? numStr(initial.budget_max_usd) : "");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  /** Toggle a value. Choosing "no preference" stores [] (explicit), clearing all stores null. */
  function toggleList(key: ListKey, value: string) {
    setP((cur) => {
      const list = cur[key] ?? [];
      const next = list.includes(value) ? list.filter((x) => x !== value) : [...list, value];
      return { ...cur, [key]: next.length ? next : null };
    });
  }
  const setNoPref = (key: ListKey) => setP((cur) => ({ ...cur, [key]: cur[key] && cur[key]!.length === 0 ? null : [] }));
  const isNoPref = (key: ListKey) => Array.isArray(p[key]) && p[key]!.length === 0;

  async function save() {
    setBusy(true);
    setStatus(null);
    const body = {
      ...p,
      bangle_size_min_mm: p.bangle_size_status === "known" ? sizeMin : null,
      bangle_size_max_mm: p.bangle_size_status === "known" ? sizeMax : null,
      bead_size_min_mm: beadMin,
      bead_size_max_mm: beadMax,
      wrist_circumference_cm: wrist,
      budget_min_usd: p.budget_preset === "custom" ? budgetMin : null,
      budget_max_usd: p.budget_preset === "custom" ? budgetMax : null,
    };
    try {
      const res = await fetch("/api/account/jade-preferences", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { error?: string; preferences?: JadePreferences };
      if (!res.ok) setStatus({ kind: "err", text: data.error ?? "We couldn't save your preferences." });
      else {
        if (data.preferences) setP(data.preferences);
        setStatus({ kind: "ok", text: "Your jade preferences are saved." });
      }
    } catch {
      setStatus({ kind: "err", text: "We couldn't save your preferences. Please check your connection." });
    }
    setBusy(false);
  }

  async function clearAll() {
    if (!window.confirm("Clear all of your jade preferences?")) return;
    setBusy(true);
    const res = await fetch("/api/account/jade-preferences", { method: "DELETE" }).catch(() => null);
    setBusy(false);
    if (res?.ok) {
      setP({ ...initial, categories: null, colors: null, textures: null, bangle_size_status: null, bangle_size_min_mm: null, bangle_size_max_mm: null, bangle_shapes: null, wrist_circumference_cm: null, bead_size_min_mm: null, bead_size_max_mm: null, budget_preset: null, budget_min_usd: null, budget_max_usd: null, fulfillment: null, wear_style: null, dream_piece: null });
      setSizeMin(""); setSizeMax(""); setBeadMin(""); setBeadMax(""); setWrist(""); setBudgetMin(""); setBudgetMax("");
      setStatus({ kind: "ok", text: "Your preferences have been cleared." });
    } else setStatus({ kind: "err", text: "We couldn't clear your preferences." });
  }

  const input = "w-24 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-emerald-500";

  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(); }} className="space-y-6">
      <Section title="Favorite jewelry types" help="Choose as many as you like.">
        <div className="flex flex-wrap gap-2">
          {CATALOG_CATEGORIES.map((c) => <Chip key={c} active={!!p.categories?.includes(c)} onClick={() => toggleList("categories", c)}>{CATEGORY_LABELS[c]}</Chip>)}
          <Chip active={isNoPref("categories")} onClick={() => setNoPref("categories")}>No preference</Chip>
        </div>
      </Section>

      <Section title="Jadeite colors you love">
        <div className="flex flex-wrap gap-2">
          {CATALOG_COLORS.map((c) => (
            <Chip key={c} active={!!p.colors?.includes(c)} onClick={() => toggleList("colors", c)}>
              <span aria-hidden="true" className={`w-2.5 h-2.5 rounded-full ${COLOR_SWATCHES[c]}`} />{COLOR_LABELS[c]}
            </Chip>
          ))}
          <Chip active={isNoPref("colors")} onClick={() => setNoPref("colors")}>No preference</Chip>
        </div>
      </Section>

      <Section title="Texture & translucency" help="From dense and opaque (Bean) to the most translucent (Glassy).">
        <div className="flex flex-wrap gap-2">
          {CATALOG_TEXTURES.map((t) => <Chip key={t} active={!!p.textures?.includes(t)} onClick={() => toggleList("textures", t)}>{t}</Chip>)}
          <Chip active={isNoPref("textures")} onClick={() => setNoPref("textures")}>No preference</Chip>
        </div>
      </Section>

      <Section title="Bangle size" help={<>Inner diameter in millimetres. Not sure? See our <Link href="/size-guide" className="underline underline-offset-2">sizing guide</Link>.</>}>
        <div className="flex flex-wrap gap-2">
          <Chip active={p.bangle_size_status === "known"} onClick={() => setP({ ...p, bangle_size_status: p.bangle_size_status === "known" ? null : "known" })}>I know my size</Chip>
          <Chip active={p.bangle_size_status === "unsure"} onClick={() => setP({ ...p, bangle_size_status: p.bangle_size_status === "unsure" ? null : "unsure" })}>I&rsquo;m not sure</Chip>
          <Chip active={p.bangle_size_status === "no_preference"} onClick={() => setP({ ...p, bangle_size_status: p.bangle_size_status === "no_preference" ? null : "no_preference" })}>No size preference</Chip>
        </div>
        {p.bangle_size_status === "known" && (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap items-center gap-3 text-sm text-gray-600 dark:text-gray-300">
              <label className="flex items-center gap-2">From <input inputMode="decimal" aria-label="Smallest bangle size in millimetres" className={input} value={sizeMin} onChange={(e) => setSizeMin(e.target.value)} placeholder="53" /> mm</label>
              <label className="flex items-center gap-2">to <input inputMode="decimal" aria-label="Largest bangle size in millimetres" className={input} value={sizeMax} onChange={(e) => setSizeMax(e.target.value)} placeholder="55" /> mm</label>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400">For a single size, enter the same number twice (or just one).</p>
            <div className="flex flex-wrap gap-2">
              <span className="text-xs text-gray-500 dark:text-gray-400 self-center mr-1">Shapes:</span>
              <Chip active={!!p.bangle_shapes?.includes("round")} onClick={() => toggleList("bangle_shapes", "round")}>Round</Chip>
              <Chip active={!!p.bangle_shapes?.includes("oval")} onClick={() => toggleList("bangle_shapes", "oval")}>Oval</Chip>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400">Oval bangles are measured differently from round ones, so we only match sizes within the same shape.</p>
          </div>
        )}
      </Section>

      <Section title="Bracelets" help="Optional — metric measurements.">
        <div className="flex flex-wrap items-center gap-3 text-sm text-gray-600 dark:text-gray-300">
          <label className="flex items-center gap-2">Wrist <input inputMode="decimal" aria-label="Wrist circumference in centimetres" className={input} value={wrist} onChange={(e) => setWrist(e.target.value)} placeholder="15.5" /> cm</label>
          <label className="flex items-center gap-2">Beads <input inputMode="decimal" aria-label="Smallest bead size in millimetres" className={input} value={beadMin} onChange={(e) => setBeadMin(e.target.value)} placeholder="8" /></label>
          <label className="flex items-center gap-2">to <input inputMode="decimal" aria-label="Largest bead size in millimetres" className={input} value={beadMax} onChange={(e) => setBeadMax(e.target.value)} placeholder="10" /> mm</label>
        </div>
      </Section>

      <Section title="Comfortable budget per piece" help="A guide for our suggestions — you can always browse everything.">
        <div className="flex flex-wrap gap-2">
          {BUDGET_PRESETS.map((b) => (
            <Chip key={b.value} active={p.budget_preset === b.value} onClick={() => setP({ ...p, budget_preset: p.budget_preset === b.value ? null : b.value })}>{b.label}</Chip>
          ))}
          <Chip active={p.budget_preset === "custom"} onClick={() => setP({ ...p, budget_preset: p.budget_preset === "custom" ? null : "custom" })}>Custom range</Chip>
        </div>
        {p.budget_preset === "custom" && (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-gray-600 dark:text-gray-300">
            <label className="flex items-center gap-2">$ <input inputMode="decimal" aria-label="Minimum budget in US dollars" className={input} value={budgetMin} onChange={(e) => setBudgetMin(e.target.value)} placeholder="Min" /></label>
            <label className="flex items-center gap-2">to $ <input inputMode="decimal" aria-label="Maximum budget in US dollars" className={input} value={budgetMax} onChange={(e) => setBudgetMax(e.target.value)} placeholder="Max" /></label>
          </div>
        )}
      </Section>

      <Section title="Ready to Ship or Sourced For You?">
        <div className="flex flex-wrap gap-2">
          {FULFILLMENT_OPTIONS.map((f) => <Chip key={f.value} active={p.fulfillment === f.value} onClick={() => setP({ ...p, fulfillment: p.fulfillment === f.value ? null : f.value })}>{f.label}</Chip>)}
        </div>
      </Section>

      <Section title="How you wear jade">
        <div className="flex flex-wrap gap-2">
          {WEAR_STYLE_OPTIONS.map((w) => <Chip key={w.value} active={p.wear_style === w.value} onClick={() => setP({ ...p, wear_style: p.wear_style === w.value ? null : w.value })}>{w.label}</Chip>)}
        </div>
      </Section>

      <Section title="Your dream jade piece" help="Optional — describe it in your own words.">
        <textarea
          value={p.dream_piece ?? ""}
          onChange={(e) => setP({ ...p, dream_piece: e.target.value.slice(0, DREAM_PIECE_MAX) })}
          rows={3}
          maxLength={DREAM_PIECE_MAX}
          aria-label="Your dream jade piece"
          className="w-full rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-emerald-500"
          placeholder="An icy lavender round bangle, 54 mm…"
        />
        <p className="mt-1 text-right text-[11px] text-gray-400">{(p.dream_piece ?? "").length}/{DREAM_PIECE_MAX}</p>
      </Section>

      <div className="flex flex-wrap items-center gap-4 border-t border-gray-100 dark:border-gray-800 pt-6">
        <button type="submit" disabled={busy} className="rounded-full bg-emerald-700 px-6 py-2.5 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
          {busy ? "Saving…" : "Save preferences"}
        </button>
        <button type="button" onClick={() => void clearAll()} disabled={busy} className="text-sm text-gray-500 hover:text-red-600">Clear all preferences</button>
        {status && <p role="status" className={`text-sm ${status.kind === "ok" ? "text-emerald-700 dark:text-emerald-400" : "text-red-600"}`}>{status.text}</p>}
      </div>
    </form>
  );
}
