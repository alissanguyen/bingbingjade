"use client";

import { useState } from "react";

export function SignOutButton({ className, everywhere = false, label }: { className?: string; everywhere?: boolean; label?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      className={className}
      onClick={async () => {
        setBusy(true);
        try {
          await fetch("/api/customer-auth/sign-out", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ everywhere }),
          });
        } finally {
          // The cart lives in localStorage and is intentionally left untouched.
          window.location.assign("/");
        }
      }}
    >
      {busy ? "Signing out…" : label ?? "Sign out"}
    </button>
  );
}
