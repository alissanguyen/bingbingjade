/**
 * Account activation invitations — SERVER-ONLY.
 *
 * Nothing in this module runs automatically: no cron, no deploy hook, no
 * trigger. Every send is an explicit admin action (individual or a small,
 * confirmed batch) and requires CUSTOMER_INVITATIONS_ENABLED=true and
 * CUSTOMER_ACCOUNTS_ENABLED=true. The email links only to /login — no
 * token, no email address and no customer data is placed in the URL.
 */

import { randomUUID } from "crypto";
import { Resend } from "resend";
import { createResend } from "@/lib/email/guarded-resend";
import { supabaseAdmin } from "../supabase-admin";
import { customerAccountsEnabled, customerInvitationsEnabled } from "./flags";
import { normalizeEmail, parseEmail } from "./validation";

/**
 * A 'sending' row older than this is an interrupted send whose outcome is
 * unknown (the email may have gone out). It is treated as SENT so nobody is
 * emailed twice; check the Resend log before doing anything by hand.
 */
export const INVITE_STALE_SENDING_MINUTES = 15;
export const MAX_BATCH_SIZE = 25;

export type InviteIneligibleReason =
  | "not_found"
  | "already_activated"
  | "account_not_active"
  | "no_purchases"
  | "invalid_email"
  | "unsubscribed"
  | "restricted"
  | "already_invited"
  | "in_flight";

export const INELIGIBLE_LABEL: Record<InviteIneligibleReason, string> = {
  not_found: "Customer not found",
  already_activated: "Account already activated",
  account_not_active: "Account is restricted or closed",
  no_purchases: "No eligible purchases",
  invalid_email: "Email address is not valid",
  unsubscribed: "Unsubscribed from our emails",
  restricted: "Customer has an active restriction",
  already_invited: "Already invited (invitations are sent once)",
  in_flight: "An invitation is being sent right now",
};

type CustomerForInvite = {
  id: string;
  customer_name: string | null;
  customer_email: string;
  auth_user_id: string | null;
  account_status: string | null;
};

export type InviteEligibility =
  | { eligible: true; customer: CustomerForInvite; email: string }
  | { eligible: false; reason: InviteIneligibleReason };

/** Pure decision, unit-tested. */
export function decideInviteEligibility(input: {
  customer: CustomerForInvite | null;
  eligibleOrderCount: number;
  unsubscribed: boolean;
  restricted: boolean;
  lastInviteAt: string | null;
  inFlight: boolean;
  now?: Date;
}): InviteEligibility {
  const { customer } = input;
  if (!customer) return { eligible: false, reason: "not_found" };
  if (customer.auth_user_id) return { eligible: false, reason: "already_activated" };
  if ((customer.account_status ?? "active") !== "active") return { eligible: false, reason: "account_not_active" };
  if (input.eligibleOrderCount <= 0) return { eligible: false, reason: "no_purchases" };
  const email = parseEmail(customer.customer_email);
  if (!email) return { eligible: false, reason: "invalid_email" };
  if (input.unsubscribed) return { eligible: false, reason: "unsubscribed" };
  if (input.restricted) return { eligible: false, reason: "restricted" };
  if (input.inFlight) return { eligible: false, reason: "in_flight" };
  // One-time notice: never invite the same customer twice.
  if (input.lastInviteAt) return { eligible: false, reason: "already_invited" };
  return { eligible: true, customer, email };
}

