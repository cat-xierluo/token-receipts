/**
 * Read aggregated usage from the magpie CLI.
 *
 * `magpie usage <span> --csv` emits one row per request. We stream the rows
 * instead of buffering them, because a 30-day span can be hundreds of
 * thousands of requests.
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { parseCsvLine } from "../utils/csv.js";

export type MagpieSpan = "today" | "7d" | "30d";
export type MagpieSource = "gateway" | "direct" | "reported" | "unknown";
export type MagpieModelBasis = "served" | "recorded" | "requested" | "unknown";

export interface MagpieModelUsage {
  provider: string | null; // provider label from CSV, not host/session metadata
  model: string;
  modelBasis: MagpieModelBasis;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  costUsd: number;
  credits: number;
  pricedRows: number;
  unpricedRows: number;
  creditedRows: number;
}

export interface MagpieAgentUsage {
  agent: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  costUsd: number;
  credits: number;
  pricedRows: number;
  unpricedRows: number;
  creditedRows: number;
  models: MagpieModelUsage[];
}

export interface MagpieSourceUsage extends UsageAccumulator {
  source: MagpieSource;
  handedOnAttempts: number;
}

const TOKEN_COUNT_COLUMNS = {
  inputTokens: "input_tokens",
  outputTokens: "output_tokens",
  cacheWriteTokens: "cache_write_tokens",
  cacheReadTokens: "cache_read_tokens",
  reasoningTokens: "reasoning_tokens",
} as const;
export type MagpieTokenMetric = keyof typeof TOKEN_COUNT_COLUMNS;
type TokenUnknownRows = Record<MagpieTokenMetric, number>;

export interface MagpieBill {
  span: MagpieSpan;
  from: string | null;
  to: string | null;
  totalCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  // Counts are observed subtotals when their respective CSV cells are missing.
  tokenUnknownRows: TokenUnknownRows;
  totalCostUsd: number;
  totalCredits: number;
  unpricedCalls: number; // rows without a USD amount, not necessarily final requests
  pricedRows: number;
  creditedRows: number;
  failedCalls: number;
  canceledCalls: number;
  retriedCalls: number;
  handedOnAttempts: number;
  rejectedCalls: number;
  unknownOutcomeCalls: number;
  legacyOutcomeColumns: boolean;
  sourceColumnPresent: boolean;
  sources: MagpieSourceUsage[];
  agents: MagpieAgentUsage[];
}

const sourceOrder: MagpieSource[] = ["gateway", "direct", "reported", "unknown"];

// The current ledger CSV uses these wire values. A missing column is not
// the same thing as an explicitly empty gateway source cell.
const sourceOf = (value: string | undefined): MagpieSource =>
  value === "" ? "gateway"
  : value === "log" ? "direct"
  : value === "reported" ? "reported"
  : "unknown";

const nonblank = (value: string | undefined): string | null =>
  value !== undefined && value.trim() !== "" ? value : null;

type LabelKind = "Agent" | "供应商" | "型号";

// Only documented public model namespaces may contain one slash in a
// displayed identifier; all other relative paths get a neutral label.
// OpenRouter model author/slug examples and Magpie's models/gemini names.
const publicModelNamespaces = new Set(["models", "openai", "anthropic", "google", "meta-llama", "deepseek"]);
const safeModelNamespace = (raw: string): boolean => {
  if (!raw.includes("/")) return true;
  const parts = raw.split("/");
  return parts.length === 2 && publicModelNamespaces.has(parts[0].toLowerCase())
    && /^[\p{L}\p{N}]/u.test(parts[1]);
};

// Keep exact raw grouping keys in memory. Render bounded identifier labels,
// replacing endpoint, account, control and credential-shaped text with a
// neutral display name that preserves distinct grouping.
function makeLabels() {
  const counters: Record<LabelKind, number> = { Agent: 0, "供应商": 0, "型号": 0 };
  const hidden = new Map<string, string>();
  const safeChars: Record<LabelKind, RegExp> = {
    Agent: /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+-]*$/u,
    "供应商": /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]*$/u,
    "型号": /^[\p{L}\p{N}@][\p{L}\p{N}\p{M} ._:/@+\-[\]]*$/u,
  };
  const max: Record<LabelKind, number> = { Agent: 36, "供应商": 34, "型号": 48 };
  return (kind: LabelKind, raw: string): string => {
    const key = JSON.stringify([kind, raw]);
    const prior = hidden.get(key);
    if (prior) return prior;
    const sensitive = raw.length > 256 || /:\/\/|(?:^|[\/: ._-])(?:sk[-_]|(?:api[-_]?key|access[-_]?token|key|token|secret|password|credential|account)(?:[-_:. ]|$)|bearer[ _-]|ghp_|xox[bp]-)|\S+@\S+\.\S+|^(?:[A-Za-z]:|[.~/\\])|(?:^|\/)\.\.?\//i.test(raw)
      || /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?::\d+)?(?:\/|$)/.test(raw)
      || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/|$)/.test(raw)
      || /(?:^|\/)(?:Users|home|tmp|private|var|etc|mnt|workspace)\//i.test(raw)
      || /\.(?:jsonl?|ya?ml|toml|env|pem|key|cert|docx|pdf|txt|log|sqlite|db)$/i.test(raw)
      || /^[a-f0-9]{24,}$/i.test(raw)
      || (kind === "供应商" && raw === "未知供应商")
      || (kind === "型号" && raw === "未知型号")
      || (kind === "Agent" && raw === "未知 Agent")
      || (kind === "型号" && !safeModelNamespace(raw))
      || !safeChars[kind].test(raw);
    const points = sensitive ? [] : Array.from(raw);
    if (!sensitive && points.length <= max[kind]) return raw;
    const suffix = "#" + ++counters[kind];
    const label = sensitive ? kind + suffix + "（隐藏）"
      : points.slice(0, Math.max(1, max[kind] - suffix.length - 1)).join("") + "…" + suffix;
    hidden.set(key, label);
    return label;
  };
}

const MAGPIE_TIMEOUT_MS = 180_000;
function localDate(instant: Date): string {
  const year = instant.getFullYear();
  if (year < 1 || year > 9999) throw new Error("Invalid local CSV date");
  const pad = (value: number) => String(value).padStart(2, "0");
  return String(year).padStart(4, "0") + "-" + pad(instant.getMonth() + 1) + "-" + pad(instant.getDate());
}

/**
 * Magpie's CSV writer emits RFC 3339 timestamps with an offset. A missing
 * or malformed timestamp must invalidate the bill, not add an undated cost
 * or let JS normalize an impossible Gregorian date into a different day.
 * The pinned Go writer uses time.RFC3339 at second precision (no leap-second
 * or fractional-second representation).
 */
