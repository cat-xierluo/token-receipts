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

export interface MagpieModelUsage {
  model: string;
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
  agents: MagpieAgentUsage[];
}

const MAGPIE_TIMEOUT_MS = 180_000;
const LOCAL_DATE = new Intl.DateTimeFormat("sv-SE");

/**
 * `time` mixes local offsets (`+08:00`) and UTC (`Z`), so the calendar day
 * must be derived from the parsed instant in this machine's zone, never from
 * the first ten characters of the string.
 */
const localDate = (value: string): string | null => {
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? null : LOCAL_DATE.format(instant);
};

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
    const agents = new Map<string, UsageAccumulator>();
    const modelsByAgent = new Map<string, Map<string, MagpieModelUsage>>();
    let failedCalls = 0;
    let canceledCalls = 0;
    let retriedCalls = 0;
    let handedOnAttempts = 0;
    let rejectedCalls = 0;
    let unknownOutcomeCalls = 0;
    let legacyOutcomeColumns = false;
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

      const instant = new Date(row.time || "");
      if (!Number.isNaN(instant.getTime())) {
        if (!fromInstant || instant < fromInstant) {
          fromInstant = instant;
          from = localDate(row.time);
        }
        if (!toInstant || instant > toInstant) {
          toInstant = instant;
          to = localDate(row.time);
        }
      }

      try {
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

        const agentName = row.agent || "unknown";
        const agent = agents.get(agentName) ?? emptyAccumulator();
        addRow(agent, parsed.usage);
        agents.set(agentName, agent);

        const modelName =
          row.served_model || row.model || row.requested_model || "unknown";
        const modelMap =
          modelsByAgent.get(agentName) ?? new Map<string, MagpieModelUsage>();
        const model =
          modelMap.get(modelName) ??
          ({
            model: modelName,
            ...emptyAccumulator(),
          } satisfies MagpieModelUsage);
        addRow(model, parsed.usage);
        modelMap.set(modelName, model);
        modelsByAgent.set(agentName, modelMap);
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
            agent,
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
        agents: agentRows,
      });
    });
  });
}