export async function checkInviteEligibility(customerId: string): Promise<InviteEligibility> {
  const { data: customer } = await supabaseAdmin
    .from("customers")
    .select("id, customer_name, customer_email, auth_user_id, account_status")
    .eq("id", customerId)
    .maybeSingle();
  if (!customer) return { eligible: false, reason: "not_found" };
  const email = normalizeEmail(customer.customer_email ?? "");

  const [overview, subscriber, restriction, invites] = await Promise.all([
    supabaseAdmin.from("customer_admin_overview").select("eligible_order_count").eq("id", customerId).maybeSingle(),
    supabaseAdmin.from("email_subscribers").select("unsubscribed_at").eq("email", email).maybeSingle(),
    supabaseAdmin
      .from("customer_restrictions")
      .select("id")
      .eq("status", "active")
      .eq("customer_id", customerId)
      .limit(1),
    supabaseAdmin
      .from("customer_invitations")
      .select("status, created_at")
      .eq("customer_id", customerId)
      .in("status", ["sending", "sent"])
      .order("created_at", { ascending: false })
      .limit(5),
  ]);
  // Restrictions recorded by email only (no customer_id) — parameterized, no filter-string interpolation.
  const { data: byEmail } = await supabaseAdmin
    .from("customer_restrictions")
    .select("id")
    .eq("status", "active")
    .eq("normalized_email", email)
    .limit(1);

  const staleBefore = Date.now() - INVITE_STALE_SENDING_MINUTES * 60_000;
  const rows = invites.data ?? [];
  const inFlight = rows.some((i) => i.status === "sending" && new Date(i.created_at).getTime() >= staleBefore);
  // 'sent', or an interrupted 'sending' whose outcome is unknown → already invited.
  const lastSent = rows.find((i) => i.status === "sent" || (i.status === "sending" && new Date(i.created_at).getTime() < staleBefore));
  return decideInviteEligibility({
    customer: customer as CustomerForInvite,
    eligibleOrderCount: Number(overview.data?.eligible_order_count ?? 0),
    unsubscribed: !!subscriber.data?.unsubscribed_at,
    restricted: (restriction.data?.length ?? 0) > 0 || (byEmail?.length ?? 0) > 0,
    lastInviteAt: lastSent?.created_at ?? null,
    inFlight,
  });
}

