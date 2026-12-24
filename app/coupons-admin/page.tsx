import { redirect } from "next/navigation";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import type { Campaign } from "./CouponsAdminClient";
import { CouponsAdminClient } from "./CouponsAdminClient";
import { getRedemptionCounts } from "@/lib/coupon-lifecycle";
import { BirthdayRewardSettingsPanel } from "./BirthdayRewardSettingsPanel";

export const dynamic = "force-dynamic";

export default async function CouponsAdminPage() {
  const session = await getSessionUser();
  if (!isAdmin(session)) redirect("/admin-login");

  const { data: campaigns } = await supabaseAdmin
    .from("coupon_campaigns")
    .select("*")
    .order("created_at", { ascending: false });

  const counts = await getRedemptionCounts((campaigns ?? []).map((c) => c.id));

  const data: Campaign[] = (campaigns ?? []).map((c) => ({
    ...c,
    redemption_count: counts[c.id] ?? 0,
  }));

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      <AdminBarServer />
      <BirthdayRewardSettingsPanel />
      <CouponsAdminClient campaigns={data} serverNow={new Date().toISOString()} />
    </div>
  );
}
