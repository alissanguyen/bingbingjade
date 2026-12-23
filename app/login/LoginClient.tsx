"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { clearGreetingCache } from "@/app/components/AccountMenu";

type Step = "email" | "code" | "success";

/** How long the success confirmation shows before moving on (spec: 800–1200ms). */
const SUCCESS_HOLD_MS = 1100;
const SUCCESS_HOLD_REDUCED_MS = 800;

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
  const [errorReason, setErrorReason] = useState<string | null>(null);
  const [isNewCustomer, setIsNewCustomer] = useState(false);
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
    if (!error) return;
    // On the code step keep the keyboard up: the alert is still announced (role="alert").
    if (step === "code") codeRef.current?.focus();
    else errorRef.current?.focus();
  }, [error, step]);

  async function requestCode(isResend: boolean) {
    setBusy(true);
    setError(null);
    setErrorReason(null);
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
    setErrorReason(null);
    let succeeded = false;
    try {
      const res = await fetch("/api/customer-auth/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, code: submitted, next: nextPath }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; reason?: string; redirectTo?: string; firstVisit?: boolean };
      if (!res.ok) {
        setError(data.error ?? "That code didn't work. Please try again.");
        setErrorReason(data.reason ?? null);
        setCode("");
        return;
      }
      succeeded = true;
      const dest = data.redirectTo ?? "/account";
      const url = data.firstVisit && dest === "/account" ? "/account?welcome=1" : dest;
      // The session cookies are already set by this response: let the navbar
      // show the signed-in avatar now, confirm briefly, then move on with a
      // full navigation so every server-rendered part picks up the session.
      setIsNewCustomer(!!data.firstVisit);
      setStep("success");
      clearGreetingCache(); // also notifies the navbar
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      window.setTimeout(() => window.location.assign(url), reduced ? SUCCESS_HOLD_REDUCED_MS : SUCCESS_HOLD_MS);
    } catch {
      setError("We couldn't reach BingBing Jade. Please check your connection and try again.");
    } finally {
      if (!succeeded) setBusy(false);
    }
  }

  if (step === "success") {
    return (
      <div role="status" aria-live="polite" className="flex flex-col items-center text-center py-16 sm:py-24">
        <span className="bbj-success-pop flex items-center justify-center w-20 h-20 rounded-full bg-emerald-50 dark:bg-emerald-950/60 ring-1 ring-emerald-100 dark:ring-emerald-900">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="9.25" stroke="currentColor" strokeWidth="1.6" className="text-emerald-700 dark:text-emerald-400 bbj-success-ring" pathLength={1} />
            <path d="M8 12.4l2.7 2.7L16.2 9.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className="text-emerald-700 dark:text-emerald-400 bbj-success-check" pathLength={1} />
          </svg>
        </span>
        <h1 className="bbj-success-fade mt-6 text-2xl sm:text-3xl font-light tracking-tight text-gray-900 dark:text-gray-100">
          {isNewCustomer ? "Welcome to BingBing Jade!" : "You’re signed in!"}
        </h1>
        <p className="bbj-success-fade mt-3 text-sm text-gray-500 dark:text-gray-400">
          {isNewCustomer ? "Welcome to your personal jade journey ♡" : "Welcome back to your jade journey ♡"}
        </p>
      </div>
    );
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
          {errorReason === "expired" && step === "code" && (
            <>
              {" "}
              <button
                type="button"
                disabled={busy || cooldown > 0}
                onClick={() => requestCode(true)}
                className="font-semibold underline underline-offset-2 disabled:no-underline disabled:opacity-60"
              >
                {cooldown > 0 ? `Send a new code in ${cooldown}s` : "Send a new code"}
              </button>
            </>
          )}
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
              enterKeyHint="go"
              value={code}
              disabled={busy}
              onChange={(e) => {
                // Accepts a full pasted code ("123 456", "Code: 123456") and native autofill.
                const v = e.target.value.replace(/\D/g, "").slice(0, 6);
                setCode(v);
                if (error && v.length > 0) { setError(null); setErrorReason(null); }
                if (v.length === 6) verifyCode(v);
              }}
              placeholder="••••••"
              aria-describedby="login-code-help"
              aria-invalid={!!error}
              className={`${inputClass} text-center text-2xl tracking-[0.6em] font-light disabled:opacity-70 ${error ? "border-red-300 dark:border-red-800 focus:ring-red-400" : ""}`}
            />
            <p id="login-code-help" className="mt-2 text-xs text-gray-400 dark:text-gray-500 text-center">
              The code expires in a few minutes and works once.
            </p>
          </div>
          <button type="submit" disabled={busy || code.length !== 6} className={primaryButton}>
            {busy ? (
              <span className="inline-flex items-center justify-center gap-2">
                <svg className="motion-safe:animate-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.3" strokeWidth="3" />
                  <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                </svg>
                Verifying…
              </span>
            ) : "Sign in"}
          </button>
          <div className="flex items-center justify-between text-xs">
            <button
              type="button"
              onClick={() => { setStep("email"); setError(null); setErrorReason(null); setNotice(null); setCode(""); }}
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
          <div className="rounded-xl bg-gray-50 dark:bg-gray-900/70 border border-gray-100 dark:border-gray-800 px-4 py-3 text-center">
            <p className="text-xs font-semibold text-gray-600 dark:text-gray-300">Can&rsquo;t find your email?</p>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
              Please check your spam, junk, or promotions folder before requesting a new code.
            </p>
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