function parseMagpieTime(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || match[0] !== value) throw new Error("Invalid CSV time");
  const [year, month, day] = match.slice(1, 4).map(Number);
  const days = month === 2
    ? (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28)
    : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days) {
    throw new Error("Invalid CSV time");
  }
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) throw new Error("Invalid CSV time");
  return instant;
}

// The CLI's numeric cells are decimal numbers, with exponent notation
// permitted. Missing optional metrics remain zero; malformed present values
// must not silently become zero or a parsed prefix.
const toNumber = (value: string | undefined, integer = false): number => {
  const raw = value?.trim();
  if (!raw) return 0;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) {
    throw new Error("Invalid numeric CSV field");
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || (integer && (!Number.isSafeInteger(parsed) || parsed < 0))) {
    throw new Error("Invalid numeric CSV field");
  }
  return parsed;
};

const checkedSum = (left: number, right: number, integer = false): number => {
  const sum = left + right;
  if (!Number.isFinite(sum) || (integer && !Number.isSafeInteger(sum))) {
    throw new Error("CSV aggregate out of range");
  }
  return sum;
};

interface UsageAccumulator {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  costUsd: number;
  credits: number;
  pricedRows: number;
  unpricedRows: number;
  creditedRows: number;
}

const emptyAccumulator = (): UsageAccumulator => ({
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheWriteTokens: 0,
  cacheReadTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
  credits: 0,
  pricedRows: 0,
  unpricedRows: 0,
  creditedRows: 0,
});

