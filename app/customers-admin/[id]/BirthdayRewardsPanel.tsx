import { isUuid } from "@/lib/customer-platform/saved";
import { formatBirthday } from "@/lib/customer-platform/customer-settings";
import { BASIS_LABEL, BUSINESS_TIMEZONE, INELIGIBLE_LABEL, describeRewardTerms, isoDate } from "@/lib/customer-platform/birthday-rewards";
import { BirthdayRulesUnavailable, getAdminBirthdayState, type AdminBirthdayState } from "@/lib/customer-platform/birthday-rewards-server";
import { BirthdayAdminControls } from "./BirthdayAdminControls";

/**
 * Admin-only (page.tsx renders it only for an admin session): Birthday &
 * Rewards — the saved birthday, its lock, this year's eligibility, every
 * birthday reward issued (kept whatever became of the coupon) and the change
 * history from audit_logs. Controls post to /api/admin/customers/[id]/birthday.
 */
const dt = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("en-US", { timeZone: BUSINESS_TIMEZONE, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) + " PT" : "—";

const ACTION_LABEL: Record<string, string> = {
  "customer.birthday_added": "Customer saved birthday",
  "customer.birthday_changed": "Customer corrected birthday",
  "customer.birthday_cleared": "Customer removed birthday (before Phase 2.1)",
  "customer.birthday_change_refused": "Customer tried to change a locked birthday",
  "customer.birthday_change_requested": "Customer requested a change",
  "admin.birthday_correct": "Admin corrected birthday",
  "admin.birthday_lock": "Admin locked birthday",
  "admin.birthday_suspend": "Admin suspended birthday rewards",
  "admin.birthday_restore": "Admin restored birthday rewards",
  "admin.birthday_override": "Admin changed the 10-day waiver",
  "birthday_reward.issued": "Birthday reward issued",
};

function md(v: unknown): string {
  const o = v as { month?: number | null; day?: number | null } | null;
  return o && o.month && o.day ? formatBirthday(o.month, o.day) ?? "—" : "—";
}

function Status({ s }: { s: AdminBirthdayState }) {
  const set = s.settings;
  const lockLabel =
    s.lock.status === "none" ? "—" :
    s.lock.status === "open" ? `Open — customer can correct until ${dt(s.lock.windowEndsAt)}` :
    `Locked ${dt(s.lock.lockedAt)}${set?.birthday_lock_reason ? ` (${set.birthday_lock_reason.replace("_", " ")})` : ""}`;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
      <dt className="text-gray-500">Birthday</dt><dd className="font-medium">{formatBirthday(set?.birth_month ?? null, set?.birth_day ?? null) ?? <span className="text-gray-400">not provided</span>}</dd>
      <dt className="text-gray-500">First saved</dt><dd>{set?.birthday_notice_grandfathered && !set.birthday_first_provided_at ? "Unknown (before tracking — grandfathered)" : dt(set?.birthday_first_provided_at)}</dd>
      <dt className="text-gray-500">Last changed</dt><dd>{dt(set?.birthday_updated_at)}{set?.birthday_change_count ? ` · ${set.birthday_change_count} change${set.birthday_change_count === 1 ? "" : "s"}` : ""}</dd>
      <dt className="text-gray-500">Lock</dt><dd>{lockLabel}</dd>
      <dt className="text-gray-500">Rewards</dt>
      <dd>{set?.birthday_rewards_suspended_at ? <span className="text-red-700">Suspended {dt(set.birthday_rewards_suspended_at)} — {set.birthday_rewards_suspended_reason}</span> : "Active"}</dd>
      <dt className="text-gray-500">Next birthday</dt>
      <dd>
        {s.current ? (
          <>
            {isoDate(s.current.occurrence)} · {s.current.eligible
              ? <span className="text-emerald-700">eligible ({BASIS_LABEL[s.current.basis]}) · issued from {isoDate(s.current.issueOn)}</span>
              : <span className="text-amber-700">not eligible — {INELIGIBLE_LABEL[s.current.reason]}</span>}
          </>
        ) : "—"}
      </dd>
      <dt className="text-gray-500">Next eligible</dt><dd>{s.nextEligible ? isoDate(s.nextEligible) : "—"}</dd>
      <dt className="text-gray-500">10-day waiver</dt><dd>{set?.birthday_notice_override_year ? `for ${set.birthday_notice_override_year}` : "none"}</dd>
      <dt className="text-gray-500">Email consent</dt><dd>{set?.notify_birthday ? "Birthday surprises: yes" : "Birthday surprises: no (coupon still appears in Rewards & Offers)"}</dd>
    </dl>
  );
}

