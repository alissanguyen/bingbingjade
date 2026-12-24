/**
 * Brute-force protection for every endpoint that checks a staff password
 * (admin login, partner/employee login, beta-checkout admin unlock).
 * DB-backed (customer_auth_rate_check), so limits hold across serverless
 * instances. Identifiers are stored only as HMACs. Fails CLOSED: if the
 * limiter is unavailable, password checks are refused.
 *
 * SERVER-ONLY.
 */
import { clientIp, consumeRate, hashIdentifier } from "./customer-platform/rate-limit";
import { STAFF_LOGIN_RULES } from "./staff-session";

export async function staffLoginAllowed(headers: Headers, accountKey?: string): Promise<boolean> {
  const ipOk = await consumeRate(STAFF_LOGIN_RULES.perIp, hashIdentifier("staff_ip", clientIp(headers)));
  if (ipOk !== true) return false;
  if (accountKey) {
    const acctOk = await consumeRate(STAFF_LOGIN_RULES.perAccount, hashIdentifier("staff_account", accountKey.toLowerCase()));
    if (acctOk !== true) return false;
  }
  return true;
}

export const STAFF_LOGIN_RATE_LIMITED_MESSAGE = "Too many sign-in attempts. Please wait 15 minutes and try again.";
