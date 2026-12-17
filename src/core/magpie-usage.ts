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
  unpricedCalls: number;
  failedCalls: number;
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

const toNumber = (value: string | undefined): number => {
  if (!value) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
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
});

const addRow = (
  target: UsageAccumulator,
  row: Record<string, string>,
): boolean => {
  const costRaw = row.cost_usd ?? "";
  const unpriced = costRaw.trim() === "";
  target.calls += 1;
  target.inputTokens += toNumber(row.input_tokens);
  target.outputTokens += toNumber(row.output_tokens);
  target.cacheWriteTokens += toNumber(row.cache_write_tokens);
  target.cacheReadTokens += toNumber(row.cache_read_tokens);
  target.reasoningTokens += toNumber(row.reasoning_tokens);
  target.credits += toNumber(row.credits);
  if (!unpriced) {
    target.costUsd += toNumber(costRaw);
  }
  return unpriced;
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
    let unpricedCalls = 0;
    let failedCalls = 0;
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

      const cells = parseCsvLine(line);
      if (!header) {
        header = cells;
        invalid = !["time", "agent", "model", "cost_usd"].every(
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

      const row: Record<string, string> = {};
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

      // Failed attempts (4xx/5xx) never reached the model: keep them out of
      // the request count and cost, and report them separately.
      if (row.error === "true" || Number(row.status) >= 400) {
        failedCalls += 1;
        return;
      }

      if (addRow(totals, row)) unpricedCalls += 1;

      const agentName = row.agent || "unknown";
      const agent = agents.get(agentName) ?? emptyAccumulator();
      addRow(agent, row);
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
      addRow(model, row);
      modelMap.set(modelName, model);
      modelsByAgent.set(agentName, modelMap);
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
        unpricedCalls,
        failedCalls,
        agents: agentRows,
      });
    });
  });
}
