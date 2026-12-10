/** Map analyst errors to HTTP responses. The dashboard treats every non-200 as "analysis unavailable" and keeps working. */
import { NextResponse } from "next/server";
import { AnalysisInProgressError, RateLimitedError } from "./analyst";
import { InvalidAiResponseError } from "./contract";
import { AiUnavailableError } from "./provider";
import { StoreUnavailableError } from "./store";

export function aiErrorResponse(e: unknown): NextResponse {
  if (e instanceof AnalysisInProgressError) return NextResponse.json({ error: e.message, code: "in_progress" }, { status: 409 });
  if (e instanceof RateLimitedError) return NextResponse.json({ error: e.message, code: "rate_limited" }, { status: 429 });
  if (e instanceof AiUnavailableError || e instanceof StoreUnavailableError) return NextResponse.json({ error: e.message, code: "unavailable" }, { status: 503 });
  if (e instanceof InvalidAiResponseError) return NextResponse.json({ error: "The AI response didn't pass validation and was discarded. Try again.", code: "invalid_response" }, { status: 502 });
  console.error("[inventory-ai]", e);
  return NextResponse.json({ error: "Analysis failed.", code: "error" }, { status: 500 });
}
