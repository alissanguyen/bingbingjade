/**
 * Reads the customer's @username and avatar colour — SERVER-ONLY.
 *
 * Kept out of getCustomerSession's select on purpose: until migration_155 is
 * applied the columns don't exist, and this read fails soft (available:false,
 * id-derived avatar, no username) instead of breaking every signed-in page.
 */
import { supabaseAdmin } from "../supabase-admin";
import { avatarIndexForCustomer } from "./identity";

export type CustomerIdentity = {
  /** false until migration_155 is applied (columns missing) or on a read error. */
  available: boolean;
  username: string | null;
  avatarColor: string | null;
  avatarIndex: number;
};

export async function getCustomerIdentity(customerId: string): Promise<CustomerIdentity> {
  try {
    const { data, error } = await supabaseAdmin.from("customers").select("username, avatar_color").eq("id", customerId).maybeSingle();
    if (error || !data) return { available: false, username: null, avatarColor: null, avatarIndex: avatarIndexForCustomer(customerId, null) };
    const avatarColor = (data.avatar_color as string | null) ?? null;
    return { available: true, username: (data.username as string | null) ?? null, avatarColor, avatarIndex: avatarIndexForCustomer(customerId, avatarColor) };
  } catch {
    return { available: false, username: null, avatarColor: null, avatarIndex: avatarIndexForCustomer(customerId, null) };
  }
}
