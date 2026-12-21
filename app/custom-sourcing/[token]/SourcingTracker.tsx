"use client";

import { useState } from "react";

type SourcingStatus =
  | "queued" | "in_progress" | "awaiting_response" | "responded"
  | "accepted_pending_checkout" | "purchase_authorized" | "fulfilled" | "cancelled" | "closed";

interface AttemptOption {
  id: string;
  title: string;
  images_json: string[];
  videos_json: string[];
  price_cents: number;
  tier: string | null;
  color: string | null;
  dimensions: string | null;
  notes: string | null;
  status: string;
  customer_reaction: string | null;
  customer_note: string | null;
  sort_order: number | null;
}

interface Attempt {
  id: string;
  attempt_number: number;
  status: string;
  sent_at: string | null;
  response_due_at: string | null;
  responded_at: string | null;
  customer_feedback: string | null;
  sourcing_attempt_options: AttemptOption[];
}

interface Preferences {
  timeline?: string;
  preferred_color?: string;
  size_description?: string;
  translucency_preference?: string;
  exact_dimensions?: string;
  surface_finish?: string;
  pattern_description?: string;
  reference_notes?: string;
  must_haves?: string;
  [key: string]: unknown;
}

interface SourcingData {
  id: string;
  public_token: string;
  customer_name: string;
  customer_email: string;
  category: string;
  budget_min: number;
  budget_max: number | null;
  request_type: string;
  max_attempts: number;
  attempts_used: number;
  sourcing_status: SourcingStatus;
  payment_status: string;
  credit_expires_at: string | null;
  deposit_amount_cents: number;
  preferences_json: Preferences | null;
  attempts: Attempt[];
  availableCreditCents: number;
}

interface Props {
  token: string;
  data: SourcingData;
  purchaseSuccess?: boolean;
}

const STATUS_INFO: Record<SourcingStatus, { label: string; color: string; description: string }> = {
  queued: {
    label: "In Queue",
    color: "bg-blue-100 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300",
    description: "Your request is confirmed and queued. Our team is reviewing your preferences and will begin sourcing pieces that match your vision.",
  },
  in_progress: {
    label: "In Progress",
    color: "bg-amber-100 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300",
    description: "We're actively searching our trusted vendor network for pieces that match your criteria. Every option is personally evaluated for quality, authenticity, and value before it reaches you.",
  },
  awaiting_response: {
    label: "Options Ready — Review Now",
    color: "bg-violet-100 dark:bg-violet-950/40 text-violet-700 dark:text-violet-300",
    description: "Your curated options are ready below. Each piece was handpicked from our trusted vendors. Please review and respond before the deadline — you can accept a piece directly or share feedback for the next round.",
  },
  responded: {
    label: "Feedback Received",
    color: "bg-sky-100 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300",
    description: "Thank you for your feedback! Our team will review your notes and source refined options for the next round, guided by your preferences.",
  },
  accepted_pending_checkout: {
    label: "Checkout Ready",
    color: "bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300",
    description: "You've selected a piece — congratulations! Complete your checkout below, or change your mind and explore other options.",
  },
  purchase_authorized: {
    label: "Confirming With Vendor",
    color: "bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300",
    description: "Thank you for your purchase! Your card has been authorized but not yet charged. We're confirming your piece with our vendor and will charge your card once it's confirmed. If it's no longer available, we'll release the hold and keep sourcing for you.",
  },
  fulfilled: {
    label: "Complete",
    color: "bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300",
    description: "Your order is complete! Thank you for trusting us to find your perfect jade piece. We hope it brings you joy for years to come.",
  },
  cancelled: {
    label: "Cancelled",
    color: "bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400",
    description: "This sourcing request has been cancelled. Please contact us if you have any questions.",
  },
  closed: {
    label: "Closed",
    color: "bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400",
    description: "This sourcing request has been closed. Please contact us if you'd like to start a new request.",
  },
};

const TIER_LABELS: Record<string, string> = {
  standard:  "Standard",
  premium:   "Premium",
  concierge: "Concierge",
};

