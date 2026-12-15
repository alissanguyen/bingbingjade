"use client";

import { useState } from "react";
import type { PastOrderAddress, SavedAddress } from "@/lib/customer-platform/addresses";

type Draft = Omit<SavedAddress, "id" | "created_at" | "updated_at">;

const EMPTY: Draft = {
  label: "", recipient_name: "", address_line1: "", address_line2: "", city: "", state_or_region: "",
  postal_code: "", country: "US", phone: "", is_default: false,
};

const field =
  "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500";

function AddressLines({ a }: { a: Pick<SavedAddress, "recipient_name" | "address_line1" | "address_line2" | "city" | "state_or_region" | "postal_code" | "country"> }) {
  return (
    <address className="not-italic text-sm text-gray-700 dark:text-gray-300 leading-relaxed">
      {a.recipient_name}<br />
      {a.address_line1}<br />
      {a.address_line2 && <>{a.address_line2}<br /></>}
      {[a.city, a.state_or_region, a.postal_code].filter(Boolean).join(", ")}<br />
      {a.country}
    </address>
  );
}

export function AddressBookClient({ initial, past, countries }: { initial: SavedAddress[]; past: PastOrderAddress[]; countries: { code: string; name: string }[] }) {
  const [addresses, setAddresses] = useState(initial);
  const [suggestions, setSuggestions] = useState(past);
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reload() {
    const res = await fetch("/api/account/addresses", { cache: "no-store" });
    if (res.ok) setAddresses(((await res.json()) as { addresses: SavedAddress[] }).addresses);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(editing.id ? `/api/account/addresses/${editing.id}` : "/api/account/addresses", {
        method: editing.id ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(editing.draft),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) { setError(data.error ?? "Something went wrong."); return; }
      setEditing(null);
      await reload();
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!window.confirm("Remove this address from your address book? Past orders keep their original address.")) return;
    setBusy(true);
    try {
      await fetch(`/api/account/addresses/${id}`, { method: "DELETE" });
      await reload();
    } finally {
      setBusy(false);
    }
  }

  async function makeDefault(a: SavedAddress) {
    setBusy(true);
    try {
      const { id, created_at: _c, updated_at: _u, ...rest } = a;
      void _c; void _u;
      await fetch(`/api/account/addresses/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...rest, is_default: true }) });
      await reload();
    } finally {
      setBusy(false);
    }
  }

  async function savePast(p: PastOrderAddress) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/account/addresses", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from_order_address: p.key }) });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) { setError(data.error ?? "Something went wrong."); return; }
      setSuggestions((s) => s.filter((x) => x.key !== p.key));
      await reload();
    } finally {
      setBusy(false);
    }
  }

  const set = (k: keyof Draft, v: string | boolean) => setEditing((e) => (e ? { ...e, draft: { ...e.draft, [k]: v } } : e));

  return (
    <div className="space-y-8">
      {error && <p role="alert" className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-sm text-red-700 dark:text-red-300">{error}</p>}

      {addresses.length === 0 && !editing && (
        <p className="text-sm text-gray-500 dark:text-gray-400">You haven&rsquo;t saved any addresses yet.</p>
      )}

      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {addresses.map((a) => (
          <li key={a.id} className="rounded-2xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">{a.label || "Address"}</p>
              {a.is_default && <span className="rounded-full bg-emerald-50 dark:bg-emerald-950/50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">Default</span>}
            </div>
            <AddressLines a={a} />
            <div className="mt-4 flex flex-wrap gap-4 text-xs font-semibold">
              <button type="button" disabled={busy} onClick={() => setEditing({ id: a.id, draft: { ...a, label: a.label ?? "", address_line2: a.address_line2 ?? "", state_or_region: a.state_or_region ?? "", postal_code: a.postal_code ?? "", phone: a.phone ?? "" } })} className="text-emerald-700 dark:text-emerald-400 hover:underline">Edit</button>
              {!a.is_default && <button type="button" disabled={busy} onClick={() => makeDefault(a)} className="text-gray-600 dark:text-gray-300 hover:underline">Make default</button>}
              <button type="button" disabled={busy} onClick={() => remove(a.id)} className="text-red-600 dark:text-red-400 hover:underline">Remove</button>
            </div>
          </li>
        ))}
      </ul>

      {editing ? (
        <form onSubmit={save} className="rounded-2xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 sm:p-7 space-y-4">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{editing.id ? "Edit address" : "Add an address"}</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="text-xs text-gray-500 dark:text-gray-400">Label (optional)<input className={field} value={editing.draft.label ?? ""} onChange={(e) => set("label", e.target.value)} placeholder="Home, Work…" maxLength={40} /></label>
            <label className="text-xs text-gray-500 dark:text-gray-400">Recipient name<input className={field} required autoComplete="name" value={editing.draft.recipient_name} onChange={(e) => set("recipient_name", e.target.value)} /></label>
            <label className="text-xs text-gray-500 dark:text-gray-400 sm:col-span-2">Address line 1<input className={field} required autoComplete="address-line1" value={editing.draft.address_line1} onChange={(e) => set("address_line1", e.target.value)} /></label>
            <label className="text-xs text-gray-500 dark:text-gray-400 sm:col-span-2">Address line 2 (optional)<input className={field} autoComplete="address-line2" value={editing.draft.address_line2 ?? ""} onChange={(e) => set("address_line2", e.target.value)} /></label>
            <label className="text-xs text-gray-500 dark:text-gray-400">City<input className={field} required autoComplete="address-level2" value={editing.draft.city} onChange={(e) => set("city", e.target.value)} /></label>
            <label className="text-xs text-gray-500 dark:text-gray-400">State / province / region<input className={field} autoComplete="address-level1" value={editing.draft.state_or_region ?? ""} onChange={(e) => set("state_or_region", e.target.value)} /></label>
            <label className="text-xs text-gray-500 dark:text-gray-400">Postal code<input className={field} autoComplete="postal-code" value={editing.draft.postal_code ?? ""} onChange={(e) => set("postal_code", e.target.value)} /></label>
            <label className="text-xs text-gray-500 dark:text-gray-400">Country
              <select className={field} value={editing.draft.country} onChange={(e) => set("country", e.target.value)} autoComplete="country">
                {countries.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
              </select>
            </label>
            <label className="text-xs text-gray-500 dark:text-gray-400">Phone (optional)<input className={field} type="tel" autoComplete="tel" value={editing.draft.phone ?? ""} onChange={(e) => set("phone", e.target.value)} /></label>
            <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300 self-end pb-2"><input type="checkbox" checked={editing.draft.is_default} onChange={(e) => set("is_default", e.target.checked)} /> Use as my default</label>
          </div>
          <div className="flex gap-3">
            <button type="submit" disabled={busy} className="rounded-lg bg-emerald-800 hover:bg-emerald-900 text-white text-sm font-semibold px-5 py-2 disabled:opacity-60">{busy ? "Saving…" : "Save address"}</button>
            <button type="button" onClick={() => { setEditing(null); setError(null); }} className="text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300">Cancel</button>
          </div>
        </form>
      ) : (
        <button type="button" onClick={() => setEditing({ id: null, draft: EMPTY })} className="rounded-lg border border-emerald-700 text-emerald-800 dark:text-emerald-300 dark:border-emerald-600 text-sm font-semibold px-5 py-2 hover:bg-emerald-50 dark:hover:bg-emerald-950/30">
          + Add an address
        </button>
      )}

      {suggestions.length > 0 && (
        <section>
          <h2 className="text-[11px] sm:text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500 mb-2">From your past orders</h2>
          <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">These were used on earlier orders (some may have been gifts). Save any you&rsquo;d like to reuse — nothing is added automatically.</p>
          <ul className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {suggestions.map((p) => (
              <li key={p.key} className="rounded-2xl border border-dashed border-gray-200 dark:border-gray-800 p-5">
                <AddressLines a={{ ...p, recipient_name: p.recipient_name ?? "", city: p.city ?? "", country: p.country ?? "" }} />
                <p className="mt-2 text-xs text-gray-400">Used on {p.orderNumber ?? "an earlier order"}</p>
                <button type="button" disabled={busy} onClick={() => savePast(p)} className="mt-3 text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline">Save to address book</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
