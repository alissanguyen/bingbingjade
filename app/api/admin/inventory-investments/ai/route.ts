/**
 * GET  /api/admin/inventory-investments/ai?kind=portfolio&scope=portfolio&period=all[&from&to]
 *      Latest stored analysis + whether it's stale. Never calls the model.
 * POST /api/admin/inventory-investments/ai  { kind, scope, period, from?, to?, force? }
 *      Generate (or reuse, when the data hasn't changed) an analysis.
 *
 * Admin-only. Read-only with respect to all business data.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { pacificYmd } from "@/lib/sales-report/dates";
import { isPeriodPreset } from "@/lib/inventory-investments/periods";
import { analysisState, generateAnalysis, parseScope } from "@/lib/inventory-investments/ai/analyst";
import { aiErrorResponse } from "@/lib/inventory-investments/ai/http";
import { usageSummary } from "@/lib/inventory-investments/ai/store";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

function scopeFrom(p: { kind?: unknown; scope?: unknown; period?: unknown; from?: unknown; to?: unknown }) {
  const preset = isPeriodPreset(p.period) ? p.period : "all";
  return parseScope(String(p.kind ?? "portfolio"), String(p.scope ?? "portfolio"), preset, pacificYmd(new Date()), {
    from: typeof p.from === "string" ? p.from : null, to: typeof p.to === "string" ? p.to : null,
  });
}

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const sp = req.nextUrl.searchParams;
  const s = scopeFrom({ kind: sp.get("kind"), scope: sp.get("scope"), period: sp.get("period"), from: sp.get("from"), to: sp.get("to") });
  if (!s) return NextResponse.json({ error: "Invalid scope." }, { status: 400 });
  try {
    const [state, usage] = await Promise.all([analysisState(s), usageSummary()]);
    return NextResponse.json({ ...state, period: { label: s.period.label, key: s.period.key }, usage });
  } catch (e) {
    return aiErrorResponse(e);
  }
}

export async function POST(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const s = scopeFrom(body);
  if (!s) return NextResponse.json({ error: "Invalid scope." }, { status: 400 });
  try {
    const { stored, cached } = await generateAnalysis(s, { force: body.force === true });
    return NextResponse.json({ analysis: stored, cached, stale: false });
  } catch (e) {
    return aiErrorResponse(e);
  }
}