export function SourcingTracker({ token, data, purchaseSuccess }: Props) {
  const status = data.sourcing_status;
  const statusInfo = STATUS_INFO[status] ?? STATUS_INFO.queued;

  // Active attempt = most recent "sent" or "responded" one within deadline
  const activeAttempt = [...data.attempts]
    .reverse()
    .find((a) =>
      (a.status === "sent" || a.status === "responded") &&
      (!a.response_due_at || new Date(a.response_due_at) > new Date())
    ) ?? null;

  const [reactions, setReactions] = useState<Record<string, "liked" | "disliked" | "neutral">>(() => {
    const init: Record<string, "liked" | "disliked" | "neutral"> = {};
    for (const a of data.attempts) {
      for (const o of a.sourcing_attempt_options) {
        if (o.customer_reaction) init[o.id] = o.customer_reaction as "liked" | "disliked" | "neutral";
      }
    }
    return init;
  });
  const [notes, setNotes] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const a of data.attempts) {
      for (const o of a.sourcing_attempt_options) {
        if (o.customer_note) init[o.id] = o.customer_note;
      }
    }
    return init;
  });
  const [generalFeedback, setGeneralFeedback] = useState(activeAttempt?.customer_feedback ?? "");
  const [submittingFeedback, setSubmittingFeedback] = useState(false);
  const [feedbackSent, setFeedbackSent] = useState(!!activeAttempt?.customer_feedback);
  const [accepting, setAccepting] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submitFeedback() {
    if (!activeAttempt) return;
    setSubmittingFeedback(true); setError(null);
    try {
      const optionReactions = activeAttempt.sourcing_attempt_options.map((o) => ({
        optionId: o.id,
        reaction: reactions[o.id] ?? null,
        note:     notes[o.id] ?? null,
      }));
      const res = await fetch(`/api/sourcing/request/${token}/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: activeAttempt.id,
          optionReactions,
          generalFeedback: generalFeedback.trim() || null,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Failed to submit feedback.");
      setFeedbackSent(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmittingFeedback(false);
    }
  }

  async function acceptOption(optionId: string, attemptId: string) {
    if (!confirm("Accept this option and proceed to checkout?")) return;
    setAccepting(optionId); setError(null);
    try {
      const res = await fetch(`/api/sourcing/request/${token}/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optionId, attemptId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Failed to create checkout.");
      if (json.url) window.location.href = json.url;
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setAccepting(null);
    }
  }

  async function continueRequest() {
    if (!confirm("Discard your current selection and continue sourcing? Your checkout link will be cancelled.")) return;
    setContinuing(true); setError(null);
    try {
      const res = await fetch(`/api/sourcing/request/${token}/continue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Failed to continue request.");
      window.location.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setContinuing(false);
    }
  }

  // In checkout-ready state, exclude the attempt currently being checked out (not the activeAttempt,
  // which may be a different round still within its response window).
  const checkoutAttemptId = status === "accepted_pending_checkout"
    ? (data.attempts.find((a) => a.sourcing_attempt_options.some((o) => o.status === "converted_to_checkout"))?.id ?? null)
    : null;

  const pastAttempts = data.attempts.filter((a) => {
    if (a.status === "draft") return false;
    if (status === "accepted_pending_checkout") return a.id !== checkoutAttemptId;
    return !activeAttempt || a.id !== activeAttempt.id;
  });

  // Rounds remaining after current
  const roundsRemaining = data.max_attempts - data.attempts_used;
  const hasPastPickableOptions = pastAttempts.some((a) =>
    a.sourcing_attempt_options.some((o) => ["active", "responded", "skipped"].includes(o.status))
  );

  return (
    <div className="space-y-6">
      {/* Purchase success banner */}
      {purchaseSuccess && (
        <div className="rounded-xl border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 px-5 py-4 flex items-start gap-3">
          <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          <div>
            <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-300">Payment authorized — congratulations!</p>
            <p className="text-sm text-emerald-700 dark:text-emerald-400 mt-0.5">
              Your card has been authorized but not yet charged. We&apos;ll confirm your piece with our vendor, charge your card once it&apos;s confirmed, and reach out with shipping details.
            </p>
          </div>
        </div>
      )}

      {/* Page title */}
      <div>
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-600 dark:text-emerald-400 mb-1">
          Custom Sourcing
        </p>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
          Hello, {data.customer_name.split(" ")[0]}
        </h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
          Your {data.category} sourcing request is being handled by our team.
        </p>
      </div>

      {/* Request summary card */}
      <div className={`rounded-xl overflow-hidden ${data.request_type === "concierge" ? "concierge-card" : "bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-800"}`}>
        <div className={`px-5 py-4 flex flex-wrap items-start justify-between gap-3 ${data.request_type === "concierge" ? "border-b border-amber-900/30" : "border-b border-gray-100 dark:border-gray-800"}`}>
          <div>
            {data.request_type === "concierge" && (
              <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-amber-500 mb-1">✦ Concierge Service</p>
            )}
            <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
              {data.category.charAt(0).toUpperCase() + data.category.slice(1)} Sourcing Request
            </p>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
              Budget: ${data.budget_min.toLocaleString()}{data.budget_max ? `–$${data.budget_max.toLocaleString()}` : "+"} &middot; {TIER_LABELS[data.request_type] ?? data.request_type} tier
            </p>
          </div>
          <span className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold ${statusInfo.color}`}>
            {statusInfo.label}
          </span>
        </div>
        <div className="px-5 py-4 text-sm text-gray-600 dark:text-gray-300 leading-relaxed">
          {statusInfo.description}
        </div>
        {data.payment_status === "authorized" && (
          <div className="px-5 py-3 bg-sky-50 dark:bg-sky-950/20 border-t border-sky-100 dark:border-sky-900 text-xs text-sky-700 dark:text-sky-300">
            Your ${(data.deposit_amount_cents / 100).toFixed(0)} deposit is authorized on your card but not yet charged. We&apos;ll charge it when we begin sourcing.
          </div>
        )}
        {data.sourcing_status === "accepted_pending_checkout" && data.availableCreditCents > 0 && (
          <div className="px-5 py-3 bg-emerald-50 dark:bg-emerald-950/20 border-t border-emerald-100 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
            Your ${(data.deposit_amount_cents / 100).toFixed(0)} sourcing deposit has been applied as a discount on your checkout.
          </div>
        )}
      </div>

      {/* Request details summary */}
      {data.preferences_json && Object.keys(data.preferences_json).length > 0 && (() => {
        const p = data.preferences_json!;
        const rows: { label: string; value: string }[] = [];
        if (p.timeline)                rows.push({ label: "Timeline",       value: String(p.timeline).replace(/_/g, " ") });
        if (p.preferred_color)         rows.push({ label: "Color",          value: String(p.preferred_color) });
        if (p.size_description)        rows.push({ label: "Size",           value: String(p.size_description) });
        if (p.translucency_preference) rows.push({ label: "Translucency",   value: String(p.translucency_preference).replace(/_/g, " ") });
        if (p.exact_dimensions)        rows.push({ label: "Dimensions",     value: String(p.exact_dimensions) });
        if (p.surface_finish)          rows.push({ label: "Surface finish", value: String(p.surface_finish) });
        if (p.pattern_description)     rows.push({ label: "Pattern",        value: String(p.pattern_description) });
        if (p.reference_notes)         rows.push({ label: "Notes",          value: String(p.reference_notes) });
        if (p.must_haves)              rows.push({ label: "Must-haves",     value: String(p.must_haves) });
        if (rows.length === 0) return null;
        return (
          <details className="group rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 overflow-hidden">
            <summary className="px-5 py-3.5 flex items-center justify-between gap-2 cursor-pointer list-none select-none">
              <p className="text-xs font-semibold uppercase tracking-[0.15em] text-gray-500 dark:text-gray-400">
                Your Request Details
              </p>
              <svg className="w-4 h-4 text-gray-400 transition-transform group-open:rotate-180" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </summary>
            <div className="border-t border-gray-100 dark:border-gray-800 px-5 py-4 grid sm:grid-cols-2 gap-x-6 gap-y-3">
              {rows.map(({ label, value }) => (
                <div key={label}>
                  <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-gray-400 dark:text-gray-500 mb-0.5">{label}</p>
                  <p className="text-sm text-gray-800 dark:text-gray-200">{value}</p>
                </div>
              ))}
            </div>
          </details>
        );
      })()}

      {/* Trust block — shown while sourcing */}
      {(status === "queued" || status === "in_progress" || status === "responded") && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 overflow-hidden">
          <div className="px-5 pt-4 pb-2 border-b border-gray-100 dark:border-gray-800">
            <p className="text-xs font-semibold uppercase tracking-[0.15em] text-gray-400 dark:text-gray-500">What we&apos;re doing for you</p>
          </div>
          <div className="grid sm:grid-cols-3 gap-0">
            {[
              { emoji: "🔍", title: "Trusted Vendor Network", body: "We source exclusively from vendors we've vetted personally — many of whom aren't accessible to the general public." },
              { emoji: "✨", title: "Authenticity Guaranteed", body: "Every piece we present is natural jadeite, evaluated for quality, color, and craftsmanship before reaching you." },
              { emoji: "🎯", title: "Curated to Your Criteria", body: "We match pieces to your budget, size, style, and preferences — not just whatever's available." },
            ].map(({ emoji, title, body }) => (
              <div key={title} className="px-5 py-4">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="text-base">{emoji}</span>
                  <p className="text-xs font-semibold text-gray-800 dark:text-gray-200">{title}</p>
                </div>
                <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">{body}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/20 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </div>
      )}

      {/* ── CHECKOUT READY state: selection + options ───────────── */}
      {status === "accepted_pending_checkout" && (
        <div className="space-y-4">
          {/* Current selection + checkout actions */}
          {(() => {
            // Find the converted_to_checkout option
            const checkoutAttempt = data.attempts.find((a) =>
              a.sourcing_attempt_options.some((o) => o.status === "converted_to_checkout")
            );
            const checkoutOption = checkoutAttempt?.sourcing_attempt_options.find(
              (o) => o.status === "converted_to_checkout"
            );
            return checkoutAttempt && checkoutOption ? (
              <div className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-white dark:bg-gray-900 overflow-hidden">
                <div className="px-5 py-4 border-b border-emerald-100 dark:border-emerald-900">
                  <p className="text-xs font-semibold uppercase tracking-[0.12em] text-emerald-600 dark:text-emerald-400 mb-0.5">
                    Your Selection — Round {checkoutAttempt.attempt_number}
                  </p>
                  <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">{checkoutOption.title}</h2>
                  <p className="text-lg font-bold text-emerald-600 dark:text-emerald-400">
                    ${(checkoutOption.price_cents / 100).toLocaleString("en-US", { minimumFractionDigits: 0 })}
                  </p>
                  {(checkoutOption.images_json as string[]).length > 0 && (
                    <div className="flex gap-2 mt-2 overflow-x-auto pb-1">
                      {(checkoutOption.images_json as string[]).slice(0, 4).map((url, i) => (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img key={i} src={url} alt="" className="h-20 w-20 object-cover rounded-lg border border-gray-200 dark:border-gray-700 shrink-0" />
                      ))}
                    </div>
                  )}
                </div>
                <div className="px-5 py-4 flex flex-wrap gap-3 items-center">
                  <button
                    type="button"
                    onClick={() => acceptOption(checkoutOption.id, checkoutAttempt.id)}
                    disabled={!!accepting}
                    className="px-5 py-2.5 text-sm font-semibold bg-emerald-700 hover:bg-emerald-800 text-white rounded-lg transition-colors disabled:opacity-50"
                  >
                    {accepting === checkoutOption.id ? "Processing…" : "Resume Checkout →"}
                  </button>
                  {roundsRemaining > 0 && (
                    <button
                      type="button"
                      onClick={continueRequest}
                      disabled={continuing}
                      className="px-4 py-2.5 text-sm font-medium text-gray-600 dark:text-gray-300 border border-gray-300 dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors disabled:opacity-50"
                    >
                      {continuing ? "Cancelling…" : `Continue Sourcing (${roundsRemaining} round${roundsRemaining > 1 ? "s" : ""} left)`}
                    </button>
                  )}
                </div>
              </div>
            ) : null;
          })()}

          {/* Pick from previous round */}
          {hasPastPickableOptions && (
            <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 dark:border-gray-800">
                <p className="text-xs font-semibold uppercase tracking-[0.15em] text-gray-500 dark:text-gray-400">
                  Or pick from a previous round
                </p>
                <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">
                  Changed your mind? Accept any piece from a previous round instead — your checkout window resets.
                </p>
              </div>
              {renderPastRounds(true)}
            </div>
          )}
        </div>
      )}

      {/* ── ACTIVE ATTEMPT ──────────────────────────────────────── */}
      {activeAttempt && status !== "accepted_pending_checkout" && (
        <div className="rounded-xl border border-violet-200 dark:border-violet-800 bg-white dark:bg-gray-950 overflow-hidden">
          <div className="px-5 py-4 border-b border-violet-100 dark:border-violet-900 flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.12em] text-violet-600 dark:text-violet-400 mb-0.5">
                Round {activeAttempt.attempt_number} of {data.max_attempts}
              </p>
              <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Your Options</h2>
            </div>
            {activeAttempt.response_due_at && (
              <div className="text-right">
                <p className="text-[10px] font-semibold uppercase tracking-[0.1em] text-gray-400 dark:text-gray-500">Respond by</p>
                <p className={`text-sm font-semibold ${new Date(activeAttempt.response_due_at) < new Date(Date.now() + 24 * 3600_000) ? "text-amber-600 dark:text-amber-400" : "text-gray-700 dark:text-gray-300"}`}>
                  {new Date(activeAttempt.response_due_at).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}
                </p>
              </div>
            )}
          </div>

          <div className="divide-y divide-gray-100 dark:divide-gray-800">
            {activeAttempt.sourcing_attempt_options
              .filter((o) => ["active", "responded", "converted_to_checkout"].includes(o.status))
              .map((option) => {
                const pendingCheckout = option.status === "converted_to_checkout";
                const reaction = reactions[option.id] ?? null;
                const note = notes[option.id] ?? "";
                return (
                  <div key={option.id} className="px-5 py-5">
                    {(option.images_json as string[]).length > 0 && (
                      <div className="flex gap-2 mb-3 overflow-x-auto pb-1">
                        {(option.images_json as string[]).map((url, i) => (
                          <a key={i} href={url} target="_blank" rel="noreferrer" className="shrink-0">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={url} alt={`${option.title} image ${i + 1}`} className="h-32 w-32 object-cover rounded-lg border border-gray-200 dark:border-gray-700 hover:opacity-90 transition-opacity" onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }} />
                          </a>
                        ))}
                      </div>
                    )}
                    {(option.videos_json as string[]).length > 0 && (
                      <div className="flex flex-col gap-3 mb-3">
                        {(option.videos_json as string[]).map((url, i) => (
                          <video key={i} src={url} controls playsInline muted className="w-full max-h-72 rounded-lg border border-gray-200 dark:border-gray-700 bg-black" />
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
                      <div>
                        <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">{option.title}</h3>
                        <p className="text-lg font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">
                          ${(option.price_cents / 100).toLocaleString("en-US", { minimumFractionDigits: 0 })}
                        </p>
                        <div className="flex flex-wrap gap-x-3 text-xs text-gray-400 dark:text-gray-500 mt-0.5">
                          {option.tier && <span>{option.tier}</span>}
                          {option.color && <span>{option.color}</span>}
                          {option.dimensions && <span>{option.dimensions}</span>}
                        </div>
                        {option.notes && <p className="mt-1.5 text-sm text-gray-600 dark:text-gray-300">{option.notes}</p>}
                      </div>
                      {pendingCheckout ? (
                        <button type="button" onClick={() => acceptOption(option.id, activeAttempt.id)} disabled={!!accepting}
                          className="shrink-0 px-4 py-2 text-sm font-semibold bg-amber-600 hover:bg-amber-700 text-white rounded-lg transition-colors disabled:opacity-50">
                          {accepting === option.id ? "Processing…" : "Resume Checkout"}
                        </button>
                      ) : !feedbackSent && (
                        <button type="button" onClick={() => acceptOption(option.id, activeAttempt.id)} disabled={!!accepting}
                          className="shrink-0 px-4 py-2 text-sm font-semibold bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg transition-colors disabled:opacity-50">
                          {accepting === option.id ? "Processing…" : "Accept & Checkout"}
                        </button>
                      )}
                    </div>
                    {!feedbackSent && !pendingCheckout && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">Your reaction:</p>
                        <div className="flex gap-2">
                          {(["liked", "neutral", "disliked"] as const).map((r) => (
                            <button key={r} type="button" onClick={() => setReactions((prev) => ({ ...prev, [option.id]: r }))}
                              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                                reaction === r
                                  ? r === "liked"    ? "border-emerald-400 bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300"
                                  : r === "disliked" ? "border-red-400 bg-red-100 dark:bg-red-950/40 text-red-700 dark:text-red-300"
                                  :                   "border-gray-400 bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300"
                                  : "border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-600"
                              }`}>
                              {r === "liked" ? "Liked" : r === "disliked" ? "Not for me" : "Neutral"}
                            </button>
                          ))}
                        </div>
                        <input type="text" value={note} onChange={(e) => setNotes((prev) => ({ ...prev, [option.id]: e.target.value }))}
                          placeholder="Optional note (e.g. love the color but too large)"
                          className="w-full px-3 py-1.5 text-xs rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-1 focus:ring-emerald-500" />
                      </div>
                    )}
                    {feedbackSent && option.customer_reaction && (
                      <div className="flex items-center gap-2">
                        <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                          option.customer_reaction === "liked"    ? "bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300"
                          : option.customer_reaction === "disliked" ? "bg-red-100 dark:bg-red-950/40 text-red-600 dark:text-red-400"
                          :                                           "bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400"
                        }`}>
                          {option.customer_reaction === "liked" ? "You liked this" : option.customer_reaction === "disliked" ? "Not for you" : "Neutral"}
                        </span>
                        {option.customer_note && <span className="text-xs text-gray-400 italic">&quot;{option.customer_note}&quot;</span>}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>

          {/* General feedback */}
          {!feedbackSent ? (
            <div className="px-5 py-4 bg-gray-50 dark:bg-gray-900/40 border-t border-gray-100 dark:border-gray-800 space-y-3">
              <div>
                <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
                  Any overall feedback for us? <span className="text-gray-400 font-normal">(optional)</span>
                </label>
                <textarea value={generalFeedback} onChange={(e) => setGeneralFeedback(e.target.value)}
                  placeholder="e.g. I prefer something with more green, or size is perfect..." rows={3}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-800 dark:text-gray-200 focus:outline-none focus:ring-1 focus:ring-emerald-500 resize-none" />
              </div>
              <div className="flex gap-3 items-center">
                <button type="button" onClick={submitFeedback} disabled={submittingFeedback}
                  className="px-4 py-2 text-sm font-semibold bg-gray-800 dark:bg-gray-200 hover:bg-gray-700 dark:hover:bg-white text-white dark:text-gray-900 rounded-lg transition-colors disabled:opacity-50">
                  {submittingFeedback ? "Submitting…" : "Submit Feedback"}
                </button>
                <p className="text-xs text-gray-400 dark:text-gray-500">You can also accept an option above to proceed directly to checkout.</p>
              </div>
            </div>
          ) : (
            <div className="px-5 py-4 bg-emerald-50 dark:bg-emerald-950/20 border-t border-emerald-100 dark:border-emerald-900 flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-sm text-emerald-700 dark:text-emerald-300 font-medium">Thank you for your feedback! We&apos;ll review it and follow up soon.</p>
                {activeAttempt.customer_feedback && (
                  <p className="mt-1 text-xs text-emerald-600 dark:text-emerald-400 italic">&quot;{activeAttempt.customer_feedback}&quot;</p>
                )}
              </div>
              <button type="button" onClick={() => setFeedbackSent(false)}
                className="shrink-0 text-xs text-emerald-700 dark:text-emerald-400 underline underline-offset-2 hover:no-underline">
                Update feedback
              </button>
            </div>
          )}

          {/* Pick from previous round (also available from active round) */}
          {hasPastPickableOptions && (
            <div className="px-5 py-3 bg-gray-50 dark:bg-gray-900/30 border-t border-gray-100 dark:border-gray-800">
              <p className="text-xs text-gray-400 dark:text-gray-500">
                Prefer something from a previous round? See <a href="#previous-rounds" className="underline underline-offset-2 text-emerald-600 dark:text-emerald-400">past rounds</a> below.
              </p>
            </div>
          )}
        </div>
      )}

      {/* ── PAST ROUNDS (accordion) ──────────────────────────────── */}
      {pastAttempts.length > 0 && status !== "accepted_pending_checkout" && (
        <div id="previous-rounds" className="space-y-3">
          <p className="text-xs font-semibold uppercase tracking-[0.15em] text-gray-400 dark:text-gray-500">Previous Rounds</p>
          {renderPastRounds(false)}
        </div>
      )}

      {/* ── ALL ROUNDS DONE (no active, no checkout) ─────────────── */}
      {!activeAttempt && status !== "accepted_pending_checkout" && status !== "fulfilled" && status !== "cancelled" && status !== "closed" && data.attempts.length > 0 && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-5 py-5 space-y-3">
          <p className="text-sm font-semibold text-gray-800 dark:text-gray-200">Didn&apos;t find the right piece?</p>
          {hasPastPickableOptions ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              You can still pick from any previous round — see the options above. Or, if you&apos;d prefer to keep your deposit as store credit (valid for 1 year), <a href="/contact" className="text-emerald-600 dark:text-emerald-400 underline underline-offset-2">reach out to us</a>.
            </p>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Your deposit remains as store credit, valid for 1 year. <a href="/contact" className="text-emerald-600 dark:text-emerald-400 underline underline-offset-2">Contact us</a> to apply it or start a new request.
            </p>
          )}
        </div>
      )}

      {/* ── EMPTY (queued/in_progress with no attempts) ───────────── */}
      {(status === "queued" || status === "in_progress") && data.attempts.length === 0 && (
        <div className="rounded-xl border border-dashed border-emerald-200 dark:border-emerald-800 bg-emerald-50/40 dark:bg-emerald-950/10 px-6 py-10 text-center">
          <div className="w-12 h-12 rounded-full bg-emerald-100 dark:bg-emerald-950/40 flex items-center justify-center mx-auto mb-3">
            <svg className="w-5 h-5 text-emerald-600 dark:text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <p className="text-sm font-semibold text-gray-800 dark:text-gray-200 mb-1">Your sourcing is underway</p>
          <p className="text-xs text-gray-500 dark:text-gray-400 max-w-sm mx-auto leading-relaxed">
            We&apos;ll notify you at <span className="font-medium text-gray-700 dark:text-gray-300">{data.customer_email}</span> as soon as your curated options are ready to review.
          </p>
        </div>
      )}

      {/* ── FULFILLED ─────────────────────────────────────────────── */}
      {status === "fulfilled" && (
        <div className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/20 px-6 py-8 text-center">
          <p className="text-base font-semibold text-emerald-700 dark:text-emerald-300 mb-1">Order Complete</p>
          <p className="text-sm text-emerald-600 dark:text-emerald-400">Your jade piece is on its way. Thank you for choosing BingBing Jade!</p>
        </div>
      )}
    </div>
  );

  function renderPastRounds(compact: boolean) {
    return pastAttempts.map((attempt) => (
      <details key={attempt.id} className="group rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-950 overflow-hidden">
        <summary className="px-5 py-3 flex items-center justify-between gap-2 cursor-pointer list-none select-none">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
              Round {attempt.attempt_number}
              {attempt.status === "skipped" && (
                <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400">skipped</span>
              )}
              {attempt.status === "expired" && (
                <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-red-500 dark:text-red-400">expired</span>
              )}
            </span>
          </div>
          <div className="flex items-center gap-3">
            {attempt.sent_at && (
              <span className="text-xs text-gray-400 dark:text-gray-500">
                {new Date(attempt.sent_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
              </span>
            )}
            <svg className="w-4 h-4 text-gray-400 transition-transform group-open:rotate-180 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </div>
        </summary>
        <div className="border-t border-gray-100 dark:border-gray-800 divide-y divide-gray-100 dark:divide-gray-800">
          {attempt.sourcing_attempt_options.map((opt) => {
            const canAccept = ["active", "responded", "skipped"].includes(opt.status);
            return (
              <div key={opt.id} className={`px-5 py-4 ${compact ? "" : ""}`}>
                {/* Images */}
                {(opt.images_json as string[]).length > 0 && (
                  <div className="flex gap-2 mb-3 overflow-x-auto pb-1">
                    {(opt.images_json as string[]).slice(0, compact ? 3 : 6).map((url, i) => (
                      <a key={i} href={url} target="_blank" rel="noreferrer" className="shrink-0">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={url} alt={`${opt.title} ${i + 1}`} className="h-24 w-24 object-cover rounded-lg border border-gray-200 dark:border-gray-700 hover:opacity-90 transition-opacity" onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }} />
                      </a>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-gray-800 dark:text-gray-200">{opt.title}</p>
                    <p className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                      ${(opt.price_cents / 100).toLocaleString("en-US")}
                    </p>
                    <div className="flex flex-wrap gap-x-3 text-xs text-gray-400 dark:text-gray-500 mt-0.5">
                      {opt.tier && <span>{opt.tier}</span>}
                      {opt.color && <span>{opt.color}</span>}
                      {opt.dimensions && <span>{opt.dimensions}</span>}
                    </div>
                    {opt.notes && <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">{opt.notes}</p>}
                    {opt.customer_reaction && (
                      <span className={`inline-flex mt-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        opt.customer_reaction === "liked"    ? "bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300"
                        : opt.customer_reaction === "disliked" ? "bg-red-100 dark:bg-red-950/40 text-red-600 dark:text-red-400"
                        :                                         "bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400"
                      }`}>
                        {opt.customer_reaction === "liked" ? "You liked this" : opt.customer_reaction === "disliked" ? "Not for me" : "Neutral"}
                      </span>
                    )}
                    {opt.customer_note && <p className="text-xs text-gray-400 italic mt-0.5">&quot;{opt.customer_note}&quot;</p>}
                  </div>
                  {canAccept && (
                    <button type="button" onClick={() => acceptOption(opt.id, attempt.id)} disabled={!!accepting}
                      className="px-3 py-1.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg transition-colors disabled:opacity-50 shrink-0">
                      {accepting === opt.id ? "…" : "Accept this piece"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          {attempt.customer_feedback && (
            <div className="px-5 py-3 bg-gray-50 dark:bg-gray-900/40">
              <p className="text-xs text-gray-400 dark:text-gray-500">Your feedback: <em className="text-gray-600 dark:text-gray-300">&quot;{attempt.customer_feedback}&quot;</em></p>
            </div>
          )}
        </div>
      </details>
    ));
  }
}
