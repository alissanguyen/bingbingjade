"use client";

import Link from "next/link";
import { useState } from "react";
import { PROFILE_PROMPT_DISMISSED_COOKIE } from "@/lib/customer-platform/profile-prompt";

export function ProfilePrompt() {
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  function dismiss() {
    const secure = window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${PROFILE_PROMPT_DISMISSED_COOKIE}=1; Path=/account; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax${secure}`;
    setHidden(true);
  }
  return (
    <div className="relative rounded-2xl border border-emerald-100/80 dark:border-emerald-900/50 bg-gradient-to-br from-emerald-50/70 to-white dark:from-emerald-950/30 dark:to-gray-900 px-5 py-4 pr-12">
      <p className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
        Make it yours <span className="text-emerald-600 dark:text-emerald-400">♡</span>
      </p>
      <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">Personalize your profile for a more tailored jade shopping experience.</p>
      <Link href="/account/settings" className="inline-block mt-3 text-sm font-semibold text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2">
        Personalize profile &rarr;
      </Link>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss"
        title="Dismiss"
        className="absolute top-3 right-3 p-1.5 rounded-full text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 hover:bg-white/70 dark:hover:bg-gray-800 transition-colors"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
      </button>
    </div>
  );
}
