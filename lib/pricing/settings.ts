/**
 * Server-side pricing settings — exchange rates and pricing buffers from the
 * single existing accounting_settings row (the same row the Inventory
 * Investments "Defaults" card edits). No second settings system.
 *
 * The client never reads this table directly: server components pass the
 * effective settings to /add and /edit as props, and server actions reload
 * them before saving, so a preview and a save always use the same numbers.
 */

import "server-only";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  DEFAULT_EXCHANGE_RATES,
  DEFAULT_PRICING_BUFFERS,
  validateBuffers,
  validateRate,
  type PricingSettings,
} from "./engine";

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function loadPricingSettings(): Promise<PricingSettings> {
  const full = await supabaseAdmin
    .from("accounting_settings")
    .select("vnd_per_usd, cny_per_usd, pricing_transaction_buffer_pct, pricing_insurance_buffer_pct, pricing_tax_processing_buffer_pct, pricing_contingency_buffer_pct")
    .limit(1)
    .maybeSingle();

  let row = (full.data ?? {}) as Record<string, unknown>;
  if (full.error) {
    // migration_140 not applied yet: the 3 migration_139 buffers still exist.
    const v139 = await supabaseAdmin
      .from("accounting_settings")
      .select("vnd_per_usd, cny_per_usd, pricing_transaction_buffer_pct, pricing_insurance_buffer_pct, pricing_tax_processing_buffer_pct")
      .limit(1)
      .maybeSingle();
    row = (v139.data ?? {}) as Record<string, unknown>;
  }
  if (full.error && !row.vnd_per_usd) {
    // migration_139 not applied yet — the rate columns (migration_134) still exist.
    const rates = await supabaseAdmin.from("accounting_settings").select("vnd_per_usd, cny_per_usd").limit(1).maybeSingle();
    row = (rates.data ?? {}) as Record<string, unknown>;
  }

  const vnd = num(row.vnd_per_usd);
  const cny = num(row.cny_per_usd);
  const rates = {
    vndPerUsd: vnd !== null && validateRate(vnd) === null ? vnd : DEFAULT_EXCHANGE_RATES.vndPerUsd,
    cnyPerUsd: cny !== null && validateRate(cny) === null ? cny : DEFAULT_EXCHANGE_RATES.cnyPerUsd,
  };

  const buffers = {
    transactionPct: num(row.pricing_transaction_buffer_pct) ?? DEFAULT_PRICING_BUFFERS.transactionPct,
    insurancePct: num(row.pricing_insurance_buffer_pct) ?? DEFAULT_PRICING_BUFFERS.insurancePct,
    taxProcessingPct: num(row.pricing_tax_processing_buffer_pct) ?? DEFAULT_PRICING_BUFFERS.taxProcessingPct,
    contingencyPct: num(row.pricing_contingency_buffer_pct) ?? DEFAULT_PRICING_BUFFERS.contingencyPct,
  };

  return {
    rates,
    buffers: validateBuffers(buffers).length === 0 ? buffers : { ...DEFAULT_PRICING_BUFFERS },
  };
}
