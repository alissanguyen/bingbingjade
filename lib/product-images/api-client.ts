"use client";
/** Browser implementation of QueueApi against /api/product-images. */
import { ApiError, type QueueApi } from "./queue";

async function post<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const res = await fetch("/api/product-images", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((json as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
  return json as T;
}

/** Retry transient network / 5xx failures a couple of times before surfacing them. */
async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (signal?.aborted) throw err;
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      if (err instanceof ApiError && err.status < 500) throw err; // not transient
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 600 * 2 ** i));
    }
  }
  throw last;
}

export const browserQueueApi: QueueApi = {
  slot: (body, signal) => withRetry(() => post({ action: "slot", ...body }, signal), signal),
  put: (signedUrl, blob, signal) =>
    withRetry(async () => {
      const res = await fetch(signedUrl, {
        method: "PUT",
        body: blob,
        headers: { "Content-Type": blob.type || "application/octet-stream" },
        signal,
      });
      if (!res.ok) throw new ApiError(`Upload to storage failed (${res.status})`, res.status >= 500 ? res.status : 502);
    }, signal),
  process: (body, signal) => withRetry(() => post({ action: "process", ...body }, signal), signal),
  rawDone: async (imageId) => { await post({ action: "raw-done", imageId }); },
  remove: async (imageId) => { await withRetry(() => post({ action: "remove", imageId })); },
  discard: async (sessionId) => { await withRetry(() => post({ action: "discard", sessionId })); },
};

export async function fetchSessionRows(sessionId: string) {
  const res = await fetch(`/api/product-images?session=${encodeURIComponent(sessionId)}`);
  if (!res.ok) return null;
  const json = (await res.json()) as { rows?: { id: string; status: string; wm_path: string | null; revision: number; raw_path: string | null }[] };
  return json.rows ?? null;
}
