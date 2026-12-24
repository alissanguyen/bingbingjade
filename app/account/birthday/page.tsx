import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireCustomer } from "@/lib/customer-platform/session";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { BirthdayRulesUnavailable, getCustomerBirthdayView, type CustomerBirthdayView } from "@/lib/customer-platform/birthday-rewards-server";
import { Card, PageHeader } from "../ui";
import { BirthdayForm } from "./BirthdayForm";

export const metadata: Metadata = { title: "Birthday Surprise" };

export default async function BirthdayPage() {
  if (!phase2Enabled("birthday")) notFound();
  const session = await requireCustomer("/account/birthday");
  let view: CustomerBirthdayView | null = null;
  try {
    view = await getCustomerBirthdayView(session.customer.id);
  } catch (err) {
    if (!(err instanceof BirthdayRulesUnavailable)) throw err;
  }
  return (
    <div>
      <PageHeader
        eyebrow="My Account"
        title="Birthday Surprise"
        intro="Your special day deserves something beautiful. Share your birthday with us for a little birthday magic from BingBing Jade."
      />
      <Card>
        {view ? (
          <BirthdayForm initial={view} />
        ) : (
          <p className="text-sm text-gray-500 dark:text-gray-400">Birthday updates are briefly unavailable. Please check back soon.</p>
        )}
      </Card>
      <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">
        Sharing your birthday doesn&rsquo;t subscribe you to marketing. Choose whether we may email you about birthday surprises in Notification Preferences.
      </p>
    </div>
  );
}
