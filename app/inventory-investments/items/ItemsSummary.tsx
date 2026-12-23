import type { AgingReport, AggregateMetrics } from "@/lib/inventory-investments/metrics";
import { Card, Kpi, KpiGrid, fmtCents, fmtDays, fmtPct } from "../_components/ui";

/**
 * Totals for self-sourced individual items (every non-archived piece, not the
 * filtered table). Same engine and definitions as the Overview page.
 */
export function ItemsSummary({ agg, aging }: { agg: AggregateMetrics; aging: AgingReport }) {
  if (agg.itemsPurchased === 0) return null;
  const marginTone = agg.realizedGrossMarginPct === null ? null : agg.realizedGrossMarginPct >= 0 ? "good" : "bad";
  return (
    <Card title="Self-Sourced Items Summary">
      <KpiGrid cols={6}>
        <Kpi label="Items" value={agg.itemsPurchased} sub={`${agg.itemsSold} sold · ${aging.unsoldItems} unsold`} />
        <Kpi label="Unsold Items" value={aging.unsoldItems} sub={`${aging.unlistedCount} unlisted · ${aging.listedUnsoldCount} listed`} tone={aging.unlistedCount ? "warn" : null} />
        <Kpi label="Sell-Through" def="sell_through" value={fmtPct(agg.sellThroughPct, 0)} sub={`${agg.itemsSold} of ${agg.itemsPurchased} purchased`} />
        <Kpi label="Capital Invested" def="capital_invested" value={fmtCents(agg.capitalInvestedCents)} sub="landed cost, all items" />
        <Kpi label="Inventory Held" def="capital_held" value={fmtCents(agg.heldCapitalCents)} sub={`unlisted ${fmtCents(aging.unlistedCostCents)} · listed ${fmtCents(aging.listedUnsoldCostCents)}`} />
        <Kpi label="Days to Sell" def="days_to_sell" value={fmtDays(agg.medianDaysToSell)} sub={`median · avg ${fmtDays(agg.avgDaysToSell)}`} />

        <Kpi label="Total Revenue" def="merchandise_revenue" value={fmtCents(agg.realizedMerchandiseCents)} sub="merchandise, after discounts & refunds" tone="good" />
        <Kpi label="COGS" def="realized_cogs" value={fmtCents(agg.realizedCogsCents)} sub="landed cost of sold items" />
        <Kpi label="Gross Profit" def="realized_gross_profit" value={fmtCents(agg.realizedGrossProfitCents)} tone={agg.realizedGrossProfitCents >= 0 ? "good" : "bad"} sub="revenue − COGS" />
        <Kpi label="Profit Margin" value={fmtPct(agg.realizedGrossMarginPct)} tone={marginTone} sub={`median per item ${fmtPct(agg.medianInvestmentMarginPct, 0)}`} title="Gross profit ÷ revenue across all sold items (revenue-weighted, not an average of item margins)." />
        <Kpi label="Net Proceeds" def="net_proceeds" value={fmtCents(agg.netProceedsCents)} sub="after fees, ex. tax/shipping" />
        <Kpi label="Contribution" def="realized_contribution" value={fmtCents(agg.realizedContributionCents)} tone={agg.realizedContributionCents >= 0 ? "good" : "bad"} sub={`${fmtPct(agg.realizedContributionMarginPct)} · after selling exp.`} />

        <Kpi label="Capital Recovery" def="capital_recovery" value={fmtPct(agg.capitalRecoveryPct)} sub={`${fmtCents(agg.remainingToRecoverCents)} still to recover`} />
        <Kpi label="Projected Retail" def="projected_retail" value={fmtCents(agg.projectedRetailCents)} sub="unsold at current / planned price" />
        <Kpi label="Projected Contribution" def="projected_contribution" value={fmtCents(agg.projectedContributionCents)} sub="if all priced stock sells" />
        <Kpi label="Pending Selling Exp." value={fmtCents(agg.pendingSellingExpenseCents)} sub="est. for unsold items" />
        <Kpi label="Written Off" value={fmtCents(agg.writtenOffCents)} sub="damaged, lost, written off" tone={agg.writtenOffCents ? "bad" : null} />
        <Kpi label="Unlinked" value={agg.itemsUnlinked} sub="no product listing yet" tone={agg.itemsUnlinked ? "warn" : null} />
      </KpiGrid>
    </Card>
  );
}