function siteUrl() {
  return (process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.bingbingjade.com").replace(/\/$/, "");
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export const INVITE_SUBJECT = "Your BingBing Jade account is ready";

/**
 * Only advertises features that are live in Phase 1 (order history, the
 * collection, rewards & offers). The only link is /login.
 */
export function buildInvitationEmail(firstName: string | null): { subject: string; html: string; text: string } {
  const greeting = firstName ? `Dear ${escapeHtml(firstName)},` : "Hello,";
  const loginUrl = `${siteUrl()}/login`;
  const year = new Date().getFullYear();
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:40px 16px;"><tr><td align="center">
    <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;">
      <tr><td style="background:#065f46;padding:28px 40px;text-align:center;">
        <h1 style="margin:0;font-size:22px;font-weight:700;color:#ffffff;letter-spacing:-0.02em;">BingBing Jade</h1>
      </td></tr>
      <tr><td style="padding:36px 40px 32px;color:#374151;font-size:15px;line-height:1.65;">
        <p style="margin:0 0 16px;">${greeting}</p>
        <p style="margin:0 0 16px;">Thank you for being part of the BingBing Jade community. We've created a private account where you can view your past orders, revisit the pieces in your jade collection, and see your rewards and personal offers in one place.</p>
        <p style="margin:0 0 24px;">There's no password to remember — simply sign in with this email address and we'll send you a one-time code.</p>
        <p style="margin:0 0 28px;text-align:center;">
          <a href="${loginUrl}" style="display:inline-block;background:#065f46;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:13px 28px;border-radius:999px;">View my account</a>
        </p>
        <p style="margin:0;font-size:13px;color:#6b7280;">Your existing orders and rewards are already waiting for you. If you didn't purchase from BingBing Jade, you can safely ignore this email.</p>
      </td></tr>
      <tr><td style="padding:20px 40px 28px;border-top:1px solid #f3f4f6;text-align:center;">
        <p style="margin:0;font-size:12px;color:#9ca3af;">&copy; ${year} BingBing Jade &middot; <a href="${siteUrl()}" style="color:#9ca3af;text-decoration:none;">bingbingjade.com</a></p>
        <p style="margin:6px 0 0;font-size:10px;color:#9ca3af;">You're receiving this one-time account notice because you've purchased from BingBing Jade. Questions, or prefer not to receive account emails? Write to <a href="mailto:contact@bingbingjade.com" style="color:#9ca3af;">contact@bingbingjade.com</a> and we won't send another.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;
  const text = [
    firstName ? `Dear ${firstName},` : "Hello,",
    "",
    "Thank you for being part of the BingBing Jade community. We've created a private account where you can view your past orders, revisit the pieces in your jade collection, and see your rewards and personal offers in one place.",
    "",
    "There's no password to remember — simply sign in with this email address and we'll send you a one-time code.",
    "",
    `View my account: ${loginUrl}`,
    "",
    "If you didn't purchase from BingBing Jade, you can safely ignore this email.",
    "",
    "Prefer not to receive account emails? Write to contact@bingbingjade.com and we won't send another.",
  ].join("\n");
  return { subject: INVITE_SUBJECT, html, text };
}

export function invitationFirstName(name: string | null | undefined): string | null {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return first && first.length <= 40 && /^[\p{L}'-]+$/u.test(first) ? first : null;
}

function resendClient(): { resend: Resend; from: string } | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  const from = process.env.RESEND_FROM_EMAIL_GENERIC
    ? (process.env.RESEND_FROM_EMAIL_GENERIC.includes("<") ? process.env.RESEND_FROM_EMAIL_GENERIC : `BingBing Jade <${process.env.RESEND_FROM_EMAIL_GENERIC}>`)
    : "BingBing Jade <hello@bingbingjade.com>";
  return { resend: createResend(key), from };
}

export function invitationsOperational(): { ok: true } | { ok: false; reason: string } {
  if (!customerAccountsEnabled()) return { ok: false, reason: "Customer accounts are disabled (CUSTOMER_ACCOUNTS_ENABLED)." };
  if (!customerInvitationsEnabled()) return { ok: false, reason: "Invitations are disabled (CUSTOMER_INVITATIONS_ENABLED)." };
  if (!process.env.RESEND_API_KEY) return { ok: false, reason: "RESEND_API_KEY is not configured." };
  return { ok: true };
}

/** Test send to an admin-chosen address. Records nothing against any customer. */
export async function sendTestInvitation(to: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const op = invitationsOperational();
  if (!op.ok) return { ok: false, error: op.reason };
  const email = parseEmail(to);
  if (!email) return { ok: false, error: "Enter a valid test address." };
  const client = resendClient()!;
  const msg = buildInvitationEmail("Friend");
  const { error } = await client.resend.emails.send({ from: client.from, to: email, subject: `[TEST] ${msg.subject}`, html: msg.html, text: msg.text });
  return error ? { ok: false, error: "The email provider rejected the test send." } : { ok: true };
}

export type InviteSendResult =
  | { status: "sent"; customerId: string }
  | { status: "skipped"; customerId: string; reason: InviteIneligibleReason }
  | { status: "failed"; customerId: string; error: string };

/**
 * Send one invitation. Re-checks eligibility immediately before sending,
 * then claims a 'sending' row (unique per customer) so concurrent attempts
 * cannot double-send.
 */
export async function sendInvitation(customerId: string, sentBy: string, batchId: string | null): Promise<InviteSendResult> {
  const op = invitationsOperational();
  if (!op.ok) return { status: "failed", customerId, error: op.reason };

  const elig = await checkInviteEligibility(customerId);
  if (!elig.eligible) return { status: "skipped", customerId, reason: elig.reason };

  const { data: claim, error: claimErr } = await supabaseAdmin
    .from("customer_invitations")
    .insert({ customer_id: customerId, email: elig.email, status: "sending", sent_by: sentBy, batch_id: batchId })
    .select("id")
    .single();
  if (claimErr || !claim) {
    return claimErr?.code === "23505"
      ? { status: "skipped", customerId, reason: "in_flight" }
      : { status: "failed", customerId, error: "Could not record the invitation." };
  }

  const client = resendClient()!;
  const msg = buildInvitationEmail(invitationFirstName(elig.customer.customer_name));
  try {
    const { data, error } = await client.resend.emails.send({ from: client.from, to: elig.email, subject: msg.subject, html: msg.html, text: msg.text });
    if (error) throw new Error(error.name ?? "provider_error");
    await supabaseAdmin
      .from("customer_invitations")
      .update({ status: "sent", sent_at: new Date().toISOString(), provider_message_id: data?.id ?? null })
      .eq("id", claim.id);
    await supabaseAdmin.from("audit_logs").insert({
      actor_user_id: sentBy,
      action: "customer_invitation_sent",
      entity_type: "customer",
      entity_id: customerId,
      metadata: { invitation_id: claim.id, batch_id: batchId },
    });
    return { status: "sent", customerId };
  } catch (err) {
    const code = err instanceof Error ? err.message.slice(0, 80) : "unknown";
    await supabaseAdmin.from("customer_invitations").update({ status: "failed", error: code }).eq("id", claim.id);
    return { status: "failed", customerId, error: "The email provider rejected the send." };
  }
}

/** Controlled batch: explicit ids only (never "everyone"), capped, sequential. */
export async function sendInvitationBatch(customerIds: string[], sentBy: string) {
  const ids = [...new Set(customerIds)].slice(0, MAX_BATCH_SIZE);
  const batchId = randomUUID();
  const results: InviteSendResult[] = [];
  for (const id of ids) {
    results.push(await sendInvitation(id, sentBy, batchId));
  }
  return { batchId, results };
}
