import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireCustomer } from "@/lib/customer-platform/session";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { getCustomerSettings } from "@/lib/customer-platform/customer-settings-server";
import { getCustomerRecentIds } from "@/lib/discovery/server";
import { publicCardsForIds } from "@/lib/catalog/public-cards";
import { Card, PageHeader } from "../ui";
import { SavedPiecesView } from "@/app/components/saved/SavedPiecesView";
import { HistoryControls } from "./HistoryControls";

export const metadata: Metadata = { title: "Recently Viewed" };

export default async function RecentlyViewedPage() {
  if (!phase2Enabled("recently_viewed")) notFound();
  const session = await requireCustomer("/account/recently-viewed");
  const settings = await getCustomerSettings(session.customer.id);
  const recent = settings.personalization_opt_out ? [] : await getCustomerRecentIds(session.customer.id);
  const cards = await publicCardsForIds(recent.map((r) => r.id));
  const byId = new Map(cards.map((c) => [c.id, c]));
  const items = recent.filter((r) => byId.has(r.id)).map((r) => ({ key: r.id, productId: r.id, card: byId.get(r.id)!, savedAt: null }));

  return (
    <div>
      <PageHeader eyebrow="My Account" title="Recently Viewed" intro="Pieces you've looked at in the last 30 days, newest first." />
      <Card className="mb-6"><HistoryControls optedOut={settings.personalization_opt_out} hasHistory={items.length > 0} /></Card>
      {items.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">{settings.personalization_opt_out ? "Browsing history is off." : "Pieces you view while signed in will appear here."}</p>
      ) : (
        <RecentList items={items} />
      )}
    </div>
  );
}

function RecentList({ items }: { items: Parameters<typeof SavedPiecesView>[0]["items"] }) {
  return <SavedPiecesView items={items} mode="account" variant="history" />;
}
