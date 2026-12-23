import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireCustomer } from "@/lib/customer-platform/session";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { getCustomerSettings } from "@/lib/customer-platform/customer-settings-server";
import { formatBirthday } from "@/lib/customer-platform/customer-settings";
import { Card, PageHeader, fmtDate } from "../ui";
import { BirthdayForm } from "./BirthdayForm";

export const metadata: Metadata = { title: "Birthday Surprise" };

export default async function BirthdayPage() {
  if (!phase2Enabled("birthday")) notFound();
  const session = await requireCustomer("/account/birthday");
  const s = await getCustomerSettings(session.customer.id);
  const current = formatBirthday(s.birth_month, s.birth_day);
  return (
    <div>
      <PageHeader
        eyebrow="My Account"
        title="Birthday Surprise"
        intro="Your special day deserves something beautiful. Share your birthday with us for a little birthday magic from BingBing Jade."
      />
      <Card>
        {current && (
          <p className="mb-4 text-sm text-gray-700 dark:text-gray-200">
            Your birthday: <span className="font-semibold">{current}</span>
            {s.birthday_updated_at && <span className="text-xs text-gray-400 dark:text-gray-500"> · updated {fmtDate(s.birthday_updated_at)}</span>}
          </p>
        )}
        {s.birthday_locked_at && current && (
          <p className="mb-4 text-xs text-gray-500 dark:text-gray-400">
            Because a birthday gift has already been prepared for this date, changes are reviewed by our team before they take effect.
          </p>
        )}
        <BirthdayForm initialMonth={s.birth_month} initialDay={s.birth_day} locked={!!s.birthday_locked_at} />
      </Card>
      <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">
        Sharing your birthday doesn&rsquo;t subscribe you to marketing. Choose whether we may email you about birthday surprises in Notification Preferences.
      </p>
    </div>
  );
}
