// Event-level token attribution for explicit transcript files.
// This is deliberately independent of discovery, pricing, and receipt rendering.
import { readFile } from "node:fs/promises";

export type Provider = "claude" | "codex";
export interface CacheCreationByTtl {
  fiveMinute: number;
  oneHour: number;
  unknown: number; // writes whose duration was not recorded
}
export interface UsageVector {
  input: number; // uncached input
  output: number; // includes reasoning, where reported as an output subset
  cacheRead: number;
  cacheCreation: number; // total writes, including the TTL subsets below
  cacheCreationByTtl?: CacheCreationByTtl;
  reasoning: number;
}
export interface Evidence {
  provider: Provider;
  sourceId: string;
  line: number; // zero denotes source-level evidence, not a JSONL row
  sessionId?: string;
  messageId?: string;
  requestId?: string;
}
export interface UsageEvent {
  evidence: Evidence;
  instant: number;
  model: string;
  usage: UsageVector;
  // Without an explicit matching last-usage snapshot, the effect can lie
  // anywhere between these observations. Day attribution requires both in
  // the same selected local day, even when producing a monthly receipt.
  intervalStart?: number;
}
export interface UnresolvedUsage {
  evidence: Evidence;
  reason: string;
  // A known vector is evidence, not a billable amount; conflicting snapshots
  // may not describe distinct increments and must not be blindly summed.
  usage?: UsageVector;
}
export interface ExtractedUsage {
  events: UsageEvent[];
  unresolved: UnresolvedUsage[];
}
type Row = Record<string, unknown>;
const fields = ["input", "output", "cacheRead", "cacheCreation", "reasoning"] as const;
const zero = (): UsageVector => ({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0, reasoning: 0 });
const object = (v: unknown): Row | undefined => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Row : undefined;
const identifier = (v: unknown): string | undefined => typeof v === "string" && v.trim() !== "" ? v : undefined;
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function add(a: number, b: number): number {
  const result = a + b;
  if (!Number.isSafeInteger(result)) throw new RangeError("usage total exceeds safe integer range");
  return result;
}
export function totalTokens(v: UsageVector): number {
  return [v.input, v.output, v.cacheRead, v.cacheCreation].reduce(add, 0);
}
export function cacheCreationBuckets(v: UsageVector): CacheCreationByTtl {
  return v.cacheCreationByTtl ?? { fiveMinute: 0, oneHour: 0, unknown: v.cacheCreation };
}
function validVector(v: UsageVector): boolean {
  if (!fields.every((f) => count(v[f])) || v.reasoning > v.output) return false;
  const { fiveMinute, oneHour, unknown } = cacheCreationBuckets(v);
  if (![fiveMinute, oneHour, unknown].every(count)) return false;
  try {
    totalTokens(v);
    if (add(add(fiveMinute, oneHour), unknown) !== v.cacheCreation) return false;
  } catch { return false; }
  return true;
}
function equal(a: UsageVector, b: UsageVector): boolean {
  const ac = cacheCreationBuckets(a), bc = cacheCreationBuckets(b);
  return fields.every((f) => a[f] === b[f]) && ac.fiveMinute === bc.fiveMinute &&
    ac.oneHour === bc.oneHour && ac.unknown === bc.unknown;
}
function difference(a: UsageVector, b: UsageVector): UsageVector | undefined {
  const v = Object.fromEntries(fields.map((f) => [f, a[f] - b[f]])) as unknown as UsageVector;
  return validVector(v) ? v : undefined;
}
function claudeVector(raw: unknown): UsageVector | "invalid-cache-creation-breakdown" | undefined {
  const r = object(raw);
  if (!r || !count(r.input_tokens) || !count(r.output_tokens)) return undefined;
  const read = r.cache_read_input_tokens === undefined ? 0 : r.cache_read_input_tokens;
  const creation = r.cache_creation_input_tokens === undefined ? 0 : r.cache_creation_input_tokens;
  if (!count(read)) return undefined;
  if (!count(creation)) return r.cache_creation === undefined ? undefined : "invalid-cache-creation-breakdown";
  const v: UsageVector = { input: r.input_tokens, output: r.output_tokens, cacheRead: read, cacheCreation: creation, reasoning: 0 };
  // Anthropic reports a total and two duration subsets. Never add the
  // subsets to the total, infer a missing bucket, or assume a default TTL.
  if (r.cache_creation !== undefined) {
    const buckets = object(r.cache_creation);
    if (!count(r.cache_creation_input_tokens) || !buckets || Object.keys(buckets).length !== 2 ||
        !count(buckets.ephemeral_5m_input_tokens) || !count(buckets.ephemeral_1h_input_tokens))
      return "invalid-cache-creation-breakdown";
    const fiveMinute = buckets.ephemeral_5m_input_tokens, oneHour = buckets.ephemeral_1h_input_tokens;
    try { if (add(fiveMinute, oneHour) !== creation) return "invalid-cache-creation-breakdown"; }
    catch { return "invalid-cache-creation-breakdown"; }
    if (creation > 0) v.cacheCreationByTtl = { fiveMinute, oneHour, unknown: 0 };
  } else if (creation > 0) {
    v.cacheCreationByTtl = cacheCreationBuckets(v);
  }
  return validVector(v) ? v : undefined;
}
function codexVector(raw: unknown): UsageVector | undefined {
  const r = object(raw);
  if (!r || !count(r.input_tokens) || !count(r.output_tokens) ||
      !count(r.cached_input_tokens) || !count(r.reasoning_output_tokens) ||
      r.cached_input_tokens > r.input_tokens) return undefined;
  const v = { input: r.input_tokens - r.cached_input_tokens, output: r.output_tokens,
    cacheRead: r.cached_input_tokens, cacheCreation: 0, reasoning: r.reasoning_output_tokens };
  if (!validVector(v)) return undefined;
  if (r.total_tokens !== undefined && (!count(r.total_tokens) || totalTokens(v) !== r.total_tokens)) return undefined;
  return v;
}
function validCalendar(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}
function instant(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  // Explicit offset required. Reject rollover dates, leap seconds and
  // ambiguous local dates rather than relying on permissive Date.parse.
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!m) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const offset = m[7];
  if (!validCalendar(year, month, day) || hour > 23 || minute > 59 || second > 59 ||
      offset === "-00:00" || (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4)) > 59))) return undefined;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : undefined;
}
type ParsedRow = { line: number; row?: Row };
function parseRows(text: string): ParsedRow[] {
  return text.split("\n").flatMap((line, i) => {
    if (!line.trim()) return [];
    try { return [{ line: i + 1, row: object(JSON.parse(line)) }]; }
    catch { return [{ line: i + 1 } as ParsedRow]; }
  });
}
function extractClaude(rows: ParsedRow[], sourceId: string): ExtractedUsage {
  const events: UsageEvent[] = [], unresolved: UnresolvedUsage[] = [];
  type Snapshot = { evidence: Evidence; model?: string; time?: number; usage?: UsageVector; missingUsage: boolean; invalidCacheBreakdown: boolean };
  const byMessage = new Map<string, Snapshot[]>();
  for (const { line, row } of rows) {
    const base: Evidence = { provider: "claude", sourceId, line };
    if (!row) { unresolved.push({ evidence: base, reason: "invalid-row" }); continue; }
    if (row.type !== "assistant") continue;
    const message = object(row.message);
    if (message?.model === "<synthetic>") continue;
    const evidence: Evidence = { ...base, sessionId: identifier(row.sessionId),
      messageId: identifier(message?.id), requestId: identifier(row.requestId) };
    const missingUsage = message?.usage === undefined || message.usage === null;
    const parsed = claudeVector(message?.usage);
    const invalidCacheBreakdown = parsed === "invalid-cache-creation-breakdown";
    const usage = invalidCacheBreakdown ? undefined : parsed;
    if (!evidence.messageId || !evidence.requestId) {
      unresolved.push({ evidence, reason: missingUsage ? "missing-assistant-usage" : "missing-message-identity", usage });
      continue;
    }
    // Group possible duplicates before splitting by known session identity.
    // A missing session may refer to any known session in the same group;
    // treating it as a distinct identity would count one message twice.
    const key = JSON.stringify([evidence.messageId, evidence.requestId]);
    const g = byMessage.get(key) ?? [];
    g.push({ evidence, model: identifier(message?.model), time: instant(row.timestamp), usage, missingUsage, invalidCacheBreakdown });
    byMessage.set(key, g);
  }
  for (const group of byMessage.values()) {
    if (group.some((snapshot) => !snapshot.evidence.sessionId)) {
      unresolved.push({ evidence: group[0].evidence, reason: "ambiguous-session-identity" });
      continue;
    }
    const bySession = new Map<string, Snapshot[]>();
    for (const snapshot of group) {
      const sid = snapshot.evidence.sessionId!;
      const sameSession = bySession.get(sid) ?? [];
      sameSession.push(snapshot);
      bySession.set(sid, sameSession);
    }
    for (const snapshots of bySession.values()) {
      const first = snapshots[0];
      const { evidence, model, time, usage } = first;
      if (snapshots.some((s) => s.missingUsage)) {
        unresolved.push({ evidence, reason: "missing-assistant-usage" });
      } else if (snapshots.some((s) => s.invalidCacheBreakdown)) {
        unresolved.push({ evidence, reason: "invalid-cache-creation-breakdown" });
      } else if (!usage || !snapshots.every((s) => s.model === model && s.time === time && s.usage !== undefined && equal(s.usage, usage))) {
        unresolved.push({ evidence, reason: "ambiguous-message-snapshots" });
      } else if (!model || time === undefined) {
        unresolved.push({ evidence, reason: !model ? "missing-model" : "missing-time", usage });
      } else {
        events.push({ evidence, model, instant: time, usage });
      }
    }
  }
  return { events, unresolved };
}

