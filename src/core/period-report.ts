import { getModelPrice, type ModelPrice } from "../utils/model-pricing.js";
import { summarizeDiscoveredPeriod, type DiscoveredUsage, type DiscoveryCoverage } from "./period-discovery.js";
import { cacheCreationBuckets, totalTokens, type Provider, type UsageVector } from "./period-usage.js";

type Rate = { input: number; output: number; cacheRead?: number; cacheCreation?: number; cacheCreation5m?: number; cacheCreation1h?: number };
type ModelUsage = { provider: Provider; model: string; eventCount: number; usage: UsageVector };
export type EstimatedModel = ModelUsage & { currency: string; amount: string; ratesPerMillion: Rate };
export type UnpricedModel = ModelUsage & { reason: "unknown-model" | "invalid-price-table-entry" | "unavailable-cache-rate" | "unavailable-cache-ttl" | "unavailable-cache-ttl-rate" };
export interface PeriodReport {
  period: string; timeZone: string; estimateBasis: string; complete: boolean;
  attributedUsage: UsageVector; attributedTokens: number;
  pricedModels: EstimatedModel[]; pricedSubtotals: { currency: string; amount: string }[];
  unpricedModels: UnpricedModel[];
  pendingEvidence: { total: number; reasons: { reason: string; count: number }[] };
  coverage: DiscoveryCoverage;
}
const scale = 1_000_000n;
const amountScale = scale * scale;
function rateUnits(rate: unknown): bigint | undefined {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) return undefined;
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(rate.toString());
  return match ? BigInt(match[1]) * scale + BigInt((match[2] ?? "").padEnd(6, "0")) : undefined;
}
function amountString(value: bigint): string {
  const whole = value / amountScale;
  const fractional = (value % amountScale).toString().padStart(12, "0").replace(/0+$/, "");
  return fractional ? whole.toString() + "." + fractional : whole.toString();
}
function priceOne(model: ModelUsage): { priced: EstimatedModel; units: bigint } | { unpriced: UnpricedModel } {
  const price: ModelPrice | undefined = getModelPrice(model.model);
  if (!price || !Object.hasOwn(price, "inputPerMillion") || !Object.hasOwn(price, "outputPerMillion"))
    return { unpriced: { ...model, reason: "unknown-model" } };
  const input = rateUnits(price.inputPerMillion), output = rateUnits(price.outputPerMillion);
  const read = rateUnits(price.cacheReadPerMillion), creation = rateUnits(price.cacheWritePerMillion);
  if (input === undefined || output === undefined || !/^[A-Z]{3}$/.test(price.currency) ||
      (price.cacheReadPerMillion !== undefined && read === undefined) || (price.cacheWritePerMillion !== undefined && creation === undefined))
    return { unpriced: { ...model, reason: "invalid-price-table-entry" } };
  if ((model.usage.cacheRead > 0 && read === undefined) || (model.usage.cacheCreation > 0 && creation === undefined))
    return { unpriced: { ...model, reason: "unavailable-cache-rate" } };
  const { fiveMinute, oneHour, unknown } = cacheCreationBuckets(model.usage);
  const ratesPerMillion: Rate = { input: price.inputPerMillion, output: price.outputPerMillion, cacheRead: price.cacheReadPerMillion };
  let writes = 0n;
  // Apply the standard Claude API TTL multipliers to the bundled base
  // price, not to a live or assumed account price. Third-party model
  // identifiers do not establish the same duration-specific rates.
  // https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching
  const claudeTtl = model.provider === "claude" && model.model.startsWith("claude-");
  if (claudeTtl && model.usage.cacheCreation > 0) {
    if (unknown > 0) return { unpriced: { ...model, reason: "unavailable-cache-ttl" } };
    if (input * 5n % 4n !== 0n) return { unpriced: { ...model, reason: "invalid-price-table-entry" } };
    const rate5m = input * 5n / 4n, rate1h = input * 2n;
    writes = BigInt(fiveMinute) * rate5m + BigInt(oneHour) * rate1h;
    ratesPerMillion.cacheCreation5m = Number(rate5m) / Number(scale);
    ratesPerMillion.cacheCreation1h = Number(rate1h) / Number(scale);
  } else if (model.usage.cacheCreation > 0) {
    return { unpriced: { ...model, reason: "unavailable-cache-ttl-rate" } };
  } else {
    ratesPerMillion.cacheCreation = price.cacheWritePerMillion;
  }
  const units = BigInt(model.usage.input) * input + BigInt(model.usage.output) * output +
    BigInt(model.usage.cacheRead) * (read ?? 0n) + writes;
  return { priced: { ...model, currency: price.currency, amount: amountString(units), ratesPerMillion }, units };
}
export function makePeriodReport(discovered: DiscoveredUsage, period: string, timeZone: string): PeriodReport {
  const { summary, coverage } = summarizeDiscoveredPeriod(discovered, period, timeZone);
  const pricedModels: EstimatedModel[] = [], unpricedModels: UnpricedModel[] = [];
  const subtotals = new Map<string, bigint>();
  for (const row of summary.models) {
    const result = priceOne(row);
    if ("unpriced" in result) { unpricedModels.push(result.unpriced); continue; }
    pricedModels.push(result.priced);
    subtotals.set(result.priced.currency, (subtotals.get(result.priced.currency) ?? 0n) + result.units);
  }
  const counts = new Map<string, number>();
  for (const item of summary.unresolved) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
  return {
    period, timeZone, estimateBasis: "Bundled model-pricing table; standard Claude cache-write TTL multipliers; original currencies; no live rates or invoice reconciliation",
    complete: coverage.complete && unpricedModels.length === 0, attributedUsage: summary.total, attributedTokens: totalTokens(summary.total),
    pricedModels, pricedSubtotals: [...subtotals].sort(([a], [b]) => a.localeCompare(b)).map(([currency, units]) => ({ currency, amount: amountString(units) })),
    unpricedModels, pendingEvidence: { total: summary.unresolved.length, reasons: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => ({ reason, count })) }, coverage,
  };
}
const usageText = (v: UsageVector): string =>
  `total ${totalTokens(v)}; input ${v.input}; output ${v.output}; cache read ${v.cacheRead}; cache creation ${v.cacheCreation}` +
  (v.cacheCreation > 0 ? ` (5m ${cacheCreationBuckets(v).fiveMinute}; 1h ${cacheCreationBuckets(v).oneHour}; unknown ${cacheCreationBuckets(v).unknown})` : "") +
  `; reasoning subset ${v.reasoning}`;
