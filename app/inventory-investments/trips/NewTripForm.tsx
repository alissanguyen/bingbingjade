"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Card, btnPrimary, btnSecondary, inputCls, labelCls } from "../_components/ui";

export function NewTripForm({ open }: { open: boolean }) {
  const router = useRouter();
  const [show, setShow] = useState(open);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", trip_code: "", start_date: "", end_date: "", countries: "China", cities: "", description: "", status: "planned" });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/inventory-investments/trips", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "Could not create trip."); return; }
      router.push(`/inventory-investments/trips/${data.trip.id}`);
    } finally {
      setSaving(false);
    }
  }

  if (!show) return <div className="flex justify-end"><button className={btnSecondary} onClick={() => setShow(true)}>+ New trip</button></div>;
  return (
    <Card title="New Sourcing Trip" actions={<button className={btnSecondary} onClick={() => setShow(false)}>Close</button>}>
      <form onSubmit={submit} className="space-y-3">
        {error && <p className="text-sm text-red-500">{error}</p>}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="col-span-2"><label className={labelCls}>Trip name *</label><input required value={form.name} onChange={set("name")} placeholder="e.g. China Sourcing Trip — November 2026" className={inputCls} /></div>
          <div><label className={labelCls}>Trip code</label><input value={form.trip_code} onChange={set("trip_code")} placeholder="e.g. CN-2026-11" className={inputCls} /></div>
          <div><label className={labelCls}>Status</label><select value={form.status} onChange={set("status")} className={inputCls}><option value="planned">Planned</option><option value="in_progress">In progress</option><option value="completed">Completed</option></select></div>
          <div><label className={labelCls}>Start date</label><input type="date" value={form.start_date} onChange={set("start_date")} className={inputCls} /></div>
          <div><label className={labelCls}>End date</label><input type="date" value={form.end_date} onChange={set("end_date")} className={inputCls} /></div>
          <div><label className={labelCls}>Countries (comma-separated)</label><input value={form.countries} onChange={set("countries")} className={inputCls} /></div>
          <div><label className={labelCls}>Cities / markets</label><input value={form.cities} onChange={set("cities")} placeholder="Guangzhou, Pingzhou, Foshan" className={inputCls} /></div>
          <div className="col-span-2 sm:col-span-4"><label className={labelCls}>Description</label><textarea rows={2} value={form.description} onChange={set("description")} className={`${inputCls} resize-none`} /></div>
        </div>
        <button type="submit" disabled={saving} className={btnPrimary}>{saving ? "Creating…" : "Create trip"}</button>
      </form>
    </Card>
  );
}
