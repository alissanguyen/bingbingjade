import { describe, it, expect } from "vitest";
import { parseEmail, parseOtp, parseProfileInput, parseSavedAddress, safeNextPath } from "@/lib/customer-platform/validation";
import { isSameOrigin } from "@/lib/customer-platform/request-guard";

describe("parseEmail", () => {
  it("normalizes case and whitespace with the shop's rule", () => {
    expect(parseEmail("  Alice@Example.COM ")).toBe("alice@example.com");
  });
  it("does not strip plus tags (distinct identities)", () => {
    expect(parseEmail("alice+jade@example.com")).toBe("alice+jade@example.com");
  });
  it.each([null, undefined, 42, "", "no-at-sign", "a@b", "a b@c.com", "x".repeat(250) + "@e.com"])("rejects %s", (v) => {
    expect(parseEmail(v)).toBeNull();
  });
});

describe("parseOtp", () => {
  it("accepts six digits, tolerating spaces and dashes", () => {
    expect(parseOtp("123456")).toBe("123456");
    expect(parseOtp("123 456")).toBe("123456");
    expect(parseOtp("123-456")).toBe("123456");
  });
  it.each(["12345", "1234567", "abcdef", "12345a", "", null, 123456])("rejects %s", (v) => {
    expect(parseOtp(v)).toBeNull();
  });
});

describe("safeNextPath (open-redirect protection)", () => {
  it.each([
    ["/account/orders", "/account/orders"],
    ["/account", "/account"],
    ["/products/imperial-green-bangle", "/products/imperial-green-bangle"],
    ["/checkout?step=2", "/checkout?step=2"],
    ["/", "/"],
  ])("allows %s", (input, out) => {
    expect(safeNextPath(input)).toBe(out);
  });

  it.each([
    "https://evil.example/account",
    "//evil.example/account",
    "/\\evil.example",
    "\\\\evil.example",
    "/%2F%2Fevil.example",
    "javascript:alert(1)",
    "/account\u0000",
    "/account\n/x",
    "/orders-admin",
    "/accounting",
    "/admin",
    "/api/account/profile",
    "/customers-admin",
    "/employee/1",
    "",
    "account",
    "/" + "a".repeat(600),
  ])("rejects %s", (input) => {
    expect(safeNextPath(input)).toBe("/account");
  });

  it("falls back for non-strings", () => {
    expect(safeNextPath(undefined)).toBe("/account");
    expect(safeNextPath({})).toBe("/account");
  });

  it("does not escape the allowlist through dot segments", () => {
    expect(safeNextPath("/account/../admin")).toBe("/account");
    expect(safeNextPath("/products/%2e%2e/admin")).toBe("/account");
  });
});

describe("parseProfileInput", () => {
  it("accepts only the three customer-editable fields", () => {
    const r = parseProfileInput({ first_name: " Mai ", last_name: "Tran", customer_email: "x@y.com", status: "frequent_client", store_credit_balance: 999, auth_user_id: "x" });
    expect(r).toEqual({ ok: true, value: { first_name: "Mai", last_name: "Tran" } });
  });
  it("clears fields with empty strings", () => {
    expect(parseProfileInput({ first_name: "" })).toEqual({ ok: true, value: { first_name: null } });
  });
  it("rejects invalid phone numbers", () => {
    expect(parseProfileInput({ profile_phone: "<script>" }).ok).toBe(false);
  });
  it("rejects an empty update", () => {
    expect(parseProfileInput({ customer_email: "x@y.com" }).ok).toBe(false);
  });
  it("strips control characters and caps length", () => {
    const r = parseProfileInput({ first_name: "A\u0007B" + "c".repeat(200) });
    expect(r.ok && r.value.first_name?.startsWith("AB")).toBe(true);
    expect(r.ok && r.value.first_name!.length).toBe(80);
  });
});

describe("parseSavedAddress", () => {
  const base = { recipient_name: "Mai Tran", address_line1: "1 Jade St", city: "Hanoi", country: "vn" };
  it("accepts an international address without state or postal code", () => {
    const r = parseSavedAddress(base);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.country).toBe("VN");
      expect(r.value.state_or_region).toBeNull();
      expect(r.value.postal_code).toBeNull();
      expect(r.value.is_default).toBe(false);
    }
  });
  it.each(["recipient_name", "address_line1", "city"])("requires %s", (k) => {
    expect(parseSavedAddress({ ...base, [k]: "" }).ok).toBe(false);
  });
  it("requires an ISO-2 country code", () => {
    expect(parseSavedAddress({ ...base, country: "Vietnam" }).ok).toBe(false);
  });
  it("never accepts a customer_id from the body", () => {
    const r = parseSavedAddress({ ...base, customer_id: "00000000-0000-0000-0000-000000000000" });
    expect(r.ok && "customer_id" in r.value).toBe(false);
  });
});

describe("isSameOrigin (CSRF guard)", () => {
  const req = (h: Record<string, string>) => new Request("https://www.bingbingjade.com/api/account/profile", { method: "POST", headers: h });
  it("accepts a same-origin Origin header", () => {
    expect(isSameOrigin(req({ host: "www.bingbingjade.com", origin: "https://www.bingbingjade.com" }))).toBe(true);
  });
  it("rejects a cross-site Origin", () => {
    expect(isSameOrigin(req({ host: "www.bingbingjade.com", origin: "https://evil.example" }))).toBe(false);
  });
  it("rejects requests without Origin or Referer", () => {
    expect(isSameOrigin(req({ host: "www.bingbingjade.com" }))).toBe(false);
  });
  it("rejects a look-alike subdomain", () => {
    expect(isSameOrigin(req({ host: "www.bingbingjade.com", origin: "https://www.bingbingjade.com.evil.example" }))).toBe(false);
  });
});