function codexAssistantContent(row: Row, payload: Row | undefined): boolean {
  if (row.type !== "response_item" || payload?.type !== "message" || payload.role !== "assistant") return false;
  const content = payload.content;
  // Evidence of assistant response content, not an invented match between
  // individual response rows and cumulative counters.
  return (typeof content === "string" && content.trim().length > 0) || (Array.isArray(content) && content.length > 0);
}
function codexUsageRecord(row: Row, payload: Row | undefined): boolean {
  if (row.type !== "event_msg" || payload?.type !== "token_count" || payload.info === null || payload.info === undefined) return false;
  const info = object(payload.info);
  // A rate-limit observation can have no usage info. It is not a zero
  // cumulative observation and does not establish usage coverage.
  return !info || Object.keys(info).length > 0;
}

function extractCodex(rows: ParsedRow[], sourceId: string): ExtractedUsage {
  const events: UsageEvent[] = [], unresolved: UnresolvedUsage[] = [];
  let sessionId: string | undefined, model: string | undefined, epoch = 0;
  let lastObservedTime: number | undefined;
  const seenSessions = new Set<string>();
  const assistantSessions = new Map<string, Evidence>();
  const observedUsageSessions = new Set<string>();
  // A discontinuity can replay amounts already allocated in this same file.
  // Without explicit epoch provenance, only a different session can recover.
  const blockedSessions = new Set<string>();
  let prev: { usage: UsageVector; time?: number; epoch: number } | undefined;
  for (const { line, row } of rows) {
    if (!row) {
      unresolved.push({ evidence: { provider: "codex", sourceId, line, sessionId }, reason: "invalid-row" });
      if (sessionId) blockedSessions.add(sessionId);
      prev = undefined; model = undefined; epoch++;
      continue;
    }
    const payload = object(row.payload);
    if (row.type === "session_meta") {
      sessionId = identifier(payload?.id);
      // Metadata alone does not prove that a resumed session starts at zero.
      // A previously seen ID might be a repeated fragment, not a new epoch.
      if (sessionId) {
        if (seenSessions.has(sessionId)) {
          blockedSessions.add(sessionId);
          unresolved.push({ evidence: { provider: "codex", sourceId, line, sessionId }, reason: "repeated-session-metadata" });
        }
        seenSessions.add(sessionId);
      }
      prev = undefined; model = undefined; lastObservedTime = undefined; epoch++;
      continue;
    }
    if (row.type === "turn_context") {
      const next = identifier(payload?.model);
      if (next !== model) epoch++;
      model = next;
      continue;
    }
    if (codexAssistantContent(row, payload)) {
      const evidence: Evidence = { provider: "codex", sourceId, line, sessionId };
      if (!sessionId) unresolved.push({ evidence, reason: "assistant-without-session-identity" });
      else if (!assistantSessions.has(sessionId)) assistantSessions.set(sessionId, evidence);
      continue;
    }
    if (!codexUsageRecord(row, payload)) continue;
    const evidence: Evidence = { provider: "codex", sourceId, line, sessionId };
    if (sessionId && blockedSessions.has(sessionId)) {
      unresolved.push({ evidence, reason: "ambiguous-session-continuity" });
      continue;
    }
    const info = object(payload?.info);
    const usage = codexVector(info?.total_token_usage);
    const time = instant(row.timestamp);
    if (!usage || !sessionId) {
      unresolved.push({ evidence, reason: !usage ? "invalid-cumulative" : "missing-session-identity" });
      if (sessionId) blockedSessions.add(sessionId);
      prev = undefined;
      continue;
    }
    if (time !== undefined && lastObservedTime !== undefined && time < lastObservedTime) {
      unresolved.push({ evidence, reason: "out-of-order-time" });
      blockedSessions.add(sessionId);
      prev = undefined;
      continue;
    }
    if (time !== undefined) lastObservedTime = time;
    observedUsageSessions.add(sessionId);
    const previous = prev;
    prev = { usage, time, epoch };
    if (!previous) {
      // A first nonzero cumulative balance cannot be assigned to this date.
      if (!equal(usage, zero())) unresolved.push({ evidence, reason: "unknown-cumulative-baseline" });
      continue;
    }
    const delta = difference(usage, previous.usage);
    if (!delta) {
      unresolved.push({ evidence, reason: "cumulative-reset-or-invalid-difference" });
      blockedSessions.add(sessionId);
      prev = undefined;
      continue;
    }
    if (equal(delta, zero())) {
      // A repeated snapshot is not a second event. A changed/missing model
      // or invalid observation time must not re-establish no-last continuity.
      if (previous.epoch !== epoch || time === undefined || previous.time === undefined ||
          time < previous.time) prev = { usage, time: undefined, epoch };
      continue;
    }
    if (!model || time === undefined) {
      unresolved.push({ evidence, reason: !model ? "missing-model" : "missing-time", usage: delta });
      continue;
    }
    const last = info?.last_token_usage;
    if (last !== undefined && last !== null) {
      const lastUsage = codexVector(last);
      if (!lastUsage || !equal(lastUsage, delta)) {
        unresolved.push({ evidence, reason: "last-usage-differs-from-increment", usage: delta });
        continue;
      }
      events.push({ evidence, instant: time, model, usage: delta });
    } else if (previous.epoch === epoch && previous.time !== undefined) {
      events.push({ evidence, instant: time, intervalStart: previous.time, model, usage: delta });
    } else {
      unresolved.push({ evidence, reason: "ambiguous-increment-without-last", usage: delta });
    }
  }
  // Session-level coverage only: a genuine assistant response in a known
  // session needs some valid cumulative observation. Do not invent a
  // one-to-one association between response rows and counters. Explicit
  // observed zero is permitted; metadata/rate-limit-only rows prove no usage.
  for (const [sid, evidence] of assistantSessions) {
    if (!observedUsageSessions.has(sid)) {
      unresolved.push({ evidence, reason: "assistant-without-cumulative-usage" });
    }
  }
  return { events, unresolved };
}

