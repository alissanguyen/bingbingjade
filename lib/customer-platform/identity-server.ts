/**
 * Reads the customer's @username and avatar choice — SERVER-ONLY.
 *
 * Kept out of getCustomerSession's select on purpose, and degrades by
 * migration: without migration_156 (avatar_image) it reads username and
 * colour only; without migration_155 it reports available:false with the
 * id-derived avatar. Never breaks a signed-in page.
 */
import { supabaseAdmin } from "../supabase-admin";
import { avatarKeyForCustomer } from "./identity";
import type { AvatarKey } from "./avatar";

export type CustomerIdentity = {
  /** username + colour columns exist (migration_155). */
  available: boolean;
  /** portrait column exists (migration_156). */
  portraitsAvailable: boolean;
  username: string | null;
  avatarColor: string | null;
  avatarImage: string | null;
  avatarKey: AvatarKey;
};

function fallback(customerId: string): CustomerIdentity {
  return { available: false, portraitsAvailable: false, username: null, avatarColor: null, avatarImage: null, avatarKey: avatarKeyForCustomer(customerId, null, null) };
}

export async function getCustomerIdentity(customerId: string): Promise<CustomerIdentity> {
  try {
    const full = await supabaseAdmin.from("customers").select("username, avatar_color, avatar_image").eq("id", customerId).maybeSingle();
    let row = full.data as { username?: string | null; avatar_color?: string | null; avatar_image?: string | null } | null;
    let portraitsAvailable = !full.error;
    if (full.error) {
      const partial = await supabaseAdmin.from("customers").select("username, avatar_color").eq("id", customerId).maybeSingle();
      if (partial.error) return fallback(customerId);
      row = partial.data as typeof row;
      portraitsAvailable = false;
    }
    if (!row) return fallback(customerId);
    const avatarColor = row.avatar_color ?? null;
    const avatarImage = row.avatar_image ?? null;
    return {
      available: true,
      portraitsAvailable,
      username: row.username ?? null,
      avatarColor,
      avatarImage,
      avatarKey: avatarKeyForCustomer(customerId, avatarColor, avatarImage),
    };
  } catch {
    return fallback(customerId);
  }
}
