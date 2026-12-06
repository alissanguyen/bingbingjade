"use client";

/**
 * Spreadsheet-style entry for many self-sourced units at once (individual
 * items, or items inside a self-sourced batch). Shared defaults are set
 * once; each row may override them. Rows can be typed, duplicated, pasted
 * from a spreadsheet, or imported from CSV — every path lands in the same
 * preview grid with row-level validation before anything is saved.
 *
 * Saving is all-or-nothing on the server, and every row carries a stable
 * client_row_id, so a retried or double-clicked save can't duplicate units.
 */

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CURRENCIES, tryConvertToUsdCents, validateExchangeRate, type PurchaseCurrency } from "@/lib/inventory-investments/money";
import { parseImport } from "@/lib/inventory-investments/parse";
import { btnPrimary, btnSecondary, fmtCents, inputCls, labelCls } from "./ui";

const CATEGORIES = ["bangle", "bracelet", "beads", "pendant", "ring", "necklace", "earring", "carving", "set", "raw_material", "other"];

interface Row {
  client_row_id: string;
  item_name: string;
  category: string;
  purchase_price_original: string;
  purchase_currency: string;
  exchange_rate: string;
  actual_usd_cost: string;
  acquisition_expense_usd: string;
  /** Estimated selling expense (shipping + packaging when sold). Not acquisition cost. */
  item_expense_usd: string;
  planned_retail_price_usd: string;
  certificate_id: string;
  notes: string;
  product_public_id: string;
  purchase_date: string;
}

interface Defaults {
  sourcing_trip_id: string;
  vendor: string;
  country: string;
  purchase_date: string;
  received_date: string;
  purchase_currency: string;
  exchange_rate: string;
  category: string;
}

export interface BulkEntryProps {
  batch?: { id: string; currency: string | null; rate: number | null; purchaseDate: string | null };
  trips: { id: string; name: string }[];
  settings: { cnyPerUsd: number; vndPerUsd: number; fixedSellingUsd?: number };
  existingCertificates: string[];
  onDone?: () => void;
}

const uuid = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

function blankRow(defaultSelling = ""): Row {
  return {
    client_row_id: uuid(), item_name: "", category: "", purchase_price_original: "", purchase_currency: "", exchange_rate: "",
    actual_usd_cost: "", acquisition_expense_usd: "", item_expense_usd: defaultSelling, planned_retail_price_usd: "", certificate_id: "", notes: "",
    product_public_id: "", purchase_date: "",
  };
}

