import { request } from "node:http";
import { parseMagpieBreakdown, renderMagpieBreakdown, type MagpieBreakdown } from "./magpie-breakdown.js";

/** Magpie's date-only ranges include both endpoints in its configured calendar. */
export interface MagpiePeriod {
  label: string;
  from: string;
  through: string;
  range: string;
}

function monthDays(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function parseMagpiePeriod(label: string): MagpiePeriod {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(label);
  if (!match || label.length !== (match[3] ? 10 : 7)) {
    throw new Error("Use an exact Magpie calendar date or month (YYYY-MM-DD or YYYY-MM).");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 1 || month < 1 || month > 12) throw new Error("Invalid Magpie calendar date or month.");
  const lastDay = monthDays(year, month);
  const day = match[3] ? Number(match[3]) : undefined;
  if (day !== undefined && (day < 1 || day > lastDay)) throw new Error("Invalid Magpie calendar date.");
  const from = day === undefined ? label + "-01" : label;
  const through = day === undefined ? label + "-" + String(lastDay).padStart(2, "0") : label;
  return { label, from, through, range: from + ".." + through };
}

export function parseMagpiePort(value: string): number {
  if (!/^[1-9]\d{0,4}$/.test(value) || value.trim() !== value || Number(value) > 65535) {
    throw new Error("Magpie port must be an integer from 1 to 65535.");
  }
  return Number(value);
}

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function bad(field: string): never {
  throw new Error("Invalid Magpie usage summary (" + field + ").");
}

function count(obj: JsonObject, field: string, optional = false): number {
  if (!Object.hasOwn(obj, field)) return optional ? 0 : bad(field);
  const value = obj[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return bad(field);
  return value;
}

function amount(obj: JsonObject, field: string, optional = false): number {
  if (!Object.hasOwn(obj, field)) return optional ? 0 : bad(field);
  const value = obj[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return bad(field);
  return value;
}

function exactSum(...values: number[]): number {
  const sum = values.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(sum)) return bad("token or request total");
  return sum;
}

/** Keep the exact reported offset and calendar boundary, not the client's time zone. */
function startOfSummary(value: unknown, period: MagpiePeriod): string {
  if (typeof value !== "string") return bad("since");
  const m = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,9})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!m || m[1] !== period.from || m[0] !== value || !Number.isFinite(Date.parse(value))) {
    return bad("since");
  }
  return value;
}

export interface MagpiePeriodReport {
  source: "magpie-gateway-summary";
  period: string;
  range: { from: string; through: string; since: string; calendar: "Magpie configured calendar" };
  requests: { total: number; failed: number; canceled: number; answered: number; answeredAfterRetry: number };
  usage: {
    inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
    cacheWrite1hTokens: number; reasoningTokens: number; reportedTokens: number;
    cacheUnknownTokens: number; cacheUnknownCalls: number;
  };
  pricedSubtotalUsd: number;
  unpricedCalls: number;
  credits: { amount: number; reportedRecords: number } | null;
  status: "reported" | "partial";
  partialReasons: ("unread-log" | "unpriced-usage" | "unknown-cache-usage" | "breakdown-incomplete")[];
  breakdown?: MagpieBreakdown;
  rowUsageCompleteness: "not-verifiable-from-summary";
  costBasis: "Magpie effective prices; not actual charges or subscription cost";
}

/** Parse only the whitelisted summary fields; never echo the path, accounts, sessions or credentials. */
export function parseMagpieSummary(value: unknown, period: MagpiePeriod, breakdown = false): MagpiePeriodReport {
  if (!isObject(value)) return bad("object");
  if (value.period !== period.range) return bad("period mismatch");
  const since = startOfSummary(value.since, period);
  const total = count(value, "calls");
  const failed = count(value, "errors");
  const canceled = count(value, "canceled", true);
  const answeredAfterRetry = count(value, "retried", true);
  if (exactSum(failed, canceled, answeredAfterRetry) > total) return bad("request outcomes");
  const answered = total - failed - canceled;

  const inputTokens = count(value, "input");
  const outputTokens = count(value, "output");
  const cacheReadTokens = count(value, "cache_read");
  const cacheWriteTokens = count(value, "cache_write");
  const cacheWrite1hTokens = count(value, "cache_write_1h", true);
  const reasoningTokens = count(value, "reasoning");
  const cacheUnknownTokens = count(value, "cache_unknown", true);
  const cacheUnknownCalls = count(value, "cache_unknown_calls", true);
  const promptTokens = exactSum(inputTokens, cacheReadTokens, cacheWriteTokens);
  if (cacheWrite1hTokens > cacheWriteTokens || cacheUnknownTokens > promptTokens) return bad("cache subsets");
  const reportedTokens = exactSum(promptTokens, outputTokens); // reasoning and TTL split are not extra tokens
  const pricedSubtotalUsd = amount(value, "cost");
  const unpricedCalls = count(value, "unpriced");
  const credited = count(value, "credited", true);
  const creditAmount = amount(value, "credits", true);
  if (creditAmount > 0 && credited === 0) return bad("credited records");

  const partialReasons: MagpiePeriodReport["partialReasons"] = [];
  if (Object.hasOwn(value, "unread")) {
    if (typeof value.unread !== "string") return bad("unread");
    if (value.unread !== "") partialReasons.push("unread-log");
  }
  if (unpricedCalls > 0) partialReasons.push("unpriced-usage");
  if (cacheUnknownTokens > 0 || cacheUnknownCalls > 0) partialReasons.push("unknown-cache-usage");
  const report: MagpiePeriodReport = {
    source: "magpie-gateway-summary",
    period: period.label,
    range: { from: period.from, through: period.through, since, calendar: "Magpie configured calendar" },
    requests: { total, failed, canceled, answered, answeredAfterRetry },
    usage: {
      inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheWrite1hTokens,
      reasoningTokens, reportedTokens, cacheUnknownTokens, cacheUnknownCalls,
    },
    pricedSubtotalUsd, unpricedCalls,
    credits: credited > 0 ? { amount: creditAmount, reportedRecords: credited } : null,
    status: partialReasons.length ? "partial" : "reported",
    partialReasons,
    // The summary does not surface the per-request usage_unknown flag.
    // A zero total or a report with no reported gaps is not proof every call was measured.
    rowUsageCompleteness: "not-verifiable-from-summary",
    costBasis: "Magpie effective prices; not actual charges or subscription cost",
  };
  if (breakdown) {
    report.breakdown = parseMagpieBreakdown(value, report);
    if (report.breakdown.agents.status !== "reported" || report.breakdown.models.status !== "reported") {
      report.status = "partial";
      report.partialReasons.push("breakdown-incomplete");
    }
  }
  return report;
}

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEADLINE_MS = 90_000;

