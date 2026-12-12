/**
 * GET /api/admin/pricing/buffer-performance?days=30|60|90  or  ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * Realized embedded pricing buffer vs the actual processing fees and
 * insurance expense it is meant to cover, for money events dated in the
 * period (Pacific time). Built on the Sales & Tax report rows, so only
 * captured money counts — authorized-but-uncaptured orders never do — and
 * Stripe fees are the actual balance-transaction fees where synced.
 * Read-only.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { generateReport } from "@/lib/sales-report/load";
import { addDays, endOfDayPacificMs, startOfDayPacificMs, todayPacific } from "@/lib/sales-report/dates";
import { computeBufferPerformance, type BufferOrderLine } from "@/lib/pricing/line-revenue";
import { toCents, type Cents } from "@/lib/inventory-investments/money";
import { loadPricingSettings } from "@/lib/pricing/settings";
import { totalBufferPct } from "@/lib/pricing/engine";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!isAdmin(session)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const sp = req.nextUrl.searchParams;
  const today = todayPacific();
  let from: string;
  let to = today;
  if (sp.get("from") || sp.get("to")) {
    from = sp.get("from") ?? "";
    to = sp.get("to") ?? today;
    if (!YMD.test(from) || !YMD.test(to) || from > to) return NextResponse.json({ error: "Use from/to as YYYY-MM-DD, from ≤ to." }, { status: 400 });
  } else {
    const days = Number(sp.get("days") ?? 30);
    if (![30, 60, 90].includes(days)) return NextResponse.json({ error: "days must be 30, 60 or 90." }, { status: 400 });
    from = addDays(today, -(days - 1));
  }
  const fromMs = startOfDayPacificMs(from);
  const toMs = endOfDayPacificMs(to);

  const [report, settings] = await Promise.all([generateReport(), loadPricingSettings()]);
  const rows = report.rows.filter((r) => {
    if (!r.transactionDate) return false;
    const t = new Date(r.transactionDate).getTime();
    return t >= fromMs && t <= toMs;
  });
  const orderIds = [...new Set(rows.map((r) => r.orderId).filter((x): x is string => !!x))];

  const linesByOrder = new Map<string, BufferOrderLine[]>();
  const insuranceByOrder = new Map<string, Cents | null>();
  let snapshotsAvailable = true;
  for (let i = 0; i < orderIds.length; i += 200) {
    const ids = orderIds.slice(i, i + 200);
    let lines = await supabaseAdmin.from("order_items")
      .select("order_id, line_total, price_usd, quantity, pricing_retail_price_usd, pricing_base_price_usd, pricing_basis")
      .in("order_id", ids);
    if (lines.error) {
      snapshotsAvailable = false; // migration_140 not applied: every line counts as no-buffer
      lines = await supabaseAdmin.from("order_items").select("order_id, line_total, price_usd, quantity").in("order_id", ids) as typeof lines;
    }
    for (const l of (lines.data ?? []) as BufferOrderLine[]) {
      const list = linesByOrder.get(l.order_id);
      if (list) list.push(l); else linesByOrder.set(l.order_id, [l]);
    }
    const ins = await supabaseAdmin.from("order_fulfillment_costs").select("order_id, business_shipping_insurance_cost_usd").in("order_id", ids);
    for (const r of (ins.data ?? []) as { order_id: string; business_shipping_insurance_cost_usd: number | string | null }[]) {
      insuranceByOrder.set(r.order_id, toCents(r.business_shipping_insurance_cost_usd));
    }
  }

  const performance = computeBufferPerformance(rows, linesByOrder, insuranceByOrder);
  return NextResponse.json({
    from,
    to,
    configuredBufferPct: totalBufferPct(settings.buffers),
    buffers: settings.buffers,
    snapshotsAvailable,
    performance,
  });
}
