import Link from "next/link";
import type { Tone } from "@/lib/customer-platform/order-view";
import { WALLET_STATUS_LABEL, type WalletStatus } from "@/lib/customer-platform/rewards-view";

const TONE: Record<Tone, string> = {
  neutral: "bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300",
  progress: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300",
  success: "bg-emerald-700 text-white dark:bg-emerald-600",
  warning: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  muted: "bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400",
};

export function Badge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold tracking-wide ${TONE[tone]}`}>{children}</span>;
}

const WALLET_TONE: Record<WalletStatus, Tone> = {
  active: "success",
  scheduled: "neutral",
  expired: "muted",
  redeemed: "muted",
  revoked: "muted",
  inactive: "muted",
  not_eligible: "muted",
};

export function WalletBadge({ status }: { status: WalletStatus }) {
  return <Badge tone={WALLET_TONE[status]}>{WALLET_STATUS_LABEL[status]}</Badge>;
}

export function PageHeader({ eyebrow, title, intro }: { eyebrow?: string; title: string; intro?: React.ReactNode }) {
  return (
    <header className="mb-8">
      {eyebrow && <p className="text-[10px] sm:text-xs font-semibold uppercase tracking-[0.2em] text-emerald-700 dark:text-emerald-400 mb-2">{eyebrow}</p>}
      <h1 className="text-2xl sm:text-3xl font-light tracking-tight text-gray-900 dark:text-gray-100">{title}</h1>
      {intro && <p className="mt-2 text-sm text-gray-500 dark:text-gray-400 leading-relaxed max-w-2xl">{intro}</p>}
    </header>
  );
}

export function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <section className={`rounded-2xl border border-gray-100 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 sm:p-7 ${className}`}>{children}</section>;
}

export function CardTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 mb-4">
      <h2 className="text-[11px] sm:text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">{children}</h2>
      {action}
    </div>
  );
}

export function EmptyState({ title, body, cta }: { title: string; body: string; cta?: { href: string; label: string } }) {
  return (
    <div className="rounded-2xl border border-dashed border-gray-200 dark:border-gray-800 px-6 py-12 text-center">
      <p className="text-base font-light text-gray-900 dark:text-gray-100">{title}</p>
      <p className="mt-2 text-sm text-gray-500 dark:text-gray-400 max-w-md mx-auto leading-relaxed">{body}</p>
      {cta && (
        <Link href={cta.href} className="inline-block mt-5 text-sm font-semibold text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2">
          {cta.label} &rarr;
        </Link>
      )}
    </div>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`animate-pulse rounded-xl bg-gray-100 dark:bg-gray-800 ${className}`} />;
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "long", day: "numeric", year: "numeric" });
}

export function fmtShortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric" });
}

export function JadePlaceholder({ className = "" }: { className?: string }) {
  return (
    <div className={`flex items-center justify-center bg-emerald-50/60 dark:bg-emerald-950/20 text-emerald-700/40 dark:text-emerald-400/30 ${className}`} aria-hidden="true">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2"><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="4" /></svg>
    </div>
  );
}
