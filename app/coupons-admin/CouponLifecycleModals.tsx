"use client";

import { useEffect, useState } from "react";
import {
  COUPON_EMAIL_TYPE_LABEL,
  COUPON_STATUS_LABEL,
  EXTENSION_PRESETS_DAYS,
  businessYmd,
  computeExtendedExpiry,
  describeExpiry,
  endOfBusinessDay,
  formatCouponDate,
  getCouponEffectiveStatus,
  getCouponEmailEligibility,
  isPastExpiry,
  type CouponEffectiveStatus,
  type CouponEmailType,
} from "@/lib/coupon-status";
import type { Campaign } from "./CouponsAdminClient";

// ── Shared bits ───────────────────────────────────────────────────────────────

export const STATUS_BADGE_CLS: Record<CouponEffectiveStatus, string> = {
  active: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400",
  expired: "bg-red-50 text-red-700/80 dark:bg-red-950/40 dark:text-red-400/80",
  redeemed: "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300",
  inactive: "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400",
  scheduled: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300",
};

export function StatusBadge({ status }: { status: CouponEffectiveStatus }) {
  return (
    <span className={`px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${STATUS_BADGE_CLS[status]}`}>
      {COUPON_STATUS_LABEL[status]}
    </span>
  );
}

function ModalShell({ title, subtitle, onClose, children }: { title: string; subtitle?: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-md bg-white dark:bg-gray-900 rounded-xl border border-gray-200 dark:border-gray-800 shadow-xl p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{title}</h2>
            {subtitle && <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-lg leading-none mt-0.5">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ── Edit expiration ───────────────────────────────────────────────────────────

type Proposal = { endsAt: string | null; label: string };

export function EditExpirationModal({
  coupon,
  now,
  onClose,
  onSaved,
}: {
  coupon: Campaign;
  now: Date;
  onClose: () => void;
  onSaved: (updated: Campaign) => void;
}) {
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [customDate, setCustomDate] = useState(coupon.ends_at ? businessYmd(coupon.ends_at) : "");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const expired = isPastExpiry(coupon.ends_at, now);
  const statusNow = getCouponEffectiveStatus(coupon, now);
  const statusAfter = proposal ? getCouponEffectiveStatus({ ...coupon, ends_at: proposal.endsAt }, now) : null;
  const todayYmd = businessYmd(now);

  function pick(p: Proposal) {
    setProposal(p);
    setConfirming(false);
    setError(null);
  }

  async function save() {
    if (!proposal) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/coupons/${coupon.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ends_at: proposal.endsAt, expiration_reason: proposal.label }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error ?? "Failed to save."); return; }
      onSaved({ ...coupon, ...data, redemption_count: data.redemption_count ?? coupon.redemption_count });
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell title="Edit expiration" subtitle={`${coupon.code}${coupon.customer_email ? ` · ${coupon.customer_email}` : ""}`} onClose={onClose}>
      <div className="rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2.5 text-sm space-y-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-gray-500 dark:text-gray-400 text-xs">Current expiration</span>
          <StatusBadge status={statusNow} />
        </div>
        <p className="font-medium text-gray-900 dark:text-gray-100">{coupon.ends_at ? formatCouponDate(coupon.ends_at) : "No expiration date"}</p>
        {coupon.ends_at && <p className="text-xs text-gray-500 dark:text-gray-400">{describeExpiry(coupon.ends_at, now)}</p>}
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
          Extend by <span className="font-normal">({expired || !coupon.ends_at ? "from today, since it has expired" : "from the current expiration"})</span>
        </p>
        <div className="flex flex-wrap gap-1.5">
          {EXTENSION_PRESETS_DAYS.map((d) => {
            const endsAt = computeExtendedExpiry(coupon.ends_at, d, now);
            const selected = proposal?.endsAt === endsAt && proposal.label === `Extend ${d} days`;
            return (
              <button
                key={d}
                type="button"
                onClick={() => pick({ endsAt, label: `Extend ${d} days` })}
                className={`text-xs px-2.5 py-1.5 rounded-md border transition-colors ${selected ? "border-violet-500 bg-violet-50 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300" : "border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"}`}
              >
                +{d} days
              </button>
            );
          })}
        </div>
      </div>

      <div className="space-y-1.5">
        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">Or pick a date <span className="font-normal">(valid through the end of that day, Pacific time)</span></p>
        <div className="flex gap-2">
          <input
            type="date"
            value={customDate}
            min={todayYmd}
            onChange={(e) => setCustomDate(e.target.value)}
            className="flex-1 text-sm rounded-lg border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
          <button
            type="button"
            disabled={!customDate}
            onClick={() => pick({ endsAt: endOfBusinessDay(customDate), label: "Custom date" })}
            className="text-xs px-3 py-1.5 rounded-md border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40 transition-colors"
          >
            Use date
          </button>
        </div>
      </div>

      {coupon.ends_at && (
        <button
          type="button"
          onClick={() => pick({ endsAt: null, label: "Remove expiration" })}
          className="text-xs text-gray-500 hover:text-red-600 dark:text-gray-400 dark:hover:text-red-400 transition-colors"
        >
          Remove expiration date (never expires)
        </button>
      )}

      {proposal && (
        <div className="rounded-lg border border-violet-200 dark:border-violet-800 bg-violet-50/60 dark:bg-violet-900/10 px-3 py-2.5 space-y-1.5">
          <p className="text-xs text-gray-500 dark:text-gray-400">New expiration</p>
          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            {proposal.endsAt ? formatCouponDate(proposal.endsAt) : "No expiration date"}
          </p>
          {proposal.endsAt && <p className="text-xs text-gray-500 dark:text-gray-400">{describeExpiry(proposal.endsAt, now)}</p>}
          {statusAfter && (
            <p className="text-xs text-gray-600 dark:text-gray-300 flex items-center gap-1.5">
              Status after saving: <StatusBadge status={statusAfter} />
            </p>
          )}
          {!coupon.active && (
            <p className="text-xs text-gray-500 dark:text-gray-400">This coupon is deactivated and will stay that way. Activate it separately if you want it usable.</p>
          )}
          {coupon.max_total_redemptions != null && coupon.redemption_count >= coupon.max_total_redemptions && (
            <p className="text-xs text-gray-500 dark:text-gray-400">It has already been fully redeemed, so a new date won&apos;t make it usable.</p>
          )}
          <p className="text-[11px] text-gray-400 dark:text-gray-500">Only the expiration changes. Discount, usage count, customer and on/off status are untouched.</p>
        </div>
      )}

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onClose} className="text-sm px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
          Cancel
        </button>
        {!confirming ? (
          <button
            type="button"
            disabled={!proposal}
            onClick={() => setConfirming(true)}
            className="text-sm font-medium px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white disabled:opacity-40 transition-colors"
          >
            Review change
          </button>
        ) : (
          <button
            type="button"
            disabled={saving}
            onClick={save}
            className="text-sm font-medium px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white disabled:opacity-50 transition-colors"
          >
            {saving
              ? "Saving…"
              : proposal?.endsAt === null
              ? "Confirm: remove expiration"
              : `Confirm: expire ${proposal ? formatCouponDate(proposal.endsAt!) : ""}`}
          </button>
        )}
      </div>

      <CouponHistory couponId={coupon.id} />
    </ModalShell>
  );
}

