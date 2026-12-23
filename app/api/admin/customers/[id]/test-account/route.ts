import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { requireAdminSession } from "@/lib/approved-auth";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";
import { isUuid } from "@/lib/customer-platform/saved";
import { logAudit } from "@/lib/audit";

/**
 * POST /api/admin/customers/[id]/test-account — designate or undesignate a
 * test customer account (customers.is_test_account, migration_153).
 *
 * Admin only (partners and employees cannot), same-origin, audited. Only the
 * label and its who/when columns change: orders, rewards, credits, balances
 * and every other customer field are untouched, and past orders keep the
 * payment classification they were created with.
 *
 * Body: { isTestAccount: boolean }
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await requireAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Invalid customer." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as { isTestAccount?: unknown } | null;
  if (typeof body?.isTestAccount !== "boolean") {
    return NextResponse.json({ error: "isTestAccount must be true or false." }, { status: 400 });
  }
  const next = body.isTestAccount;

  const { data: before, error: readErr } = await supabaseAdmin
    .from("customers").select("id, is_test_account").eq("id", id).maybeSingle();
  if (readErr) return NextResponse.json({ error: "Test accounts are not available yet (migration_153)." }, { status: 503 });
  if (!before) return NextResponse.json({ error: "Customer not found." }, { status: 404 });
  if (before.is_test_account === next) return NextResponse.json({ ok: true, isTestAccount: next, unchanged: true });

  const { error } = await supabaseAdmin
    .from("customers")
    .update({ is_test_account: next, test_account_changed_at: new Date().toISOString(), test_account_changed_by: "admin" })
    .eq("id", id);
  if (error) return NextResponse.json({ error: "Could not update the customer." }, { status: 500 });

  await logAudit({
    actorUserId: "admin",
    action: next ? "customer_test_account_designated" : "customer_test_account_removed",
    entityType: "customer",
    entityId: id,
    previousValue: { is_test_account: before.is_test_account },
    newValue: { is_test_account: next },
  });
  return NextResponse.json({ ok: true, isTestAccount: next });
}
