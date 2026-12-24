/**
 * Admin customer-account management — SERVER-ONLY, ADMIN-ONLY.
 *
 * Every route that calls into this module must first pass
 * requireCustomerAccountAdmin(), which allows ONLY the site admin (not
 * partners or employees, who can otherwise reach /customers-admin). All
 * state changes write an audit_logs row. Nothing here edits orders,
 * payments, rewards balances or coupons.
 */

import { NextResponse } from "next/server";
import { supabaseAdmin } from "../supabase-admin";
import { getSessionUser, isAdmin } from "../approved-auth";
import { logAudit } from "../audit";
import { isSameOrigin } from "./request-guard";
import { normalizeEmail, parseEmail } from "./validation";
import { revokeAllCustomerSessions } from "./session";

export const ADMIN_ACTOR = "admin";
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "Cache-Control": "private, no-store" };

export async function requireCustomerAccountAdmin(req: Request, opts: { mutation: boolean }): Promise<NextResponse | null> {
  if (!isAdmin(await getSessionUser())) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  if (opts.mutation && !isSameOrigin(req)) return NextResponse.json({ error: "Invalid request origin." }, { status: 403, headers: NO_STORE });
  return null;
}

export function adminJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

// ── Accounts & spend directory ──────────────────────────────────────────────

export const OVERVIEW_SELECT =
  "id, customer_name, customer_email, status, created_at, account_activated, account_status, account_activated_at, last_login_at, first_paid_order_at, store_credit_balance, eligible_order_count, first_purchase_at, last_purchase_at, gross_merchandise_cents, discount_cents, refund_cents, net_merchandise_cents, shipping_and_fees_cents, tax_cents";

const SORTS: Record<string, { column: string; ascending: boolean }> = {
  net_desc: { column: "net_merchandise_cents", ascending: false },
  net_asc: { column: "net_merchandise_cents", ascending: true },
  last_purchase: { column: "last_purchase_at", ascending: false },
  orders_desc: { column: "eligible_order_count", ascending: false },
  activated_recent: { column: "account_activated_at", ascending: false },
  newest: { column: "created_at", ascending: false },
};

export type OverviewQuery = {
  search?: string;
  activated?: "yes" | "no" | "";
  purchases?: "with" | "without" | "";
  accountStatus?: "active" | "restricted" | "closed" | "";
  sort?: string;
  page?: number;
  pageSize?: number;
};

