/**
 * Plain-English metric definitions — deterministic application content.
 *
 * One source for the KPI info tooltips AND for the definitions handed to
 * the AI analyst, so the explanation a user reads and the one the model
 * reasons from can never drift apart. Keep in step with the Methodology
 * card on the Analytics page and lib/inventory-investments/metrics.ts.
 */

import type { DataQualityIssueId } from "./data-quality";

export type MetricNature = "realized" | "projected" | "capital" | "duration" | "ratio" | "count";

export interface MetricDefinition {
  label: string;
  /** One sentence, no jargon. */
  plain: string;
  why: string;
  how: string;
  limitations?: string;
  nature: MetricNature;
  /** Data-quality issues that make this metric less reliable when present. */
  affectedBy: DataQualityIssueId[];
}

export const METRIC_DEFINITIONS = {
  capital_invested: {
    label: "Capital invested",
    plain: "Everything you paid to acquire inventory: purchase prices plus shipping, duties and other costs of getting it in hand.",
    why: "It's the money you need to earn back before inventory has paid for itself.",
    how: "Supplier batches: the batch total. Self-sourced: each piece's USD cost + its share of shared costs + capitalized item expenses.",
    limitations: "Travel costs aren't included here; trips show them separately. Selling expenses are never part of it.",
    nature: "capital",
    affectedBy: ["missing_acquisition_cost"],
  },
  merchandise_revenue: {
    label: "Merchandise revenue",
    plain: "What customers paid for the jade itself, after discounts and refunds.",
    why: "It's the sales income that actually comes from inventory.",
    how: "Each order's product revenue after discounts, minus refunds and chargebacks. Multi-item orders are split by each item's price.",
    limitations: "Excludes sales tax (owed to the state), shipping and insurance charges.",
    nature: "realized",
    affectedBy: ["incomplete_order_attribution"],
  },
  adjusted_merchandise_revenue: {
    label: "Adjusted merchandise revenue",
    plain: "The part of merchandise revenue that corresponds to each piece's preserved base selling price, leaving out the pricing buffer built into the listed price.",
    why: "It shows how inventory performed against the prices you intended, so the built-in buffer for fees and insurance doesn't flatter results.",
    how: "Each order line's merchandise revenue × its base selling price ÷ its retail price, both saved on the order when it was placed. Sales made before prices included a buffer count in full.",
    limitations: "A management metric, NOT accounting revenue: reported business revenue is merchandise revenue. Don't subtract actual fees or insurance from it — the excluded buffer already stands for them.",
    nature: "realized",
    affectedBy: ["incomplete_order_attribution"],
  },
  realized_pricing_buffer: {
    label: "Realized embedded pricing buffer",
    plain: "Merchandise revenue minus adjusted merchandise revenue: the share of what customers paid that came from the internal pricing buffer.",
    why: "Compared with actual processing and insurance costs it shows whether the buffer is too high or too low.",
    how: "Merchandise revenue − adjusted merchandise revenue.",
    limitations: "Not an expense and not a liability; any unused part is ordinary business proceeds.",
    nature: "realized",
    affectedBy: ["incomplete_order_attribution"],
  },
  adjusted_investment_recovery: {
    label: "Adjusted investment recovery",
    plain: "Adjusted merchandise revenue as a share of capital invested.",
    why: "It shows how much of an investment base-price sales have recovered, even before item costs are allocated.",
    how: "Adjusted merchandise revenue ÷ capital invested.",
    limitations: "Not a financial return: it ignores fees, selling expenses and the embedded buffer. Use realized contribution and ROI for actual performance.",
    nature: "ratio",
    affectedBy: ["incomplete_order_attribution", "missing_acquisition_cost"],
  },
  net_proceeds: {
    label: "Net sales proceeds",
    plain: "Merchandise revenue plus the transaction fee customers paid, minus the card processing fee you actually paid.",
    why: "It's the money from sales that goes toward paying back what you invested.",
    how: "Merchandise revenue + customer-paid transaction fees − actual processing fees ± chargebacks.",
    limitations: "Not profit, because it hasn't subtracted what the inventory cost. Excludes tax, shipping and insurance.",
    nature: "realized",
    affectedBy: ["incomplete_order_attribution"],
  },
  realized_cogs: {
    label: "Realized COGS",
    plain: "What the pieces you've sold cost you to acquire.",
    why: "Revenue only becomes profit after you subtract what the sold items cost.",
    how: "Sum of the allocated acquisition cost of every unit that is currently sold.",
    limitations: "If a batch's cost hasn't been allocated to its items, its sold items count as $0. COGS is then understated and margins look higher than they are.",
    nature: "realized",
    affectedBy: ["provisional_cost_allocation", "unallocated_supplier_cost", "missing_acquisition_cost"],
  },
  realized_gross_profit: {
    label: "Realized gross profit",
    plain: "Merchandise revenue minus what the sold pieces cost.",
    why: "It shows how much more you sold inventory for than you paid.",
    how: "Merchandise revenue − realized COGS.",
    limitations: "Before selling expenses, overhead and taxes. Overstated while batch costs are unallocated.",
    nature: "realized",
    affectedBy: ["provisional_cost_allocation", "unallocated_supplier_cost", "missing_acquisition_cost", "incomplete_order_attribution"],
  },
  gross_margin: {
    label: "Gross profit margin",
    plain: "Out of every $100 of merchandise sold, how much is left after the cost of the pieces.",
    why: "It lets you compare profitability across batches of different sizes.",
    how: "Realized gross profit ÷ merchandise revenue. Portfolio margins are revenue-weighted, not an average of percentages.",
    limitations: "Overstated while any sold item has no allocated cost.",
    nature: "ratio",
    affectedBy: ["provisional_cost_allocation", "unallocated_supplier_cost", "missing_acquisition_cost"],
  },
  realized_contribution: {
    label: "Realized contribution",
    plain: "What sold inventory has contributed after its own cost, fees and estimated selling expenses.",
    why: "It's the money inventory sales add toward running the business.",
    how: "Net proceeds − realized COGS − selling expenses of sold items − written-off cost.",
    limitations: "Not company net profit. Rent, software, ads, payroll and income tax aren't included.",
    nature: "realized",
    affectedBy: ["provisional_cost_allocation", "unallocated_supplier_cost", "missing_acquisition_cost", "missing_selling_expense"],
  },
  contribution_margin: {
    label: "Contribution margin",
    plain: "Out of every $100 of merchandise sold, how much contribution is left.",
    why: "It's a fuller picture than gross margin because fees and selling costs are included.",
    how: "Realized contribution ÷ merchandise revenue.",
    limitations: "Same caveats as contribution, and overstated while costs are unallocated.",
    nature: "ratio",
    affectedBy: ["provisional_cost_allocation", "unallocated_supplier_cost", "missing_selling_expense"],
  },
  capital_recovery: {
    label: "Capital recovery",
    plain: "How much of the money you invested has come back through sales.",
    why: "It answers \"has this inventory paid for itself yet?\"",
    how: "Cumulative net proceeds ÷ capital invested. 120% means every $100 invested has brought back $120.",
    limitations: "A portfolio can be over 100% while individual batches are still below it. That's normal, not an inconsistency. Recovery isn't profit and says nothing about cash on hand.",
    nature: "ratio",
    affectedBy: ["incomplete_order_attribution"],
  },
  recovery_surplus: {
    label: "Capital recovery surplus",
    plain: "How much more has come back from sales than was invested.",
    why: "Once positive, the original investment has been fully earned back.",
    how: "Net proceeds − capital invested (when positive).",
    limitations: "Not net profit, because overhead and taxes aren't included.",
    nature: "realized",
    affectedBy: ["incomplete_order_attribution"],
  },
  remaining_to_recover: {
    label: "Remaining capital to recover",
    plain: "How much of the invested money hasn't come back yet.",
    why: "It's capital still at risk in each investment.",
    how: "For each investment: capital invested − net proceeds, floored at $0. The portfolio figure adds the investments that aren't yet recovered.",
    limitations: "Recovered investments don't offset unrecovered ones here, so this can be above $0 even when portfolio recovery is over 100%.",
    nature: "capital",
    affectedBy: ["incomplete_order_attribution"],
  },
  inventory_at_cost: {
    label: "Inventory at cost (allocated)",
    plain: "The acquisition cost already assigned to pieces you still own.",
    why: "It's the part of unsold stock with a known per-item cost.",
    how: "Sum of allocated landed cost of unsold, not written-off units.",
    limitations: "Excludes batch cost not yet allocated to items. See total capital held.",
    nature: "capital",
    affectedBy: ["unallocated_supplier_cost"],
  },
  unallocated_cost: {
    label: "Unallocated acquisition cost",
    plain: "Money spent on a batch that hasn't been divided among its pieces yet.",
    why: "Until it's allocated, the cost of individual pieces (and COGS) is incomplete.",
    how: "Batch total − the sum of cost assigned to its items.",
    nature: "capital",
    affectedBy: [],
  },
  capital_held: {
    label: "Total capital held in inventory",
    plain: "What the stock you still own cost you, including batch cost not yet divided among pieces.",
    why: "It's money tied up in inventory that isn't available for other uses until the stock sells.",
    how: "Allocated cost of unsold units + the unsold share of unallocated batch cost (an equal per-item share, for reporting only).",
    limitations: "The unallocated share is an estimate until costs are allocated.",
    nature: "capital",
    affectedBy: ["unallocated_supplier_cost"],
  },
  roi: {
    label: "ROI",
    plain: "Contribution earned relative to the cost of what was sold.",
    why: "It shows how hard each dollar of sold inventory worked.",
    how: "Realized contribution ÷ (realized COGS + written-off cost).",
    limitations: "Inflated (or not assessable) while COGS is understated.",
    nature: "ratio",
    affectedBy: ["provisional_cost_allocation", "unallocated_supplier_cost", "missing_acquisition_cost"],
  },
  projected_retail: {
    label: "Projected retail value",
    plain: "What unsold, priced inventory would bring in at current or planned prices.",
    why: "It sizes the remaining sales opportunity.",
    how: "Sum of the current listing price (or planned retail) of unsold units that have a price.",
    limitations: "A projection, not money earned. Pieces with no price aren't counted.",
    nature: "projected",
    affectedBy: ["missing_retail_price"],
  },
  projected_contribution: {
    label: "Projected contribution",
    plain: "What unsold, priced inventory would add if it all sold at those prices.",
    why: "It estimates the upside still sitting in stock.",
    how: "Projected retail − allocated cost of those units − their estimated selling expenses.",
    limitations: "A projection. Overstated where cost isn't allocated yet, and it ignores discounts and unsold risk.",
    nature: "projected",
    affectedBy: ["unallocated_supplier_cost", "missing_retail_price"],
  },
  breakeven_purchase: {
    label: "Purchase → Break-Even",
    plain: "Days from paying for inventory until sales had paid it back.",
    why: "It measures how long your money was tied up.",
    how: "Days from purchase date to the first date cumulative net proceeds reached the investment. Only investments that broke even count.",
    limitations: "Investments still recovering are counted separately, never as 0 days.",
    nature: "duration",
    affectedBy: ["incomplete_order_attribution"],
  },
  breakeven_received: {
    label: "Received → Break-Even",
    plain: "Days from stock arriving until sales had paid it back.",
    why: "It's the operational speed you control (listing and selling), excluding shipping time.",
    how: "Days from received date to the same break-even date.",
    limitations: "Not assessable when the received date wasn't recorded. The purchase date is never used instead.",
    nature: "duration",
    affectedBy: ["missing_received_date"],
  },
  breakeven_listed: {
    label: "Listed → Break-Even",
    plain: "Days from the first listing until sales had paid back the investment.",
    why: "It shows selling speed once stock is actually for sale.",
    how: "Days from the first publish date of any item to the break-even date.",
    limitations: "Uses estimated listing dates where the publish time wasn't recorded.",
    nature: "duration",
    affectedBy: ["estimated_listing_date"],
  },
  days_to_sell: {
    label: "Days to sell",
    plain: "Typical days from purchase until a piece sold.",
    why: "Slow sellers tie up capital for longer.",
    how: "Purchase date → the sale that stands (a returned-then-resold piece counts once, at its resale). Median reported.",
    nature: "duration",
    affectedBy: ["incomplete_order_attribution"],
  },
  sell_through: {
    label: "Inventory sell-through",
    plain: "Share of everything purchased that has sold.",
    why: "It shows how much stock has turned into sales.",
    how: "Sold units ÷ purchased units.",
    limitations: "Low sell-through can mean slow listing as well as slow selling. Compare with listed sell-through.",
    nature: "ratio",
    affectedBy: ["unlinked_inventory", "unlisted_inventory"],
  },
  listed_sell_through: {
    label: "Listed inventory sell-through",
    plain: "Share of items that were actually listed and have sold.",
    why: "It separates real demand from listing backlog.",
    how: "Sold units that were listed ÷ units ever listed. Items sold without a listing are reported separately.",
    nature: "ratio",
    affectedBy: ["estimated_listing_date"],
  },
  listing_completion: {
    label: "Listing completion",
    plain: "Share of purchased items that have ever been published for sale.",
    why: "Items that aren't listed can't sell on the website.",
    how: "Units ever published ÷ units purchased.",
    nature: "ratio",
    affectedBy: ["unlinked_inventory"],
  },
  linking_completion: {
    label: "Product linking completion",
    plain: "Share of purchased items connected to a website product.",
    why: "Linking connects each piece's cost to its sales. Unlinked items can't report profit.",
    how: "Units linked to a product ÷ units purchased. Linking alone isn't publishing.",
    nature: "ratio",
    affectedBy: [],
  },
} satisfies Record<string, MetricDefinition>;

export type MetricId = keyof typeof METRIC_DEFINITIONS;

export function isMetricId(v: unknown): v is MetricId {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(METRIC_DEFINITIONS, v);
}
