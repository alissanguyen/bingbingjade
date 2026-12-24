"use client";

import { useState, useSyncExternalStore } from "react";
import { engagementOptedOut, optInToEngagement, optOutOfEngagement } from "@/lib/engagement/client";
import { clearGreetingCache } from "@/app/components/AccountMenu";

const field =
  "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500";
const button = "rounded-lg bg-emerald-800 hover:bg-emerald-900 text-white text-sm font-semibold px-5 py-2 disabled:opacity-60";

function Message({ kind, text }: { kind: "ok" | "err"; text: string }) {
  return (
    <p role={kind === "err" ? "alert" : "status"} className={`text-sm ${kind === "err" ? "text-red-600 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}`}>
      {text}
    </p>
  );
}

export function ProfileForm({ initial }: { initial: { first_name: string; last_name: string; profile_phone: string } }) {
  const [v, setV] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMsg(null);
        try {
          const res = await fetch("/api/account/profile", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) });
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          setMsg(res.ok ? { kind: "ok", text: "Saved." } : { kind: "err", text: data.error ?? "Something went wrong." });
          if (res.ok) clearGreetingCache();
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="text-xs text-gray-500 dark:text-gray-400">First name<input className={field} autoComplete="given-name" maxLength={80} value={v.first_name} onChange={(e) => setV({ ...v, first_name: e.target.value })} /></label>
        <label className="text-xs text-gray-500 dark:text-gray-400">Last name<input className={field} autoComplete="family-name" maxLength={80} value={v.last_name} onChange={(e) => setV({ ...v, last_name: e.target.value })} /></label>
        <label className="text-xs text-gray-500 dark:text-gray-400">Phone (optional)<input className={field} type="tel" autoComplete="tel" maxLength={40} value={v.profile_phone} onChange={(e) => setV({ ...v, profile_phone: e.target.value })} /></label>
      </div>
      <div className="flex items-center gap-4">
        <button type="submit" disabled={busy} className={button}>{busy ? "Saving…" : "Save profile"}</button>
        {msg && <Message {...msg} />}
      </div>
    </form>
  );
}

type Open = Record<string, string>;

function RequestButton({ type, label, confirmText, open, extra }: { type: string; label: string; confirmText?: string; open: Open; extra?: Record<string, unknown> }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(open[type] ? { kind: "ok", text: "Request received — we'll reply by email." } : null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        disabled={busy || !!open[type] || msg?.kind === "ok"}
        className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60"
        onClick={async () => {
          if (confirmText && !window.confirm(confirmText)) return;
          setBusy(true);
          try {
            const res = await fetch("/api/account/requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type, ...extra }) });
            const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
            setMsg(res.ok ? { kind: "ok", text: data.message ?? "Request received." } : { kind: "err", text: data.error ?? "Something went wrong." });
          } finally {
            setBusy(false);
          }
        }}
      >
        {label}
      </button>
      {msg && <Message {...msg} />}
    </div>
  );
}

export function RequestForms({ open }: { open: Open }) {
  const [newEmail, setNewEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(open.email_change ? { kind: "ok", text: "Your email change request is being reviewed." } : null);

  return (
    <div className="mt-6 space-y-6">
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setMsg(null);
          try {
            const res = await fetch("/api/account/requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "email_change", new_email: newEmail }) });
            const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
            setMsg(res.ok ? { kind: "ok", text: "Thank you. To protect your orders and rewards, we confirm email changes personally and will reply to both addresses." } : { kind: "err", text: data.error ?? "Something went wrong." });
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="block text-xs text-gray-500 dark:text-gray-400">Change sign-in email
          <input className={field} type="email" autoComplete="email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} placeholder="new@example.com" disabled={!!open.email_change} />
        </label>
        <div className="flex flex-wrap items-center gap-4">
          <button type="submit" disabled={busy || !!open.email_change || newEmail.trim().length < 3} className={button}>Request change</button>
          {msg && <Message {...msg} />}
        </div>
        <p className="text-xs text-gray-400 dark:text-gray-500">Your orders, collection, rewards and saved addresses stay with your account when your email changes.</p>
      </form>

      <div className="space-y-3 border-t border-gray-100 dark:border-gray-800 pt-6">
        <RequestButton type="data_access" label="Request a copy of my information" open={open} />
        <RequestButton
          type="account_deletion"
          label="Request account deletion"
          open={open}
          confirmText="Request deletion of your account? We'll confirm by email before anything is deleted. Order records we must keep for tax and legal reasons are retained."
        />
      </div>
    </div>
  );
}

export function NewsletterToggle({ status }: { status: "subscribed" | "unsubscribed" | "none" }) {
  const [state, setState] = useState(status);
  const [busy, setBusy] = useState(false);
  if (state !== "subscribed") {
    return <p className="text-sm text-gray-600 dark:text-gray-300">You&rsquo;re not subscribed to our newsletter.</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-4">
      <p className="text-sm text-gray-600 dark:text-gray-300">You&rsquo;re subscribed to new arrivals and offers.</p>
      <button
        type="button"
        disabled={busy}
        className="text-sm font-semibold text-emerald-700 dark:text-emerald-400 hover:underline"
        onClick={async () => {
          setBusy(true);
          try {
            const res = await fetch("/api/account/preferences", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ newsletter: false }) });
            if (res.ok) setState("unsubscribed");
          } finally {
            setBusy(false);
          }
        }}
      >
        Unsubscribe
      </button>
    </div>
  );
}

// ── Anonymous browsing statistics (engagement tracking) opt-out ─────────────
// Stored per browser (localStorage), like the tracking itself, which is never
// tied to a device fingerprint. Global Privacy Control / Do Not Track already
// switch it off without any action here.

const noSubscribe = () => () => undefined;

export function BrowsingStatsToggle() {
  const initial = useSyncExternalStore(noSubscribe, () => (engagementOptedOut() ? "off" : "on"), () => null);
  const [override, setOverride] = useState<"on" | "off" | null>(null);
  const state = override ?? initial;
  if (state === null) return null;
  const toggle = () => {
    if (state === "on") {
      optOutOfEngagement();
      setOverride("off");
    } else {
      optInToEngagement();
      setOverride("on");
    }
  };
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 dark:border-gray-800 pt-4">
      <p className="text-sm text-gray-600 dark:text-gray-300 max-w-md">
        Analytics on this device — BingBing Jade browsing statistics, Google Analytics and Vercel Analytics. They help us choose what to source.{" "}
        {state === "on" ? "Currently on." : "Currently off."}
      </p>
      <button
        type="button"
        onClick={toggle}
        aria-pressed={state === "on"}
        className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800"
      >
        {state === "on" ? "Turn off on this device" : "Turn on"}
      </button>
    </div>
  );
}
