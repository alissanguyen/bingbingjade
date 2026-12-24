import { AdminBarServer } from "@/app/components/AdminBarServer";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { CustomerDetailClient } from "./CustomerDetailClient";
import { CustomerAccountPanel } from "./CustomerAccountPanel";
import { CustomerPreferencesPanel } from "./CustomerPreferencesPanel";
import { BirthdayRewardsPanel } from "./BirthdayRewardsPanel";
import { TestAccountPanel } from "./TestAccountPanel";

export const dynamic = "force-dynamic";

export default async function CustomerDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // The account panel (activation, spend, account actions) is admin-only;
  // partners keep exactly the existing customer detail view.
  const showAccountPanel = isAdmin(await getSessionUser());
  return (
    <>
      <AdminBarServer />
      {showAccountPanel && <TestAccountPanel customerId={id} />}
      {showAccountPanel && <CustomerAccountPanel customerId={id} />}
      {showAccountPanel && <CustomerPreferencesPanel customerId={id} />}
      {showAccountPanel && <BirthdayRewardsPanel customerId={id} />}
      <CustomerDetailClient />
    </>
  );
}