/** One local read: no config discovery, redirects, authentication, remote hosts or provider calls. */
export function readMagpiePeriod(period: MagpiePeriod, port: number, breakdown = false): Promise<MagpiePeriodReport> {
  const validatedPeriod = parseMagpiePeriod(period.label);
  if (validatedPeriod.range !== period.range) throw new Error("Invalid Magpie calendar range.");
  parseMagpiePort(String(port));
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1",
      port,
      path: "/v1/magpie/usage?" + new URLSearchParams({ period: validatedPeriod.range }),
      method: "GET",
      agent: false,
      headers: { Accept: "application/json", "Accept-Encoding": "identity" },
      maxHeaderSize: 16 * 1024,
      signal: AbortSignal.timeout(DEADLINE_MS),
    }, (res) => {
      res.on("error", () => reject(new Error("Magpie usage response interrupted.")));
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error("Magpie usage endpoint returned HTTP " + (res.statusCode ?? "unknown") +
          ". No other period or source was used."));
        return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(res.headers["content-type"] ?? "") ||
          (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity")) {
        res.destroy();
        reject(new Error("Magpie usage endpoint did not return an uncompressed JSON response."));
        return;
      }
      const declared = res.headers["content-length"];
      if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
        res.destroy();
        reject(new Error("Magpie usage summary exceeds the response limit."));
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          res.destroy();
          reject(new Error("Magpie usage summary exceeds the response limit."));
        } else {
          chunks.push(chunk);
        }
      });
      res.on("aborted", () => reject(new Error("Magpie usage response interrupted.")));
      res.on("end", () => {
        let data: unknown;
        try {
          data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
          reject(new Error("Magpie usage summary is not valid JSON."));
          return;
        }
        try {
          resolve(parseMagpieSummary(data, validatedPeriod, breakdown));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", () => reject(new Error("Cannot read local Magpie usage summary (unavailable or timed out).")));
    req.end();
  });
}

export function renderMagpiePeriod(report: MagpiePeriodReport): string {
  const { requests: r, usage: u, range } = report;
  return [
    "Magpie gateway usage — " + (report.status === "partial" ? "PARTIAL" : "REPORTED"),
    "Period: " + range.from + " through " + range.through + " (inclusive; Magpie configured calendar)",
    "Reported start: " + range.since,
    `Requests: ${r.total} (answered ${r.answered}, failed ${r.failed}, canceled ${r.canceled}; answered after retry ${r.answeredAfterRetry} is a subset)`,
    `Reported tokens: ${u.reportedTokens} (input ${u.inputTokens}, output ${u.outputTokens}, cache read ${u.cacheReadTokens}, cache write ${u.cacheWriteTokens})`,
    `Reasoning: ${u.reasoningTokens}; 1-hour cache writes: ${u.cacheWrite1hTokens} (not added again)`,
    "Priced subtotal (Magpie estimate): USD " + report.pricedSubtotalUsd,
    "Unpriced records: " + report.unpricedCalls,
    report.credits ? `Credits: ${report.credits.amount} (${report.credits.reportedRecords} records; plan units, not USD)` : "Credits: not reported",
    ...(report.partialReasons.length ? ["Known gaps: " + report.partialReasons.join(", ")] : []),
    "Per-request missing usage cannot be verified from this summary. Direct agent transcripts are excluded.",
    "Costs are Magpie's effective-price estimates, not actual charges or subscription cost.",
    ...(report.breakdown ? renderMagpieBreakdown(report.breakdown) : []),
  ].join("\n") + "\n";
}