export interface UsageSource {
  data: ExtractedUsage;
  // Identity evidence for the entire explicit source, not guessed from its
  // filename or mtime. Completeness is required to certify exact duplicates.
  sessionIds: string[];
  identityComplete: boolean;
}

export function extractUsageSource(text: string, provider: Provider, sourceId: string): UsageSource {
  if (!identifier(sourceId)) throw new TypeError("explicit opaque source identity required");
  if (provider !== "claude" && provider !== "codex") throw new TypeError("unknown transcript provider");
  const rows = parseRows(text);
  const ids = new Set<string>();
  let complete = true, codexSession: string | undefined;
  for (const { row } of rows) {
    if (!row) { complete = false; continue; }
    if (provider === "claude") {
      const sid = identifier(row.sessionId);
      if (sid) ids.add(sid);
      const message = object(row.message);
      if (row.type === "assistant" && message?.model !== "<synthetic>" && !sid) complete = false;
    } else {
      const payload = object(row.payload);
      if (row.type === "session_meta") {
        codexSession = identifier(payload?.id);
        if (codexSession) ids.add(codexSession); else complete = false;
      }
      if ((codexUsageRecord(row, payload) || codexAssistantContent(row, payload)) && !codexSession) complete = false;
    }
  }
  const data = provider === "claude" ? extractClaude(rows, sourceId) : extractCodex(rows, sourceId);
  return { data, sessionIds: [...ids].sort(), identityComplete: complete && ids.size > 0 };
}

