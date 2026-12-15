import Link from "next/link";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { CustomersAdminClient } from "./CustomersAdminClient";

export const dynamic = "force-dynamic";

export default async function CustomersAdminPage() {
  const showAccounts = isAdmin(await getSessionUser());
  return (
    <>
      <AdminBarServer />
      {showAccounts && (
        <div className="max-w-6xl mx-auto px-4 sm:px-6 pt-6 flex justify-end">
          <Link href="/customers-admin/accounts" className="text-sm font-semibold text-emerald-700 dark:text-emerald-400 hover:underline">
            Customer accounts, spend, reviews &amp; invitations &rarr;
          </Link>
        </div>
      )}
      <CustomersAdminClient />
    </>
  );
}
