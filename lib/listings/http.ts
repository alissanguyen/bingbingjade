/** Admin gate + error mapping for the Listing Health API. */
import { NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { BadRequestError, NotInstalledError } from "./health";

export async function adminRoute(fn: () => Promise<unknown>): Promise<NextResponse> {
  if (!isAdmin(await getSessionUser())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await fn(), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof BadRequestError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof NotInstalledError) return NextResponse.json({ error: e.message, code: "not_installed" }, { status: 503 });
    console.error("[listing-health]", e);
    return NextResponse.json({ error: "Something went wrong. Nothing else was changed." }, { status: 500 });
  }
}
