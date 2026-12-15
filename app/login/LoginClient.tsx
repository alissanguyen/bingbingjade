"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";

type Step = "email" | "code";

const inputClass =
  "w-full rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-3 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-transparent transition";
const primaryButton =
  "w-full rounded-xl bg-emerald-800 hover:bg-emerald-900 dark:bg-emerald-700 dark:hover:bg-emerald-600 text-white text-sm font-semibold tracking-wide py-3 transition-colors disabled:opacity-60 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-emerald-600";

export function LoginClient({ nextPath }: { nextPath: string }) {
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const codeRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  useEffect(() => {
    if (step === "code") codeRef.current?.focus();
  }, [step]);

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  async function requestCode(isResend: boolean) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/customer-auth/request-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; cooldownSeconds?: number; retryAfterSeconds?: number };
      if (!res.ok) {
        setError(data.error ?? "We couldn't send a code. Please try again.");
        if (res.status === 429) setCooldown(Math.min(data.retryAfterSeconds ?? 60, 3600));
        return;
      }
      setStep("code");
      setCode("");
      setCooldown(data.cooldownSeconds ?? 60);
      setNotice(isResend ? "A new code is on its way. Earlier codes no longer work." : null);
    } catch {
      setError("We couldn't reach BingBing Jade. Please check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode(submitted: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/customer-auth/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, code: submitted, next: nextPath }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; redirectTo?: string; firstVisit?: boolean };
      if (!res.ok) {
        setError(data.error ?? "That code didn't work. Please try again.");
        setCode("");
        return;
      }
      const dest = data.redirectTo ?? "/account";
      const url = data.firstVisit && dest === "/account" ? "/account?welcome=1" : dest;
      // Full navigation so the server-rendered header picks up the new session.
      window.location.assign(url);
    } catch {
      setError("We couldn't reach BingBing Jade. Please check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="text-center mb-8">
        <p className="text-[10px] sm:text-xs font-semibold uppercase tracking-[0.2em] text-emerald-700 dark:text-emerald-400 mb-3">BingBing Jade</p>
        <h1 className="text-3xl sm:text-4xl font-light text-gray-900 dark:text-gray-100 tracking-tight">Welcome to BingBing Jade</h1>
        <p className="mt-4 text-sm text-gray-500 dark:text-gray-400 leading-relaxed">
          Sign in or create an account to explore your personal jade collection, access your rewards and enjoy a more personalized shopping experience.
        </p>
        <p className="mt-2 text-xs font-semibold uppercase tracking-widest text-emerald-800 dark:text-emerald-300">No password required</p>
      </div>

      {error && (
        <p ref={errorRef} tabIndex={-1} role="alert" className="mb-4 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-sm text-red-700 dark:text-red-300 focus:outline-none">
          {error}
        </p>
      )}
      {notice && !error && (
        <p role="status" className="mb-4 rounded-xl border border-emerald-100 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/30 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-300">
          {notice}
        </p>
      )}

      {step === "email" ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && cooldown === 0) requestCode(false);
          }}
          className="space-y-4"
          noValidate
        >
          <div>
            <label htmlFor="login-email" className="block text-xs font-semibold uppercase tracking-widest text-gray-500 dark:text-gray-400 mb-2">
              Email address
            </label>
            <input
              id="login-email"
              type="email"
              name="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className={inputClass}
              aria-invalid={!!error}
            />
          </div>
          <button type="submit" disabled={busy || cooldown > 0 || email.trim().length < 3} className={primaryButton}>
            {busy ? "Sending your code…" : cooldown > 0 ? `Please wait ${cooldown}s` : "Continue with email"}
          </button>
          <div className="rounded-xl border border-emerald-100 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-emerald-950/30 px-5 py-4">
            <p className="text-xs sm:text-sm text-emerald-800 dark:text-emerald-300 leading-relaxed">
              Already shopped with us? Use the email address associated with your previous orders to access your eligible purchases and existing rewards.
            </p>
          </div>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (code.length === 6) verifyCode(code);
          }}
          className="space-y-4"
          noValidate
        >
          <p className="text-sm text-gray-600 dark:text-gray-300 text-center">
            We sent a 6-digit code to <span className="font-semibold text-gray-900 dark:text-gray-100 break-all">{email.trim().toLowerCase()}</span>.
          </p>
          <div>
            <label htmlFor="login-code" className="block text-xs font-semibold uppercase tracking-widest text-gray-500 dark:text-gray-400 mb-2">
              Verification code
            </label>
            <input
              ref={codeRef}
              id="login-code"
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              value={code}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, "").slice(0, 6);
                setCode(v);
                if (v.length === 6) verifyCode(v);
              }}
              placeholder="••••••"
              aria-describedby="login-code-help"
              aria-invalid={!!error}
              className={`${inputClass} text-center text-2xl tracking-[0.6em] font-light`}
            />
            <p id="login-code-help" className="mt-2 text-xs text-gray-400 dark:text-gray-500 text-center">
              The code expires in a few minutes and works once. Check your spam or promotions folder if you don&rsquo;t see it.
            </p>
          </div>
          <button type="submit" disabled={busy || code.length !== 6} className={primaryButton}>
            {busy ? "Verifying…" : "Sign in"}
          </button>
          <div className="flex items-center justify-between text-xs">
            <button
              type="button"
              onClick={() => { setStep("email"); setError(null); setNotice(null); setCode(""); }}
              className="text-gray-500 dark:text-gray-400 hover:text-emerald-700 dark:hover:text-emerald-400 underline-offset-2 hover:underline"
            >
              Use a different email
            </button>
            <button
              type="button"
              disabled={busy || cooldown > 0}
              onClick={() => requestCode(true)}
              className="text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2 disabled:text-gray-400 disabled:no-underline disabled:cursor-not-allowed"
            >
              {cooldown > 0 ? `Resend code in ${cooldown}s` : "Resend code"}
            </button>
          </div>
        </form>
      )}

      <p className="mt-8 text-[11px] sm:text-xs text-gray-400 dark:text-gray-500 text-center leading-relaxed">
        By continuing you agree to our{" "}
        <Link href="/policy" className="underline underline-offset-2 hover:text-gray-600 dark:hover:text-gray-300">Store Policy</Link> and{" "}
        <Link href="/privacy-policy" className="underline underline-offset-2 hover:text-gray-600 dark:hover:text-gray-300">Privacy Policy</Link>.
        Signing in never subscribes you to marketing emails.
      </p>
    </div>
  );
}
