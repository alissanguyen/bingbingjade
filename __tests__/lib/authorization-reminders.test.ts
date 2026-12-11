import { describe, it, expect } from "vitest";
import { classifyAuthorization, buildReminderDigest, buildReminderEmail, type AuthorizedOrderRow } from "@/lib/authorization-reminders";

const NOW = Date.parse("2026-12-10T18:00:00Z");
const h = (hours: number) => new Date(NOW + hours * 3600_000).toISOString();

function row(p: Partial<AuthorizedOrderRow>): AuthorizedOrderRow {
  return {
    id: p.id ?? "o1", order_number: p.order_number ?? "BBJ-1", customer_name: "Jane Doe", source: "stripe",
    order_status: "order_confirmed", authorized_amount: 50_000, authorized_at: h(-2), authorization_expires_at: h(24 * 5),
    order_items: [{ inventory_type: "available_now" }],
    ...p,
  };
}

describe("classifyAuthorization", () => {
  it("Ship Now inside the 24h window is not ready yet", () => {
    const r = classifyAuthorization(row({ authorized_at: h(-2) }), NOW);
    expect(r.kind).toBe("ship_now");
    expect(r.stage).toBe("in_window");
    expect(r.readyAt).toBe(h(22));
  });

  it("Ship Now past 24h is ready to capture", () => {
    expect(classifyAuthorization(row({ authorized_at: h(-25) }), NOW).stage).toBe("ready_to_capture");
  });

  it("livestream follows the same 24h window", () => {
    const r = classifyAuthorization(row({ source: "livestream", authorized_at: h(-30) }), NOW);
    expect(r.kind).toBe("livestream");
    expect(r.stage).toBe("ready_to_capture");
  });

  it("Sourced for You (or mixed items) is awaiting vendor", () => {
    expect(classifyAuthorization(row({ order_items: [{ inventory_type: "sourced_for_you" }] }), NOW).stage).toBe("awaiting_vendor");
    expect(classifyAuthorization(row({ order_items: [] }), NOW).kind).toBe("sourced");
  });

  it("flags deadlines under 48h, under 24h, and past", () => {
    expect(classifyAuthorization(row({ authorization_expires_at: h(40) }), NOW).urgency).toBe("warning");
    expect(classifyAuthorization(row({ authorization_expires_at: h(5) }), NOW).urgency).toBe("urgent");
    expect(classifyAuthorization(row({ authorization_expires_at: h(-1) }), NOW).urgency).toBe("expired");
  });
});

describe("buildReminderDigest", () => {
  it("is not actionable when every order is still inside its window", () => {
    const d = buildReminderDigest([row({ authorized_at: h(-1) })], NOW);
    expect(d.actionable).toBe(false);
    expect(d.inWindow).toHaveLength(1);
  });

  it("is actionable for ready, awaiting-vendor and expiring orders", () => {
    const d = buildReminderDigest([
      row({ id: "a", order_number: "BBJ-A", authorized_at: h(-30) }),
      row({ id: "b", order_number: "BBJ-B", order_items: [{ inventory_type: "sourced_for_you" }] }),
      row({ id: "c", order_number: "BBJ-C", authorized_at: h(-3), authorization_expires_at: h(10) }),
    ], NOW);
    expect(d.actionable).toBe(true);
    expect(d.readyToCapture.map((r) => r.order.order_number)).toEqual(["BBJ-A"]);
    expect(d.awaitingVendor.map((r) => r.order.order_number)).toEqual(["BBJ-B"]);
    expect(d.expiringSoon.map((r) => r.order.order_number)).toEqual(["BBJ-C"]);

    const { subject, html } = buildReminderEmail(d, "https://example.com");
    expect(subject).toBe("[Admin] Authorized payments: 1 ready to capture, 1 awaiting vendor, 1 expiring soon");
    expect(html).toContain("https://example.com/orders-admin/a");
    expect(html).toContain("Nothing is captured automatically");
    // each order appears once, in its most urgent section
    expect(html.match(/BBJ-C/g)).toHaveLength(1);
  });

  it("escapes customer names in the email", () => {
    const d = buildReminderDigest([row({ authorized_at: h(-30), customer_name: "<b>x</b>" })], NOW);
    expect(buildReminderEmail(d, "https://example.com").html).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});