const flag = (value: string | undefined): boolean | undefined => {
  if (value === undefined) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error("Invalid boolean CSV field");
};

interface BillingRow {
  usage: UsageAccumulator;
  handedOn: boolean;
  rejected: boolean;
  outcome: "answered" | "failed" | "canceled" | "unknown";
  retried: boolean;
}

// Parse even failed or locally rejected rows before deciding how they count.
// A valid cost is the amount Magpie exported; a blank is not a zero price.
const parseBillingRow = (row: Record<string, string>): BillingRow => {
  const handedOn = flag(row.handed_on) ?? false;
  const rejected = flag(row.rejected) ?? false;
  const failed = flag(row.error);
  if (row.status !== undefined && !row.status.trim()) throw new Error("Missing CSV status");
  const status = row.status === undefined ? undefined : toNumber(row.status, true);
  const tries = toNumber(row.tries, true);
  if (handedOn && rejected || failed === false && status !== undefined && status >= 400 && status !== 499) {
    throw new Error("Inconsistent CSV outcome");
  }
  // In the current export the error flag already distinguishes cancellations
  // from errors, including status 499. Older schemas may lack that flag.
  const outcome: BillingRow["outcome"] =
    status === 499 && failed === false ? "canceled"
    : failed === true || status !== undefined && status >= 400 && status !== 499 ? "failed"
    : status === 499 || status === undefined || failed === undefined && status === 0 ? "unknown"
    : "answered";
  const costRaw = row.cost_usd.trim();
  const creditsRaw = (row.credits ?? "").trim();
  return {
    usage: {
      calls: !handedOn && !rejected ? 1 : 0,
      inputTokens: toNumber(row.input_tokens, true),
      outputTokens: toNumber(row.output_tokens, true),
      cacheWriteTokens: toNumber(row.cache_write_tokens, true),
      cacheReadTokens: toNumber(row.cache_read_tokens, true),
      reasoningTokens: toNumber(row.reasoning_tokens, true),
      costUsd: toNumber(costRaw),
      credits: toNumber(creditsRaw),
      pricedRows: costRaw ? 1 : 0,
      unpricedRows: costRaw ? 0 : 1,
      creditedRows: creditsRaw ? 1 : 0,
    },
    handedOn,
    rejected,
    outcome,
    retried: !handedOn && !rejected && outcome === "answered" && tries > 1,
  };
};

const addRow = (target: UsageAccumulator, usage: UsageAccumulator): void => {
  for (const name of ["calls", "inputTokens", "outputTokens", "cacheWriteTokens", "cacheReadTokens",
    "reasoningTokens", "pricedRows", "unpricedRows", "creditedRows"] as const) {
    target[name] = checkedSum(target[name], usage[name], true);
  }
  target.costUsd = checkedSum(target.costUsd, usage.costUsd);
  target.credits = checkedSum(target.credits, usage.credits);
};

const finalizeAgent = (
  agent: string,
  accumulator: UsageAccumulator,
  models: Map<string, MagpieModelUsage>,
): MagpieAgentUsage => ({
  agent,
  ...accumulator,
  models: [...models.values()].sort(
    (a, b) => b.costUsd - a.costUsd || b.calls - a.calls,
  ),
});

/**
 * Run `magpie usage <span> --csv` and aggregate it into a bill.
 */