export function BulkEntry({ batch, trips, settings, existingCertificates, onDone }: BulkEntryProps) {
  const router = useRouter();
  // New rows start with the configured default selling expense ($20); $0 is a valid override.
  const defaultSelling = String(settings.fixedSellingUsd ?? 20);
  const newRow = () => blankRow(defaultSelling);
  const today = new Date().toISOString().slice(0, 10);
  const defaultCurrency = batch?.currency ?? "CNY";
  const rateFor = (cur: string) => (cur === "USD" ? "1" : batch?.currency === cur && batch.rate ? String(batch.rate) : cur === "VND" ? String(settings.vndPerUsd) : String(settings.cnyPerUsd));
  const [defaults, setDefaults] = useState<Defaults>({
    sourcing_trip_id: "", vendor: "", country: "", purchase_date: batch ? "" : today, received_date: "",
    purchase_currency: defaultCurrency, exchange_rate: rateFor(defaultCurrency), category: "",
  });
  const [rows, setRows] = useState<Row[]>(() => [newRow(), newRow(), newRow()]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [serverRowErrors, setServerRowErrors] = useState<Record<number, string[]>>({});
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [importNote, setImportNote] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const submitLock = useRef(false);

  const filled = rows.filter((r) => r.item_name.trim() || r.purchase_price_original.trim());

  const computed = useMemo(() => {
    const certs = new Map<string, number>();
    for (const r of filled) if (r.certificate_id.trim()) certs.set(r.certificate_id.trim(), (certs.get(r.certificate_id.trim()) ?? 0) + 1);
    const existing = new Set(existingCertificates.map((c) => c.trim().toLowerCase()));
    return rows.map((r) => {
      const cur = r.purchase_currency || defaults.purchase_currency;
      const rate = cur === "USD" ? "1" : r.exchange_rate || (r.purchase_currency && r.purchase_currency !== defaults.purchase_currency ? rateFor(cur) : defaults.exchange_rate);
      const usd = tryConvertToUsdCents(r.purchase_price_original.replace(/,/g, ""), cur, rate);
      const actual = r.actual_usd_cost ? Math.round(Number(r.actual_usd_cost) * 100) : null;
      const extra = r.acquisition_expense_usd ? Math.round(Number(r.acquisition_expense_usd) * 100) : 0;
      const isBlank = !r.item_name.trim() && !r.purchase_price_original.trim();
      const errors: string[] = [];
      const warnings: string[] = [];
      if (!isBlank) {
        if (!r.item_name.trim()) errors.push("Name required");
        if (!r.purchase_price_original.trim()) errors.push("Price required");
        else if (usd === null) errors.push(validateExchangeRate(rate, cur as PurchaseCurrency) ?? "Invalid price / currency");
        if (!batch && !(r.purchase_date || defaults.purchase_date)) errors.push("Purchase date required");
        if (r.actual_usd_cost && (!Number.isFinite(Number(r.actual_usd_cost)) || Number(r.actual_usd_cost) < 0)) errors.push("Invalid USD paid");
        if (r.acquisition_expense_usd && (!Number.isFinite(extra) || extra < 0)) errors.push("Invalid expense");
        const cert = r.certificate_id.trim();
        if (cert && (certs.get(cert) ?? 0) > 1) errors.push("Certificate repeated in this entry");
        if (cert && existing.has(cert.toLowerCase())) warnings.push("Certificate already on file");
      }
      return { cur, rate, usd, cost: (actual ?? usd ?? 0) + (Number.isFinite(extra) ? extra : 0), errors, warnings, isBlank };
    });
  }, [rows, defaults, batch, existingCertificates, filled]); // eslint-disable-line react-hooks/exhaustive-deps

  const totals = computed.reduce((s, c) => (c.isBlank ? s : { count: s.count + 1, cost: s.cost + c.cost }), { count: 0, cost: 0 });
  const hasErrors = computed.some((c) => c.errors.length > 0);

  const setRow = (idx: number, k: keyof Row) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const v = e.target.value;
    setRows((rs) => rs.map((r, i) => {
      if (i !== idx) return r;
      const next = { ...r, [k]: v };
      if (k === "purchase_currency") next.exchange_rate = v ? rateFor(v) : "";
      return next;
    }));
  };
  const setDefault = (k: keyof Defaults) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const v = e.target.value;
    setDefaults((d) => ({ ...d, [k]: v, ...(k === "purchase_currency" ? { exchange_rate: rateFor(v) } : {}) }));
  };

  function loadParsed(text: string, source: string) {
    const p = parseImport(text);
    if (p.missingRequired.length) {
      setImportNote(`${source}: missing required column(s) ${p.missingRequired.join(", ")}. Download the template for the expected headers.`);
      return;
    }
    const newRows = p.rows.map((r) => ({ ...newRow(), ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v ?? ""])) }) as Row);
    setRows((rs) => [...rs.filter((r) => r.item_name.trim() || r.purchase_price_original.trim()), ...newRows]);
    setImportNote(`${source}: ${newRows.length} row${newRows.length === 1 ? "" : "s"} loaded into the preview below${p.unknownColumns.length ? ` (ignored columns: ${p.unknownColumns.join(", ")})` : ""}. Review, then save.`);
    setPasteOpen(false);
    setPasteText("");
  }

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) { setImportNote("CSV is larger than 2 MB — split it into smaller files."); return; }
    loadParsed(await f.text(), f.name);
    e.target.value = "";
  }

  async function save() {
    if (submitLock.current) return;
    if (hasErrors || totals.count === 0) return;
    submitLock.current = true;
    setSaving(true);
    setError(null);
    setServerRowErrors({});
    try {
      const filledIdx = rows.map((r, i) => ({ r, i })).filter(({ i }) => !computed[i].isBlank);
      const body = {
        defaults: {
          ...Object.fromEntries(Object.entries(defaults).filter(([, v]) => v !== "")),
          ...(batch ? { batch_id: batch.id } : {}),
        },
        rows: filledIdx.map(({ r, i }) => ({
          ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== "")),
          purchase_currency: computed[i].cur,
          exchange_rate: computed[i].rate,
        })),
      };
      const res = await fetch("/api/admin/inventory-investments/items", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Save failed — nothing was saved.");
        if (Array.isArray(data.rowErrors)) {
          const map: Record<number, string[]> = {};
          for (const re of data.rowErrors as { index: number; errors: string[] }[]) map[filledIdx[re.index]?.i ?? re.index] = re.errors;
          setServerRowErrors(map);
        }
        return;
      }
      setResult(`Saved ${data.created.length} item${data.created.length === 1 ? "" : "s"}${data.skippedExisting ? ` (${data.skippedExisting} already saved earlier)` : ""}.`);
      setRows([newRow(), newRow(), newRow()]);
      setImportNote(null);
      router.refresh();
      onDone?.();
    } catch {
      setError("Network error — nothing new was saved. You can retry safely; rows that did save won't be duplicated.");
    } finally {
      setSaving(false);
      submitLock.current = false;
    }
  }

  const cell = "rounded border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-xs text-gray-900 dark:text-gray-100 focus:border-emerald-500 focus:outline-none w-full";

  return (
    <div className="space-y-4">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 mb-2">Shared defaults <span className="normal-case font-normal">(any row can override)</span></p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {!batch && (
            <div>
              <label className={labelCls}>Sourcing trip</label>
              <select value={defaults.sourcing_trip_id} onChange={setDefault("sourcing_trip_id")} className={inputCls}>
                <option value="">None</option>
                {trips.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </div>
          )}
          <div><label className={labelCls}>Vendor / market</label><input value={defaults.vendor} onChange={setDefault("vendor")} className={inputCls} placeholder="e.g. Pingzhou market" /></div>
          <div><label className={labelCls}>Country</label><input value={defaults.country} onChange={setDefault("country")} className={inputCls} placeholder="e.g. China" /></div>
          <div>
            <label className={labelCls}>Purchase date{batch && <span className="font-normal text-gray-400"> (blank = batch date)</span>}</label>
            <input type="date" value={defaults.purchase_date} onChange={setDefault("purchase_date")} className={inputCls} />
          </div>
          <div><label className={labelCls}>Received date</label><input type="date" value={defaults.received_date} onChange={setDefault("received_date")} className={inputCls} /></div>
          <div>
            <label className={labelCls}>Currency</label>
            <select value={defaults.purchase_currency} onChange={setDefault("purchase_currency")} className={inputCls}>
              {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
            </select>
          </div>
          <div>
            <label className={labelCls}>Rate ({defaults.purchase_currency} per USD)</label>
            <input type="number" step="0.0001" min="0" value={defaults.exchange_rate} disabled={defaults.purchase_currency === "USD"} onChange={setDefault("exchange_rate")} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Category</label>
            <select value={defaults.category} onChange={setDefault("category")} className={inputCls}>
              <option value="">—</option>
              {CATEGORIES.map((c) => <option key={c} value={c}>{c.replace("_", " ")}</option>)}
            </select>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={btnSecondary} onClick={() => setRows((rs) => [...rs, newRow()])}>+ Row</button>
        <button type="button" className={btnSecondary} onClick={() => setRows((rs) => [...rs, ...Array.from({ length: 5 }, blankRow)])}>+ 5 rows</button>
        <button type="button" className={btnSecondary} onClick={() => setPasteOpen((o) => !o)}>Paste from spreadsheet</button>
        <button type="button" className={btnSecondary} onClick={() => fileRef.current?.click()}>Import CSV</button>
        <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={onFile} />
        <a href="/api/admin/inventory-investments/export?kind=template" className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline">Download CSV template</a>
      </div>
      {pasteOpen && (
        <div className="space-y-2">
          <textarea value={pasteText} onChange={(e) => setPasteText(e.target.value)} rows={5} className={`${inputCls} font-mono text-xs`}
            placeholder={"Paste rows with a header line, e.g.\nitem_name\tpurchase_price_original\tcurrency\tcertificate\nLavender bangle\t1200\tCNY\tNGTC-123"} />
          <button type="button" className={btnSecondary} onClick={() => loadParsed(pasteText, "Pasted data")}>Load into preview</button>
        </div>
      )}
      {importNote && <p className="text-xs text-gray-600 dark:text-gray-300">{importNote}</p>}

      <div className="overflow-x-auto -mx-5 px-5">
        <table className="w-full min-w-[1100px] text-xs">
          <thead>
            <tr className="text-left text-[10px] uppercase tracking-wide text-gray-400">
              <th className="py-1 pr-1 w-6">#</th>
              <th className="py-1 px-1 min-w-[160px]">Item name *</th>
              <th className="py-1 px-1 w-28">Category</th>
              <th className="py-1 px-1 w-24">Price *</th>
              <th className="py-1 px-1 w-20">Currency</th>
              <th className="py-1 px-1 w-20">Rate</th>
              <th className="py-1 px-1 w-20 text-right">≈ USD</th>
              <th className="py-1 px-1 w-20">USD paid</th>
              <th className="py-1 px-1 w-20">Extra cost $</th>
              <th className="py-1 px-1 w-20" title="Estimated selling expense when sold (shipping + packaging). Not part of acquisition cost.">Sell. exp $</th>
              <th className="py-1 px-1 w-20">Retail $</th>
              <th className="py-1 px-1 w-28">Certificate</th>
              {!batch && <th className="py-1 px-1 w-32">Purchase date</th>}
              <th className="py-1 px-1 w-24">Product ID</th>
              <th className="py-1 px-1 min-w-[100px]">Notes</th>
              <th className="py-1 pl-1 w-14" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const c = computed[i];
              const errs = [...c.errors, ...(serverRowErrors[i] ?? [])];
              return (
                <tr key={r.client_row_id} className={`align-top ${errs.length ? "bg-red-50/60 dark:bg-red-950/20" : ""}`}>
                  <td className="py-1 pr-1 text-gray-400 pt-2">{i + 1}</td>
                  <td className="py-1 px-1">
                    <input value={r.item_name} onChange={setRow(i, "item_name")} className={cell} />
                    {errs.length > 0 && <p className="text-[10px] text-red-600 dark:text-red-400 mt-0.5">{errs.join(" · ")}</p>}
                    {c.warnings.length > 0 && <p className="text-[10px] text-amber-600 dark:text-amber-400 mt-0.5">{c.warnings.join(" · ")}</p>}
                  </td>
                  <td className="py-1 px-1">
                    <select value={r.category} onChange={setRow(i, "category")} className={cell}>
                      <option value="">{defaults.category ? `(${defaults.category})` : "—"}</option>
                      {CATEGORIES.map((cat) => <option key={cat} value={cat}>{cat.replace("_", " ")}</option>)}
                    </select>
                  </td>
                  <td className="py-1 px-1"><input inputMode="decimal" value={r.purchase_price_original} onChange={setRow(i, "purchase_price_original")} className={cell} /></td>
                  <td className="py-1 px-1">
                    <select value={r.purchase_currency} onChange={setRow(i, "purchase_currency")} className={cell}>
                      <option value="">({defaults.purchase_currency})</option>
                      {CURRENCIES.map((cur) => <option key={cur}>{cur}</option>)}
                    </select>
                  </td>
                  <td className="py-1 px-1"><input inputMode="decimal" value={r.exchange_rate} placeholder={c.rate} disabled={c.cur === "USD"} onChange={setRow(i, "exchange_rate")} className={cell} /></td>
                  <td className="py-1 px-1 text-right tabular-nums pt-2 text-gray-700 dark:text-gray-300">{c.usd === null ? "—" : fmtCents(c.usd)}</td>
                  <td className="py-1 px-1"><input inputMode="decimal" value={r.actual_usd_cost} onChange={setRow(i, "actual_usd_cost")} className={cell} title="Actual USD paid (overrides the converted estimate)" /></td>
                  <td className="py-1 px-1"><input inputMode="decimal" value={r.acquisition_expense_usd} onChange={setRow(i, "acquisition_expense_usd")} className={cell} title="Capitalized acquisition cost for this piece (certification, polishing…)" /></td>
                  <td className="py-1 px-1"><input inputMode="decimal" value={r.item_expense_usd} onChange={setRow(i, "item_expense_usd")} className={cell} title="Estimated selling expense (shipping + packaging). $0 allowed." /></td>
                  <td className="py-1 px-1"><input inputMode="decimal" value={r.planned_retail_price_usd} onChange={setRow(i, "planned_retail_price_usd")} className={cell} /></td>
                  <td className="py-1 px-1"><input value={r.certificate_id} onChange={setRow(i, "certificate_id")} className={cell} /></td>
                  {!batch && <td className="py-1 px-1"><input type="date" value={r.purchase_date} onChange={setRow(i, "purchase_date")} className={cell} /></td>}
                  <td className="py-1 px-1"><input value={r.product_public_id} onChange={setRow(i, "product_public_id")} className={cell} placeholder="optional" /></td>
                  <td className="py-1 px-1"><input value={r.notes} onChange={setRow(i, "notes")} className={cell} /></td>
                  <td className="py-1 pl-1 whitespace-nowrap pt-1.5">
                    <button type="button" title="Duplicate row" className="text-gray-400 hover:text-emerald-600 px-1" onClick={() => setRows((rs) => [...rs.slice(0, i + 1), { ...r, client_row_id: uuid(), certificate_id: "" }, ...rs.slice(i + 1)])}>⧉</button>
                    <button type="button" title="Remove row" className="text-gray-400 hover:text-red-500 px-1" onClick={() => setRows((rs) => (rs.length > 1 ? rs.filter((_, k) => k !== i) : [newRow()]))}>✕</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 dark:border-gray-800 pt-3">
        <p className="text-sm text-gray-600 dark:text-gray-300">
          <strong>{totals.count}</strong> item{totals.count === 1 ? "" : "s"} · estimated cost <strong className="tabular-nums">{fmtCents(totals.cost)}</strong>
          <span className="text-xs text-gray-400"> (goods + extra costs; shared batch costs are allocated after saving)</span>
          <span className="block text-xs text-gray-400">Est. selling expenses when sold: {fmtCents(rows.filter((_, k) => !computed[k].isBlank).reduce((s, r) => s + Math.round((Number(r.item_expense_usd) || 0) * 100), 0))} (projected, not acquisition cost)</span>
        </p>
        <div className="flex items-center gap-3">
          {error && <p className="text-xs text-red-600 dark:text-red-400 max-w-sm">{error}</p>}
          {result && !error && <p className="text-xs text-emerald-600 dark:text-emerald-400">{result}</p>}
          <button type="button" onClick={save} disabled={saving || hasErrors || totals.count === 0} className={btnPrimary}>
            {saving ? "Saving…" : `Save ${totals.count || ""} item${totals.count === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </div>
  );
}
