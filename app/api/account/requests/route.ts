import { NextRequest, NextResponse } from "next/server";
import { NO_STORE, customerApiGuard } from "@/lib/customer-platform/api";
import { parseEmail } from "@/lib/customer-platform/validation";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

const TYPES = ["email_change", "data_access", "account_deletion", "correction"] as const;
type RequestType = (typeof TYPES)[number];

/**
 * Customer-initiated account requests. Each is reviewed by an admin in
 * /customers-admin/account-reviews; nothing is changed automatically.
 * The response never reveals whether a requested new email already
 * belongs to someone (no enumeration); conflicts are shown to the admin.
 */
export async function POST(req: NextRequest) {
  const g = await customerApiGuard(req, { mutation: true });
  if ("response" in g) return g.response;
  const body = (await req.json().catch(() => null)) as { type?: unknown; new_email?: unknown; message?: unknown } | null;
  const type = body?.type as RequestType;
  if (!TYPES.includes(type)) return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: NO_STORE });

  const message = typeof body?.message === "string" ? body.message.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 1000) : null;
  const details: Record<string, unknown> = { message: message || null, requested_from_email: g.session.customer.email };

  if (type === "email_change") {
    const newEmail = parseEmail(body?.new_email);
    if (!newEmail) return NextResponse.json({ error: "Please enter a valid new email address." }, { status: 400, headers: NO_STORE });
    if (newEmail === g.session.customer.email) return NextResponse.json({ error: "That's already your sign-in email." }, { status: 400, headers: NO_STORE });
    details.new_email = newEmail;
  }
  if (type === "correction" && !message) {
    return NextResponse.json({ error: "Please tell us what needs correcting." }, { status: 400, headers: NO_STORE });
  }

  const { error } = await supabaseAdmin.from("customer_account_requests").insert({
    customer_id: g.session.customer.id,
    request_type: type,
    details,
  });
  if (error) {
    if (error.code === "23505") {
      return NextResponse.json({ error: "You already have an open request of this kind. We'll be in touch soon." }, { status: 409, headers: NO_STORE });
    }
    return NextResponse.json({ error: "We couldn't submit your request. Please try again." }, { status: 500, headers: NO_STORE });
  }
  return NextResponse.json({ ok: true, message: "Thank you — we've received your request and will reply by email." }, { headers: NO_STORE });
}
