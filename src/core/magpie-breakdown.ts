import type { MagpiePeriodReport } from "./magpie-period.js";

interface GroupMetrics {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  reportedTokens: number;
  pricedSubtotalUsd: number;
  unpricedCalls: number;
}
type AgentRow = GroupMetrics & { agent: string };
type ModelRow = GroupMetrics & { provider: string; model: string };
type Reason = "missing-section" | "invalid-section" | "group-limit" |
  "invalid-aggregate" | "invalid-groups" | "redacted-identifiers" |
  "summary-mismatch" | "row-limit";

interface Section<T> {
  // "reported" never means verified row-level completeness.
  status: "reported" | "partial" | "unavailable";
  reasons: Reason[];
  rows?: T[];
  sourceGroups?: number;
  invalidGroups?: number;
  redactedGroups?: number;
  omittedRows?: number;
}
export interface MagpieBreakdown {
  agents: Section<AgentRow>;
  models: Section<ModelRow>;
}

type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const MAX_GROUPS = 1000;
const MAX_ROWS = 100;
const MAX_ID_LENGTH = 96;

// A model's public namespace is not an account path. Nested paths and
// arbitrary slash prefixes are withheld, rather than truncated or guessed.
const modelNamespaces = new Set([
  "anthropic", "openai", "google", "meta-llama", "mistralai", "deepseek",
  "deepseek-ai", "qwen", "moonshotai", "z-ai", "minimax", "microsoft",
  "nvidia", "cohere", "x-ai", "openrouter", "nousresearch", "perplexity",
]);
function safeSlug(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH ||
      !/^[a-z0-9][a-z0-9_-]*(?:\.[0-9][a-z0-9_-]*)*$/i.test(value) ||
      value.trim() !== value) return false;
  // Do not render plausible addresses, credentials or private-object IDs.
  return !/^(?:localhost|(?:\d{1,3}\.){3}\d{1,3})$/i.test(value) &&
    !/^(?:sk|pk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs]?|ak)[_-]/i.test(value) &&
    !/(?:^|[-_])(?:secret|token|credential|api[-_]?key|key|account|session)(?:[-_]|$)/i.test(value) &&
    !/^[a-z0-9]{24,}$/i.test(value);
}
function safeModel(value: unknown): value is string {
  if (safeSlug(value)) return true;
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH) return false;
  const [namespace, name, ...rest] = value.split("/");
  return rest.length === 0 && modelNamespaces.has(namespace.toLowerCase()) && safeSlug(name);
}
function recordId(value: unknown): value is string {
  // Used only to reject repeated API groups; never returned or formatted.
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    !/[\x00-\x1f\x7f]/.test(value);
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function money(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function parseMetrics(v: JsonObject): GroupMetrics | undefined {
  const { calls, input, output, cache_read, cache_write, reasoning, cost, unpriced } = v;
  if (!count(calls) || !count(input) || !count(output) || !count(cache_read) ||
      !count(cache_write) || !count(reasoning) || !money(cost) || !count(unpriced)) return;
  const reportedTokens = input + output + cache_read + cache_write;
  if (!count(reportedTokens)) return;
  return {
    calls, inputTokens: input, outputTokens: output, cacheReadTokens: cache_read,
    cacheWriteTokens: cache_write, reasoningTokens: reasoning, reportedTokens,
    pricedSubtotalUsd: cost, unpricedCalls: unpriced,
  };
}
const countFields = [
  "calls", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
  "reasoningTokens", "reportedTokens", "unpricedCalls",
] as const;
function zeroMetrics(): GroupMetrics {
  return {
    calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningTokens: 0, reportedTokens: 0,
    pricedSubtotalUsd: 0, unpricedCalls: 0,
  };
}
function addMetrics(a: GroupMetrics, b: GroupMetrics): boolean {
  for (const field of countFields) {
    const next = a[field] + b[field];
    if (!count(next)) return false;
    a[field] = next;
  }
  const subtotal = a.pricedSubtotalUsd + b.pricedSubtotalUsd;
  if (!money(subtotal)) return false;
  a.pricedSubtotalUsd = subtotal;
  return true;
}
function expectedMetrics(report: MagpiePeriodReport): GroupMetrics {
  const u = report.usage;
  return {
    calls: report.requests.total,
    inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens,
    cacheWriteTokens: u.cacheWriteTokens, reasoningTokens: u.reasoningTokens, reportedTokens: u.reportedTokens,
    pricedSubtotalUsd: report.pricedSubtotalUsd, unpricedCalls: report.unpricedCalls,
  };
}
function matchesSummary(total: GroupMetrics, expected: GroupMetrics): boolean {
  // Sum order can differ from the gateway's float64 price sum. This is only
  // a discrepancy flag; the root subtotal is never replaced by this sum.
  const tolerance = Math.max(1e-12, Math.abs(expected.pricedSubtotalUsd) * 1e-10);
  return countFields.every(field => total[field] === expected[field]) &&
    Math.abs(total.pricedSubtotalUsd - expected.pricedSubtotalUsd) <= tolerance;
}
function section<T extends GroupMetrics>(
  data: unknown, expected: GroupMetrics,
  classify: (v: JsonObject, metrics: GroupMetrics) => { key: string; row: T } | undefined,
): Section<T> {
  if (data === undefined) return { status: "unavailable", reasons: ["missing-section"] };
  if (!Array.isArray(data)) return { status: "unavailable", reasons: ["invalid-section"] };
  if (data.length > MAX_GROUPS) return { status: "unavailable", reasons: ["group-limit"] };

  const identities = new Map<string, number>();
  for (const v of data) {
    if (isObject(v) && recordId(v.id)) identities.set(v.id, (identities.get(v.id) ?? 0) + 1);
  }
  let invalidGroups = 0;
  let redactedGroups = 0;
  const groups = new Map<string, T>();
  const total = zeroMetrics();
  for (const v of data) {
    // Duplicate IDs are ambiguous: omit all copies, not just later copies.
    if (!isObject(v) || !recordId(v.id) || identities.get(v.id) !== 1) {
      invalidGroups++;
      continue;
    }
    const metrics = parseMetrics(v);
    if (!metrics) {
      invalidGroups++;
      continue;
    }
    const labelled = classify(v, metrics);
    if (!labelled) {
      redactedGroups++;
      continue;
    }
    if (!addMetrics(total, metrics)) return { status: "unavailable", reasons: ["invalid-aggregate"] };
    const existing = groups.get(labelled.key);
    if (existing) {
      if (!addMetrics(existing, metrics)) return { status: "unavailable", reasons: ["invalid-aggregate"] };
    } else {
      groups.set(labelled.key, labelled.row);
    }
  }

  const reasons: Reason[] = [];
  if (invalidGroups) reasons.push("invalid-groups");
  if (redactedGroups) reasons.push("redacted-identifiers");
  // Missing groups can look like an empty array. A nonzero report cannot
  // be represented by that, nor may contradictory totals be called complete.
  if (!invalidGroups && !redactedGroups && !matchesSummary(total, expected)) reasons.push("summary-mismatch");
  const rows = [...groups.values()].sort((a, b) => b.reportedTokens - a.reportedTokens || b.calls - a.calls);
  const omittedRows = Math.max(0, rows.length - MAX_ROWS);
  if (omittedRows) reasons.push("row-limit");
  return {
    status: reasons.length ? "partial" : "reported", reasons, rows: rows.slice(0, MAX_ROWS),
    sourceGroups: data.length, invalidGroups, redactedGroups, omittedRows,
  };
}

export function parseMagpieBreakdown(value: JsonObject, report: MagpiePeriodReport): MagpieBreakdown {
  const expected = expectedMetrics(report);
  return {
    agents: section(value.agents, expected, (v, metrics) =>
      safeSlug(v.id) ? { key: v.id, row: { agent: v.id, ...metrics } } : undefined),
    models: section(value.models, expected, (v, metrics) => {
      // Group.id can contain a router or host; name and sub can contain
      // display/account information. Provider and Model are the documented
      // grouping fields (Model is the picked model for recognized routers).
      if (!safeSlug(v.provider) || !safeModel(v.model)) return;
      const key = JSON.stringify([v.provider, v.model]);
      return { key, row: { provider: v.provider, model: v.model, ...metrics } };
    }),
  };
}

export function renderMagpieBreakdown(breakdown: MagpieBreakdown): string[] {
  function lines<T extends GroupMetrics>(title: string, part: Section<T>, label: (row: T) => string): string[] {
    return [
      title + " — " + part.status,
      ...(part.reasons.length ? ["Gaps: " + part.reasons.join(", ")] : []),
      ...(part.rows ?? []).map(row =>
        label(row) + " | calls " + row.calls +
        " | tokens " + row.reportedTokens +
        " (input " + row.inputTokens + ", output " + row.outputTokens +
        ", cache read " + row.cacheReadTokens + ", cache write " + row.cacheWriteTokens + ")" +
        " | priced subtotal USD " + row.pricedSubtotalUsd + " | unpriced " + row.unpricedCalls),
      ...(part.omittedRows ? ["Omitted rows: " + part.omittedRows] : []),
      ...(part.invalidGroups ? ["Invalid groups: " + part.invalidGroups] : []),
      ...(part.redactedGroups ? ["Withheld identifiers: " + part.redactedGroups] : []),
    ];
  }
  return [
    "Breakdowns are separate views of the gateway estimate; do not add them together.",
    ...lines("By agent", breakdown.agents, row => row.agent),
    ...lines("By provider/model (Magpie grouping)", breakdown.models, row => row.provider + " / " + row.model),
  ];
}
