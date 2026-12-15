import { NextRequest } from "next/server";
import { UUID_RE, adminJson, requireCustomerAccountAdmin, resolveLinkReview } from "@/lib/customer-platform/admin";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireCustomerAccountAdmin(req, { mutation: true });
  if (denied) return denied;
  const { id } = await params;
  if (!UUID_RE.test(id)) return adminJson({ error: "Not found" }, 404);
  const body = (await req.json().catch(() => null)) as { status?: string; note?: string } | null;
  if (body?.status !== "resolved" && body?.status !== "dismissed") return adminJson({ error: "Invalid status." }, 400);
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) || null : null;
  return (await resolveLinkReview(id, body.status, note)) ? adminJson({ ok: true }) : adminJson({ error: "Review not found or already closed." }, 409);
}
