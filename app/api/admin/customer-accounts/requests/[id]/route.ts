import { NextRequest } from "next/server";
import { UUID_RE, adminJson, applyEmailChange, closeAccountRequest, requireCustomerAccountAdmin } from "@/lib/customer-platform/admin";

export const dynamic = "force-dynamic";

/**
 * Resolve a customer request. Data-access and deletion requests are fulfilled
 * manually (by email / existing admin tools) and then marked completed here;
 * nothing is deleted automatically. Email changes can be applied in place.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireCustomerAccountAdmin(req, { mutation: true });
  if (denied) return denied;
  const { id } = await params;
  if (!UUID_RE.test(id)) return adminJson({ error: "Not found" }, 404);
  const body = (await req.json().catch(() => null)) as { action?: string; note?: string } | null;
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 500) || null : null;

  if (body?.action === "apply_email_change") {
    const r = await applyEmailChange(id, note);
    return r.ok ? adminJson({ ok: true }) : adminJson({ error: r.error, conflict: r.conflict ?? false }, r.conflict ? 409 : 400);
  }
  if (body?.action === "complete" || body?.action === "reject") {
    const ok = await closeAccountRequest(id, body.action === "complete" ? "completed" : "rejected", note);
    return ok ? adminJson({ ok: true }) : adminJson({ error: "Request not found or already closed." }, 409);
  }
  return adminJson({ error: "Unknown action." }, 400);
}