export async function fetchMagpieBill(span: MagpieSpan): Promise<MagpieBill> {
  return new Promise<MagpieBill>((resolve, reject) => {
    const totals = emptyAccumulator();
    const tokenUnknownRows: TokenUnknownRows = {
      inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, reasoningTokens: 0,
    };

    const agents = new Map<string | null, UsageAccumulator>();
    const modelsByAgent = new Map<string | null, Map<string, MagpieModelUsage>>();
    const sourceBuckets = new Map<MagpieSource, MagpieSourceUsage>();
    const safeLabel = makeLabels();
    let failedCalls = 0;
    let canceledCalls = 0;
    let retriedCalls = 0;
    let handedOnAttempts = 0;
    let rejectedCalls = 0;
    let unknownOutcomeCalls = 0;
    let legacyOutcomeColumns = false;
    let sourceColumnPresent = false;
    let header: string[] | null = null;
    let columnIndex: Record<string, number> = {};
    let from: string | null = null;
    let to: string | null = null;
    let fromInstant: Date | null = null;
    let toInstant: Date | null = null;

    const child = spawn("magpie", ["usage", span, "--csv"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    if (!child.stdout) {
      reject(new Error("magpie usage produced no stdout"));
      return;
    }

    child.stderr?.resume();

    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(`magpie usage timed out after ${MAGPIE_TIMEOUT_MS / 1000}s`),
      );
    }, MAGPIE_TIMEOUT_MS);

    const lines = createInterface({
      input: child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });

    let record = "";
    let quoted = false;
    let invalid = false;
    lines.on("line", (line) => {
      if (invalid) return;
      if (record) line = `${record}\n${line}`;
      if (!line.trim()) return;
      const newText = record ? line.slice(record.length + 1) : line;
      for (const character of newText) {
        if (character === '"') quoted = !quoted;
      }
      if (quoted) {
        record = line;
        return;
      }
      record = "";

      let cells: string[];
      try {
        cells = parseCsvLine(line);
      } catch {
        invalid = true;
        return;
      }
      if (!header) {
        header = cells;
        invalid = new Set(cells).size !== cells.length || !["time", "agent", "model", "cost_usd"].every(
          (column) => header?.includes(column),
        );
        legacyOutcomeColumns = !["status", "error", "handed_on", "rejected", "tries", "error_type"].every(
          (column) => header?.includes(column),
        );
        sourceColumnPresent = header.includes("source");
        columnIndex = Object.fromEntries(
          cells.map((name, index) => [name, index]),
        );
        return;
      }
      if (cells.length !== header.length) {
        invalid = true;
        return;
      }

      const row: Record<string, string> = Object.create(null);
      for (const [name, index] of Object.entries(columnIndex)) {
        row[name] = cells[index] ?? "";
      }

      try {
        const instant = parseMagpieTime(row.time);
        const date = localDate(instant);
        // Observed local date bounds, not the gateway's configured calendar
        // boundaries. Validate time for every row, including rejected attempts.
        if (!fromInstant || instant < fromInstant) {
          fromInstant = instant;
          from = date;
        }
        if (!toInstant || instant > toInstant) {
          toInstant = instant;
          to = date;
        }
        const parsed = parseBillingRow(row);
        if (parsed.rejected) {
          rejectedCalls = checkedSum(rejectedCalls, 1, true);
          return;
        }
        // Every non-rejected ledger row can carry usage and money, even
        // a failed or abandoned attempt. Only final rows count requests.
        if (parsed.handedOn) {
          handedOnAttempts = checkedSum(handedOnAttempts, 1, true);
        } else if (parsed.outcome === "failed") {
          failedCalls = checkedSum(failedCalls, 1, true);
        } else if (parsed.outcome === "canceled") {
          canceledCalls = checkedSum(canceledCalls, 1, true);
        } else if (parsed.retried) {
          retriedCalls = checkedSum(retriedCalls, 1, true);
        } else if (parsed.outcome === "unknown") {
          unknownOutcomeCalls = checkedSum(unknownOutcomeCalls, 1, true);
        }
        addRow(totals, parsed.usage);
        // A blank or missing count is not an explicit numeric zero. Keep the
        // existing observed subtotal, but record unmeasured rows independently.
        for (const metric of Object.keys(TOKEN_COUNT_COLUMNS) as MagpieTokenMetric[]) {
          if (!row[TOKEN_COUNT_COLUMNS[metric]]?.trim()) {
            tokenUnknownRows[metric] = checkedSum(tokenUnknownRows[metric], 1, true);
          }
        }


        const source = sourceOf(row.source);
        const bucket = sourceBuckets.get(source) ?? {
          source,
          ...emptyAccumulator(),
          handedOnAttempts: 0,
        };
        addRow(bucket, parsed.usage);
        if (parsed.handedOn) bucket.handedOnAttempts = checkedSum(bucket.handedOnAttempts, 1, true);
        sourceBuckets.set(source, bucket);

        const agentKey = nonblank(row.agent);
        const agent = agents.get(agentKey) ?? emptyAccumulator();
        addRow(agent, parsed.usage);
        agents.set(agentKey, agent);

        // A session's login/account metadata does not establish its billing
        // provider. The CSV's actual provider field is the grouping key.
        const providerRaw = nonblank(row.provider);
        const providerKey = providerRaw === "session-unknown" ? null : providerRaw;
        const served = nonblank(row.served_model);
        const recorded = nonblank(row.model);
        const requested = nonblank(row.requested_model);
        const modelName = served ?? recorded ?? requested;
        const basis: MagpieModelBasis = served !== null ? "served"
          : recorded !== null ? "recorded" : requested !== null ? "requested" : "unknown";
        const modelKey = JSON.stringify([providerKey, basis, modelName]);
        const modelMap = modelsByAgent.get(agentKey) ?? new Map<string, MagpieModelUsage>();
        const model = modelMap.get(modelKey) ?? {
          provider: providerKey === null ? null : safeLabel("供应商", providerKey),
          model: modelName === null ? "未知型号" : safeLabel("型号", modelName),
          modelBasis: basis,
          ...emptyAccumulator(),
        };
        addRow(model, parsed.usage);
        modelMap.set(modelKey, model);
        modelsByAgent.set(agentKey, modelMap);
      } catch {
        // Never render a partial or fabricated bill when any record is invalid.
        invalid = true;
      }
    });

    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0 || invalid || record || !header) {
        reject(new Error(code !== 0
          ? `magpie usage failed (exit code ${code ?? "unknown"})`
          : "magpie usage returned invalid CSV"));
        return;
      }

      const agentRows = [...agents.entries()]
        .map(([agent, accumulator]) =>
          finalizeAgent(
            agent === null ? "未知 Agent" : safeLabel("Agent", agent),
            accumulator,
            modelsByAgent.get(agent) ?? new Map(),
          ),
        )
        .sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls);

      resolve({
        span,
        from,
        to,
        totalCalls: totals.calls,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheWriteTokens: totals.cacheWriteTokens,
        cacheReadTokens: totals.cacheReadTokens,
        reasoningTokens: totals.reasoningTokens,
        tokenUnknownRows,
        totalCostUsd: totals.costUsd,
        totalCredits: totals.credits,
        unpricedCalls: totals.unpricedRows,
        pricedRows: totals.pricedRows,
        creditedRows: totals.creditedRows,
        failedCalls,
        canceledCalls,
        retriedCalls,
        handedOnAttempts,
        rejectedCalls,
        unknownOutcomeCalls,
        legacyOutcomeColumns,
        sourceColumnPresent,
        sources: sourceOrder.flatMap(source => { const bucket = sourceBuckets.get(source); return bucket ? [bucket] : []; }),
        agents: agentRows,
      });
    });
  });
}
