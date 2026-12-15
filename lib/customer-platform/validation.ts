/**
 * Pure input helpers for the customer platform — no I/O, no server-only
 * imports, so they are unit-tested directly and safe to share.
 */

/**
 * The shop's established email rule (identical to normalizeEmail in
 * lib/discount.ts and lib/store-credit.ts): trim + lowercase. Duplicated
 * here rather than imported because lib/discount.ts pulls in the
 * service-role client, and this module must stay browser-safe.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validate + normalize with the shop's established rule (trim + lowercase,
 * lib/discount.ts). Deliberately does NOT strip "+tags" or provider-specific
 * dots: alice+jade@x.com and alice@x.com are different identities here.
 */
export function parseEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = normalizeEmail(raw);
  if (email.length < 3 || email.length > 254) return null;
  if (!EMAIL_RE.test(email)) return null;
  return email;
}

/** Six-digit OTP as typed/pasted (spaces and dashes tolerated). */
export function parseOtp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(code) ? code : null;
}

/**
 * Post-login destinations a customer may be sent to. An allowlist, not a
 * blocklist: anything else (other origins, protocol-relative URLs,
 * backslash tricks, admin/staff/api paths) falls back to /account.
 */
const SAFE_NEXT_PREFIXES = [
  "/account",
  "/checkout",
  "/products",
  "/collections",
  "/sale",
  "/rewards",
  "/custom-sourcing",
  "/orders",
  "/bingbing-gallery",
  "/blog",
];

export function safeNextPath(raw: unknown, fallback = "/account"): string {
  if (typeof raw !== "string") return fallback;
  const s = raw.trim();
  if (s.length === 0 || s.length > 512) return fallback;
  if (!s.startsWith("/") || s.startsWith("//")) return fallback;
  // Backslashes and control characters are normalised to "/" by some browsers.
  if (/[\\\u0000-\u001f\u007f]/.test(s)) return fallback;

  let url: URL;
  try {
    url = new URL(s, "https://bbj.invalid");
  } catch {
    return fallback;
  }
  if (url.origin !== "https://bbj.invalid") return fallback;

  const path = url.pathname;
  if (path === "/") return "/" + url.search;
  const allowed = SAFE_NEXT_PREFIXES.some((p) => path === p || path.startsWith(p + "/"));
  return allowed ? path + url.search + url.hash : fallback;
}

// ── Profile ─────────────────────────────────────────────────────────────────

export type ProfileInput = {
  first_name: string | null;
  last_name: string | null;
  profile_phone: string | null;
};

function cleanText(v: unknown, max: number): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (s.length === 0) return null;
  return s.slice(0, max);
}

/** Only the three customer-editable profile fields are ever accepted. */
export function parseProfileInput(body: unknown): { ok: true; value: Partial<ProfileInput> } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Invalid request." };
  const b = body as Record<string, unknown>;
  const value: Partial<ProfileInput> = {};
  const first = cleanText(b.first_name, 80);
  const last = cleanText(b.last_name, 80);
  const phone = cleanText(b.profile_phone, 40);
  if (first !== undefined) value.first_name = first;
  if (last !== undefined) value.last_name = last;
  if (phone !== undefined) {
    if (phone !== null && !/^[+()0-9\s.-]{5,40}$/.test(phone)) {
      return { ok: false, error: "Please enter a valid phone number." };
    }
    value.profile_phone = phone;
  }
  if (Object.keys(value).length === 0) return { ok: false, error: "Nothing to update." };
  return { ok: true, value };
}

// ── Saved addresses ─────────────────────────────────────────────────────────

export type SavedAddressInput = {
  label: string | null;
  recipient_name: string;
  address_line1: string;
  address_line2: string | null;
  city: string;
  state_or_region: string | null;
  postal_code: string | null;
  country: string;
  phone: string | null;
  is_default: boolean;
};

/**
 * International-friendly: only recipient, line 1, city and an ISO country
 * code are required. State and postal code are optional because many
 * destinations the shop ships to don't use one or the other; Stripe's
 * address collection still validates at checkout.
 */
export function parseSavedAddress(body: unknown): { ok: true; value: SavedAddressInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "Invalid request." };
  const b = body as Record<string, unknown>;
  const recipient = cleanText(b.recipient_name, 120);
  const line1 = cleanText(b.address_line1, 200);
  const city = cleanText(b.city, 120);
  const countryRaw = typeof b.country === "string" ? b.country.trim().toUpperCase() : "";
  if (!recipient) return { ok: false, error: "Recipient name is required." };
  if (!line1) return { ok: false, error: "Address line 1 is required." };
  if (!city) return { ok: false, error: "City is required." };
  if (!/^[A-Z]{2}$/.test(countryRaw)) return { ok: false, error: "Please choose a country." };
  const phone = cleanText(b.phone, 40) ?? null;
  if (phone && !/^[+()0-9\s.-]{5,40}$/.test(phone)) return { ok: false, error: "Please enter a valid phone number." };
  return {
    ok: true,
    value: {
      label: cleanText(b.label, 40) ?? null,
      recipient_name: recipient,
      address_line1: line1,
      address_line2: cleanText(b.address_line2, 200) ?? null,
      city,
      state_or_region: cleanText(b.state_or_region, 120) ?? null,
      postal_code: cleanText(b.postal_code, 32) ?? null,
      country: countryRaw,
      phone,
      is_default: b.is_default === true,
    },
  };
}
