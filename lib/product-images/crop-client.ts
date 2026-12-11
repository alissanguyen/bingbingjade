"use client";
/**
 * renderCroppedSource: crop in a Web Worker when the browser supports
 * OffscreenCanvas, otherwise (or if the worker fails) on the main thread.
 */
import { renderCropOnMainThread, type CropSpec } from "./crop-render";

let worker: Worker | null | undefined; // undefined = not tried yet, null = unavailable
let seq = 0;
const waiting = new Map<number, { resolve: (b: Blob | null) => void }>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") {
      worker = null;
      return null;
    }
    worker = new Worker(new URL("./crop.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<{ id: number; blob?: Blob }>) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      waiting.delete(e.data.id);
      w.resolve(e.data.blob ?? null);
    };
    worker.onerror = () => {
      // Worker can't start (CSP, bundling) — release everyone to the fallback.
      for (const w of waiting.values()) w.resolve(null);
      waiting.clear();
      worker?.terminate();
      worker = null;
    };
  } catch {
    worker = null;
  }
  return worker;
}

function viaWorker(blob: Blob, crop: CropSpec): Promise<Blob | null> {
  const w = getWorker();
  if (!w) return Promise.resolve(null);
  const id = ++seq;
  return new Promise((resolve) => {
    waiting.set(id, { resolve });
    w.postMessage({ id, blob, crop });
  });
}

export async function renderCroppedSource(blob: Blob, crop: CropSpec): Promise<Blob> {
  const fromWorker = await viaWorker(blob, crop);
  if (fromWorker) return fromWorker;
  return renderCropOnMainThread(blob, crop);
}
