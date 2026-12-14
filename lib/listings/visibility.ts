/**
 * Who can see and buy a product — shared by every public path.
 *
 * Public   = is_published and not archived (sold pieces stay visible).
 * Delisted = is_published false + product_listing_state.delisted_at
 *            (migration_142). Because delisting clears is_published, code
 *            that only checks is_published is already correct, with or
 *            without the migration.
 *
 * Server-only.
 */
import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase-admin";

/** Drafts stay browsable and purchasable on localhost, as before. */
const draftsAllowed = () => process.env.NODE_ENV === "development";

/** Null when the piece may be sold; otherwise a message for the customer. Never relies on client data. */
export function unavailableReason(p: { name: string; status: string; is_published: boolean | null }): string | null {
  if (p.status === "sold") return `"${p.name}" has already been sold.`;
  if (p.status === "archived" || (!p.is_published && !draftsAllowed())) return `"${p.name}" is currently unavailable for purchase.`;
  return null;
}

/** True when an admin delisted the product (always false before migration_142 is applied). */
export async function isDelisted(productId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("product_listing_state").select("delisted_at").eq("product_id", productId).maybeSingle();
  return !error && !!data?.delisted_at;
}

/**
 * A listing customers could once open and no longer can: delisted or
 * archived. Its URL shows "currently unavailable". A draft that was never
 * public stays a 404.
 */
export async function isRetiredListing(p: { id: string; status: string; is_published: boolean }): Promise<boolean> {
  if (p.status === "archived") {
    if (p.is_published) return true;
    const { data } = await supabaseAdmin.from("products").select("published_at").eq("id", p.id).maybeSingle();
    return !!data?.published_at;
  }
  return !p.is_published && isDelisted(p.id);
}

/** The database refuses to publish a delisted product; say what to do instead. */
export function publishErrorMessage(message: string): string {
  return message.includes("PRODUCT_DELISTED")
    ? "This piece is delisted. Use Relist in Listing Health to make it public again."
    : message;
}

/** Refresh every public page that can show a product. */
export function revalidateStorefront(): void {
  revalidatePath("/");
  revalidatePath("/products");
  revalidatePath("/products/[slug]", "page");
  revalidatePath("/collections/[slug]", "page");
  revalidatePath("/sizes/[slug]", "page");
  revalidatePath("/sale/[slug]", "page");
}