export async function BirthdayRewardsPanel({ customerId }: { customerId: string }) {
  if (!isUuid(customerId)) return null;
  let s: AdminBirthdayState;
  try {
    s = await getAdminBirthdayState(customerId);
  } catch (err) {
    if (err instanceof BirthdayRulesUnavailable) return null; // migration_158 not applied yet
    throw err;
  }
  const thisYear = s.current?.rewardYear ?? new Date().getFullYear();
  return (
    <section className="max-w-6xl mx-auto px-4 sm:px-6 pt-6">
      <div className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 text-sm space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2 min-w-0">
            <h2 className="font-semibold">Birthday &amp; Rewards</h2>
            <Status s={s} />
          </div>
          <BirthdayAdminControls
            customerId={customerId}
            month={s.settings?.birth_month ?? null}
            day={s.settings?.birth_day ?? null}
            suspended={!!s.settings?.birthday_rewards_suspended_at}
            locked={s.lock.status === "locked"}
            overrideYear={s.settings?.birthday_notice_override_year ?? null}
            targetYear={thisYear}
            termsLabel={describeRewardTerms(s.rewardSettings)}
          />
        </div>

        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-1.5">Birthday rewards issued</h3>
          {s.rewards.length === 0 ? <p className="text-xs text-gray-400">None</p> : (
            <div className="overflow-x-auto -mx-1 px-1">
            <table className="w-full min-w-[640px] text-xs whitespace-nowrap">
              <thead className="text-gray-500 text-left"><tr><th className="py-1 pr-3 font-medium">Year</th><th className="pr-3 font-medium">Coupon</th><th className="pr-3 font-medium">Status</th><th className="pr-3 font-medium">Issued</th><th className="pr-3 font-medium">Expires</th><th className="pr-3 font-medium">Emailed</th><th className="font-medium">How</th></tr></thead>
              <tbody>
                {s.rewards.map((r) => (
                  <tr key={r.id} className="border-t border-gray-100 dark:border-gray-800">
                    <td className="py-1 pr-3">{r.reward_year}</td>
                    <td className="pr-3 font-mono">{r.coupon?.code ?? <span className="text-gray-400">deleted</span>}</td>
                    <td className="pr-3">{r.coupon?.status ?? "—"}</td>
                    <td className="pr-3">{dt(r.issued_at)}</td>
                    <td className="pr-3">{dt(r.coupon?.ends_at)}</td>
                    <td className="pr-3">{dt(r.notified_at ?? r.coupon?.email_sent_at)}</td>
                    <td>{r.source} · {BASIS_LABEL[r.basis as keyof typeof BASIS_LABEL] ?? r.basis} · {r.issued_by}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
        </div>

        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-1.5">History</h3>
          {s.history.length === 0 ? <p className="text-xs text-gray-400">No changes recorded</p> : (
            <ul className="text-xs space-y-1">
              {s.history.map((h, i) => (
                <li key={i} className="flex flex-wrap gap-x-2">
                  <span className="text-gray-500 tabular-nums">{dt(h.at)}</span>
                  <span>{ACTION_LABEL[h.action] ?? h.action}</span>
                  {(h.action.includes("birthday_added") || h.action.includes("birthday_changed") || h.action === "admin.birthday_correct" || h.action.includes("refused")) && (
                    <span className="text-gray-600 dark:text-gray-300">{md(h.previous)} → {md(h.next)}</span>
                  )}
                  <span className="text-gray-400 break-all">by {h.actor}</span>
                  {h.reason && <span className="text-gray-600 dark:text-gray-300 italic">“{h.reason}”</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
