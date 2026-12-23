"use client";

import { useState } from "react";
import { JadeAvatar } from "@/app/components/JadeAvatar";
import { clearGreetingCache } from "@/app/components/AccountMenu";
import { JADE_AVATARS } from "@/lib/customer-platform/avatar";
import { USERNAME_MAX, normalizeUsername, parseUsername } from "@/lib/customer-platform/identity";

const field =
  "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 pl-7 pr-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500";
const button = "rounded-lg bg-emerald-800 hover:bg-emerald-900 text-white text-sm font-semibold px-5 py-2 disabled:opacity-60";

/** Avatar colour + private @username (migration_155). */
export function IdentityForm({ initial }: { initial: { username: string; avatarIndex: number } }) {
  const [color, setColor] = useState(initial.avatarIndex);
  const [username, setUsername] = useState(initial.username);
  const [saved, setSaved] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string; field?: string } | null>(null);

  const check = parseUsername(username);
  const localError = username.trim() && !check.ok ? check.error : null;
  const dirty = color !== saved.avatarIndex || normalizeUsername(username) !== saved.username;

  async function save() {
    if (localError) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/account/identity", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: normalizeUsername(username), avatar_color: JADE_AVATARS[color].key }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; field?: string; username?: string | null; avatar?: number };
      if (!res.ok) {
        setMsg({ kind: "err", text: data.error ?? "Something went wrong.", field: data.field });
        return;
      }
      const next = { username: data.username ?? "", avatarIndex: data.avatar ?? color };
      setSaved(next);
      setUsername(next.username);
      setMsg({ kind: "ok", text: "Saved." });
      clearGreetingCache(); // navbar re-reads the new avatar cookie and @username
    } finally {
      setBusy(false);
    }
  }

  const usernameError = localError ?? (msg?.kind === "err" && msg.field === "username" ? msg.text : null);

  return (
    <form className="space-y-6" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <fieldset>
        <legend className="text-xs text-gray-500 dark:text-gray-400 mb-3">Avatar colour</legend>
        <div className="flex items-center gap-5 flex-wrap">
          <JadeAvatar index={color} size={64} className="rounded-full ring-1 ring-emerald-900/10 dark:ring-emerald-200/10" />
          <div role="radiogroup" aria-label="Avatar colour" className="flex flex-wrap gap-2.5">
            {JADE_AVATARS.map((p, i) => (
              <button
                key={p.key}
                type="button"
                role="radio"
                aria-checked={color === i}
                aria-label={p.label}
                title={p.label}
                onClick={() => setColor(i)}
                className={`rounded-full p-0.5 transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 ${color === i ? "ring-2 ring-emerald-600 dark:ring-emerald-400" : "ring-1 ring-transparent hover:ring-gray-300 dark:hover:ring-gray-600"}`}
              >
                <span className="block w-7 h-7 rounded-full" style={{ background: `linear-gradient(${p.light}, ${p.bg})` }} />
              </button>
            ))}
          </div>
        </div>
      </fieldset>

      <div className="max-w-sm">
        <label htmlFor="profile-username" className="text-xs text-gray-500 dark:text-gray-400">Username (optional)</label>
        <div className="relative mt-1">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">@</span>
          <input
            id="profile-username"
            className={`${field} ${usernameError ? "border-red-300 dark:border-red-800 focus:ring-red-400" : ""}`}
            value={username}
            onChange={(e) => { setUsername(e.target.value.replace(/^@+/, "")); if (msg?.kind === "err") setMsg(null); }}
            maxLength={USERNAME_MAX + 1}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="yourname"
            aria-invalid={!!usernameError}
            aria-describedby="profile-username-help"
          />
        </div>
        <p id="profile-username-help" className={`mt-1.5 text-xs ${usernameError ? "text-red-600 dark:text-red-400" : "text-gray-400 dark:text-gray-500"}`}>
          {usernameError ?? "3–20 letters, numbers, periods or underscores. Only you can see it."}
        </p>
      </div>

      <div className="flex items-center gap-4">
        <button type="submit" disabled={busy || !dirty || !!localError} className={button}>{busy ? "Saving…" : "Save"}</button>
        {msg && msg.field !== "username" && (
          <p role={msg.kind === "err" ? "alert" : "status"} className={`text-sm ${msg.kind === "err" ? "text-red-600 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}`}>{msg.text}</p>
        )}
      </div>
    </form>
  );
}
