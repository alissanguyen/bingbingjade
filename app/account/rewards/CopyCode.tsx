"use client";

import { useState } from "react";

export function CopyCode({ value, small = false }: { value: string; small?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-gray-50 dark:bg-gray-800 px-4 py-2.5">
      <span className={small ? "text-xs text-gray-600 dark:text-gray-300 truncate" : "font-mono text-sm font-semibold tracking-widest text-gray-900 dark:text-gray-100"}>{value}</span>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            /* clipboard blocked */
          }
        }}
        className="shrink-0 text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline"
        aria-live="polite"
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
