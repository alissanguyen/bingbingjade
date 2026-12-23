import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { isUuid } from "@/lib/customer-platform/saved";
import { logAudit } from "@/lib/audit";
import { daysInMonth } from "@/lib/customer-platform/customer-settings";
import {
  BirthdayRulesUnavailable, adminIssueBirthdayReward, runAdminBirthdayAction, type AdminBirthdayAction, type IssueOutcome,
} from "@/lib/customer-platform/birthday-rewards-server";

const ACTIONS = new Set<AdminBirthdayAction | "issue">(["correct", "lock", "suspend", "restore", "override", "issue"]);

const ISSUE_MESSAGE: Record<IssueOutcome, string> = {
  issued: "Birthday reward issued.",
  exists: "This customer already has a birthday reward for that year. For extra goodwill, use a separate coupon or store credit.",
  stale: "The birthday changed while issuing. Refresh and try again.",
  suspended: "Birthday rewards are suspended for this customer. Restore them first.",
  no_birthday: "This customer has no birthday saved.",
  inactive: "This customer's account isn't active or has no email.",
  email_used: "This email address already received a birthday reward for that year.",
  code_taken: "Could not create a unique coupon code. Try again.",
  not_eligible: "Not eligible: the birthday was saved fewer than 10 days before it. Waive the 10-day rule for this year first if this is a legitimate exception.",
};

/**
 * POST /api/admin/customers/[id]/birthday — admin-only birthday controls.
 * Body: { action, reason, month?, day?, year? }
 *   correct (month, day) | lock | suspend | restore | override (year, or null
 *   to remove) | issue
 * Every change records the admin session, time, previous and new value and
 * the reason (audit_logs, written in the same transaction for all but
 * "issue", whose reason is logged right after).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Invalid customer." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as { action?: unknown; reason?: unknown; month?: unknown; day?: unknown; year?: unknown } | null;
  const action = body?.action as AdminBirthdayAction | "issue";
  if (!ACTIONS.has(action)) return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 3 || reason.length > 500) return NextResponse.json({ error: "Please give a reason (3–500 characters)." }, { status: 400 });
  const actor = `admin:${session.sessionId ? session.sessionId.slice(0, 8) : "session"}`;

  try {
    if (action === "issue") {
      const r = await adminIssueBirthdayReward(id, actor);
      if (r.outcome === "issued") {
        await logAudit({ actorUserId: actor, action: "admin.birthday_issue", entityType: "customer", entityId: id, newValue: { coupon_id: r.couponId, reward_year: r.decision?.rewardYear }, metadata: { reason } });
        return NextResponse.json({ ok: true, message: ISSUE_MESSAGE.issued });
      }
      return NextResponse.json({ error: ISSUE_MESSAGE[r.outcome] }, { status: 409 });
    }

    let month: number | undefined, day: number | undefined, year: number | null | undefined;
    if (action === "correct") {
      month = Number(body?.month);
      day = Number(body?.day);
      if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(day) || day < 1 || day > daysInMonth(month)) {
        return NextResponse.json({ error: "That isn't a valid date." }, { status: 400 });
      }
    }
    if (action === "override") {
      year = body?.year === null ? null : Number(body?.year);
      if (year !== null && (!Number.isInteger(year) || year < 2024 || year > 2200)) return NextResponse.json({ error: "Invalid year." }, { status: 400 });
    }
    const r = await runAdminBirthdayAction(id, action, { reason, actor, month, day, year });
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof BirthdayRulesUnavailable) return NextResponse.json({ error: "Birthday rules aren't available yet (migration_158)." }, { status: 503 });
    return NextResponse.json({ error: "Something went wrong." }, { status: 500 });
  }
}
