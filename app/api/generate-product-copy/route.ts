/**
 * POST /api/generate-product-copy
 *
 * Generates product title, description, and blemishes using Claude.
 * Called from the admin add-product form when the user clicks "Generate Copy".
 * The response prefills existing form fields — the user reviews and saves through
 * the normal createProduct flow. Nothing here touches the database.
 *
 * Auth: requires a staff session (lib/staff-session.ts).
 *
 * Body (JSON):
 *   category    — product category (bracelet, bangle, ring, etc.)
 *   colors      — selected color names
 *   tiers       — selected quality tiers
 *   size        — primary size in mm
 *   origin      — origin country
 *   sourceNotes — optional raw vendor/source notes (may be in Vietnamese)
 *
 * Response: { title, description, blemishes }
 */

import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isApproved, isCatalogContributor } from "@/lib/approved-auth";
import { anthropic } from "@/lib/claude";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

interface ImagePayload {
  data: string; // base64 JPEG, resized to ~1024px client-side
  mediaType: "image/jpeg";
}

interface GenerateRequest {
  category: string;
  colors: string[];
  tiers: string[];
  size: string;
  origin: string;
  sourceNotes?: string;
  images?: ImagePayload[]; // up to 3 product photos for vision analysis
  // Catalog Contributors only: the listing this generation is for. Required
  // for that role so we can scope the tool to "the product currently being
  // edited" — required to be either unset (brand-new, not-yet-saved draft)
  // or a product the caller actually owns.
  productId?: string;
}

