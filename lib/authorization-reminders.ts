/**
 * Admin reminders for payments that were authorized at checkout but not yet
 * captured. Nothing here captures or releases anything — it only tells an
 * admin what is ready, what is waiting, and what is about to expire.
 *
 * Shared by the daily reminder email (app/api/cron/authorization-reminders)
 * and the admin dashboard widget, so both always agree.
 */

const HOUR_MS = 60 * 60 * 1000;
/** Ship Now / livestream change-of-mind window promised to the customer. */
export const CHANGE_OF_MIND_WINDOW_MS = 24 * HOUR_MS;

export type AuthorizationKind = "ship_now" | "livestream" | "sourced";
export type AuthorizationStage = "ready_to_capture" | "in_window" | "awaiting_vendor";
export type AuthorizationUrgency = "expired" | "urgent" | "warning" | "normal";

export interface AuthorizedOrderRow {
  id: string;
  order_number: string | null;
  customer_name: string | null;
  source: string | null;
  order_status: string | null;
  authorized_amount: number | null;
  authorized_at: string | null;
  authorization_expires_at: string | null;
  order_items?: { inventory_type: string | null }[] | null;
}

export interface AuthorizationReminder {
  order: AuthorizedOrderRow;
  kind: AuthorizationKind;
  stage: AuthorizationStage;
  urgency: AuthorizationUrgency;
  /** When the 24-hour window ends (Ship Now / livestream), else null. */
  readyAt: string | null;
  hoursToExpiry: number | null;
}

export function kindOf(order: Pick<AuthorizedOrderRow, "source" | "order_items">): AuthorizationKind {
  if (order.source === "livestream") return "livestream";
  const items = order.order_items ?? [];
  if (items.length > 0 && items.every((i) => i.inventory_type === "available_now")) return "ship_now";
  return "sourced";
}

export function urgencyOf(expiresAt: string | null, now: number): { urgency: AuthorizationUrgency; hoursToExpiry: number | null } {
  if (!expiresAt) return { urgency: "normal", hoursToExpiry: null };
  const hours = (Date.parse(expiresAt) - now) / HOUR_MS;
  if (hours <= 0) return { urgency: "expired", hoursToExpiry: hours };
  if (hours < 24) return { urgency: "urgent", hoursToExpiry: hours };
  if (hours < 48) return { urgency: "warning", hoursToExpiry: hours };
  return { urgency: "normal", hoursToExpiry: hours };
}

export function classifyAuthorization(order: AuthorizedOrderRow, now: number = Date.now()): AuthorizationReminder {
  const kind = kindOf(order);
  const { urgency, hoursToExpiry } = urgencyOf(order.authorization_expires_at, now);
  if (kind === "sourced") {
    return { order, kind, stage: "awaiting_vendor", urgency, readyAt: null, hoursToExpiry };
  }
  // Missing authorized_at (legacy rows): treat as past the window rather than
  // hide an order that may be close to expiring.
  const readyAtMs = order.authorized_at ? Date.parse(order.authorized_at) + CHANGE_OF_MIND_WINDOW_MS : now;
  return {
    order,
    kind,
    stage: readyAtMs <= now ? "ready_to_capture" : "in_window",
    urgency,
    readyAt: new Date(readyAtMs).toISOString(),
    hoursToExpiry,
  };
}

export interface ReminderDigest {
  readyToCapture: AuthorizationReminder[];
  awaitingVendor: AuthorizationReminder[];
  inWindow: AuthorizationReminder[];
  /** Any kind, expiring in under 48h or already past the estimated deadline. */
  expiringSoon: AuthorizationReminder[];
  /** True when there is something an admin should act on today. */
  actionable: boolean;
}

const byDeadline = (a: AuthorizationReminder, b: AuthorizationReminder) =>
  (a.order.authorization_expires_at ?? "9999").localeCompare(b.order.authorization_expires_at ?? "9999");

export function buildReminderDigest(orders: AuthorizedOrderRow[], now: number = Date.now()): ReminderDigest {
  const all = orders.map((o) => classifyAuthorization(o, now)).sort(byDeadline);
  const readyToCapture = all.filter((r) => r.stage === "ready_to_capture");
  const awaitingVendor = all.filter((r) => r.stage === "awaiting_vendor");
  const inWindow = all.filter((r) => r.stage === "in_window");
  const expiringSoon = all.filter((r) => r.urgency !== "normal");
  return {
    readyToCapture,
    awaitingVendor,
    inWindow,
    expiringSoon,
    actionable: readyToCapture.length > 0 || awaitingVendor.length > 0 || expiringSoon.length > 0,
  };
}