// ── Send email ────────────────────────────────────────────────────────────────

const EMAIL_TYPES: { type: CouponEmailType; desc: (c: Campaign) => string }[] = [
  {
    type: "initial",
    desc: (c) => c.coupon_purpose === "birthday" ? "Birthday + coupon code" : c.coupon_purpose === "thank_you" ? "Thank you + coupon code" : c.coupon_purpose === "giveaway" ? "Giveaway winner + coupon code" : "Retention + coupon code",
  },
  { type: "reminder", desc: () => "Gentle nudge — coupon still valid" },
  { type: "expiring_soon", desc: () => "Last chance — expires soon" },
];

export type EmailTrackingPatch = Partial<Pick<Campaign,
  "email_sent_at" | "last_email_sent_at" | "last_email_type" | "reminder1_sent_at" | "reminder2_sent_at" | "reminder_email_count" | "expiring_soon_email_count">>;

export function SendEmailModal({
  coupon,
  now,
  onClose,
  onPreview,
  onSent,
}: {
  coupon: Campaign;
  now: Date;
  onClose: () => void;
  onPreview: (html: string) => void;
  onSent: (patch: EmailTrackingPatch, message: string) => void;
}) {
  const [sending, setSending] = useState<CouponEmailType | null>(null);
  const [previewing, setPreviewing] = useState<CouponEmailType | null>(null);
  const [warnFor, setWarnFor] = useState<CouponEmailType | null>(null);
  const [error, setError] = useState<string | null>(null);

  const status = getCouponEffectiveStatus(coupon, now);

  async function preview(type: CouponEmailType) {
    setPreviewing(type);
    setError(null);
    try {
      const res = await fetch("/api/admin/coupons/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ coupon_id: coupon.id, type }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) onPreview(data.html);
      else setError(data.error ?? "Preview failed.");
    } finally {
      setPreviewing(null);
    }
  }

  async function send(type: CouponEmailType) {
    if (sending) return; // one request at a time (the server also guards)
    setSending(type);
    setError(null);
    try {
      const res = await fetch(`/api/admin/coupons/${coupon.id}/resend`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type }),
      });
      const data = await res.json().catch(() => ({ error: "Failed to send." }));
      if (!res.ok) { setError(data.error ?? "Failed to send."); return; }
      const { ok: _ok, type: _t, sent_at: _s, ...patch } = data;
      void _ok; void _t; void _s;
      onSent(patch as EmailTrackingPatch, `${COUPON_EMAIL_TYPE_LABEL[type]} sent to ${coupon.customer_email}`);
    } finally {
      setSending(null);
      setWarnFor(null);
    }
  }

  const blockedReason = status !== "active" ? getCouponEmailEligibility(coupon, "initial", now).reason : null;

  return (
    <ModalShell title="Send Email" subtitle={coupon.customer_email ?? undefined} onClose={onClose}>
      <div className="flex items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
        <span>{coupon.ends_at ? `Expires ${formatCouponDate(coupon.ends_at)} · ${describeExpiry(coupon.ends_at, now)}` : "No expiration date"}</span>
        <StatusBadge status={status} />
      </div>

      {blockedReason && (
        <p className="text-xs rounded-lg px-3 py-2 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-400">
          {blockedReason} Previews are still available below.
        </p>
      )}

      <div className="space-y-2">
        {EMAIL_TYPES.map(({ type, desc }) => {
          const elig = getCouponEmailEligibility(coupon, type, now);
          const ineligibleOnlyForType = status === "active" && !elig.allowed;
          return (
            <div key={type} className="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2.5 space-y-2">
              <div className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-800 dark:text-gray-200">{COUPON_EMAIL_TYPE_LABEL[type]}</p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">
                    {desc(coupon)}
                    {type === "expiring_soon" && elig.allowed && elig.daysRemaining != null && ` · ${elig.daysRemaining <= 0 ? "expires today" : `${elig.daysRemaining} day${elig.daysRemaining === 1 ? "" : "s"} left`}`}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={previewing === type}
                  onClick={() => preview(type)}
                  className="text-xs px-2.5 py-1.5 rounded-md border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50 transition-colors shrink-0"
                >
                  {previewing === type ? "…" : "Preview"}
                </button>
                <button
                  type="button"
                  disabled={!elig.allowed || !!sending}
                  title={elig.allowed ? undefined : elig.reason}
                  onClick={() => (elig.warning && warnFor !== type ? setWarnFor(type) : send(type))}
                  className="text-xs px-2.5 py-1.5 rounded-md bg-violet-600 hover:bg-violet-700 text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0"
                >
                  {sending === type ? "Sending…" : warnFor === type ? "Send anyway" : "Send"}
                </button>
              </div>
              {ineligibleOnlyForType && <p className="text-xs text-gray-500 dark:text-gray-400">{elig.reason}</p>}
              {warnFor === type && elig.warning && (
                <p className="text-xs rounded-md px-2.5 py-1.5 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300">
                  {elig.warning} Click &ldquo;Send anyway&rdquo; to confirm.
                </p>
              )}
            </div>
          );
        })}
      </div>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      <EmailHistorySummary coupon={coupon} />
    </ModalShell>
  );
}