function buildPrompt(data: GenerateRequest): string {
  const { category, colors, tiers, size, origin, sourceNotes, images } = data;
  const hasPhotos = (images?.length ?? 0) > 0;

  const colorStr = colors.length > 0 ? colors.join(", ") : "unspecified";
  const tierStr = tiers.length > 0 ? tiers.join(", ") : "unspecified";
  const sizeStr = size ? `${size}mm` : "unspecified";
  const notesStr = sourceNotes?.trim() || "(none provided)";

  // "Icy" is a specific, meaningful transparency grade (Icy / Icy Glutinous /
  // High Icy) — using the word when the piece wasn't actually graded that way
  // overstates transparency to the buyer. Decided in code, not left to the
  // model to infer from the tier list, so it's enforced deterministically.
  const hasIcyTier = tiers.some((t) => /icy/i.test(t));
  const icyRule = hasIcyTier
    ? `- The tier includes an Icy grade (${tierStr}), so "icy"/"Icy" may be used if it visually fits.`
    : `- CRITICAL: The word "icy"/"Icy" must NOT appear anywhere in the title or description — no Icy-grade tier (Icy, Icy Glutinous, High Icy) is selected (tier: ${tierStr}).`;

  return `You are an expert copywriter for a premium jade jewelry boutique. Generate product copy for a jadeite piece.
${hasPhotos ? "You have been provided with actual photos of the piece above. Base your copy primarily on what you observe in the photos — color, translucency, texture, inclusions, pattern, and overall visual impression. The structured facts below supplement the photos." : "No photos were provided. Base your copy on the structured facts below."}

PRODUCT FACTS:
- Type: ${category}
- Colors: ${colorStr}
- Transparency/Tier: ${tierStr}
- Size: ${sizeStr}
- Origin: ${origin}
- Source/vendor notes: ${notesStr}

Generate exactly these fields. Return STRICT JSON with no markdown, no code fences, no commentary:

{
  "title": "...",
  "description": "...",
  "blemishes": "...",
  "size": <number in mm, or null if not determinable>,
  "width": <number in mm, or null if not provided>,
  "thickness": <number in mm, or null if not provided>,
  "origin": <"Myanmar" | "Guatemala" — default to "Myanmar" if not specified>,
  "imported_price_vnd": <integer in VND, or null if not mentioned — parse Vietnamese currency expressions like "5 triệu" = 5000000, "2.5tr" = 2500000>
}

TITLE RULES:
- Capture the visual soul of the piece: translucency, texture, color movement, pattern, mood
- Format: evocative phrase that reads like a premium listing title
- Include the product type and size when it feels natural (e.g. bangle 54mm), but do not force it
- Do NOT write generic titles like "Natural Jadeite Bangle 56mm - Blue and Purple" or "Green Jade Ring"
- Do NOT keyword-stuff
- Do NOT use cheesy mystical or fantasy language
${icyRule}
- If the piece shows only a faint/subtle lavender undertone (not a dominant, saturated lavender color), call it "Moonlight" or "Lavender Undertone" rather than plain "Lavender" — "Lavender" alone implies a stronger, more saturated purple that would misrepresent a faint piece
- GOOD examples: "Soft Jelly Translucency with Moss Accents", "Frosted Blue with Floating Emerald Bangle 52mm", "Deep Forest Floating Jadeite Bangle", "Spring Green-Emerald Jadeite Band", "Moonlight Undertone Bangle 54mm" (faint lavender), "Icy Blue with Floating Emerald Bangle 52mm" (only when tier is Icy-grade)

DESCRIPTION RULES:
- Single paragraph only, 2–4 sentences
- Luxury tone — clear, trustworthy, and specific to this piece
- Describe texture, translucency, color, and overall visual impression
- Do NOT sound like a lab report or a mass-produced listing
- Do NOT mention certification or "Type A" unless the source notes explicitly state it
- Do NOT invent facts not present in the input
- The Icy-grade restriction above applies here too: ${hasIcyTier ? `"icy"/"Icy" may be used if it fits` : `do NOT use the word "icy"/"Icy" anywhere in the description`}
- Same Lavender rule as above: a faint lavender undertone is "Moonlight" or "Lavender Undertone", never plain "Lavender"

BLEMISHES RULES:
- Be accurate and gentle — this field supports buyer trust
- CRITICAL: If source notes indicate a highly perfected or very clean piece (e.g. "hoàn hảo", "hoàn hảo cao", "không sớ rạn cấn", "không khuyết điểm đáng kể", "rất hoàn mỹ", or equivalent English), use affirmative language:
  "Highly perfected piece.", "Very clean overall.", "Exceptionally refined presentation.", "No notable surface flaws observed.", "A highly selected piece with a very clean overall appearance."
- Do NOT add generic cautionary disclaimers ("natural inclusions may be present", "internal structures typical of jade") to a piece the vendor described as clean
- If a specific flaw is disclosed in the source notes, describe it gently and honestly
- If no flaw information is provided, write a neutral positive statement — do not invent problems
- Do NOT over-disclaim or falsely claim perfection if a flaw is given
- Do NOT use the phrase "from the photos", "from the provided photos", or any close variant (e.g. "as seen in the photos", "based on the images") — describe what's observed directly and confidently instead of citing the photos as the source`;
}

