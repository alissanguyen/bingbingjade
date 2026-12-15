/**
 * Saved address book — SERVER-ONLY. Every operation is scoped by the
 * session's customer id. Writes only customer_saved_addresses; order
 * shipping snapshots (customer_addresses) are read-only here.
 */

import { supabaseAdmin } from "../supabase-admin";
import { CUSTOMER_ADDRESS_SNAPSHOT_SELECT } from "./account-data";
import type { SavedAddressInput } from "./validation";

export const MAX_SAVED_ADDRESSES = 20;

export const SAVED_ADDRESS_SELECT =
  "id, label, recipient_name, address_line1, address_line2, city, state_or_region, postal_code, country, phone, is_default, created_at, updated_at";

export type SavedAddress = {
  id: string; label: string | null; recipient_name: string; address_line1: string; address_line2: string | null;
  city: string; state_or_region: string | null; postal_code: string | null; country: string; phone: string | null;
  is_default: boolean; created_at: string; updated_at: string;
};

export async function listSavedAddresses(customerId: string): Promise<SavedAddress[]> {
  const { data } = await supabaseAdmin
    .from("customer_saved_addresses")
    .select(SAVED_ADDRESS_SELECT)
    .eq("customer_id", customerId)
    .order("is_default", { ascending: false })
    .order("created_at", { ascending: true });
  return (data ?? []) as SavedAddress[];
}

async function clearDefault(customerId: string, exceptId?: string) {
  let q = supabaseAdmin.from("customer_saved_addresses").update({ is_default: false }).eq("customer_id", customerId).eq("is_default", true);
  if (exceptId) q = q.neq("id", exceptId);
  await q;
}

export async function createSavedAddress(customerId: string, input: SavedAddressInput): Promise<{ ok: true; address: SavedAddress } | { ok: false; error: string; status: number }> {
  const { count } = await supabaseAdmin.from("customer_saved_addresses").select("id", { count: "exact", head: true }).eq("customer_id", customerId);
  if ((count ?? 0) >= MAX_SAVED_ADDRESSES) return { ok: false, error: `You can save up to ${MAX_SAVED_ADDRESSES} addresses.`, status: 400 };
  const makeDefault = input.is_default || (count ?? 0) === 0;
  if (makeDefault) await clearDefault(customerId);
  const { data, error } = await supabaseAdmin
    .from("customer_saved_addresses")
    .insert({ ...input, is_default: makeDefault, customer_id: customerId })
    .select(SAVED_ADDRESS_SELECT)
    .single();
  if (error || !data) return { ok: false, error: "We couldn't save that address. Please try again.", status: error?.code === "23505" ? 409 : 500 };
  return { ok: true, address: data as SavedAddress };
}

export async function updateSavedAddress(customerId: string, id: string, input: SavedAddressInput): Promise<{ ok: true; address: SavedAddress } | { ok: false; error: string; status: number }> {
  if (input.is_default) await clearDefault(customerId, id);
  const { data, error } = await supabaseAdmin
    .from("customer_saved_addresses")
    .update({ ...input, updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("customer_id", customerId) // ownership
    .select(SAVED_ADDRESS_SELECT)
    .maybeSingle();
  if (error) return { ok: false, error: "We couldn't update that address. Please try again.", status: error.code === "23505" ? 409 : 500 };
  if (!data) return { ok: false, error: "Address not found.", status: 404 };
  return { ok: true, address: data as SavedAddress };
}

export async function deleteSavedAddress(customerId: string, id: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from("customer_saved_addresses")
    .delete()
    .eq("id", id)
    .eq("customer_id", customerId) // ownership
    .select("id, is_default");
  const removed = data?.[0];
  if (removed?.is_default) {
    // Promote the oldest remaining address so there is still a default.
    const { data: next } = await supabaseAdmin.from("customer_saved_addresses").select("id").eq("customer_id", customerId).order("created_at", { ascending: true }).limit(1);
    if (next?.[0]) await supabaseAdmin.from("customer_saved_addresses").update({ is_default: true }).eq("id", next[0].id).eq("customer_id", customerId);
  }
  return !!removed;
}

export type PastOrderAddress = {
  key: string; orderNumber: string | null; recipient_name: string | null; address_line1: string; address_line2: string | null;
  city: string | null; state_or_region: string | null; postal_code: string | null; country: string | null;
};

const addrKey = (a: { address_line1: string; postal_code: string | null; country: string | null; recipient_name: string | null }) =>
  [a.recipient_name, a.address_line1, a.postal_code, a.country].map((v) => (v ?? "").trim().toLowerCase()).join("|");

/**
 * Distinct shipping addresses from the customer's own past orders, offered
 * for EXPLICIT saving only (some may be gift recipients). Never imported
 * automatically, never linked.
 */
export async function pastOrderAddresses(customerId: string, saved: SavedAddress[]): Promise<PastOrderAddress[]> {
  const { data: orders } = await supabaseAdmin
    .from("orders")
    .select("order_number, shipping_address_id, created_at")
    .or(`customer_id.eq.${customerId},placed_by_customer_id.eq.${customerId}`)
    .not("shipping_address_id", "is", null)
    .order("created_at", { ascending: false })
    .limit(50);
  const ids = [...new Set((orders ?? []).map((o) => o.shipping_address_id as string))];
  if (ids.length === 0) return [];
  const { data: addrs } = await supabaseAdmin.from("customer_addresses").select(`id, ${CUSTOMER_ADDRESS_SNAPSHOT_SELECT}`).in("id", ids);
  const byId = new Map((addrs ?? []).map((a) => [a.id as string, a]));
  const savedKeys = new Set(saved.map((s) => addrKey(s)));
  const seen = new Set<string>();
  const out: PastOrderAddress[] = [];
  for (const o of orders ?? []) {
    const a = byId.get(o.shipping_address_id as string);
    if (!a?.address_line1) continue;
    const key = addrKey(a);
    if (seen.has(key) || savedKeys.has(key)) continue;
    seen.add(key);
    out.push({ key: a.id as string, orderNumber: o.order_number, recipient_name: a.recipient_name, address_line1: a.address_line1, address_line2: a.address_line2, city: a.city, state_or_region: a.state_or_region, postal_code: a.postal_code, country: a.country });
  }
  return out.slice(0, 10);
}

/** Copy one past-order address into the book, after re-checking it belongs to one of this customer's orders. */
export async function savePastOrderAddress(customerId: string, snapshotId: string) {
  const { data: owning } = await supabaseAdmin
    .from("orders")
    .select("id")
    .eq("shipping_address_id", snapshotId)
    .or(`customer_id.eq.${customerId},placed_by_customer_id.eq.${customerId}`)
    .limit(1);
  if (!owning || owning.length === 0) return { ok: false as const, error: "Address not found.", status: 404 };
  const { data: a } = await supabaseAdmin.from("customer_addresses").select(CUSTOMER_ADDRESS_SNAPSHOT_SELECT).eq("id", snapshotId).maybeSingle();
  if (!a?.address_line1 || !a.city || !a.country) return { ok: false as const, error: "That address is incomplete and can't be saved.", status: 400 };
  return createSavedAddress(customerId, {
    label: null,
    recipient_name: a.recipient_name || "Recipient",
    address_line1: a.address_line1,
    address_line2: a.address_line2 ?? null,
    city: a.city,
    state_or_region: a.state_or_region || null,
    postal_code: a.postal_code || null,
    country: String(a.country).toUpperCase().slice(0, 2),
    phone: null,
    is_default: false,
  });
}
