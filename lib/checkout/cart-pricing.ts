/**
 * Server-side cart pricing — the single place a checkout decides what each
 * cart line costs for the hosted checkout (/api/stripe/hosted-checkout).
 * Extracted verbatim from the legacy route (/api/stripe/checkout), which
 * keeps its own inline copy untouched as the rollback path — keep the two in
 * step until the legacy checkout is retired.
 *
 * Rules (all server-authoritative — client prices are ignored):
 *   - sold, delisted, archived and unpublished products are rejected, as are
 *     sold options
 *   - a reserved product needs a live reservation id for that product
 *   - option price > product sale price (when on_sale) > display price
 *   - active campaign events may lower a line's price (lowest wins, only if
 *     it beats the current price); stacking with codes is checked separately
 *   - Ship Now and Sourced for You cannot be mixed in one checkout
 *
 * Saved prices are final retail prices: nothing here adds pricing buffers.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { unavailableReason } from "@/lib/listings/visibility";
import type { CartItem } from "@/types/cart";

export const MAX_CART_SIZE = 10;

export interface PricedLine {
  item: CartItem & { price: number; fulfillmentType: "available_now" | "sourced_for_you" };
  displayLabel: string;
  unitAmountCents: number;
  thumbnail: string | null;
}

export interface CampaignState {
  appliedCampaignEventIds: Set<string>;
  anyCampaignEventApplied: boolean;
  allAppliedAllowStack: boolean;
}

export type CartPricingResult =
  | {
      ok: true;
      lines: PricedLine[];
      validatedItems: PricedLine["item"][];
      itemsSubtotalCents: number;
      campaign: CampaignState;
      verifiedReservationId: string | null;
    }
  | { ok: false; status: number; error: string };

export async function priceCart(items: CartItem[] | undefined): Promise<CartPricingResult> {
  if (!Array.isArray(items) || items.length === 0) return { ok: false, status: 400, error: "Cart is empty." };
  if (items.length > MAX_CART_SIZE) {
    return { ok: false, status: 400, error: `Cart cannot exceed ${MAX_CART_SIZE} items. Please contact us for large orders.` };
  }

  // Duplicate lines for the same one-of-a-kind piece would double-charge it.
  const keys = new Set<string>();
  for (const it of items) {
    const k = `${it?.productId}|${it?.optionId ?? ""}`;
    if (keys.has(k)) return { ok: false, status: 400, error: "Your cart contains the same piece twice. Please remove the duplicate." };
    keys.add(k);
  }

  const supabase = supabaseAdmin;
  const lines: PricedLine[] = [];
  const campaign: CampaignState = { appliedCampaignEventIds: new Set(), anyCampaignEventApplied: false, allAppliedAllowStack: true };
  let verifiedReservationId: string | null = null;

  for (const item of items) {
    if (!item?.productId) return { ok: false, status: 400, error: "Invalid cart item." };

    const { data: product, error: pErr } = await supabase
      .from("products")
      .select("id, name, status, price_display_usd, sale_price_usd, public_id, slug, quick_ship, reserved_until, is_published")
      .eq("id", item.productId)
      .single();

    if (pErr || !product) return { ok: false, status: 400, error: `Product not found: ${item.productName}` };
    const unavailable = unavailableReason(product);
    if (unavailable) return { ok: false, status: 409, error: unavailable };

    if (product.status === "reserved" && product.reserved_until && new Date(product.reserved_until as string) > new Date()) {
      const reservationId = item.reservationId ?? null;
      const reservedMsg = `"${product.name}" is currently reserved. Please enter your reservation code to continue.`;
      if (!reservationId) return { ok: false, status: 409, error: reservedMsg };
      const { data: res } = await supabase
        .from("product_reservations")
        .select("id, expires_at")
        .eq("id", reservationId)
        .eq("product_id", item.productId)
        .is("cancelled_at", null)
        .maybeSingle();
      if (!res || new Date(res.expires_at as string) <= new Date()) return { ok: false, status: 409, error: reservedMsg };
      verifiedReservationId = res.id;
    }

    let serverPrice: number | null = null;
    let optionBasePrice: number | null = null;
    let displayLabel = product.name as string;

    if (item.optionId) {
      const { data: option, error: oErr } = await supabase
        .from("product_options")
        .select("id, label, price_usd, status")
        .eq("id", item.optionId)
        .eq("product_id", item.productId)
        .single();
      if (oErr || !option) {
        return { ok: false, status: 400, error: `Your cart item "${product.name}" is outdated — please remove it and re-add it from the product page.` };
      }
      if (option.status === "sold") return { ok: false, status: 409, error: `The selected option for "${product.name}" is sold out.` };
      if (option.label) displayLabel = `${product.name} — ${option.label}`;
      optionBasePrice = option.price_usd ?? null;
      serverPrice = option.price_usd ?? product.price_display_usd;
    } else {
      serverPrice = product.sale_price_usd ?? product.price_display_usd;
      if (product.status === "on_sale" && product.sale_price_usd != null) serverPrice = product.sale_price_usd;
    }

    // ── Campaign event price resolution ───────────────────────────────────
    const campaignCalcBase = optionBasePrice ?? product.price_display_usd;
    const originalServerPrice = serverPrice;
    let appliedCampaignEventId: string | null = null;
    let appliedAllowStack = true;
    {
      const nowIso = new Date().toISOString();
      const { data: campaignRows } = await supabase
        .from("campaign_event_products")
        .select(`
          event_price_usd,
          campaign_events (
            id, name, status, discount_type, discount_value,
            allow_coupon_stack, starts_at, ends_at
          )
        `)
        .eq("product_id", item.productId);

      let bestEventPrice: number | null = null;
      for (const row of campaignRows ?? []) {
        const ce = row.campaign_events as unknown as {
          id: string; name: string; status: string;
          discount_type: string | null; discount_value: number | null;
          allow_coupon_stack: boolean; starts_at: string | null; ends_at: string | null;
        } | null;
        if (!ce || ce.status !== "active") continue;
        if (ce.starts_at && ce.starts_at > nowIso) continue;
        if (ce.ends_at && ce.ends_at < nowIso) continue;

        let eventPrice: number | null = null;
        if (row.event_price_usd != null) eventPrice = Number(row.event_price_usd);
        else if (ce.discount_type === "percent" && ce.discount_value != null && campaignCalcBase != null) {
          eventPrice = campaignCalcBase * (1 - (ce.discount_value as number) / 100);
        } else if (ce.discount_type === "fixed" && ce.discount_value != null && campaignCalcBase != null) {
          eventPrice = campaignCalcBase - (ce.discount_value as number);
        }
        if (eventPrice == null || eventPrice <= 0) continue;
        if (bestEventPrice === null || eventPrice < bestEventPrice) {
          bestEventPrice = eventPrice;
          appliedCampaignEventId = ce.id;
          appliedAllowStack = ce.allow_coupon_stack;
        }
      }

      if (bestEventPrice !== null && originalServerPrice !== null && bestEventPrice < originalServerPrice) {
        serverPrice = bestEventPrice;
      } else {
        appliedCampaignEventId = null;
        appliedAllowStack = true;
      }
    }
    if (appliedCampaignEventId) {
      campaign.appliedCampaignEventIds.add(appliedCampaignEventId);
      campaign.anyCampaignEventApplied = true;
      if (!appliedAllowStack) campaign.allAppliedAllowStack = false;
    }

    if (serverPrice == null || serverPrice <= 0) {
      return { ok: false, status: 400, error: `"${product.name}" has no price set. Please contact us directly.` };
    }

    const fulfillmentType = item.fulfillmentType ?? (product.quick_ship ? "available_now" : "sourced_for_you");
    lines.push({
      item: { ...item, price: serverPrice, fulfillmentType },
      displayLabel,
      unitAmountCents: Math.round(serverPrice * 100),
      thumbnail: item.thumbnail ?? null,
    });
  }

  const fulfillmentTypes = new Set(lines.map((l) => l.item.fulfillmentType));
  if (fulfillmentTypes.size > 1) {
    return {
      ok: false,
      status: 400,
      error: "Ship Now and Sourced for You items require separate checkout because sourced items must first be confirmed with our overseas partner.",
    };
  }

  const validatedItems = lines.map((l) => l.item);
  return {
    ok: true,
    lines,
    validatedItems,
    itemsSubtotalCents: lines.reduce((s, l) => s + l.unitAmountCents, 0),
    campaign,
    verifiedReservationId,
  };
}

/**
 * Campaign-event stacking rules for an entered discount code (unchanged from
 * the legacy route). Returns an error message when the code may not be used.
 */
