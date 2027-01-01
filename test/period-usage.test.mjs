import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractUsageFile, summarizePeriod, totalTokens } from "../dist/core/period-usage.js";

const before = "2026-12-31T15:59:59Z";
const after = "2027-01-01T00:00:01+08:00";
const tok = (input, output, cache = 0, reasoning = 0) => ({
  input_tokens: input, cached_input_tokens: cache, output_tokens: output,
  reasoning_output_tokens: reasoning, total_tokens: input + output,
});
const row = (timestamp, type, payload) => ({ timestamp, type, payload });
const meta = (timestamp = before, id = "fictional-session") => row(timestamp, "session_meta", { id });
const model = (timestamp, model) => row(timestamp, "turn_context", { model });
const count = (timestamp, total, last) => row(timestamp, "event_msg", {
  type: "token_count", info: { total_token_usage: total, last_token_usage: last },
});
const cl = (timestamp, n, model = "claude-sonnet-4-6", requestId = "req" + n) => ({
  timestamp, type: "assistant", sessionId: "fictional", requestId,
  message: { id: "msg" + n, role: "assistant", model,
    usage: { input_tokens: n * 10000, output_tokens: n * 1000 }, content: [{ type: "text", text: "synthetic" }] },
});
async function parse(t, provider, rows, source = "opaque-fixture") {
  const dir = await mkdtemp(join(tmpdir(), "period-usage-fixture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "fake.jsonl");
  await writeFile(file, rows.map(r => typeof r === "string" ? r : JSON.stringify(r)).join("\n"));
  return extractUsageFile(file, provider, source);
}
const assertTotal = (data, p, tz, value) => assert.equal(totalTokens(summarizePeriod(data, p, tz).total), value);
const crossZone = (data, totalBefore, totalAfter) => {
  for (const p of ["2026-12-31", "2026-12"]) assertTotal(data, p, "Asia/Shanghai", totalBefore);
  for (const p of ["2027-01-01", "2027-01"]) assertTotal(data, p, "Asia/Shanghai", totalAfter);
  assertTotal(data, "2026-12-31", "America/Los_Angeles", totalBefore + totalAfter);
};
test("cross-year explicit Claude and Codex events use local dates, not session end or last model", async t => {
  const claude = await parse(t, "claude", [cl(before, 1), cl(after, 2)]);
  const codex = await parse(t, "codex", [
    meta(), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(10000, 1000), tok(10000, 1000)),
    model(after, "gpt-5.4"), count(after, tok(30000, 3000), tok(20000, 2000)),
  ]);
  const data = { events: [...claude.events, ...codex.events], unresolved: [...claude.unresolved, ...codex.unresolved] };
  assert.equal(data.unresolved.length, 0);
  crossZone(data, 22000, 44000);
  assert.deepEqual(summarizePeriod(data, "2026-12", "Asia/Shanghai").models.map(x => [x.model, totalTokens(x.usage)]),
    [["claude-sonnet-4-6", 11000], ["gpt-5.5", 11000]]);
  assert.deepEqual(summarizePeriod(data, "2027-01", "Asia/Shanghai").models.map(x => [x.model, totalTokens(x.usage)]),
    [["claude-sonnet-4-6", 22000], ["gpt-5.4", 22000]]);
});
test("Claude deduplicates same message/request/vector/time but separates distinct request identity", async t => {
  const a = cl(before, 1);
  const data = await parse(t, "claude", [a, a, cl(before, 1, "claude-sonnet-4-6", "another-request")]);
  assert.equal(data.events.length, 2);
  assert.equal(data.unresolved.length, 0);
  assert.deepEqual(data.events[0].evidence, { provider: "claude", sourceId: "opaque-fixture", line: 1,
    sessionId: "fictional", messageId: "msg1", requestId: "req1" });
  assertTotal(data, "2026-12", "Asia/Shanghai", 22000);
});
test("Claude conflicts, missing identity, strict time, malformed data remain unresolved", async t => {
  const a = cl(before, 1);
  const changed = structuredClone(a); changed.message.usage.input_tokens = 20000;
  const missing = cl(before, 2); delete missing.requestId;
  const invalid = cl("2027-02-30T12:00:00Z", 3);
  const missingModel = cl(before, 4); delete missingModel.message.model;
  const mismatch = cl(before, 5); mismatch.message.usage.cache_read_input_tokens = -1;
  const data = await parse(t, "claude", [a, changed, missing, invalid, missingModel, mismatch, "{"]);
  assert.equal(data.events.length, 0);
  assert.deepEqual(new Set(data.unresolved.map(x => x.reason)), new Set([
    "ambiguous-message-snapshots", "missing-message-identity", "missing-time", "missing-model", "invalid-row",
  ]));
  assert.equal(data.unresolved.length, 6);
  assert.equal(data.unresolved.some(x => x.reason === "ambiguous-message-snapshots" && x.usage), false);
});
test("Claude same identity at different instants is not allocated twice, even across midnight", async t => {
  const data = await parse(t, "claude", [cl(before, 1), cl(after, 1)]);
  assert.equal(data.events.length, 0);
  assert.equal(data.unresolved[0].reason, "ambiguous-message-snapshots");
});
test("Codex nonzero initial balance unresolved even with last; later exact increment valid", async t => {
  const data = await parse(t, "codex", [
    meta(), model(before, "gpt-5.5"), count(before, tok(10000, 1000), tok(10000, 1000)),
    model(after, "gpt-5.4"), count(after, tok(30000, 3000), tok(20000, 2000)),
  ]);
  assert.equal(data.unresolved[0].reason, "unknown-cumulative-baseline");
  assert.equal(data.events.length, 1);
  crossZone(data, 0, 22000);
});
test("Codex repeated last is not counted; reasoning remains subset and cache read separate", async t => {
  const data = await parse(t, "codex", [
    meta(), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(100, 50, 20, 15), tok(100, 50, 20, 15)),
    count(before, tok(100, 50, 20, 15), tok(100, 50, 20, 15)),
  ]);
  assert.equal(data.events.length, 1);
  assert.deepEqual(data.events[0].usage, { input: 80, output: 50, cacheRead: 20, cacheCreation: 0, reasoning: 15 });
  assertTotal(data, "2026-12", "Asia/Shanghai", 150);
});
test("Codex resets, last mismatch, missing time/model and malformed snapshots don't become amounts", async t => {
  const data = await parse(t, "codex", [
    meta(), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(10, 10), tok(9, 10)), count(before, tok(1, 1), tok(1, 1)),
    count(before, tok(2, 2), tok(1, 1)), // old session is quarantined after rollback
    meta(before, "fictional-new-session"), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count("no-time", tok(2, 2), tok(2, 2)),
    count(after, tok(3, 3), tok(1, 1)),
    model(after, undefined), count(after, tok(4, 4), tok(1, 1)),
    model(after, "gpt-5.4"), count(after, tok(5, 5, 6), tok(1, 1)),
    count(after, tok(6, 6), tok(1, 1)), // invalid cumulative quarantines this session
    meta(after, "fictional-third-session"), model(after, "gpt-5.4"), count(after, tok(0, 0)),
    count(after, tok(1, 1), tok(1, 1)),
  ]);
  assert.equal(data.events.length, 2);
  assert.deepEqual(data.unresolved.map(x => x.reason), [
    "last-usage-differs-from-increment", "cumulative-reset-or-invalid-difference", "ambiguous-session-continuity",
    "missing-time", "missing-model", "invalid-cumulative", "ambiguous-session-continuity",
  ]);
  assertTotal(data, "2027-01", "Asia/Shanghai", 4);
});
test("Codex absent last accepts same-day interval only under unchanged model; cross-day unresolved consistently in day and month", async t => {
  const data = await parse(t, "codex", [
    meta(), model(before, "gpt-5.5"), count("2026-12-31T15:59:58Z", tok(0, 0)),
    count(before, tok(10, 1)),
    count(after, tok(30, 3)),
    model(after, "gpt-5.4"), count(after, tok(40, 4)),
  ]);
  assert.equal(data.events.length, 2);
  assert.equal(data.unresolved.length, 1);
  assert.equal(data.unresolved[0].reason, "ambiguous-increment-without-last");
  for (const p of ["2026-12-31", "2026-12", "2027-01-01", "2027-01"]) {
    const s = summarizePeriod(data, p, "Asia/Shanghai");
    assert.equal(s.unresolved.some(x => x.reason === "increment-crosses-local-day"), true);
    assert.equal(totalTokens(s.total), p.startsWith("2026") ? 11 : 0);
  }
  assertTotal(data, "2026-12-31", "America/Los_Angeles", 33);
});
test("DST ambiguity doesn't shift zoned instants; month sums local days; calendar and timezone validated", async t => {
  const timestamps = ["2026-11-01T01:30:00-07:00", "2026-11-01T01:30:00-08:00", "2026-11-02T00:00:00-08:00"];
  const data = await parse(t, "claude", timestamps.map((ts, i) => cl(ts, i + 1)));
  assert.equal(data.events.length, 3);
  assertTotal(data, "2026-11-01", "America/Los_Angeles", 33000);
  assertTotal(data, "2026-11-02", "America/Los_Angeles", 33000);
  assertTotal(data, "2026-11", "America/Los_Angeles", 66000);
  assert.throws(() => summarizePeriod(data, "2026-02-29", "UTC"), RangeError);
  assert.throws(() => summarizePeriod(data, "2026-13", "UTC"), RangeError);
  assert.throws(() => summarizePeriod(data, "2026-11", "invalid/zone"), RangeError);
  assert.throws(() => summarizePeriod(data, "2026-11", "+08:00"), RangeError);
  assertTotal(data, "2028-02-29", "UTC", 0);
});
test("unknown model retains raw usage, and aggregate overflow is rejected", async t => {
  const a = cl(before, 1, "unpriced-fixture");
  const data = await parse(t, "claude", [a]);
  assert.equal(summarizePeriod(data, "2026-12", "Asia/Shanghai").models[0].model, "unpriced-fixture");
  const huge = structuredClone(data.events[0]);
  huge.usage = { input: Number.MAX_SAFE_INTEGER, output: 0, cacheRead: 0, cacheCreation: 0, reasoning: 0 };
  assert.throws(() => summarizePeriod({ events: [huge, data.events[0]], unresolved: [] }, "2026-12", "Asia/Shanghai"), RangeError);
});
test("Claude mixed missing and known session identity never bills the same message/request twice", async t => {
  const a = cl(before, 1); a.message.usage = { input_tokens: 100, output_tokens: 20 };
  const missing = structuredClone(a); delete missing.sessionId;
  const data = await parse(t, "claude", [missing, a]);
  assertTotal(data, "2026-12", "Asia/Shanghai", 0);
  assert.equal(data.unresolved.filter(x => x.reason === "ambiguous-session-identity").length, 1);
});
test("Codex same-session rollback and replay cannot add another 100 to a proved 200", async t => {
  const data = await parse(t, "codex", [
    meta(), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(100, 0), tok(100, 0)), count(before, tok(200, 0), tok(100, 0)),
    count(before, tok(100, 0), tok(100, 0)), count(before, tok(200, 0), tok(100, 0)),
  ]);
  assertTotal(data, "2026-12", "Asia/Shanghai", 200);
  assert.equal(data.unresolved.some(x => x.reason === "ambiguous-session-continuity"), true);
});
test("Codex repeated same-session metadata plus replay cannot bill the fragment twice", async t => {
  const fragment = [meta(), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(100, 0), tok(100, 0)), count(before, tok(200, 0), tok(100, 0))];
  const data = await parse(t, "codex", [...fragment, ...fragment]);
  assertTotal(data, "2026-12", "Asia/Shanghai", 200);
  assert.equal(data.unresolved.some(x => x.reason === "repeated-session-metadata"), true);
});
test("Codex ordinary continuous 0 to 100 to 200 is still exactly 200", async t => {
  const data = await parse(t, "codex", [meta(), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(100, 0), tok(100, 0)), count(before, tok(200, 0), tok(100, 0))]);
  assertTotal(data, "2026-12", "Asia/Shanghai", 200);
  assert.equal(data.unresolved.length, 0);
});
test("explicit distinct Codex session can recover; returning to a seen session cannot recharge", async t => {
  const first = [meta(before, "first"), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(100, 0), tok(100, 0))];
  const second = [meta(before, "second"), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(80, 0), tok(80, 0))];
  const data = await parse(t, "codex", [...first, ...second, ...first]);
  assertTotal(data, "2026-12", "Asia/Shanghai", 180);
  assert.equal(data.unresolved.some(x => x.reason === "repeated-session-metadata" && x.evidence.sessionId === "first"), true);
  assert.deepEqual(data.events.map(e => e.evidence.sessionId), ["first", "second"]);
});
test("malformed row and out-of-order timestamp do not re-establish same-session baseline", async t => {
  const data = await parse(t, "codex", [
    meta(), model(before, "gpt-5.5"), count(before, tok(0, 0)),
    count(before, tok(100, 0), tok(100, 0)), "{",
    model(before, "gpt-5.5"), count(before, tok(0, 0)), count(before, tok(100, 0), tok(100, 0)),
    meta(after, "second"), model(after, "gpt-5.5"), count(after, tok(0, 0)), count(after, tok(100, 0), tok(100, 0)),
    count(before, tok(100, 0), tok(100, 0)), count(after, tok(200, 0), tok(100, 0)),
  ]);
  assert.equal(data.events.length, 2);
  assertTotal(data, "2026-12", "Asia/Shanghai", 100);
  assertTotal(data, "2027-01", "Asia/Shanghai", 100);
  assert.equal(data.unresolved.some(x => x.reason === "invalid-row"), true);
  assert.equal(data.unresolved.some(x => x.reason === "out-of-order-time"), true);
});
test("Claude distinct explicitly known sessions stay distinct while all-missing-session group stays unresolved", async t => {
  const a = cl(before, 1);
  const b = structuredClone(a); b.sessionId = "fictional-second";
  const c = cl(before, 2); delete c.sessionId;
  const data = await parse(t, "claude", [a, b, c, c]);
  assertTotal(data, "2026-12", "Asia/Shanghai", 22000);
  assert.deepEqual(data.events.map(e => e.evidence.sessionId), ["fictional", "fictional-second"]);
  assert.equal(data.unresolved.filter(x => x.reason === "ambiguous-session-identity").length, 1);
});
