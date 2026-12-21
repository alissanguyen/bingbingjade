import { supabaseAdmin } from "@/lib/supabase-admin";
import { isUuid } from "@/lib/customer-platform/saved";
import { TestAccountToggle } from "./TestAccountToggle";

/**
 * Admin-only (page.tsx renders it only for an admin session): the Test
 * Account badge and switch (customers.is_test_account, migration_153).
 * Never shown to customers. Renders nothing until the migration is applied.
 */
export async function TestAccountPanel({ customerId }: { customerId: string }) {
  if (!isUuid(customerId)) return null;
  const { data, error } = await supabaseAdmin
    .from("customers")
    .select("is_test_account, test_account_changed_at, test_account_changed_by")
    .eq("id", customerId)
    .maybeSingle();
  if (error || !data) return null;
  const on = data.is_test_account === true;
  return (
    <div className="mx-auto max-w-5xl px-4 pt-6">
      <div className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${on ? "border-amber-300 bg-amber-50" : "border-gray-200 bg-white dark:bg-gray-900 dark:border-gray-800"}`}>
        <div>
          {on ? (
            <span className="inline-block rounded bg-amber-200 px-2 py-0.5 text-xs font-semibold uppercase tracking-wide text-amber-900">Test account</span>
          ) : (
            <span className="text-gray-600 dark:text-gray-300">Genuine customer account</span>
          )}
          <p className="mt-1 text-xs text-gray-500">
            Test accounts can sign in on Preview and their activity never counts in public statistics. Orders, rewards, credits and balances are not affected.
            {data.test_account_changed_at ? ` Last changed ${new Date(data.test_account_changed_at as string).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} by ${data.test_account_changed_by ?? "admin"}.` : ""}
          </p>
        </div>
        <TestAccountToggle customerId={customerId} isTestAccount={on} />
      </div>
    </div>
  );
}
