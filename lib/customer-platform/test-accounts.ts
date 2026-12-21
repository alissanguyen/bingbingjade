/**
 * Designated test customer accounts — SERVER-ONLY.
 *
 * customers.is_test_account (migration_153) is the only authority. It is set
 * by an admin through /api/admin/customers/[id]/test-account or by the
 * documented SQL, keyed by the permanent customer id. Being a test account
 * changes no order, reward, credit or balance; it only:
 *   - allows sign-in and email on a restricted test deployment (Preview), and
 *   - marks the account's engagement as test activity everywhere, so it never
 *     reaches public statistics or future customer analytics.
 *
 * Every lookup fails closed: an error, a missing column (migration_153 not
 * applied) or an unknown address all mean "not a test account".
 */
import { supabaseAdmin } from "../supabase-admin";
import { normalizeEmail } from "./validation";

/** true / false, or null when the answer could not be read. */
export async function isTestCustomer(customerId: string | null | undefined): Promise<boolean | null> {
  if (!customerId) return false;
  const { data, error } = await supabaseAdmin
    .from("customers")
    .select("is_test_account")
    .eq("id", customerId)
    .maybeSingle();
  if (error) return null;
  return data?.is_test_account === true;
}

/** Escape LIKE wildcards so an address matches only itself (case-insensitively). */
function exactILike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * True only when at least one customer record has this address and EVERY
 * record with it is a designated test account (sign-in links to one of
 * them; it must never be a genuine customer's record).
 */
export async function isTestAccountEmail(email: string): Promise<boolean> {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  const { data, error } = await supabaseAdmin
    .from("customers")
    .select("id, customer_email, is_test_account")
    .ilike("customer_email", exactILike(normalized))
    .limit(10);
  if (error || !data || data.length === 0) return false;
  const same = data.filter((c) => normalizeEmail(String(c.customer_email ?? "")) === normalized);
  return same.length > 0 && same.every((c) => c.is_test_account === true);
}

/** Extra approved recipients for test deployments (comma list; staff inboxes). */
export function approvedTestRecipients(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(
    (env.TEST_EMAIL_RECIPIENTS ?? "")
      .split(",")
      .map((s) => normalizeEmail(s))
      .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)),
  );
}

/** May a restricted test deployment send email to this address? */
export async function testDeploymentMayEmail(address: string): Promise<boolean> {
  const normalized = normalizeEmail(address);
  if (approvedTestRecipients().has(normalized)) return true;
  return isTestAccountEmail(normalized);
}
