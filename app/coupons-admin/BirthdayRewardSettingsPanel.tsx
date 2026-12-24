import { BirthdayRulesUnavailable, getRewardSettings } from "@/lib/customer-platform/birthday-rewards-server";
import { phase2Enabled } from "@/lib/customer-platform/flags";
import { BirthdayRewardSettingsForm } from "./BirthdayRewardSettingsForm";

/**
 * Admin-only (the page redirects anyone else): terms for NEW birthday
 * coupons (birthday_reward_settings, migration_159). Hidden until the
 * migration is applied.
 */
export async function BirthdayRewardSettingsPanel() {
  let settings: Awaited<ReturnType<typeof getRewardSettings>>;
  try {
    settings = await getRewardSettings();
  } catch (err) {
    if (err instanceof BirthdayRulesUnavailable) return null;
    throw err;
  }
  return (
    <div className="mx-auto max-w-5xl px-6 pt-10">
      <BirthdayRewardSettingsForm initial={settings} automaticOn={phase2Enabled("birthday") && phase2Enabled("birthday_rewards")} />
    </div>
  );
}