export const KIND_LABEL: Record<AuthorizationKind, string> = {
  ship_now: "Ship Now",
  livestream: "Livestream",
  sourced: "Sourced for You",
};

export const STAGE_LABEL: Record<AuthorizationStage, string> = {
  ready_to_capture: "Ready to capture",
  in_window: "In 24h window",
  awaiting_vendor: "Awaiting vendor",
};

// ── Email ───────────────────────────────────────────────────────────────────

const PT = "America/Los_Angeles";
const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: PT, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const money = (cents: number | null) => (cents == null ? "—" : `$${(cents / 100).toFixed(2)}`);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function urgencyText(r: AuthorizationReminder): string {
  if (!r.order.authorization_expires_at) return "no deadline recorded";
  const when = fmtWhen(r.order.authorization_expires_at);
  if (r.urgency === "expired") return `<strong style="color:#b91c1c;">past deadline (${when}) — check Stripe</strong>`;
  if (r.urgency === "urgent") return `<strong style="color:#b91c1c;">expires ${when} (&lt;24h)</strong>`;
  if (r.urgency === "warning") return `<strong style="color:#b45309;">expires ${when} (&lt;48h)</strong>`;
  return `expires ${when}`;
}

function section(title: string, hint: string, rows: AuthorizationReminder[], siteUrl: string, detail: (r: AuthorizationReminder) => string): string {
  if (rows.length === 0) return "";
  const items = rows.map((r) => `
      <tr>
        <td style="padding:10px 0;border-top:1px solid #f3f4f6;font-size:14px;color:#111827;">
          <a href="${siteUrl}/orders-admin/${r.order.id}" style="color:#065f46;font-weight:600;text-decoration:none;">${esc(r.order.order_number ?? "No order #")}</a>
          <span style="color:#6b7280;"> · ${esc(KIND_LABEL[r.kind])} · ${esc(r.order.customer_name ?? "Unknown customer")}</span><br>
          <span style="font-size:13px;color:#374151;">${money(r.order.authorized_amount)} authorized · ${detail(r)}</span>
        </td>
      </tr>`).join("");
  return `
    <h2 style="margin:28px 0 4px;font-size:15px;color:#111827;">${esc(title)} (${rows.length})</h2>
    <p style="margin:0 0 6px;font-size:12px;color:#6b7280;">${esc(hint)}</p>
    <table width="100%" cellpadding="0" cellspacing="0">${items}</table>`;
}

/** A custom sourcing deposit held on the card, awaiting take-on / decline. */
export interface HeldSourcingDeposit {
  id: string;
  customer_name: string | null;
  deposit_amount_cents: number | null;
  deposit_authorization_expires_at: string | null;
}

/** A service request (e.g. polishing) whose payment is held, or whose hold lapsed unresolved. */
export interface HeldServiceRequest {
  id: string;
  customer_name: string | null;
  authorized_amount: number | null;
  authorization_expires_at: string | null;
  capture_status: string | null;
  service?: { name: string | null } | null;
}

/** Closed service requests: nothing left to capture, release or follow up. A completed request still holding an uncaptured payment is NOT closed: it was worked on but never paid. */
export const SERVICE_TERMINAL_STATUSES = ["rejected", "cancelled", "refunded"];

interface HeldItem {
  href: string;
  name: string | null;
  label: string;
  amountCents: number | null;
  expiresAt: string | null;
  /** The hold is gone on Stripe's side (recorded by the webhook). */
  lapsed?: boolean;
}

function heldSection(title: string, hint: string, items: HeldItem[], now: number): string {
  if (items.length === 0) return "";
  const rows = [...items]
    .sort((a, b) => (a.expiresAt ?? "9999").localeCompare(b.expiresAt ?? "9999"))
    .map((d) => {
      const { urgency } = urgencyOf(d.expiresAt, now);
      const when = d.expiresAt ? fmtWhen(d.expiresAt) : null;
      const deadline = d.lapsed ? `<strong style="color:#b91c1c;">hold lapsed${when ? ` (${when})` : ""}: it can't be collected. Contact the customer or decline</strong>`
        : !when ? "no deadline recorded"
        : urgency === "expired" ? `<strong style="color:#b91c1c;">past deadline (${when}) — check Stripe</strong>`
        : urgency === "urgent" ? `<strong style="color:#b91c1c;">expires ${when} (&lt;24h)</strong>`
        : urgency === "warning" ? `<strong style="color:#b45309;">expires ${when} (&lt;48h)</strong>`
        : `expires ${when}`;
      return `
      <tr>
        <td style="padding:10px 0;border-top:1px solid #f3f4f6;font-size:14px;color:#111827;">
          <a href="${d.href}" style="color:#065f46;font-weight:600;text-decoration:none;">${esc(d.name ?? "Unknown customer")}</a>
          <span style="color:#6b7280;"> · ${esc(d.label)}</span><br>
          <span style="font-size:13px;color:#374151;">${money(d.amountCents)} ${d.lapsed ? "was authorized" : "authorized"} · ${deadline}</span>
        </td>
      </tr>`;
    }).join("");
  return `
    <h2 style="margin:28px 0 4px;font-size:15px;color:#111827;">${esc(title)} (${items.length})</h2>
    <p style="margin:0 0 6px;font-size:12px;color:#6b7280;">${esc(hint)}</p>
    <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>`;
}

