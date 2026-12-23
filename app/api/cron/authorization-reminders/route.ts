import { NextRequest, NextResponse } from "next/server";
import { createResend } from "@/lib/email/guarded-resend";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { buildReminderDigest, buildReminderEmail, type AuthorizedOrderRow, type HeldSourcingDeposit } from "@/lib/authorization-reminders";

// GET /api/cron/authorization-reminders
// Called by Vercel Cron once a day. Emails the shop a digest of payments that
// were authorized at checkout but not yet captured: Ship Now / livestream
// orders past the 24-hour window, Sourced for You orders awaiting the vendor,
// and anything close to its authorization deadline.
//
// Read-only: it never captures, releases or changes an order. Skips sending
// when nothing needs action.
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("id, order_number, customer_name, source, order_status, authorized_amount, authorized_at, authorization_expires_at, order_items(inventory_type)")
    .eq("capture_status", "authorized");
  if (error) {
    console.error("[cron/authorization-reminders] query failed:", error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const digest = buildReminderDigest((data ?? []) as AuthorizedOrderRow[]);

  // Custom sourcing deposits held on the card (no order). Non-fatal: before
  // migration_155 the columns don't exist and this list is simply empty.
  const { data: depositRows, error: depositErr } = await supabaseAdmin
    .from("sourcing_requests")
    .select("id, customer_name, deposit_amount_cents, deposit_authorization_expires_at")
    .eq("payment_status", "authorized");
  if (depositErr) console.error("[cron/authorization-reminders] deposit query failed (non-fatal):", depositErr.message);
  const deposits = (depositRows ?? []) as HeldSourcingDeposit[];
  const counts = {
    authorized: data?.length ?? 0,
    readyToCapture: digest.readyToCapture.length,
    awaitingVendor: digest.awaitingVendor.length,
    inWindow: digest.inWindow.length,
    expiringSoon: digest.expiringSoon.length,
    sourcingDeposits: deposits.length,
  };
  if (!digest.actionable && deposits.length === 0) return NextResponse.json({ sent: false, ...counts });

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.info("[cron/authorization-reminders] Resend not configured — skipping email", counts);
    return NextResponse.json({ sent: false, reason: "resend_not_configured", ...counts });
  }

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.bingbingjade.com").replace(/\/$/, "");
  const { subject, html } = buildReminderEmail(digest, siteUrl, deposits);
  const { error: sendErr } = await createResend(apiKey).emails.send({
    from: "BingBing Jade <notification@bingbingjade.com>",
    to: process.env.ADMIN_REMINDER_EMAIL ?? "contact@bingbingjade.com",
    subject,
    html,
  });
  if (sendErr) {
    console.error("[cron/authorization-reminders] Resend error:", sendErr);
    return NextResponse.json({ sent: false, error: sendErr.message, ...counts }, { status: 500 });
  }
  return NextResponse.json({ sent: true, ...counts });
}
