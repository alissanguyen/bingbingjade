/**
 * Parse pasted spreadsheet data or an uploaded CSV into bulk-entry rows.
 * Accepts tab-separated (copy from Excel / Google Sheets) or RFC 4180 CSV
 * with quoted fields. The first row must be a header; columns are matched
 * by name (case/spacing-insensitive, with a few friendly aliases), so the
 * order doesn't matter and unknown columns are ignored.
 */

export const IMPORT_COLUMNS = [
  "item_name", "category", "purchase_price_original", "purchase_currency", "exchange_rate", "actual_usd_cost",
  "acquisition_expense_usd", "purchase_date", "received_date", "vendor", "country", "planned_retail_price_usd",
  "certificate_id", "notes", "product_public_id",
] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

const ALIASES: Record<string, ImportColumn> = {
  name: "item_name", item: "item_name", description: "item_name", itemname: "item_name",
  price: "purchase_price_original", purchaseprice: "purchase_price_original", cost: "purchase_price_original", amount: "purchase_price_original", originalamount: "purchase_price_original",
  currency: "purchase_currency",
  rate: "exchange_rate", fx: "exchange_rate", exchangerate: "exchange_rate",
  usd: "actual_usd_cost", actualusd: "actual_usd_cost", usdpaid: "actual_usd_cost",
  expense: "acquisition_expense_usd", expenses: "acquisition_expense_usd", extraexpense: "acquisition_expense_usd", acquisitionexpense: "acquisition_expense_usd",
  date: "purchase_date", purchased: "purchase_date", received: "received_date",
  market: "vendor", seller: "vendor",
  retail: "planned_retail_price_usd", plannedretail: "planned_retail_price_usd", retailprice: "planned_retail_price_usd", plannedprice: "planned_retail_price_usd",
  certificate: "certificate_id", cert: "certificate_id", certificateno: "certificate_id", certificatenumber: "certificate_id",
  note: "notes", product: "product_public_id", productid: "product_public_id", publicid: "product_public_id",
};

function normalizeHeader(h: string): ImportColumn | null {
  const k = h.toLowerCase().replace(/^﻿/, "").replace(/[^a-z0-9]/g, "");
  const direct = IMPORT_COLUMNS.find((c) => c.replace(/_/g, "") === k);
  return direct ?? ALIASES[k] ?? null;
}

/** Split text into a grid. Detects tab vs comma from the header line. */
export function parseGrid(text: string): string[][] {
  const src = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const firstLine = src.split("\n", 1)[0] ?? "";
  const delim = firstLine.includes("\t") ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === delim) {
      row.push(field); field = "";
    } else if (ch === "\n") {
      row.push(field); rows.push(row); row = []; field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export interface ParsedImport {
  rows: Partial<Record<ImportColumn, string>>[];
  unknownColumns: string[];
  missingRequired: string[];
}

export function parseImport(text: string): ParsedImport {
  const grid = parseGrid(text);
  if (grid.length === 0) return { rows: [], unknownColumns: [], missingRequired: ["item_name", "purchase_price_original"] };
  const header = grid[0].map((h) => h.trim());
  const mapped = header.map(normalizeHeader);
  const unknownColumns = header.filter((_, i) => !mapped[i] && header[i] !== "");
  const missingRequired = (["item_name", "purchase_price_original"] as const).filter((c) => !mapped.includes(c));
  const rows = grid.slice(1).map((cells) => {
    const r: Partial<Record<ImportColumn, string>> = {};
    mapped.forEach((col, i) => {
      if (!col) return;
      let v = (cells[i] ?? "").trim();
      // Undo the formula-injection guard our own exports add.
      if (v.startsWith("'") && /^'[=+\-@]/.test(v)) v = v.slice(1);
      if (v !== "") r[col] = col === "purchase_currency" ? v.toUpperCase() : v;
    });
    return r;
  });
  return { rows, unknownColumns, missingRequired };
}
