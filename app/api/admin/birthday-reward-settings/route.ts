import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { parseRewardSettings } from "@/lib/customer-platform/birthday-rewards";
import { BirthdayRulesUnavailable, updateRewardSettings } from "@/lib/customer-platform/birthday-rewards-server";

/**
 * POST /api/admin/birthday-reward-settings — admin only, same-origin.
 * Terms for birthday coupons issued from now on; audited (actor, previous,
 * new, reason) by admin_update_birthday_reward_settings (migration_159).
 */
export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const parsed = parseRewardSettings(await req.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const actor = `admin:${session.sessionId ? session.sessionId.slice(0, 8) : "session"}`;
  try {
    const r = await updateRewardSettings(parsed.value, parsed.reason, actor);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof BirthdayRulesUnavailable) return NextResponse.json({ error: "Birthday reward settings aren't available yet (migration_159)." }, { status: 503 });
    return NextResponse.json({ error: "Something went wrong." }, { status: 500 });
  }
}
