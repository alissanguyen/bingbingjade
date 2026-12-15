import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireCustomer } from "@/lib/customer-platform/session";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { getCustomerSettings } from "@/lib/customer-platform/customer-settings-server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { Card, PageHeader, fmtDate } from "../ui";
import { NotificationsForm } from "./NotificationsForm";

export const metadata: Metadata = { title: "Notification Preferences" };

export default async function NotificationsPage() {
  if (!phase2Enabled("notifications")) notFound();
  const session = await requireCustomer("/account/notifications");
  const [s, { data: subscriber }] = await Promise.all([
    getCustomerSettings(session.customer.id),
    supabaseAdmin.from("email_subscribers").select("unsubscribed_at").eq("email", session.customer.email).maybeSingle(),
  ]);
  const newsletter = subscriber ? (subscriber.unsubscribed_at ? "unsubscribed" : "subscribed") : "none";
  return (
    <div>
      <PageHeader eyebrow="My Account" title="Notification Preferences" intro="Choose what you'd like to hear about. Everything is off unless you turn it on." />
      <Card>
        <p className="mb-4 rounded-xl bg-amber-50 dark:bg-amber-950/30 px-4 py-3 text-xs sm:text-sm text-amber-800 dark:text-amber-300">
          Coming soon: these alerts aren&rsquo;t being sent yet. We&rsquo;re saving your choices now and will only email you about the ones you&rsquo;ve switched on once they launch.
        </p>
        <NotificationsForm
          initial={{
            notify_new_arrivals: s.notify_new_arrivals, notify_bangle_size: s.notify_bangle_size, notify_price_drops: s.notify_price_drops,
            notify_availability: s.notify_availability, notify_birthday: s.notify_birthday, notify_exclusive_offers: s.notify_exclusive_offers,
            notify_frequency: s.notify_frequency,
          }}
          newsletter={newsletter}
        />
        {s.notify_consent_updated_at && <p className="mt-4 text-[11px] text-gray-400 dark:text-gray-500">Last updated {fmtDate(s.notify_consent_updated_at)}</p>}
      </Card>
      <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">Order updates and sign-in codes are always sent — they&rsquo;re part of your purchases and account, not marketing.</p>
    </div>
  );
}
