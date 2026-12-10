/**
 * Model access for the AI inventory analyst. Server-only: reuses the
 * existing Anthropic client (lib/claude.ts — ANTHROPIC_API_KEY never
 * reaches the browser).
 *
 * Configuration (all optional):
 *   INVENTORY_AI_ENABLED            "false" turns the feature off
 *   INVENTORY_AI_MODEL              default claude-opus-5-5
 *   INVENTORY_AI_EFFORT             low | medium | high   (default medium)
 *   INVENTORY_AI_MAX_OUTPUT_TOKENS  default 8000
 *
 * Nothing in the inventory or financial system depends on this module;
 * when it is disabled or the provider fails, pages keep working.
 */

import Anthropic from "@anthropic-ai/sdk";
import { anthropic } from "@/lib/claude";

export interface AiConfig {
  enabled: boolean;
  reason: string | null;
  model: string;
  effort: "low" | "medium" | "high";
  maxOutputTokens: number;
}

export function aiConfig(): AiConfig {
  const model = process.env.INVENTORY_AI_MODEL?.trim() || "claude-opus-5-5";
  const effortEnv = process.env.INVENTORY_AI_EFFORT?.trim();
  const effort = effortEnv === "low" || effortEnv === "high" ? effortEnv : "medium";
  const maxOut = Number(process.env.INVENTORY_AI_MAX_OUTPUT_TOKENS);
  const maxOutputTokens = Number.isFinite(maxOut) && maxOut >= 1000 && maxOut <= 32000 ? Math.round(maxOut) : 8000;
  if (process.env.INVENTORY_AI_ENABLED === "false") return { enabled: false, reason: "AI analyst is turned off (INVENTORY_AI_ENABLED=false).", model, effort, maxOutputTokens };
  if (!process.env.ANTHROPIC_API_KEY) return { enabled: false, reason: "ANTHROPIC_API_KEY isn't set on the server.", model, effort, maxOutputTokens };
  return { enabled: true, reason: null, model, effort, maxOutputTokens };
}

/** $ per million tokens (input, output). Cache reads 0.1×, writes 1.25× input. */
const PRICING: Record<string, [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-fable-5-2": [8, 40],
};

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

export function estimateCostUsd(model: string, u: Usage): number | null {
  const p = PRICING[model];
  if (!p) return null;
  const [i, o] = p;
  return (u.input * i + u.cacheRead * i * 0.1 + u.cacheWrite * i * 1.25 + u.output * o) / 1_000_000;
}

export function addUsage(a: Usage, raw: Anthropic.Beta.BetaUsage | undefined): Usage {
  return {
    input: a.input + (raw?.input_tokens ?? 0),
    output: a.output + (raw?.output_tokens ?? 0),
    cacheRead: a.cacheRead + (raw?.cache_read_input_tokens ?? 0),
    cacheWrite: a.cacheWrite + (raw?.cache_creation_input_tokens ?? 0),
  };
}

export const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export class AiUnavailableError extends Error {}

/**
 * One Messages request. Structured JSON output via output_config.format;
 * server-side refusal fallback ("default" routing) so a safety-classifier
 * decline is retried on a fallback model within the same call.
 */
export async function createMessage(params: {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  schema: Record<string, unknown>;
  tools?: Anthropic.Beta.BetaTool[];
  config: AiConfig;
}): Promise<Anthropic.Beta.BetaMessage> {
  const { config } = params;
  const body = {
    model: config.model,
    max_tokens: config.maxOutputTokens,
    betas: ["server-side-fallback-2026-07-01"],
    // Not yet typed in SDK 0.80; sent as-is in the request body.
    fallbacks: "default",
    system: [{ type: "text" as const, text: params.system, cache_control: { type: "ephemeral" as const } }],
    messages: params.messages,
    output_config: { effort: config.effort, format: { type: "json_schema" as const, schema: params.schema } },
    ...(params.tools ? { tools: params.tools } : {}),
  };
  try {
    return await anthropic.beta.messages.create(body as unknown as Anthropic.Beta.MessageCreateParamsNonStreaming);
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) throw new AiUnavailableError("The AI provider rejected the API key.");
    if (error instanceof Anthropic.RateLimitError) throw new AiUnavailableError("The AI provider is rate limiting requests. Try again in a minute.");
    if (error instanceof Anthropic.BadRequestError) throw new AiUnavailableError(`The AI provider rejected the request: ${error.message}`);
    if (error instanceof Anthropic.APIConnectionError) throw new AiUnavailableError("Couldn't reach the AI provider.");
    if (error instanceof Anthropic.APIError) throw new AiUnavailableError(`AI provider error (${error.status ?? "unknown"}).`);
    throw error;
  }
}

/** Parse the JSON text of a final response; throws on refusal / truncation / no JSON. */
export function finalJson(msg: Anthropic.Beta.BetaMessage): unknown {
  if (msg.stop_reason === "refusal") throw new AiUnavailableError("The AI model declined to answer this request.");
  if (msg.stop_reason === "max_tokens") throw new AiUnavailableError("The AI response was cut off (output limit). Try a narrower question or raise INVENTORY_AI_MAX_OUTPUT_TOKENS.");
  const text = msg.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("");
  try {
    return JSON.parse(text);
  } catch {
    throw new AiUnavailableError("The AI response wasn't valid JSON.");
  }
}
