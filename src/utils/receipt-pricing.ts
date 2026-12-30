import type { CcusageSession } from "../types/ccusage.js";
import type { DailySummary } from "../types/daily.js";
import type { CostStatus } from "../types/transcript.js";
import { formatCurrency } from "./formatting.js";
import { getCurrencySymbol } from "./model-pricing.js";

type PricingStatus = { costStatus?: CostStatus };
export type PriceRow = { label: string; value: string };

/** Undefined means fully priced; partial keeps known portions and unknown evidence. */
export function combinedCostStatus(
  parts: PricingStatus[],
): CostStatus | undefined {
  if (!parts.some((p) => p.costStatus)) return undefined;
  return parts.every((p) => p.costStatus === "unpriced")
    ? "unpriced"
    : "partial";
}

export function modelCostLabel(
  status: CostStatus | undefined,
  amount: number,
  symbol: string,
) {
  if (status === "unpriced") return "Unpriced";
  const known = formatCurrency(amount, symbol);
  return status === "partial" ? `${known} + unpriced` : known;
}

/** Single-session receipts do not convert currency. Do not sum different native currencies. */
export function sessionPricedSubtotals(session: CcusageSession) {
  const subtotals: Record<string, number> = {};
  for (const model of session.modelBreakdowns ?? []) {
    if (model.costStatus === "unpriced") continue;
    const symbol = getCurrencySymbol(model.modelName);
    subtotals[symbol] = (subtotals[symbol] ?? 0) + model.cost;
  }
  return subtotals;
}

export function sessionPriceRows(
  session: CcusageSession,
  legacySymbol = getCurrencySymbol(
    session.modelBreakdowns?.[0]?.modelName ?? "",
  ),
): PriceRow[] {
  const status =
    session.costStatus ?? combinedCostStatus(session.modelBreakdowns ?? []);
  if (!status)
    return [
      {
        label: "TOTAL",
        value: formatCurrency(session.totalCost, legacySymbol),
      },
    ];
  if (status === "unpriced") return [{ label: "ESTIMATE", value: "Unpriced" }];
  return [
    ...Object.entries(sessionPricedSubtotals(session)).map(
      ([symbol, amount]) => ({
        label: "PRICED SUBTOTAL",
        value: formatCurrency(amount, symbol),
      }),
    ),
    { label: "UNPRICED USAGE", value: "Excluded" },
  ];
}

export function periodPriceRows(summary: DailySummary): PriceRow[] {
  const status =
    summary.costStatus ?? combinedCostStatus(summary.modelSummaries);
  if (status === "unpriced") return [{ label: "ESTIMATE", value: "Unpriced" }];
  if (!status)
    return [
      { label: "TOTAL", value: formatCurrency(summary.totalCostCNY, "¥") },
    ];
  return [
    {
      label: "PRICED SUBTOTAL",
      value: formatCurrency(summary.totalCostCNY, "¥"),
    },
    { label: "UNPRICED USAGE", value: "Excluded" },
  ];
}

export function periodPriceLabel(summary: DailySummary) {
  const rows = periodPriceRows(summary);
  if (rows[0].label === "TOTAL") return `${rows[0].value} total`;
  return rows
    .map((row) => `${row.label.toLowerCase()}: ${row.value}`)
    .join("; ");
}
