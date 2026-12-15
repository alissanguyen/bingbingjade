import { NextRequest } from "next/server";
import { ADMIN_ACTOR, UUID_RE, adminJson, requireCustomerAccountAdmin } from "@/lib/customer-platform/admin";
import {
  INELIGIBLE_LABEL,
  MAX_BATCH_SIZE,
  buildInvitationEmail,
  checkInviteEligibility,
  invitationsOperational,
  sendInvitation,
  sendInvitationBatch,
  sendTestInvitation,
} from "@/lib/customer-platform/invitations";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

// GET — operational status, recent invitations and a dry-run candidate list
// (unactivated purchasers). Never sends anything.
export async function GET(req: NextRequest) {
  const denied = await requireCustomerAccountAdmin(req, { mutation: false });
  if (denied) return denied;
  const [recent, candidates] = await Promise.all([
    supabaseAdmin
      .from("customer_invitations")
      .select("id, customer_id, email, status, sent_at, created_at, error, batch_id")
      .order("created_at", { ascending: false })
      .limit(100),
    supabaseAdmin
      .from("customer_admin_overview")
      .select("id, customer_name, customer_email, eligible_order_count, last_purchase_at")
      .eq("account_activated", false)
      .eq("account_status", "active")
      .gt("eligible_order_count", 0)
      .order("last_purchase_at", { ascending: false, nullsFirst: false })
      .limit(100),
  ]);
  const op = invitationsOperational();
  return adminJson({
    operational: op.ok,
    disabledReason: op.ok ? null : op.reason,
    maxBatchSize: MAX_BATCH_SIZE,
    recent: recent.data ?? [],
    candidates: candidates.data ?? [],
  });
}

type Body =
  | { mode: "preview" }
  | { mode: "test"; to: string }
  | { mode: "check"; customerIds: string[] }
  | { mode: "individual"; customerId: string }
  | { mode: "batch"; customerIds: string[]; confirm: string };

export async function POST(req: NextRequest) {
  const denied = await requireCustomerAccountAdmin(req, { mutation: true });
  if (denied) return denied;
  const body = (await req.json().catch(() => null)) as Body | null;
  if (!body) return adminJson({ error: "Invalid request." }, 400);

  if (body.mode === "preview") {
    const msg = buildInvitationEmail("Mai");
    return adminJson({ subject: msg.subject, html: msg.html, text: msg.text });
  }

  if (body.mode === "test") {
    const r = await sendTestInvitation(body.to);
    return r.ok ? adminJson({ ok: true }) : adminJson({ error: r.error }, 400);
  }

  const validIds = (ids: unknown) =>
    Array.isArray(ids) ? [...new Set(ids.filter((x): x is string => typeof x === "string" && UUID_RE.test(x)))] : [];

  if (body.mode === "check") {
    const ids = validIds(body.customerIds).slice(0, 100);
    const results = await Promise.all(
      ids.map(async (id) => {
        const e = await checkInviteEligibility(id);
        return { customerId: id, eligible: e.eligible, reason: e.eligible ? null : INELIGIBLE_LABEL[e.reason] };
      }),
    );
    return adminJson({ results });
  }

  if (body.mode === "individual") {
    if (!UUID_RE.test(body.customerId ?? "")) return adminJson({ error: "Invalid customer." }, 400);
    const r = await sendInvitation(body.customerId, ADMIN_ACTOR, null);
    return adminJson({ result: r.status === "skipped" ? { ...r, reason: INELIGIBLE_LABEL[r.reason] } : r }, r.status === "failed" ? 502 : 200);
  }

  if (body.mode === "batch") {
    const ids = validIds(body.customerIds);
    if (ids.length === 0) return adminJson({ error: "Select at least one customer." }, 400);
    if (ids.length > MAX_BATCH_SIZE) return adminJson({ error: `Batches are limited to ${MAX_BATCH_SIZE} customers.` }, 400);
    // Explicit typed confirmation, e.g. "SEND 12", guards against accidental sends.
    if (body.confirm !== `SEND ${ids.length}`) return adminJson({ error: `Type "SEND ${ids.length}" to confirm.` }, 400);
    const op = invitationsOperational();
    if (!op.ok) return adminJson({ error: op.reason }, 400);
    const { batchId, results } = await sendInvitationBatch(ids, ADMIN_ACTOR);
    return adminJson({
      batchId,
      results: results.map((r) => (r.status === "skipped" ? { ...r, reason: INELIGIBLE_LABEL[r.reason] } : r)),
    });
  }

  return adminJson({ error: "Unknown mode." }, 400);
}