function EmailHistorySummary({ coupon }: { coupon: Campaign }) {
  const fmt = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  const rows: [string, string][] = [
    ["Coupon created", fmt(coupon.created_at)],
    ["Initial email", coupon.email_sent_at ? fmt(coupon.email_sent_at) : "Not sent"],
    ["Most recent email", coupon.last_email_sent_at ? `${fmt(coupon.last_email_sent_at)}${coupon.last_email_type ? ` · ${COUPON_EMAIL_TYPE_LABEL[coupon.last_email_type]}` : ""}` : "—"],
    ["Reminders sent", String(coupon.reminder_email_count ?? 0)],
    ["Expiring-soon sent", String(coupon.expiring_soon_email_count ?? 0)],
  ];
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs border-t border-gray-100 dark:border-gray-800 pt-3">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-gray-400 dark:text-gray-500">{k}</dt>
          <dd className="text-gray-700 dark:text-gray-300 text-right">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

// ── History (audit_logs) ──────────────────────────────────────────────────────

type HistoryEntry = {
  action: string;
  actor_user_id: string;
  previous_value: { ends_at?: string | null } | null;
  new_value: { ends_at?: string | null; type?: CouponEmailType } | null;
  metadata: { source?: string; reason?: string | null } | null;
  created_at: string;
};

function describeHistory(h: HistoryEntry): string {
  const d = (iso: string | null | undefined) => (iso ? formatCouponDate(iso) : "no expiration");
  switch (h.action) {
    case "coupon.created":
      return `Created · expires ${d(h.new_value?.ends_at)}`;
    case "coupon.expiration_changed":
    case "coupon.expiration_removed":
      return `Expiration ${d(h.previous_value?.ends_at)} → ${d(h.new_value?.ends_at)}${h.metadata?.reason ? ` (${h.metadata.reason})` : ""}`;
    case "coupon.email_sent":
      return `${h.new_value?.type ? COUPON_EMAIL_TYPE_LABEL[h.new_value.type] : "Email"} sent${h.metadata?.source && h.metadata.source !== "admin" ? ` (${h.metadata.source})` : ""}`;
    default:
      return h.action;
  }
}

function CouponHistory({ couponId }: { couponId: string }) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/admin/coupons/${couponId}`)
      .then((r) => (r.ok ? r.json() : { history: [] }))
      .then((d) => { if (!cancelled) setEntries(d.history ?? []); })
      .catch(() => { if (!cancelled) setEntries([]); });
    return () => { cancelled = true; };
  }, [couponId]);

  return (
    <div className="border-t border-gray-100 dark:border-gray-800 pt-3 space-y-1.5">
      <p className="text-xs font-medium text-gray-500 dark:text-gray-400">History</p>
      {entries === null ? (
        <p className="text-xs text-gray-400">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="text-xs text-gray-400 dark:text-gray-500">No recorded changes or emails yet. (History is kept from this update onward.)</p>
      ) : (
        <ul className="space-y-1 text-xs">
          {entries.map((h, i) => (
            <li key={i} className="flex justify-between gap-3">
              <span className="text-gray-700 dark:text-gray-300">{describeHistory(h)}</span>
              <span className="text-gray-400 dark:text-gray-500 whitespace-nowrap">
                {new Date(h.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} · {h.actor_user_id}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
