import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { GuestSavedClient } from "./GuestSavedClient";

export const metadata: Metadata = { title: "Saved Pieces", robots: { index: false, follow: false } };

/** Guest Saved Pieces (this browser only). Signed-in customers are sent to /account/saved by the client. */
export default function GuestSavedPage() {
  if (!phase2Enabled("saved_pieces")) notFound();
  return (
    <div className="mx-auto max-w-5xl w-full px-4 sm:px-6 py-10 sm:py-14">
      <p className="text-[10px] sm:text-xs font-semibold uppercase tracking-[0.24em] text-emerald-700 dark:text-emerald-400 mb-3">Your selection</p>
      <h1 className="text-2xl sm:text-4xl font-semibold tracking-tight text-gray-950 dark:text-gray-50">Saved Pieces</h1>
      <GuestSavedClient />
    </div>
  );
}
