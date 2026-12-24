/**
 * The only way this codebase constructs a Resend client — SERVER-ONLY.
 *
 * In production and local development it is a plain Resend client. On a
 * restricted test deployment (Preview, which shares the production
 * database; lib/test-environment.ts) every send is filtered: only designated
 * test accounts (customers.is_test_account) and TEST_EMAIL_RECIPIENTS may
 * receive mail. A message with no allowed recipient left is not sent, and
 * broadcasts (marketing) are always refused there. Fail closed: a lookup
 * error drops the recipient.
 */
import { Resend } from "resend";
import { isSharedDataTestDeployment } from "../test-environment";
import { testDeploymentMayEmail } from "../customer-platform/test-accounts";

type Addr = string | string[] | undefined;
type Msg = { to?: Addr; cc?: Addr; bcc?: Addr };

const SUPPRESSED = {
  data: null,
  error: { name: "test_deployment_suppressed", message: "Email suppressed on a test deployment (recipient is not an approved test recipient).", statusCode: null },
  headers: null,
};

function list(a: Addr): string[] {
  return a == null ? [] : Array.isArray(a) ? a : [a];
}

/** Address inside "Name <addr@x>" or the bare address. */
function bareAddress(s: string): string {
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim();
}

async function allowedOnly(a: Addr, mayEmail: (addr: string) => Promise<boolean>): Promise<string[]> {
  const out: string[] = [];
  for (const raw of list(a)) {
    if (await mayEmail(bareAddress(raw)).catch(() => false)) out.push(raw);
  }
  return out;
}

/** The message restricted to allowed recipients, or null if none remain. */
export async function filterRecipients<T extends Msg>(msg: T, mayEmail = testDeploymentMayEmail): Promise<T | null> {
  const to = await allowedOnly(msg.to, mayEmail);
  if (to.length === 0) return null;
  const cc = await allowedOnly(msg.cc, mayEmail);
  const bcc = await allowedOnly(msg.bcc, mayEmail);
  const next: T = { ...msg, to };
  if (msg.cc !== undefined) next.cc = cc;
  if (msg.bcc !== undefined) next.bcc = bcc;
  return next;
}

export function createResend(key?: string, restricted = isSharedDataTestDeployment()): Resend {
  const client = new Resend(key);
  if (!restricted) return client;

  const emails = client.emails as unknown as Record<"send" | "create", (p: Msg, o?: unknown) => Promise<unknown>>;
  for (const name of ["send", "create"] as const) {
    const original = emails[name].bind(client.emails);
    emails[name] = async (payload: Msg, options?: unknown) => {
      const filtered = await filterRecipients(payload);
      if (!filtered) {
        console.warn("[email] suppressed on test deployment");
        return SUPPRESSED;
      }
      return original(filtered, options);
    };
  }

  const batch = client.batch as unknown as Record<"send" | "create", (p: Msg[], o?: unknown) => Promise<unknown>>;
  for (const name of ["send", "create"] as const) {
    const original = batch[name].bind(client.batch);
    batch[name] = async (payload: Msg[], options?: unknown) => {
      const kept: Msg[] = [];
      for (const m of payload ?? []) {
        const f = await filterRecipients(m);
        if (f) kept.push(f);
      }
      if (kept.length === 0) {
        console.warn("[email] batch suppressed on test deployment");
        return SUPPRESSED;
      }
      return original(kept, options);
    };
  }

  const broadcasts = client.broadcasts as unknown as Record<"send", (...a: unknown[]) => Promise<unknown>>;
  broadcasts.send = async () => SUPPRESSED;
  return client;
}
