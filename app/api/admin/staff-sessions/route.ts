/**
 * Admin-only staff session management.
 *
 * GET  → live sessions (no tokens or hashes; coarse user agent only)
 * POST { action: "revoke", id }                 one session
 * POST { action: "revoke_user", userId }        every session of one partner / employee
 *                                               (also bumps session_version)
 * POST { action: "revoke_all", keepCurrent? }   every staff session (incl. other admin sessions)
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { revokeAllStaffSessions, revokeStaffSessionById, revokeStaffSessionsForUser } from "@/lib/staff-session";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { logAudit } from "@/lib/audit";

const NO_STORE = { "Cache-Control": "private, no-store" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET() {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });

  const { data, error } = await supabaseAdmin
    .from("staff_sessions")
    .select("id, staff_type, user_agent, created_at, last_seen_at, expires_at, approved_users(id, full_name, role)")
    .is("revoked_at", null)
    .gt("expires_at", new Date().toISOString())
    .order("last_seen_at", { ascending: false })
    .limit(200);
  if (error) return NextResponse.json({ error: "Could not load sessions." }, { status: 500, headers: NO_STORE });

  const sessions = (data ?? []).map((r) => ({ ...r, current: r.id === session.sessionId }));
  return NextResponse.json({ sessions }, { headers: NO_STORE });
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: { action?: string; id?: string; userId?: string; keepCurrent?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  let revoked = 0;
  if (body.action === "revoke" && body.id && UUID.test(body.id)) {
    revoked = await revokeStaffSessionById(body.id, "revoked_by_admin");
  } else if (body.action === "revoke_user" && body.userId && UUID.test(body.userId)) {
    const { data: u } = await supabaseAdmin.from("approved_users").select("id, session_version").eq("id", body.userId).maybeSingle();
    if (!u) return NextResponse.json({ error: "Not found." }, { status: 404 });
    await supabaseAdmin.from("approved_users").update({ session_version: u.session_version + 1 }).eq("id", u.id);
    revoked = await revokeStaffSessionsForUser(u.id, "revoked_by_admin");
  } else if (body.action === "revoke_all") {
    revoked = await revokeAllStaffSessions("revoke_all_by_admin", body.keepCurrent === false ? undefined : session.sessionId);
  } else {
    return NextResponse.json({ error: "Invalid action." }, { status: 400 });
  }

  await logAudit({
    actorUserId: "admin",
    action: `staff_sessions.${body.action}`,
    entityType: "staff_session",
    entityId: body.id ?? body.userId ?? "all",
    metadata: { revoked },
  }).catch(() => undefined);

  return NextResponse.json({ ok: true, revoked });
}
