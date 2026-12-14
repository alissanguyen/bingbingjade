"use server";

import { supabaseAdmin } from "@/lib/supabase-admin";
import { revalidatePath, revalidateTag } from "next/cache";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { fulfillmentColumns } from "@/lib/listings/types";
import { REVIEW_COUNT_TAG } from "@/lib/listings/review-count";
import { publishErrorMessage } from "@/lib/listings/visibility";

/** Server actions are public endpoints: the page being admin-only is not enough. */
const notAdmin = async () => !isAdmin(await getSessionUser());

export async function bulkUpdateStatus(
  ids: string[],
  status: "available" | "on_sale" | "sold" | "archived"
): Promise<{ error?: string; count?: number }> {
  if (await notAdmin()) return { error: "Only an admin can do this." };
  if (ids.length === 0) return { count: 0 };

  const { error, count } = await supabaseAdmin
    .from("products")
    .update({ status })
    .in("id", ids);

  if (error) return { error: error.message };

  revalidatePath("/edit");
  revalidatePath("/products");
  revalidatePath("/products-admin");
  return { count: count ?? ids.length };
}

export async function bulkUpdatePublished(
  ids: string[],
  is_published: boolean
): Promise<{ error?: string; count?: number }> {
  if (await notAdmin()) return { error: "Only an admin can do this." };
  if (ids.length === 0) return { count: 0 };

  const { error, count } = await supabaseAdmin
    .from("products")
    .update({ is_published })
    .in("id", ids);

  if (error) return { error: publishErrorMessage(error.message) };

  revalidatePath("/edit");
  revalidatePath("/products");
  revalidatePath("/products-admin");
  return { count: count ?? ids.length };
}

export async function bulkUpdateQuickShip(
  ids: string[],
  quick_ship: boolean
): Promise<{ error?: string; count?: number }> {
  if (await notAdmin()) return { error: "Only an admin can do this." };
  if (ids.length === 0) return { count: 0 };

  const { error, count } = await supabaseAdmin
    .from("products")
    .update(fulfillmentColumns(quick_ship))
    .in("id", ids);

  if (error) return { error: error.message };

  revalidateTag(REVIEW_COUNT_TAG, { expire: 0 });
  revalidatePath("/edit");
  revalidatePath("/products");
  revalidatePath("/products-admin");
  return { count: count ?? ids.length };
}

export async function bulkUpdateClearance(
  ids: string[],
  is_clearance: boolean
): Promise<{ error?: string; count?: number }> {
  if (await notAdmin()) return { error: "Only an admin can do this." };
  if (ids.length === 0) return { count: 0 };

  const { error, count } = await supabaseAdmin
    .from("products")
    .update({ is_clearance })
    .in("id", ids);

  if (error) return { error: error.message };

  revalidatePath("/edit");
  revalidatePath("/products");
  revalidatePath("/products-admin");
  return { count: count ?? ids.length };
}

export async function bulkDelete(
  ids: string[]
): Promise<{ error?: string; count?: number }> {
  if (await notAdmin()) return { error: "Only an admin can do this." };
  if (ids.length === 0) return { count: 0 };

  const { error, count } = await supabaseAdmin
    .from("products")
    .delete()
    .in("id", ids);

  if (error) return { error: error.message };

  revalidatePath("/edit");
  revalidatePath("/products");
  revalidatePath("/products-admin");
  return { count: count ?? ids.length };
}