export async function POST(req: NextRequest) {
  // Auth — admin, partner, or catalog-contributor employees can generate copy
  const session = await getSessionUser();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const isPartnerOrEmployee = isApproved(session) || isCatalogContributor(session);

  let body: GenerateRequest;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const { category, colors, tiers, size, origin, sourceNotes, images, productId } = body;
  if (!category) {
    return NextResponse.json({ error: "category is required" }, { status: 400 });
  }

  // Catalog Contributors are scoped to "the product they're currently
  // editing" — if they name a productId, it must be a draft/adjustment
  // listing they own. No productId is fine too (a brand-new, not-yet-saved
  // listing) but never lets them reference someone else's product.
  if (isCatalogContributor(session)) {
    if (productId) {
      const { data: product } = await supabaseAdmin
        .from("products")
        .select("created_by_employee_id")
        .eq("id", productId)
        .maybeSingle();
      if (!product || product.created_by_employee_id !== session.user.id) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
    }
  }

  // Token gate for approved users and catalog contributors (same
  // generation_tokens balance on approved_users; not applied to admin).
  let gatedUserId: string | null = null;
  let currentTokens: number | null = null;
  if (isPartnerOrEmployee) {
    gatedUserId = session.user.id;
    const { data: tokenRow } = await supabaseAdmin
      .from("approved_users")
      .select("generation_tokens")
      .eq("id", gatedUserId)
      .single();
    if (!tokenRow || tokenRow.generation_tokens <= 0) {
      // code: "no_tokens" lets the client render a "Request more" action
      // inline instead of just pointing the user at another page.
      return NextResponse.json(
        { error: "You have no generation tokens remaining.", code: "no_tokens" },
        { status: 403 }
      );
    }
    currentTokens = tokenRow.generation_tokens;
  }

  // claude-opus-4-6 pricing (per million tokens)
  const INPUT_COST_PER_MTOK = 15;
  const OUTPUT_COST_PER_MTOK = 75;
  const COST_LIMIT_USD = 0.20;

  try {
    // Build content array — images first so Claude sees them before the instructions
    const content: Parameters<typeof anthropic.messages.create>[0]["messages"][0]["content"] = [];

    for (const img of images ?? []) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: img.mediaType, data: img.data },
      });
    }

    content.push({ type: "text", text: buildPrompt({ category, colors, tiers, size, origin, sourceNotes, images }) });

    // Pre-flight cost check — count input tokens before spending anything
    const { input_tokens } = await anthropic.messages.countTokens({
      model: "claude-opus-4-6",
      messages: [{ role: "user", content }],
    });
    const estimatedCost =
      (input_tokens / 1_000_000) * INPUT_COST_PER_MTOK +
      (1024 / 1_000_000) * OUTPUT_COST_PER_MTOK; // 1024 = max_tokens worst case

    if (estimatedCost > COST_LIMIT_USD) {
      return NextResponse.json(
        { error: `Request would cost ~$${estimatedCost.toFixed(3)}, which exceeds the $${COST_LIMIT_USD.toFixed(2)} limit. Try reducing the number of images or shortening the notes.` },
        { status: 400 }
      );
    }

    const message = await anthropic.messages.create({
      model: "claude-opus-4-6",
      max_tokens: 1024,
      messages: [{ role: "user", content }],
    });

    const raw = message.content[0].type === "text" ? message.content[0].text : "";

    // Extract the JSON object — defensive in case Claude adds surrounding text
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error("[generate-product-copy] no JSON in response:", raw);
      return NextResponse.json({ error: "AI response was not valid JSON" }, { status: 500 });
    }

    const parsed = JSON.parse(jsonMatch[0]);

    if (typeof parsed.title !== "string" || typeof parsed.description !== "string" || typeof parsed.blemishes !== "string") {
      console.error("[generate-product-copy] unexpected shape:", parsed);
      return NextResponse.json({ error: "AI response missing required fields" }, { status: 500 });
    }

    const toNum = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : null);

    // Decrement token for approved/employee users after successful generation
    if (gatedUserId && currentTokens !== null) {
      await supabaseAdmin
        .from("approved_users")
        .update({ generation_tokens: currentTokens - 1 })
        .eq("id", gatedUserId)
        .gte("generation_tokens", 1); // safety: only update if still > 0
    }

    return NextResponse.json({
      title: parsed.title.trim(),
      description: parsed.description.trim(),
      blemishes: parsed.blemishes.trim(),
      size: toNum(parsed.size),
      width: toNum(parsed.width),
      thickness: toNum(parsed.thickness),
      origin: ["Myanmar", "Guatemala"].includes(parsed.origin) ? parsed.origin : "Myanmar",
      // Never return cost/pricing data to approved users or employees
      imported_price_vnd: isPartnerOrEmployee ? null : toNum(parsed.imported_price_vnd),
    });
  } catch (err) {
    // Surface the real error message so it's visible in the UI during debugging
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[generate-product-copy] error:", err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