/** Escape PostgREST ilike wildcards & filter syntax in a free-text search. */
export function sanitizeSearch(raw: string): string {
  // Commas/parentheses would break out of the or() filter; % _ * are wildcards.
  return raw.replace(/[%_*,()\\"']/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

export async function listAccountOverview(q: OverviewQuery) {
  const pageSize = Math.min(100, Math.max(10, q.pageSize ?? 50));
  const page = Math.max(1, Math.min(10_000, q.page ?? 1));
  const sort = SORTS[q.sort ?? ""] ?? SORTS.net_desc;

  let query = supabaseAdmin.from("customer_admin_overview").select(OVERVIEW_SELECT, { count: "exact" });
  const search = sanitizeSearch(q.search ?? "");
  if (search) query = query.or(`customer_name.ilike.*${search}*,customer_email.ilike.*${search}*`);
  if (q.activated === "yes") query = query.eq("account_activated", true);
  if (q.activated === "no") query = query.eq("account_activated", false);
  if (q.purchases === "with") query = query.gt("eligible_order_count", 0);
  if (q.purchases === "without") query = query.eq("eligible_order_count", 0);
  if (q.accountStatus) query = query.eq("account_status", q.accountStatus);

  const { data, count, error } = await query
    .order(sort.column, { ascending: sort.ascending, nullsFirst: false })
    .order("id", { ascending: true })
    .range((page - 1) * pageSize, page * pageSize - 1);
  if (error) throw new Error(`overview query failed: ${error.code}`);
  return { rows: data ?? [], total: count ?? 0, page, pageSize };
}

export async function accountSummaryCounts() {
  const head = { count: "exact" as const, head: true };
  const [all, activated, purchasers, unactivatedPurchasers, openReviews, openRequests] = await Promise.all([
    supabaseAdmin.from("customers").select("id", head),
    supabaseAdmin.from("customers").select("id", head).not("auth_user_id", "is", null),
    supabaseAdmin.from("customer_admin_overview").select("id", head).gt("eligible_order_count", 0),
    supabaseAdmin.from("customer_admin_overview").select("id", head).gt("eligible_order_count", 0).eq("account_activated", false),
    supabaseAdmin.from("customer_link_reviews").select("id", head).eq("status", "open"),
    supabaseAdmin.from("customer_account_requests").select("id", head).eq("status", "open"),
  ]);
  return {
    customers: all.count ?? 0,
    activated: activated.count ?? 0,
    purchasers: purchasers.count ?? 0,
    unactivatedPurchasers: unactivatedPurchasers.count ?? 0,
    openReviews: openReviews.count ?? 0,
    openRequests: openRequests.count ?? 0,
  };
}

// ── Link reviews ────────────────────────────────────────────────────────────

export type DuplicateRecord = {
  id: string;
  name: string | null;
  email: string;
  createdAt: string;
  eligibleOrders: number;
  legacyCreditUsd: number;
  linked: boolean;
};

export type DuplicateAssessment = {
  classification: "formatting_only" | "possible_shared_email";
  label: string;
  records: DuplicateRecord[];
};

const nameKey = (n: string | null | undefined) => (n ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Pure, unit-tested. Every record in a duplicate group already shares one
 * normalised email, so the sign-in proved control of that mailbox. Records
 * whose names agree (or are blank) are treated as harmless formatting
 * duplicates; differing names suggest a shared or reassigned mailbox. Either
 * way NOTHING is merged or granted automatically — this only informs the
 * admin's review.
 */
export function classifyDuplicateGroup(records: DuplicateRecord[]): DuplicateAssessment {
  const names = new Set(records.map((r) => nameKey(r.name)).filter(Boolean));
  return names.size > 1
    ? {
        classification: "possible_shared_email",
        label: "Possible shared or reassigned email: the records carry different names. Confirm with the customer before giving this account another record's history.",
        records,
      }
    : {
        classification: "formatting_only",
        label: "Formatting duplicate: same mailbox, same (or no) name, differing only in letter case or spacing. The other record's history stays hidden from the account until you act on it.",
        records,
      };
}

export async function listLinkReviews(status: "open" | "resolved" | "dismissed" | "all") {
  let q = supabaseAdmin
    .from("customer_link_reviews")
    .select("id, kind, customer_id, email, details, status, created_at, resolved_at, resolved_by, resolution_note")
    .order("created_at", { ascending: false })
    .limit(200);
  if (status !== "all") q = q.eq("status", status);
  const { data } = await q;
  const reviews = (data ?? []) as Array<{ id: string; kind: string; details: Record<string, unknown> } & Record<string, unknown>>;

  // Assess duplicate-record reviews with one lookup.
  const groupIds = (d: Record<string, unknown>) => [
    ...(typeof d.linked_customer_id === "string" ? [d.linked_customer_id] : []),
    ...(Array.isArray(d.other_customer_ids) ? d.other_customer_ids.filter((x): x is string => typeof x === "string") : []),
  ];
  const ids = [...new Set(reviews.filter((r) => r.kind === "duplicate_customer_records").flatMap((r) => groupIds(r.details ?? {})))];
  const byId = new Map<string, Record<string, unknown>>();
  if (ids.length > 0) {
    const { data: rows } = await supabaseAdmin
      .from("customer_admin_overview")
      .select("id, customer_name, customer_email, created_at, eligible_order_count, store_credit_balance, account_activated")
      .in("id", ids);
    for (const r of rows ?? []) byId.set(r.id as string, r as Record<string, unknown>);
  }
  return reviews.map((r) => {
    if (r.kind !== "duplicate_customer_records") return { ...r, assessment: null };
    const records: DuplicateRecord[] = groupIds(r.details ?? {})
      .map((id) => byId.get(id))
      .filter((x): x is Record<string, unknown> => !!x)
      .map((x) => ({
        id: x.id as string,
        name: (x.customer_name as string | null) ?? null,
        email: x.customer_email as string,
        createdAt: x.created_at as string,
        eligibleOrders: Number(x.eligible_order_count ?? 0),
        legacyCreditUsd: Number(x.store_credit_balance ?? 0),
        linked: !!x.account_activated,
      }));
    return { ...r, assessment: records.length > 1 ? classifyDuplicateGroup(records) : null };
  });
}

export async function resolveLinkReview(id: string, status: "resolved" | "dismissed", note: string | null) {
  const { data, error } = await supabaseAdmin
    .from("customer_link_reviews")
    .update({ status, resolved_at: new Date().toISOString(), resolved_by: ADMIN_ACTOR, resolution_note: note })
    .eq("id", id)
    .eq("status", "open")
    .select("id, kind, customer_id")
    .maybeSingle();
  if (error || !data) return false;
  await logAudit({
    actorUserId: ADMIN_ACTOR,
    action: `customer_link_review_${status}`,
    entityType: "customer_link_review",
    entityId: id,
    metadata: { kind: data.kind, customer_id: data.customer_id, note },
  });
  return true;
}

// ── Customer requests ───────────────────────────────────────────────────────

export async function listAccountRequests(status: "open" | "completed" | "rejected" | "all") {
  let q = supabaseAdmin
    .from("customer_account_requests")
    .select("id, customer_id, request_type, status, details, created_at, resolved_at, resolved_by, resolution_note, customers(customer_name, customer_email)")
    .order("created_at", { ascending: false })
    .limit(200);
  if (status !== "all") q = q.eq("status", status);
  const { data } = await q;
  return data ?? [];
}

export async function closeAccountRequest(id: string, status: "completed" | "rejected", note: string | null) {
  const { data } = await supabaseAdmin
    .from("customer_account_requests")
    .update({ status, resolved_at: new Date().toISOString(), resolved_by: ADMIN_ACTOR, resolution_note: note })
    .eq("id", id)
    .eq("status", "open")
    .select("id, customer_id, request_type")
    .maybeSingle();
  if (!data) return false;
  await logAudit({
    actorUserId: ADMIN_ACTOR,
    action: `customer_request_${status}`,
    entityType: "customer",
    entityId: data.customer_id,
    metadata: { request_id: id, request_type: data.request_type, note },
  });
  return true;
}

export type EmailChangeOutcome =
  | { ok: true }
  | { ok: false; error: string; conflict?: boolean };

/**
 * Apply a customer's reviewed email-change request. Refuses (and opens a
 * review) when the new address already belongs to another customer record.
 * Order: auth identity first, then the customers row; if the row update
 * fails the auth change is rolled back so the two never diverge.
 */
export async function applyEmailChange(requestId: string, note: string | null): Promise<EmailChangeOutcome> {
  const { data: req } = await supabaseAdmin
    .from("customer_account_requests")
    .select("id, customer_id, request_type, status, details")
    .eq("id", requestId)
    .maybeSingle();
  if (!req || req.request_type !== "email_change" || req.status !== "open") return { ok: false, error: "Request is not an open email change." };
  const newEmail = parseEmail((req.details as { new_email?: string } | null)?.new_email);
  if (!newEmail) return { ok: false, error: "The requested email is not valid." };

  const { data: customer } = await supabaseAdmin
    .from("customers")
    .select("id, customer_email, auth_user_id, account_status")
    .eq("id", req.customer_id)
    .maybeSingle();
  if (!customer) return { ok: false, error: "Customer not found." };
  const oldEmail = normalizeEmail(customer.customer_email ?? "");
  if (newEmail === oldEmail) return { ok: false, error: "That is already the customer's email." };

  // Conflict: another customer record (any casing) already uses the address.
  // ilike gives case-insensitive equality once its wildcards (% _ \\) are escaped.
  const { data: clash } = await supabaseAdmin.from("customers").select("id").ilike("customer_email", escapeLike(newEmail)).neq("id", customer.id).limit(1);
  if (clash && clash.length > 0) {
    await supabaseAdmin.from("customer_link_reviews").upsert(
      {
        kind: "email_change_conflict",
        customer_id: customer.id,
        email: newEmail,
        details: { request_id: requestId, conflicting_customer_id: clash[0].id },
        dedup_key: `email_change_conflict:${requestId}`,
      },
      { onConflict: "dedup_key", ignoreDuplicates: true },
    );
    return { ok: false, conflict: true, error: "Another customer record already uses that email. A review item was opened; nothing was changed. Resolve the other record or reject the request." };
  }

  if (customer.auth_user_id) {
    const { error: authErr } = await supabaseAdmin.auth.admin.updateUserById(customer.auth_user_id, { email: newEmail, email_confirm: true });
    if (authErr) {
      return { ok: false, conflict: authErr.status === 422, error: "The sign-in provider refused the change (the address may already be registered)." };
    }
  }

  const { error: rowErr } = await supabaseAdmin
    .from("customers")
    .update({ customer_email: newEmail, updated_at: new Date().toISOString() })
    .eq("id", customer.id);
  if (rowErr) {
    if (customer.auth_user_id) await supabaseAdmin.auth.admin.updateUserById(customer.auth_user_id, { email: oldEmail, email_confirm: true }).catch(() => undefined);
    return { ok: false, error: "Could not update the customer record; nothing was changed." };
  }

  // Keep the previous address associated with the customer for admin lookup.
  await supabaseAdmin.from("customer_emails").upsert(
    { customer_id: customer.id, email: oldEmail, label: "Previous sign-in email" },
    { onConflict: "customer_id,email", ignoreDuplicates: true },
  );
  // Offers issued to the previous (verified) address stay visible on the
  // customer's rewards page. Only the owner link is set: code, dates, limits,
  // amounts, redemptions and the original recipient email are unchanged, and
  // a coupon or credit already linked to another customer is never touched.
  const linked = await linkPreviousEmailOffers(customer.id, customer.customer_email ?? oldEmail);
  await revokeAllCustomerSessions(customer.id, "email_changed");
  await supabaseAdmin
    .from("customer_account_requests")
    .update({ status: "completed", resolved_at: new Date().toISOString(), resolved_by: ADMIN_ACTOR, resolution_note: note })
    .eq("id", requestId);
  await logAudit({
    actorUserId: ADMIN_ACTOR,
    action: "customer_email_changed",
    entityType: "customer",
    entityId: customer.id,
    previousValue: { email: oldEmail },
    newValue: { email: newEmail },
    metadata: { request_id: requestId, coupons_linked: linked.coupons, store_credits_linked: linked.storeCredits },
  });
  return { ok: true };
}

/** Escape LIKE/ILIKE wildcards so the pattern matches the literal text. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

async function linkPreviousEmailOffers(customerId: string, previousEmail: string): Promise<{ coupons: number; storeCredits: number }> {
  const variants = [...new Set([normalizeEmail(previousEmail), previousEmail.trim()].filter(Boolean))];
  const [coupons, credits] = await Promise.all([
    supabaseAdmin.from("coupon_campaigns").update({ customer_id: customerId }).in("customer_email", variants).is("customer_id", null).select("id"),
    supabaseAdmin.from("store_credits").update({ customer_id: customerId }).in("customer_email", variants).is("customer_id", null).select("id"),
  ]);
  // Non-fatal: the email change itself has already succeeded. Error codes only.
  if (coupons.error) console.error("[customer-accounts] coupon owner link failed", { code: coupons.error.code });
  if (credits.error) console.error("[customer-accounts] store credit owner link failed", { code: credits.error.code });
  return { coupons: coupons.data?.length ?? 0, storeCredits: credits.data?.length ?? 0 };
}

// ── Account status actions ──────────────────────────────────────────────────

export type AccountAction = "close" | "restrict" | "reopen" | "revoke_sessions";

export async function applyAccountAction(customerId: string, action: AccountAction, note: string | null) {
  const { data: before } = await supabaseAdmin.from("customers").select("account_status").eq("id", customerId).maybeSingle();
  if (!before) return { ok: false as const, error: "Customer not found." };
  const now = new Date().toISOString();

  if (action === "revoke_sessions") {
    const n = await revokeAllCustomerSessions(customerId, "admin_revoked");
    await logAudit({ actorUserId: ADMIN_ACTOR, action: "customer_sessions_revoked", entityType: "customer", entityId: customerId, metadata: { sessions: n, note } });
    return { ok: true as const };
  }

  const next = action === "close" ? "closed" : action === "restrict" ? "restricted" : "active";
  const patch: Record<string, unknown> = { account_status: next, updated_at: now };
  if (next === "closed") patch.account_closed_at = now;
  if (next === "active") patch.account_closed_at = null;
  const { error } = await supabaseAdmin.from("customers").update(patch).eq("id", customerId);
  if (error) return { ok: false as const, error: "Update failed." };
  if (next !== "active") await revokeAllCustomerSessions(customerId, `account_${next}`);
  await logAudit({
    actorUserId: ADMIN_ACTOR,
    action: `customer_account_${next === "active" ? "reopened" : next}`,
    entityType: "customer",
    entityId: customerId,
    previousValue: { account_status: before.account_status },
    newValue: { account_status: next },
    metadata: { note },
  });
  return { ok: true as const };
}

// ── Per-customer panel ──────────────────────────────────────────────────────

const PANEL_AUDIT_ACTIONS = [
  "customer_account_activated",
  "customer_records_linked",
  "customer_invitation_sent",
  "customer_email_changed",
  "customer_sessions_revoked",
  "customer_account_closed",
  "customer_account_restricted",
  "customer_account_reopened",
  "customer_request_completed",
  "customer_request_rejected",
];

export async function getAccountPanel(customerId: string) {
  const nowIso = new Date().toISOString();
  const [customer, overview, reviews, requests, invitations, sessions, audit, placedFor] = await Promise.all([
    supabaseAdmin
      .from("customers")
      .select("id, customer_email, auth_user_id, account_status, account_activated_at, last_login_at, account_closed_at, first_name, last_name, profile_phone, profile_updated_at")
      .eq("id", customerId)
      .maybeSingle(),
    supabaseAdmin.from("customer_admin_overview").select(OVERVIEW_SELECT).eq("id", customerId).maybeSingle(),
    supabaseAdmin.from("customer_link_reviews").select("id, kind, status, created_at, details, resolution_note").eq("customer_id", customerId).order("created_at", { ascending: false }).limit(20),
    supabaseAdmin.from("customer_account_requests").select("id, request_type, status, details, created_at, resolution_note").eq("customer_id", customerId).order("created_at", { ascending: false }).limit(20),
    supabaseAdmin.from("customer_invitations").select("id, status, email, sent_at, created_at, error, batch_id").eq("customer_id", customerId).order("created_at", { ascending: false }).limit(20),
    supabaseAdmin.from("customer_sessions").select("id", { count: "exact", head: true }).eq("customer_id", customerId).is("revoked_at", null).gt("expires_at", nowIso),
    supabaseAdmin.from("audit_logs").select("id, action, created_at, metadata").eq("entity_type", "customer").eq("entity_id", customerId).in("action", PANEL_AUDIT_ACTIONS).order("created_at", { ascending: false }).limit(30),
    // Orders this account placed under a different checkout email (gifts etc.).
    supabaseAdmin.from("orders").select("order_number, customer_email, created_at").eq("placed_by_customer_id", customerId).neq("customer_id", customerId).limit(20),
  ]);
  if (!customer.data) return null;
  return {
    customer: customer.data,
    overview: overview.data,
    reviews: reviews.data ?? [],
    requests: requests.data ?? [],
    invitations: invitations.data ?? [],
    activeSessions: sessions.count ?? 0,
    audit: audit.data ?? [],
    placedForOthers: placedFor.data ?? [],
  };
}
