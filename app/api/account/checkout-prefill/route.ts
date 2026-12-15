import { NextResponse } from "next/server";
import { NO_STORE } from "@/lib/customer-platform/api";
import { customerAccountsEnabled } from "@/lib/customer-platform/flags";
import { getCustomerSession } from "@/lib/customer-platform/session";
import { listSavedAddresses } from "@/lib/customer-platform/addresses";

export const dynamic = "force-dynamic";

/**
 * Checkout convenience for signed-in customers: their verified email and
 * default saved address. Guests (and any failure) get {} — checkout never
 * depends on this endpoint. Values are only suggestions; the customer can
 * edit both before paying.
 */
export async function GET() {
  if (!customerAccountsEnabled()) return NextResponse.json({}, { headers: NO_STORE });
  try {
    const session = await getCustomerSession();
    if (!session) return NextResponse.json({}, { headers: NO_STORE });
    const def = (await listSavedAddresses(session.customer.id)).find((a) => a.is_default) ?? null;
    return NextResponse.json(
      {
        email: session.customer.email,
        address: def
          ? {
              name: def.recipient_name,
              line1: def.address_line1,
              line2: def.address_line2 ?? "",
              city: def.city,
              state: def.state_or_region ?? "",
              postal: def.postal_code ?? "",
              country: def.country,
            }
          : null,
      },
      { headers: NO_STORE },
    );
  } catch {
    return NextResponse.json({}, { headers: NO_STORE });
  }
}
