import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireCustomer } from "@/lib/customer-platform/session";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { getJadePreferences } from "@/lib/customer-platform/customer-settings-server";
import { EMPTY_PREFERENCES, preferenceCompletion } from "@/lib/customer-platform/preferences";
import { Card, PageHeader, fmtDate } from "../ui";
import { PreferencesForm } from "./PreferencesForm";

export const metadata: Metadata = { title: "My Jade Preferences" };

export default async function PreferencesPage() {
  if (!phase2Enabled("jade_preferences")) notFound();
  const session = await requireCustomer("/account/preferences");
  const prefs = await getJadePreferences(session.customer.id);
  const { answered, total } = preferenceCompletion(prefs);
  const { updated_at, created_at, ...values } = prefs ?? { ...EMPTY_PREFERENCES, updated_at: null, created_at: null };
  void created_at;
  return (
    <div>
      <PageHeader
        eyebrow="My Account"
        title="My Jade Preferences"
        intro="Tell us what you love, and we'll help you discover jadeite pieces that feel uniquely yours. Every question is optional."
      />
      <Card>
        <p className="mb-2 text-xs text-gray-400 dark:text-gray-500">
          {answered} of {total} sections answered{updated_at ? ` · Last updated ${fmtDate(updated_at)}` : ""}
        </p>
        <PreferencesForm initial={values} />
      </Card>
      <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">
        Your preferences shape the suggestions you see while signed in. They are not a purchase restriction, never change prices, and are not a marketing subscription.
      </p>
    </div>
  );
}
