/**
 * POST /api/admin/inventory-investments/ai/ask  { question }
 * Answers one question using read-only analytics tools. Admin-only.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { askQuestion } from "@/lib/inventory-investments/ai/analyst";
import { aiErrorResponse } from "@/lib/inventory-investments/ai/http";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (question.length < 3 || question.length > 500) return NextResponse.json({ error: "Questions must be 3–500 characters." }, { status: 400 });
  try {
    const { stored, cached } = await askQuestion(question);
    return NextResponse.json({ answer: stored, cached });
  } catch (e) {
    return aiErrorResponse(e);
  }
}