function renderRows(report: PeriodReport): string[] {
  const c = report.coverage;
  return [
    `Period estimate: ${report.period} | ${report.timeZone}`,
    report.estimateBasis,
    report.complete ? "Complete within explicit evidence; not a complete bill" : "INCOMPLETE estimate; not a complete bill",
    "Attributed usage: " + usageText(report.attributedUsage),
    "", "Priced model estimates:",
    ...report.pricedModels.map(m => `${m.provider} ${JSON.stringify(m.model)} | ${usageText(m.usage)} | ${m.currency} ${m.amount}`),
    "", "Priced subtotals (not combined across currencies):",
    ...(report.pricedSubtotals.length ? report.pricedSubtotals.map(v => `${v.currency} ${v.amount}`) : ["None; no priced model subtotal established"]),
    "", "Unpriced models (no amount):",
    ...report.unpricedModels.map(m => `${m.provider} ${JSON.stringify(m.model)} | ${usageText(m.usage)} | ${m.reason}`),
    "", `Pending source/period evidence: ${report.pendingEvidence.total} (not allocated or summed into priced usage)`,
    ...report.pendingEvidence.reasons.map(v => `${v.reason}: ${v.count}`),
    "", `Coverage: scan ${c.scanComplete ? "complete" : "incomplete"}; attribution ${c.attributionComplete ? "complete" : "incomplete"}`,
    `Roots: ${c.rootCount}; sources: ${c.sourcesRead}; canonical: ${c.canonicalSources}; duplicates: ${c.exactDuplicateSources}; ambiguous: ${c.ambiguousSources}`,
    `Entries: ${c.entriesInspected}/${c.limits.maxEntries}; candidates: ${c.candidatesInspected}/${c.limits.maxFiles}; bytes read: ${c.bytesRead}/${c.limits.maxTotalBytes}`,
    `Per-file byte limit: ${c.limits.maxFileBytes}; depth limit: ${c.limits.maxDepth}`,
    ...c.issues.map(i => `${i.rootId}: ${i.reason}`),
  ];
}
export function renderPeriodText(report: PeriodReport): string { return renderRows(report).join("\n") + "\n"; }
function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
export function renderPeriodHtml(report: PeriodReport): string {
  return '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Period usage estimate</title><style>body{font:14px monospace;margin:2rem}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body><pre>' +
    escapeHtml(renderPeriodText(report)) + '</pre></body></html>\n';
}
