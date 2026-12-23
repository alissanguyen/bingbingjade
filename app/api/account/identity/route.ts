import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { NO_STORE, customerApiGuard, phase2WriteAllowed } from "@/lib/customer-platform/api";
import { avatarIndexForCustomer, parseAvatarColor, parseUsername } from "@/lib/customer-platform/identity";
import { setCustomerAvatarCookie } from "@/lib/customer-platform/session";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

/**
 * The customer's private @username and default-avatar colour (migration_155).
 * Only these two columns are writable here; both are optional and may be
 * cleared. Updates the bbj_avatar display cookie so the navbar changes at once.
 */
export async function PATCH(req: NextRequest) {
  const g = await customerApiGuard(req, { mutation: true });
  if ("response" in g) return g.response;
  const customerId = g.session.customer.id;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: NO_STORE });

  const update: { username?: string | null; avatar_color?: string | null } = {};
  if ("username" in body) {
    const u = parseUsername(body.username);
    if (!u.ok) return NextResponse.json({ error: u.error, field: "username" }, { status: 400, headers: NO_STORE });
    update.username = u.value;
  }
  if ("avatar_color" in body) {
    const c = parseAvatarColor(body.avatar_color);
    if (!c.ok) return NextResponse.json({ error: c.error, field: "avatar_color" }, { status: 400, headers: NO_STORE });
    update.avatar_color = c.value;
  }
  if (Object.keys(update).length === 0) return NextResponse.json({ error: "Nothing to update." }, { status: 400, headers: NO_STORE });

  // Caps how fast one account can probe which usernames are taken.
  if (!(await phase2WriteAllowed(customerId, "identity", 30))) {
    return NextResponse.json({ error: "Too many changes. Please try again later." }, { status: 429, headers: NO_STORE });
  }

  const { data, error } = await supabaseAdmin
    .from("customers")
    .update({ ...update, profile_updated_at: new Date().toISOString() })
    .eq("id", customerId)
    .select("username, avatar_color")
    .single();
  if (error) {
    if (error.code === "23505") return NextResponse.json({ error: "That username is taken. Try another.", field: "username" }, { status: 409, headers: NO_STORE });
    if (error.code === "42703" || error.code === "PGRST204") {
      return NextResponse.json({ error: "Profile customization isn't available yet." }, { status: 503, headers: NO_STORE });
    }
    return NextResponse.json({ error: "We couldn't save your changes. Please try again." }, { status: 500, headers: NO_STORE });
  }

  const avatar = setCustomerAvatarCookie(await cookies(), avatarIndexForCustomer(customerId, data.avatar_color as string | null));
  return NextResponse.json({ username: data.username ?? null, avatar_color: data.avatar_color ?? null, avatar }, { headers: NO_STORE });
}
