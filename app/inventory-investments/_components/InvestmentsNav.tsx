"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";

const TABS = [
  { href: "/inventory-investments", label: "Overview", exact: true },
  { href: "/inventory-batches", label: "Supplier Batches" },
  { href: "/inventory-investments/items", label: "Individual Items" },
  { href: "/inventory-investments/batches", label: "Self-Sourced Batches" },
  { href: "/inventory-investments/trips", label: "Sourcing Trips" },
  { href: "/inventory-investments/analytics", label: "Analytics" },
];

const NEW_PURCHASE = [
  { href: "/inventory-batches?new=1", label: "Supplier batch", hint: "Bought through a supplier or partner; one total cost, allocated to products" },
  { href: "/inventory-investments/items?new=1", label: "Individual item", hint: "One piece bought on its own (market stall, single vendor)" },
  { href: "/inventory-investments/items?bulk=1", label: "Several individual items", hint: "Spreadsheet-style entry or CSV import" },
  { href: "/inventory-investments/batches?new=1", label: "Self-sourced batch", hint: "A group you bought directly, each piece's price known" },
  { href: "/inventory-investments/trips?new=1", label: "Sourcing trip", hint: "Group purchases and travel costs from one trip" },
];

export function InvestmentsNav({ title, subtitle }: { title: string; subtitle?: string }) {
  const pathname = usePathname() ?? "";
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-6">
      <div className="flex items-start justify-between gap-3 mb-4 flex-wrap">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">Inventory Investments</p>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">{title}</h1>
          {subtitle && <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">{subtitle}</p>}
        </div>
        <div className="relative">
          <button
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium rounded-lg transition-colors"
          >
            + New Purchase ▾
          </button>
          {open && (
            <div className="absolute right-0 z-40 mt-2 w-80 rounded-xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-xl p-1" onMouseLeave={() => setOpen(false)}>
              {NEW_PURCHASE.map((n) => (
                <Link key={n.href} href={n.href} onClick={() => setOpen(false)} className="block rounded-lg px-3 py-2 hover:bg-gray-50 dark:hover:bg-gray-800">
                  <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{n.label}</p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">{n.hint}</p>
                </Link>
              ))}
            </div>
          )}
        </div>
      </div>
      <nav className="flex gap-1 overflow-x-auto border-b border-gray-200 dark:border-gray-800 -mx-1 px-1">
        {TABS.map((t) => {
          const active = t.exact ? pathname === t.href : pathname === t.href || pathname.startsWith(t.href + "/");
          return (
            <Link
              key={t.href}
              href={t.href}
              className={`whitespace-nowrap px-3 py-2 text-sm border-b-2 -mb-px transition-colors ${
                active
                  ? "border-emerald-500 text-emerald-700 dark:text-emerald-400 font-medium"
                  : "border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200"
              }`}
            >
              {t.label}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
