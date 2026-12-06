import { redirect } from "next/navigation";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";

/**
 * Every Inventory Investments page shows acquisition costs, vendors and
 * margins — admin only. Pages render with the service-role client, so the
 * check must happen here, server-side, before any data is loaded.
 */
export async function requireAdminPage(): Promise<void> {
  const session = await getSessionUser();
  if (!session || !isAdmin(session)) redirect("/admin");
}
