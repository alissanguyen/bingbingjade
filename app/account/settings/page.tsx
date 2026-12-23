import type { Metadata } from "next";
import Link from "next/link";
import { requireCustomer } from "@/lib/customer-platform/session";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { Card, CardTitle, PageHeader, fmtDate } from "../ui";
import { SignOutButton } from "../SignOutButton";
import { ProfileForm, RequestForms, NewsletterToggle, BrowsingStatsToggle } from "./SettingsClient";
import { IdentityForm } from "./IdentityForm";
import { getCustomerIdentity } from "@/lib/customer-platform/identity-server";

export const metadata: Metadata = { title: "Account Settings" };

export default async function SettingsPage() {
  const session = await requireCustomer("/account/settings");
  const c = session.customer;

  const [{ data: openRequests }, { data: subscriber }, identity] = await Promise.all([
    supabaseAdmin.from("customer_account_requests").select("request_type, created_at").eq("customer_id", c.id).eq("status", "open"),
    supabaseAdmin.from("email_subscribers").select("unsubscribed_at").eq("email", c.email).maybeSingle(),
    getCustomerIdentity(c.id),
  ]);
  const open = Object.fromEntries((openRequests ?? []).map((r) => [r.request_type as string, r.created_at as string]));
  const newsletter = subscriber ? (subscriber.unsubscribed_at ? "unsubscribed" : "subscribed") : "none";

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="My Account" title="Account Settings" />

      {/* Hidden until migration_156 adds the columns. */}
      {identity.available && (
        <Card>
          <CardTitle>Avatar &amp; username</CardTitle>
          <IdentityForm initial={{ username: identity.username ?? "", avatarKey: identity.avatarKey }} portraitsAvailable={identity.portraitsAvailable} />
        </Card>
      )}

      <Card>
        <CardTitle>Profile</CardTitle>
        <ProfileForm initial={{ first_name: c.first_name ?? "", last_name: c.last_name ?? "", profile_phone: c.profile_phone ?? "" }} />
        <p className="mt-4 text-xs text-gray-400 dark:text-gray-500">
          Account created {fmtDate(c.account_activated_at)}{c.profile_updated_at ? ` · Profile last updated ${fmtDate(c.profile_updated_at)}` : ""}
        </p>
      </Card>

      <Card>
        <CardTitle>Sign-in email</CardTitle>
        <p className="text-sm text-gray-900 dark:text-gray-100 font-medium break-all">{c.email}</p>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Verified. We send your one-time sign-in codes here.</p>
        <RequestForms open={open} />
      </Card>

      <Card>
        <CardTitle>Communication preferences</CardTitle>
        <NewsletterToggle status={newsletter} />
        <p className="mt-3 text-xs text-gray-400 dark:text-gray-500">
          Order updates and sign-in codes are always sent — they&rsquo;re part of your purchases and account, not marketing.
        </p>
      </Card>

      <Card>
        <CardTitle>Privacy</CardTitle>
        <p className="text-sm text-gray-600 dark:text-gray-300 leading-relaxed">
          Read how we handle your information in our <Link href="/privacy-policy" className="underline underline-offset-2">Privacy Policy</Link>. You can request a copy of your account information or the deletion of your account below. Order and payment records we are legally required to keep are retained even if your account is deleted.
        </p>
        <BrowsingStatsToggle />
      </Card>

      <Card>
        <CardTitle>Sessions</CardTitle>
        <div className="flex flex-wrap gap-4">
          <SignOutButton className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800" />
          <SignOutButton everywhere label="Sign out on all devices" className="rounded-lg border border-gray-200 dark:border-gray-700 px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800" />
        </div>
      </Card>
    </div>
  );
}