export async function extractUsageFile(file: string, provider: Provider, sourceId: string): Promise<ExtractedUsage> {
  return extractUsageSource(await readFile(file, "utf8"), provider, sourceId).data;
}

export interface PeriodUsage {
  period: string;
  timeZone: string;
  models: { provider: Provider; model: string; eventCount: number; usage: UsageVector }[];
  total: UsageVector;
  // Deliberately not allocated or multiplied by periods. Callers can display
  // the uncertainty as coverage evidence, never add it to priced totals.
  unresolved: UnresolvedUsage[];
}
function periodValid(period: string): boolean {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(period);
  return m !== null && validCalendar(Number(m[1]), Number(m[2]), Number(m[3] ?? 1));
}
function sumVector(a: UsageVector, b: UsageVector): UsageVector {
  const v = Object.fromEntries(fields.map((f) => [f, add(a[f], b[f])])) as unknown as UsageVector;
  if (v.cacheCreation > 0) {
    const ac = cacheCreationBuckets(a), bc = cacheCreationBuckets(b);
    v.cacheCreationByTtl = { fiveMinute: add(ac.fiveMinute, bc.fiveMinute),
      oneHour: add(ac.oneHour, bc.oneHour), unknown: add(ac.unknown, bc.unknown) };
  }
  if (!validVector(v)) throw new RangeError("invalid summed usage vector");
  return v;
}
export function summarizePeriod(data: ExtractedUsage, period: string, timeZone: string): PeriodUsage {
  if (!periodValid(period)) throw new RangeError("invalid calendar period");
  if (!identifier(timeZone) || /^[+-]/.test(timeZone)) throw new RangeError("explicit IANA time zone required");
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit",
  });
  const date = (t: number): string => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((part) => [part.type, part.value]));
    return [p.year.padStart(4, "0"), p.month, p.day].join("-");
  };
  const unresolved = [...data.unresolved];
  const models = new Map<string, PeriodUsage["models"][number]>();
  let total = zero();
  for (const event of data.events) {
    if (!validVector(event.usage)) throw new RangeError("invalid usage event");
    const day = date(event.instant);
    if (event.intervalStart !== undefined && date(event.intervalStart) !== day) {
      unresolved.push({ evidence: event.evidence, reason: "increment-crosses-local-day", usage: event.usage });
      continue;
    }
    if (day.slice(0, period.length) !== period) continue;
    const key = JSON.stringify([event.evidence.provider, event.model]);
    const model = models.get(key) ?? { provider: event.evidence.provider, model: event.model, eventCount: 0, usage: zero() };
    model.usage = sumVector(model.usage, event.usage);
    model.eventCount = add(model.eventCount, 1);
    models.set(key, model);
    total = sumVector(total, event.usage);
  }
  return { period, timeZone, models: [...models.values()], total, unresolved };
}
