import { headers } from "next/headers";
import type { Metadata } from "next";
import { requireCustomer } from "@/lib/customer-platform/session";
import { AccountNav } from "./AccountNav";
import { buildAccountNav, PHASE2_NAV } from "./account-nav";
import { phase2Enabled } from "@/lib/customer-platform/flags";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { default: "My Account", template: "%s | My Account | BingBing Jade" },
  robots: { index: false, follow: false },
};

export default async function AccountLayout({ children }: { children: React.ReactNode }) {
  const path = (await headers()).get("x-pathname") || "/account";
  await requireCustomer(path.startsWith("/account") ? path : "/account");

  return (
    <div className="mx-auto max-w-6xl w-full px-4 sm:px-6 py-8 sm:py-12">
      <div className="flex flex-col lg:flex-row gap-8 lg:gap-12">
        <aside className="lg:w-56 shrink-0">
          <AccountNav items={buildAccountNav((Object.keys(PHASE2_NAV) as (keyof typeof PHASE2_NAV)[]).filter((k) => phase2Enabled(k)))} />
        </aside>
        <div className="flex-1 min-w-0">{children}</div>
      </div>
    </div>
  );
}
