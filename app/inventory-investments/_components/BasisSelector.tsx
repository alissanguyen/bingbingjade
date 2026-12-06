"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { BREAK_EVEN_BASES, BREAK_EVEN_BASIS_LABEL, type BreakEvenBasis } from "@/lib/inventory-investments/recovery";
import { BASIS_HINT } from "./ui";

/**
 * Switches which start date break-even durations are measured from.
 * Controlled (`value`/`onChange`) inside client pages, or URL-driven
 * (?basis=) on server-rendered pages.
 */
export function BasisSelector({ value, onChange }: { value?: BreakEvenBasis; onChange?: (b: BreakEvenBasis) => void }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const current = value ?? ((params.get("basis") as BreakEvenBasis | null) ?? "received");
  function pick(b: BreakEvenBasis) {
    if (onChange) return onChange(b);
    const next = new URLSearchParams(params.toString());
    if (b === "received") next.delete("basis"); else next.set("basis", b);
    router.replace(`${pathname}${next.toString() ? `?${next}` : ""}`, { scroll: false });
  }
  return (
    <div className="inline-flex items-center gap-1 text-xs" role="radiogroup" aria-label="Break-even measured from">
      <span className="text-gray-400 mr-1">Break-even from</span>
      {BREAK_EVEN_BASES.map((b) => (
        <button key={b} role="radio" aria-checked={current === b} title={BASIS_HINT[b]} onClick={() => pick(b)}
          className={`rounded-full px-2.5 py-0.5 border transition-colors ${current === b ? "bg-emerald-600 border-emerald-600 text-white" : "border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"}`}>
          {BREAK_EVEN_BASIS_LABEL[b].split(" → ")[0]}
        </button>
      ))}
    </div>
  );
}
