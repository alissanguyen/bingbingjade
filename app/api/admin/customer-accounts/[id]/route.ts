import { NextRequest } from "next/server";
import { UUID_RE, adminJson, applyAccountAction, getAccountPanel, requireCustomerAccountAdmin, type AccountAction } from "@/lib/customer-platform/admin";
import { checkInviteEligibility, INELIGIBLE_LABEL } from "@/lib/customer-platform/invitations";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireCustomerAccountAdmin(req, { mutation: false });
  if (denied) return denied;
  const { id } = await params;
  if (!UUID_RE.test(id)) return adminJson({ error: "Not found" }, 404);
  const panel = await getAccountPanel(id);
  if (!panel) return adminJson({ error: "Not found" }, 404);
  const elig = await checkInviteEligibility(id);
  return adminJson({ ...panel, invite: elig.eligible ? { eligible: true } : { eligible: false, reason: INELIGIBLE_LABEL[elig.reason] } });
}

const ACTIONS: AccountAction[] = ["close", "restrict", "reopen", "revoke_sessions"];

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireCustomerAccountAdmin(req, { mutation: true });
  if (denied) return denied;
  const { id } = await params;
  if (!UUID_RE.test(id)) return adminJson({ error: "Not found" }, 404);
  const body = (await req.json().catch(() => null)) as { action?: AccountAction; note?: string } | null;
  if (!body?.action || !ACTIONS.includes(body.action)) return adminJson({ error: "Unknown action." }, 400);
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) || null : null;
  const r = await applyAccountAction(id, body.action, note);
  return r.ok ? adminJson({ ok: true }) : adminJson({ error: r.error }, 400);
}
