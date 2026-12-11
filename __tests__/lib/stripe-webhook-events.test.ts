import { describe, it, expect, vi, beforeEach } from "vitest";
import { chainable } from "../helpers/supabase-mock";

const fromMock = vi.fn();
vi.mock("@/lib/supabase-admin", () => ({ supabaseAdmin: { from: (...a: unknown[]) => fromMock(...a) } }));

const { beginWebhookEvent, finishWebhookEvent } = await import("@/lib/stripe-webhook-events");

beforeEach(() => fromMock.mockReset());

describe("stripe webhook event log", () => {
  it("processes a new event and records it as processing", async () => {
    const insert = chainable({ data: null, error: null });
    fromMock.mockReturnValueOnce(chainable({ data: null, error: null })).mockReturnValueOnce(insert);
    expect(await beginWebhookEvent({ id: "evt_1", type: "checkout.session.completed" })).toBe("process");
    expect(insert.insert).toHaveBeenCalledWith({ id: "evt_1", type: "checkout.session.completed", status: "processing" });
  });

  it("skips an event that was already fully processed", async () => {
    fromMock.mockReturnValueOnce(chainable({ data: { status: "processed", attempts: 1 }, error: null }));
    expect(await beginWebhookEvent({ id: "evt_1", type: "charge.refunded" })).toBe("already_processed");
  });

  it("reprocesses a failed or interrupted event", async () => {
    const update = chainable({ data: null, error: null });
    fromMock.mockReturnValueOnce(chainable({ data: { status: "failed", attempts: 2 }, error: null })).mockReturnValueOnce(update);
    expect(await beginWebhookEvent({ id: "evt_1", type: "charge.refunded" })).toBe("process");
    expect(update.update).toHaveBeenCalledWith({ status: "processing", attempts: 3 });
  });

  it("never drops an event when the log table is unavailable", async () => {
    fromMock.mockReturnValueOnce(chainable({ data: null, error: { code: "42P01", message: "relation does not exist" } }));
    expect(await beginWebhookEvent({ id: "evt_1", type: "charge.refunded" })).toBe("process");
    fromMock.mockImplementationOnce(() => { throw new Error("boom"); });
    expect(await beginWebhookEvent({ id: "evt_2", type: "charge.refunded" })).toBe("process");
  });

  it("records the outcome", async () => {
    const update = chainable({ data: null, error: null });
    fromMock.mockReturnValueOnce(update);
    await finishWebhookEvent("evt_1", "failed", "HTTP 500");
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", last_error: "HTTP 500", processed_at: null }));
  });
});