export async function checkCodeStacking(
  discountCode: string | undefined | null,
  validatedItems: { productId: string }[],
  campaign: CampaignState
): Promise<string | null> {
  if (!discountCode?.trim()) return null;
  const upperCode = discountCode.trim().toUpperCase();
  const { data: ceForCode } = await supabaseAdmin
    .from("campaign_events")
    .select("id, allow_coupon_stack")
    .eq("coupon_code", upperCode)
    .maybeSingle();

  if (ceForCode) {
    const { data: eligibleRows } = await supabaseAdmin
      .from("campaign_event_products")
      .select("product_id")
      .eq("campaign_id", ceForCode.id)
      .in("product_id", validatedItems.map((i) => i.productId));
    if (!eligibleRows || eligibleRows.length === 0) return "This code only applies to selected event items.";
    if (campaign.anyCampaignEventApplied && !ceForCode.allow_coupon_stack) return "Event pricing cannot be combined with this discount code.";
  } else if (campaign.anyCampaignEventApplied && !campaign.allAppliedAllowStack) {
    return "Event pricing cannot be combined with this discount code.";
  }
  return null;
}

/** Stripe metadata for applied campaign events (unchanged format). */
export function campaignMetadata(campaign: CampaignState): Record<string, string> {
  if (!campaign.anyCampaignEventApplied) return {};
  return {
    ce_applied: "1",
    ce_ids: [...campaign.appliedCampaignEventIds].slice(0, 5).join(","),
    ce_allow_stack: campaign.allAppliedAllowStack ? "1" : "0",
  };
}