export interface HeldPayments {
  deposits?: HeldSourcingDeposit[];
  services?: HeldServiceRequest[];
}

export function buildReminderEmail(
  digest: ReminderDigest,
  siteUrl: string,
  held: HeldPayments = {},
  now: number = Date.now()
): { subject: string; html: string } {
  const deposits = held.deposits ?? [];
  const services = held.services ?? [];
  const lapsedServices = services.filter((r) => r.capture_status === "authorization_expired").length;
  const parts: string[] = [];
  if (digest.readyToCapture.length) parts.push(`${digest.readyToCapture.length} ready to capture`);
  if (digest.awaitingVendor.length) parts.push(`${digest.awaitingVendor.length} awaiting vendor`);
  const expiring = digest.expiringSoon.length;
  if (expiring) parts.push(`${expiring} expiring soon`);
  if (deposits.length) parts.push(`${deposits.length} sourcing deposit${deposits.length === 1 ? "" : "s"} on hold`);
  const heldServices = services.length - lapsedServices;
  if (heldServices) parts.push(`${heldServices} service request${heldServices === 1 ? "" : "s"} on hold`);
  if (lapsedServices) parts.push(`${lapsedServices} service hold${lapsedServices === 1 ? "" : "s"} lapsed`);
  const subject = `[Admin] Authorized payments: ${parts.join(", ")}`;

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:32px 16px;"><tr><td align="center">
    <table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:12px;padding:28px 32px;">
      <tr><td>
        <p style="margin:0;font-size:11px;font-weight:600;letter-spacing:0.15em;text-transform:uppercase;color:#059669;">Daily admin reminder</p>
        <h1 style="margin:6px 0 4px;font-size:20px;color:#111827;">Authorized payments need your attention</h1>
        <p style="margin:0;font-size:13px;color:#6b7280;">Nothing is captured automatically. Open each order to capture or release it. Card holds expire about 7 days after checkout.</p>
        ${section("Expiring soon", "Capture or release before the hold lapses — an expired hold cannot be collected.", digest.expiringSoon, siteUrl, urgencyText)}
        ${section("Ready to capture", "Ship Now / livestream orders past the 24-hour change-of-mind window.", digest.readyToCapture.filter((r) => r.urgency === "normal"), siteUrl, urgencyText)}
        ${section("Awaiting vendor confirmation", "Sourced for You — capture once the vendor confirms, or release if unavailable.", digest.awaitingVendor.filter((r) => r.urgency === "normal"), siteUrl, urgencyText)}
        ${heldSection(
          "Sourcing deposits on hold",
          "Capture to take the request on, or release to decline. Sourcing can't start until the deposit is captured.",
          deposits.map((d) => ({ href: `${siteUrl}/sourcing-admin/${d.id}`, name: d.customer_name, label: "Custom sourcing deposit", amountCents: d.deposit_amount_cents, expiresAt: d.deposit_authorization_expires_at })),
          now
        )}
        ${heldSection(
          "Service requests on hold",
          "Approve to capture the payment and start the service, or decline to release the hold.",
          services.map((r) => ({
            href: `${siteUrl}/admin/service-requests/${r.id}`,
            name: r.customer_name,
            label: r.service?.name ?? "Service request",
            amountCents: r.authorized_amount,
            expiresAt: r.authorization_expires_at,
            lapsed: r.capture_status === "authorization_expired",
          })),
          now
        )}
        ${section("Still in the 24-hour window", "No action yet — the customer can still cancel.", digest.inWindow.filter((r) => r.urgency === "normal"), siteUrl, (r) => `ready ${fmtWhen(r.readyAt!)}`)}
        <p style="margin:28px 0 0;font-size:13px;"><a href="${siteUrl}/admin" style="color:#065f46;">Open admin dashboard &rarr;</a></p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;
  return { subject, html };
}
