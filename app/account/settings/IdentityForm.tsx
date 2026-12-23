"use client";

import Image from "next/image";
import { useState } from "react";
import { CustomerAvatar } from "@/app/components/JadeAvatar";
import { clearGreetingCache } from "@/app/components/AccountMenu";
import { JADE_AVATARS, PORTRAIT_AVATARS, isPortraitKey, resolveAvatar } from "@/lib/customer-platform/avatar";
import { USERNAME_MAX, normalizeUsername, parseUsername } from "@/lib/customer-platform/identity";

const field =
  "w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 pl-7 pr-3 py-2 text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-emerald-500";
const button = "rounded-lg bg-emerald-800 hover:bg-emerald-900 text-white text-sm font-semibold px-5 py-2 disabled:opacity-60";
const optionRing = (on: boolean) =>
  `rounded-full p-0.5 transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 ${on ? "ring-2 ring-emerald-600 dark:ring-emerald-400" : "ring-1 ring-transparent hover:ring-gray-300 dark:hover:ring-gray-600"}`;

/** Avatar (colour silhouette or portrait) + private @username (migrations 156/157). */
export function IdentityForm({ initial, portraitsAvailable }: { initial: { username: string; avatarKey: string }; portraitsAvailable: boolean }) {
  const [choice, setChoice] = useState(initial.avatarKey);
  const [username, setUsername] = useState(initial.username);
  const [saved, setSaved] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string; field?: string } | null>(null);

  const check = parseUsername(username);
  const localError = username.trim() && !check.ok ? check.error : null;
  const dirty = choice !== saved.avatarKey || normalizeUsername(username) !== saved.username;

  async function save() {
    if (localError) return;
    setBusy(true);
    setMsg(null);
    // A colour clears any portrait; a portrait keeps the colour for later.
    const avatar = isPortraitKey(choice)
      ? { avatar_image: choice }
      : { avatar_color: choice, ...(portraitsAvailable ? { avatar_image: null } : {}) };
    try {
      const res = await fetch("/api/account/identity", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: normalizeUsername(username), ...avatar }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; field?: string; username?: string | null; avatar?: string };
      if (!res.ok) {
        setMsg({ kind: "err", text: data.error ?? "Something went wrong.", field: data.field });
        return;
      }
      const next = { username: data.username ?? "", avatarKey: data.avatar ?? choice };
      setSaved(next);
      setChoice(next.avatarKey);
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
      <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto] gap-6 items-start">
      <div className="flex items-start gap-5 flex-wrap">
        <CustomerAvatar avatarKey={choice} size={72} className="ring-1 ring-emerald-900/10 dark:ring-emerald-200/10 shrink-0" />
        <div role="radiogroup" aria-label="Avatar" className="space-y-4 min-w-0">
          {portraitsAvailable && (
            <div>
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">Portraits</p>
              <div className="space-y-2.5">
                {([1, 2, 3] as const).map((row) => (
                  <div key={row} className="flex flex-wrap gap-2.5">
                    {PORTRAIT_AVATARS.filter((p) => p.row === row).map((p) => (
                      <button key={p.key} type="button" role="radio" aria-checked={choice === p.key} aria-label={p.label} title={p.label} onClick={() => setChoice(p.key)} className={optionRing(choice === p.key)}>
                        <Image src={p.src} alt="" width={44} height={44} unoptimized className="block w-11 h-11 rounded-full object-cover" />
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}
          <div>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">{portraitsAvailable ? "Or a colour" : "Avatar colour"}</p>
            <div className="flex flex-wrap gap-2.5">
              {JADE_AVATARS.map((p) => (
                <button key={p.key} type="button" role="radio" aria-checked={choice === p.key} aria-label={p.label} title={p.label} onClick={() => setChoice(p.key)} className={optionRing(choice === p.key)}>
                  <span className="block w-7 h-7 rounded-full" style={{ background: `linear-gradient(${p.light}, ${p.bg})` }} />
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
      <FullPreview avatarKey={choice} />
      </div>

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

/** The chosen portrait uncropped, or the colour avatar large, so the choice is easy to judge. */
function FullPreview({ avatarKey }: { avatarKey: string }) {
  const a = resolveAvatar(avatarKey);
  return (
    <figure className="w-64 sm:w-72 lg:w-80 mx-auto md:mx-0">
      <div className="aspect-square rounded-2xl overflow-hidden ring-1 ring-gray-100 dark:ring-gray-800 bg-gray-50 dark:bg-gray-900">
        {a.kind === "portrait" ? (
          <Image key={a.portrait.key} src={a.portrait.full} alt={a.portrait.label} width={448} height={448} unoptimized className="w-full h-full object-cover" />
        ) : (
          <div className="w-full h-full flex items-center justify-center" style={{ background: `linear-gradient(${a.palette.light}22, ${a.palette.bg}33)` }}>
            <CustomerAvatar avatarKey={avatarKey} size={200} />
          </div>
        )}
      </div>
      <figcaption className="mt-2 text-center text-xs text-gray-500 dark:text-gray-400">
        {a.kind === "portrait" ? a.portrait.label : a.palette.label}
      </figcaption>
    </figure>
  );
}
