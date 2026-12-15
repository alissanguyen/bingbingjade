import Link from "next/link";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { customerAccountsEnabled, customerInvitationsEnabled, engagementTrackingEnabled, historicalLinkingEnabled } from "@/lib/customer-platform/flags";
import { AccountsAdminClient } from "./AccountsAdminClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Customer Accounts", robots: { index: false } };

export default async function CustomerAccountsAdminPage() {
  const session = await getSessionUser();
  if (!isAdmin(session)) {
    return (
      <>
        <AdminBarServer />
        <div className="max-w-3xl mx-auto px-6 py-16 text-sm text-gray-500">Customer account management is limited to the site administrator.</div>
      </>
    );
  }
  const flags = {
    accounts: customerAccountsEnabled(),
    linking: historicalLinkingEnabled(),
    invitations: customerInvitationsEnabled(),
    engagement: engagementTrackingEnabled(),
  };
  return (
    <>
      <AdminBarServer />
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8">
        <div className="flex flex-wrap items-baseline justify-between gap-3 mb-6">
          <div>
            <Link href="/customers-admin" className="text-xs text-gray-500 hover:text-emerald-700">&larr; Customer directory</Link>
            <h1 className="mt-1 text-2xl font-semibold text-gray-900 dark:text-gray-100">Customer Accounts</h1>
          </div>
          <div className="flex flex-wrap gap-2 text-[11px]">
            {Object.entries(flags).map(([k, v]) => (
              <span key={k} className={`rounded-full px-2.5 py-0.5 font-semibold ${v ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300" : "bg-gray-100 text-gray-500 dark:bg-gray-800"}`}>
                {k}: {v ? "on" : "off"}
              </span>
            ))}
          </div>
        </div>
        <AccountsAdminClient />
      </div>
    </>
  );
}
