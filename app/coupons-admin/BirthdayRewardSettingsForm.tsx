"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { MAX_LEAD_DAYS, NOTICE_DAYS, describeRewardTerms, parseRewardSettings, type BirthdayRewardSettings } from "@/lib/customer-platform/birthday-rewards";

type Initial = BirthdayRewardSettings & { updated_at: string | null; updated_by: string | null };

export function BirthdayRewardSettingsForm({ initial, automaticOn }: { initial: Initial; automaticOn: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [type, setType] = useState(initial.discount_type);
  const [value, setValue] = useState(String(initial.discount_value));
  const [min, setMin] = useState(initial.minimum_order_amount == null ? "" : String(initial.minimum_order_amount));
  const [lead, setLead] = useState(String(initial.issue_lead_days));
  const [valid, setValid] = useState(String(initial.valid_days));
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const draft = { discount_type: type, discount_value: value, minimum_order_amount: min === "" ? null : min, issue_lead_days: lead, valid_days: valid, reason };
  const parsed = parseRewardSettings(draft);
  const preview = parsed.ok ? describeRewardTerms(parsed.value) : null;

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/admin/birthday-reward-settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setMsg({ ok: false, text: data.error ?? "Failed." });
      else { setMsg({ ok: true, text: "Saved. Applies to birthday coupons issued from now on." }); setEditing(false); setConfirming(false); setReason(""); router.refresh(); }
    } catch {
      setMsg({ ok: false, text: "Network error." });
    }
    setBusy(false);
  }

  const field = "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-emerald-500";
  const label = "block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1";
  const row = (k: string, v: React.ReactNode) => (<><dt className="text-gray-500">{k}</dt><dd className="text-gray-900 dark:text-gray-100">{v}</dd></>);

  return (
    <section className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold text-gray-900 dark:text-white">Birthday reward</h2>
          <p className="mt-0.5 text-xs text-gray-500">
            Automatic issuance is {automaticOn ? <span className="text-emerald-700 dark:text-emerald-400 font-medium">on</span> : <span className="font-medium">off</span>}.
            {" "}Changes apply only to coupons issued afterwards; issued coupons keep their terms.
          </p>
        </div>
        {!editing && <button type="button" onClick={() => { setEditing(true); setMsg(null); }} className="rounded-full border border-gray-200 dark:border-gray-700 px-4 py-1.5 text-xs font-medium hover:bg-gray-50 dark:hover:bg-gray-800">Edit</button>}
      </div>

      {!editing ? (
        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[auto_1fr_auto_1fr]">
          {row("Discount", initial.discount_type === "percent" ? `${initial.discount_value}%` : `$${initial.discount_value}`)}
          {row("Minimum merchandise", initial.minimum_order_amount ? `$${initial.minimum_order_amount}` : "None")}
          {row("Issued", `${initial.issue_lead_days} days before the birthday`)}
          {row("Valid", `${initial.valid_days} days from issuance`)}
          {row("Uses", "Single use, this customer only")}
          {row("Stacking", "Not combinable (one discount per order)")}
          {row("Applies to", "Merchandise only — not tax, shipping or insurance")}
          {row("Eligibility", `Birthday registered ≥ ${NOTICE_DAYS} days ahead · one per year`)}
          {initial.updated_at && row("Last changed", `${new Date(initial.updated_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} by ${initial.updated_by ?? "—"}`)}
        </dl>
      ) : (
        <div className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <span className={label}>Discount type</span>
              <div className="flex gap-2">
                {(["fixed", "percent"] as const).map((t) => (
                  <button key={t} type="button" onClick={() => setType(t)}
                    className={`flex-1 rounded-lg border px-3 py-2 text-xs font-medium ${type === t ? "border-emerald-600 bg-emerald-50 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300" : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300"}`}>
                    {t === "fixed" ? "Fixed $" : "Percent %"}
                  </button>
                ))}
              </div>
            </div>
            <label className="block"><span className={label}>{type === "fixed" ? "Amount ($)" : "Percent (%)"}</span>
              <input className={field} inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></label>
            <label className="block"><span className={label}>Minimum merchandise ($, optional)</span>
              <input className={field} inputMode="decimal" placeholder="None" value={min} onChange={(e) => setMin(e.target.value)} /></label>
            <label className="block"><span className={label}>Issue days before birthday (1–{MAX_LEAD_DAYS})</span>
              <input className={field} inputMode="numeric" value={lead} onChange={(e) => setLead(e.target.value.replace(/\D/g, ""))} /></label>
            <label className="block"><span className={label}>Valid for (days)</span>
              <input className={field} inputMode="numeric" value={valid} onChange={(e) => setValid(e.target.value.replace(/\D/g, ""))} /></label>
          </div>
          <p className="text-xs text-gray-500">
            Always single use, not combinable with other discounts, and applied to merchandise only (never tax, shipping or insurance).
          </p>
          {preview ? <p className="text-xs text-gray-700 dark:text-gray-200">New coupons: <span className="font-medium">{preview}</span></p>
            : !parsed.ok && parsed.error !== "Please give a reason (3–500 characters)." && <p className="text-xs text-red-600">{parsed.error}</p>}
          <label className="block"><span className={label}>Reason for the change (required, recorded)</span>
            <textarea className={field} rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          {msg && !msg.ok && <p className="text-xs text-red-600">{msg.text}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={busy} onClick={() => { setEditing(false); setConfirming(false); }} className="rounded-full border border-gray-200 dark:border-gray-700 px-4 py-1.5 text-xs">Cancel</button>
            <button type="button" disabled={busy || !parsed.ok} onClick={() => setConfirming(true)} className="rounded-full bg-emerald-700 px-4 py-1.5 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-40">Save…</button>
          </div>
        </div>
      )}
      {msg?.ok && !editing && <p className="mt-3 text-xs text-emerald-700 dark:text-emerald-400">{msg.text}</p>}

      {confirming && parsed.ok && (
        <div role="dialog" aria-modal="true" aria-labelledby="bday-settings-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => !busy && setConfirming(false)}>
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-gray-900 p-5 shadow-xl space-y-3 text-sm" onClick={(e) => e.stopPropagation()}>
            <h3 id="bday-settings-title" className="font-semibold">Change birthday reward terms?</h3>
            <p className="text-xs text-gray-600 dark:text-gray-300">From now on new birthday coupons will be: <span className="font-medium">{describeRewardTerms(parsed.value)}</span>, issued {parsed.value.issue_lead_days} days before the birthday.</p>
            <p className="text-xs text-gray-500">Coupons already issued are not changed.</p>
            {msg && !msg.ok && <p className="text-xs text-red-600">{msg.text}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" disabled={busy} onClick={() => setConfirming(false)} className="rounded-full border border-gray-200 dark:border-gray-700 px-4 py-1.5 text-xs">Back</button>
              <button type="button" disabled={busy} onClick={() => void save()} className="rounded-full bg-emerald-700 px-4 py-1.5 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-40">{busy ? "Saving…" : "Confirm"}</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
