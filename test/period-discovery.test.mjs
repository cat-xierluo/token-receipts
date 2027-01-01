import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm, realpath, utimes, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discoverPeriodUsage, summarizeDiscoveredPeriod } from "../dist/core/period-discovery.js";
import { totalTokens } from "../dist/core/period-usage.js";

const before = "2026-12-31T15:59:59Z", after = "2026-12-31T16:00:01Z";
const limits = { maxEntries: 100, maxFiles: 50, maxDepth: 6, maxFileBytes: 1_000_000, maxTotalBytes: 4_000_000 };
const tok = (input, output = 0) => ({ input_tokens: input, cached_input_tokens: 0,
  output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
const row = (timestamp, type, payload) => ({ timestamp, type, payload });
const count = (timestamp, total, last) => row(timestamp, "event_msg", { type: "token_count",
  info: { total_token_usage: total, last_token_usage: last } });
const codex = (sid, extra = []) => [
  row(before, "session_meta", { id: sid }), row(before, "turn_context", { model: "gpt-5.5" }),
  count(before, tok(0)), count(before, tok(10000, 1000), tok(10000, 1000)), ...extra,
];
const claude = (sid, timestamp, n) => ({ type: "assistant", sessionId: sid, requestId: "req" + n, timestamp,
  message: { id: "msg" + n, role: "assistant", model: "claude-sonnet-4-6", usage: { input_tokens: n * 10000, output_tokens: n * 1000 } } });
const jsonl = rows => rows.map(JSON.stringify).join("\n") + "\n";
const root = (provider, rootId, directory) => ({ provider, rootId, directory });
async function sandbox(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "bounded-period-fixture-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function fixture(directory, relative, rows) {
  const file = join(directory, relative);
  const contents = Array.isArray(rows) ? jsonl(rows) : rows;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return { file, bytes: Buffer.byteLength(contents) };
}
const summar = (d, p, tz = "Asia/Shanghai") => summarizeDiscoveredPeriod(d, p, tz);
const total = (d, p, tz) => totalTokens(summar(d, p, tz).summary.total);

test("actual bounded discovery ignores path/mtime as dates; exact same-provider/session copy once across roots", async t => {
  const dir = await sandbox(t);
  const a = join(dir, "arbitrary-provider-a"), b = join(dir, "archive-directory"), c = join(dir, "elsewhere");
  const rows = codex("codex-fixture", [row(after, "turn_context", { model: "gpt-5.4" }),
    count(after, tok(30000, 3000), tok(20000, 2000))]);
  const active = await fixture(a, "2020/01/01/wrong-name.jsonl", rows);
  const archived = await fixture(b, "rollout-2030-01-01-copy.jsonl", rows);
  const cl = await fixture(c, "arbitrary-file.jsonl", [claude("claude-fixture", before, 1), claude("claude-fixture", after, 2)]);
  await utimes(active.file, new Date("2020-01-01"), new Date("2020-01-01"));
  await utimes(archived.file, new Date("2030-01-01"), new Date("2030-01-01"));
  await utimes(cl.file, new Date("2031-01-01"), new Date("2031-01-01"));
  const d = await discoverPeriodUsage([root("codex", "active", a), root("codex", "archive", b), root("claude", "other", c)], limits);
  assert.equal(d.coverage.complete, true);
  assert.equal(d.coverage.sourcesRead, 3);
  assert.equal(d.coverage.exactDuplicateSources, 1);
  assert.equal(d.coverage.canonicalSources, 2);
  assert.equal(d.coverage.bytesRead, active.bytes + archived.bytes + cl.bytes);
  assert.equal(d.data.events.length, 4);
  for (const p of ["2026-12-31", "2026-12"]) assert.equal(total(d, p), 22000);
  for (const p of ["2027-01-01", "2027-01"]) assert.equal(total(d, p), 44000);
  assert.equal(total(d, "2026-12-31", "America/Los_Angeles"), 66000);
  assert.equal(total(d, "2027-01-01", "America/Los_Angeles"), 0);
  assert.equal(summar(d, "2027-01").coverage.complete, true);
  assert.deepEqual(summar(d, "2027-01").summary.models.map(x => x.model).sort(), ["claude-sonnet-4-6", "gpt-5.4"]);
});

test("two known different sessions with equal quantities never collapse, even basename and message/request equal", async t => {
  const dir = await sandbox(t), a = join(dir, "a"), b = join(dir, "b");
  await fixture(a, "one/same.jsonl", codex("first"));
  await fixture(a, "two/same.jsonl", codex("second"));
  await fixture(b, "one/same.jsonl", [claude("first", before, 1)]);
  await fixture(b, "two/same.jsonl", [claude("second", before, 1)]);
  const d = await discoverPeriodUsage([root("codex", "a", a), root("claude", "b", b)], limits);
  assert.equal(d.coverage.complete, true);
  assert.equal(d.coverage.exactDuplicateSources, 0);
  assert.equal(total(d, "2026-12"), 44000);
  assert.equal(d.data.events.length, 4);
});

test("nonidentical same-session files remain wholly pending rather than guessing prefix/superset overlap", async t => {
  const dir = await sandbox(t);
  await fixture(dir, "one.jsonl", codex("overlap"));
  await fixture(dir, "two.jsonl", codex("overlap", [count(after, tok(20000, 2000), tok(10000, 1000))]));
  await fixture(dir, "distinct.jsonl", codex("distinct"));
  const d = await discoverPeriodUsage([root("codex", "source", dir)], limits);
  assert.equal(d.coverage.scanComplete, true);
  assert.equal(d.coverage.attributionComplete, false);
  assert.equal(d.coverage.complete, false);
  assert.equal(d.coverage.ambiguousSources, 2);
  assert.equal(d.data.unresolved.filter(x => x.reason === "overlapping-session-sources").length, 2);
  assert.deepEqual(d.data.events.map(x => x.evidence.sessionId), ["distinct"]);
  assert.equal(total(d, "2026-12"), 11000);
  assert.equal(total(d, "2027-01"), 0);
  assert.equal(summar(d, "2027-01").coverage.complete, false);
});

test("same-session Claude conflicting/partial sources deferred; unrelated session unaffected", async t => {
  const dir = await sandbox(t);
  await fixture(dir, "a.jsonl", [claude("same", before, 1)]);
  await fixture(dir, "b.jsonl", [claude("same", before, 1), claude("same", after, 2)]);
  await fixture(dir, "c.jsonl", [claude("other", after, 2)]);
  const d = await discoverPeriodUsage([root("claude", "c", dir)], limits);
  assert.equal(d.coverage.complete, false);
  assert.equal(d.coverage.exactDuplicateSources, 0);
  assert.equal(total(d, "2026-12"), 0);
  assert.equal(total(d, "2027-01"), 22000);
});

test("unproved source identity, malformed row and invalid UTF-8 are explicit incomplete coverage", async t => {
  const dir = await sandbox(t);
  const anonymous = claude("unknown", before, 2); delete anonymous.sessionId;
  await fixture(dir, "mixed.jsonl", [claude("known-but-incomplete", before, 1), anonymous]);
  await fixture(dir, "malformed.jsonl", jsonl([claude("another-incomplete", before, 1)]) + "{");
  await fixture(dir, "invalid.jsonl", Buffer.from([0xff, 0xfe, 0x61]));
  await fixture(dir, "distinct.jsonl", [claude("intact", before, 1)]);
  const d = await discoverPeriodUsage([root("claude", "c", dir)], limits);
  assert.equal(d.coverage.scanComplete, false);
  assert.equal(d.coverage.attributionComplete, false);
  assert.equal(d.coverage.complete, false);
  assert.equal(d.coverage.issues.some(x => x.reason === "invalid-utf8"), true);
  assert.equal(d.data.unresolved.filter(x => x.reason === "unproved-source-session-identity").length, 2);
  assert.deepEqual(d.data.events.map(x => x.evidence.sessionId), ["intact"]);
  assert.equal(total(d, "2026-12"), 11000);
});

test("symlink files, directories and root aliases are not traversed", async t => {
  const dir = await sandbox(t), allowed = join(dir, "allowed"), outside = join(dir, "outside");
  const included = await fixture(allowed, "ok.jsonl", codex("included"));
  const excluded = await fixture(outside, "excluded.jsonl", codex("excluded"));
  await symlink(excluded.file, join(allowed, "symlink.jsonl"));
  await symlink(outside, join(allowed, "linked-folder"), "dir");
  await symlink(outside, join(dir, "alias-root"), "dir");
  const d = await discoverPeriodUsage([root("codex", "allowed", allowed), root("codex", "alias", join(dir, "alias-root"))], limits);
  assert.equal(d.coverage.bytesRead, included.bytes);
  assert.deepEqual(d.data.events.map(x => x.evidence.sessionId), ["included"]);
  assert.equal(d.coverage.issues.filter(x => x.reason === "symlink-skipped").length, 2);
  assert.equal(d.coverage.issues.some(x => x.reason === "root-invalid-or-unreadable"), true);
  assert.equal(d.coverage.complete, false);
});

test("same physical file assigned conflicting providers is ambiguous, not guessed from path", async t => {
  const dir = await sandbox(t), a = join(dir, "a"), b = join(dir, "b");
  const f = await fixture(a, "file.jsonl", codex("one"));
  await mkdir(b);
  await link(f.file, join(b, "different-name.jsonl"));
  const d = await discoverPeriodUsage([root("codex", "a", a), root("claude", "b", b)], limits);
  assert.equal(d.coverage.sourcesRead, 2);
  assert.equal(d.coverage.scanComplete, true);
  assert.equal(d.coverage.complete, false);
  assert.equal(d.data.events.length, 0);
  assert.equal(d.data.unresolved.filter(x => x.reason === "conflicting-source-providers").length, 2);
});

test("depth and per-file size limits leave explicit partial coverage and bounded actual reads", async t => {
  const dir = await sandbox(t);
  const accepted = await fixture(dir, "one.jsonl", codex("one"));
  await fixture(dir, "nested/two.jsonl", codex("two"));
  await fixture(dir, "large.jsonl", Buffer.alloc(accepted.bytes + 100));
  const d = await discoverPeriodUsage([root("codex", "a", dir)], { ...limits, maxDepth: 0, maxFileBytes: accepted.bytes });
  assert.equal(d.coverage.bytesRead, accepted.bytes);
  assert.equal(d.coverage.sourcesRead, 1);
  assert.equal(total(d, "2026-12"), 11000);
  assert.equal(d.coverage.scanComplete, false);
  assert.equal(d.coverage.complete, false);
  assert.deepEqual(new Set(d.coverage.issues.map(x => x.reason)), new Set(["depth-limit", "file-size-limit"]));
});

test("entry, file and total-byte budgets report refusal instead of presenting complete results", async t => {
  const dir = await sandbox(t);
  const one = await fixture(dir, "one.jsonl", codex("one"));
  const two = await fixture(dir, "two.jsonl", codex("two"));
  assert.equal(one.bytes, two.bytes);
  const roots = [root("codex", "a", dir)];
  const entry = await discoverPeriodUsage(roots, { ...limits, maxEntries: 1 });
  assert.equal(entry.coverage.entriesInspected, 1);
  assert.equal(entry.coverage.complete, false);
  assert.equal(entry.coverage.issues.some(x => x.reason === "entry-limit"), true);
  const files = await discoverPeriodUsage(roots, { ...limits, maxFiles: 1 });
  assert.equal(files.coverage.candidatesInspected, 1);
  assert.equal(files.coverage.complete, false);
  assert.equal(files.coverage.issues.some(x => x.reason === "file-limit"), true);
  const bytes = await discoverPeriodUsage(roots, { ...limits, maxTotalBytes: one.bytes });
  assert.equal(bytes.coverage.bytesRead, one.bytes);
  assert.equal(bytes.coverage.sourcesRead, 1);
  assert.equal(bytes.coverage.complete, false);
  assert.equal(bytes.coverage.issues.some(x => x.reason === "total-byte-limit"), true);
  for (const d of [entry, files, bytes]) assert.equal(summar(d, "2026-12").coverage.complete, false);
});

test("bounded discovered source has different completeness for zone-dependent no-last cross-day attribution", async t => {
  const dir = await sandbox(t);
  await fixture(dir, "one.jsonl", [
    row(before, "session_meta", { id: "one" }), row(before, "turn_context", { model: "gpt-5.5" }),
    count(before, tok(0)), count(after, tok(10000, 1000)),
  ]);
  const d = await discoverPeriodUsage([root("codex", "a", dir)], limits);
  assert.equal(d.coverage.complete, true); // source facts known; day chosen separately
  for (const p of ["2026-12", "2027-01"]) {
    const s = summar(d, p);
    assert.equal(totalTokens(s.summary.total), 0);
    assert.equal(s.coverage.complete, false);
    assert.equal(s.summary.unresolved[0].reason, "increment-crosses-local-day");
  }
  assert.equal(total(d, "2026-12", "America/Los_Angeles"), 11000);
  assert.equal(summar(d, "2026-12", "America/Los_Angeles").coverage.complete, true);
});

test("missing root vs proven empty root distinguished and limits/root declarations required", async t => {
  const dir = await sandbox(t);
  const empty = await discoverPeriodUsage([root("claude", "e", dir)], limits);
  assert.equal(empty.coverage.complete, true);
  assert.equal(total(empty, "2026-12"), 0);
  const missing = await discoverPeriodUsage([root("claude", "m", join(dir, "absent"))], limits);
  assert.equal(missing.coverage.complete, false);
  assert.equal(missing.coverage.issues[0].reason, "root-invalid-or-unreadable");
  await assert.rejects(discoverPeriodUsage([], limits), TypeError);
  await assert.rejects(discoverPeriodUsage([root("claude", "e", ".")], limits), TypeError);
  await assert.rejects(discoverPeriodUsage([root("claude", "e", dir), root("codex", "e", dir)], limits), TypeError);
  await assert.rejects(discoverPeriodUsage([root("claude", "e", dir)], { ...limits, maxEntries: 100001 }), RangeError);
});
test("same physical hardlinked source with same provider and complete session deduplicates only after full read", async t => {
  const dir = await sandbox(t), a = join(dir, "a"), b = join(dir, "b");
  const f = await fixture(a, "file.jsonl", codex("one"));
  await mkdir(b);
  await link(f.file, join(b, "hardlink.jsonl"));
  const d = await discoverPeriodUsage([root("codex", "a", a), root("codex", "b", b)], limits);
  assert.equal(d.coverage.sourcesRead, 2);
  assert.equal(d.coverage.bytesRead, f.bytes * 2);
  assert.equal(d.coverage.exactDuplicateSources, 1);
  assert.equal(d.coverage.complete, true);
  assert.equal(d.coverage.scope, "source-evidence");
  assert.equal(summar(d, "2026-12").coverage.scope, "local-period");
  assert.equal(total(d, "2026-12"), 11000);
});
const assistant = timestamp => row(timestamp, "response_item", {
  type: "message", role: "assistant", content: [{ type: "output_text", text: "fictional reply" }],
});
const emptyRate = (timestamp, info) => row(timestamp, "event_msg", { type: "token_count", info,
  rate_limits: { primary: { used_percent: 0 } } });

test("Codex assistant content without any actual cumulative observation is not a proven zero receipt", async t => {
  const dir = await sandbox(t);
  await fixture(dir, "truncated.jsonl", [
    row(before, "session_meta", { id: "without-usage" }),
    row(before, "turn_context", { model: "gpt-5.5" }), assistant(before),
  ]);
  const d = await discoverPeriodUsage([root("codex", "c", dir)], limits);
  const s = summar(d, "2026-12");
  assert.equal(s.coverage.scanComplete, true);
  assert.equal(s.coverage.attributionComplete, false);
  assert.equal(s.coverage.complete, false);
  assert.equal(totalTokens(s.summary.total), 0);
  assert.deepEqual(s.summary.unresolved.map(x => x.reason), ["assistant-without-cumulative-usage"]);
});

test("Claude non-synthetic assistant without usage is pending, not complete zero", async t => {
  const dir = await sandbox(t);
  const missing = claude("without-usage", before, 1);
  delete missing.message.usage;
  missing.message.content = [{ type: "text", text: "fictional reply" }];
  await fixture(dir, "truncated.jsonl", [missing]);
  const d = await discoverPeriodUsage([root("claude", "c", dir)], limits);
  const s = summar(d, "2026-12");
  assert.equal(s.coverage.scanComplete, true);
  assert.equal(s.coverage.complete, false);
  assert.equal(s.summary.unresolved[0]?.reason, "missing-assistant-usage");
  assert.equal(totalTokens(s.summary.total), 0);
});

test("metadata-only and rate-limit-only known sessions are not falsely flagged", async t => {
  const dir = await sandbox(t), a = join(dir, "a"), b = join(dir, "b");
  await fixture(a, "metadata.jsonl", [
    row(before, "session_meta", { id: "metadata" }), row(before, "turn_context", { model: "gpt-5.5" }),
    emptyRate(before, null), emptyRate(before, {}), emptyRate(before, undefined),
    row(before, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "not assistant" }] }),
    row(before, "response_item", { type: "message", role: "assistant", content: [] }),
  ]);
  const synthetic = claude("metadata", before, 1); synthetic.message.model = "<synthetic>"; delete synthetic.message.usage;
  await fixture(b, "metadata.jsonl", [{ type: "user", sessionId: "metadata", timestamp: before }, synthetic]);
  const d = await discoverPeriodUsage([root("codex", "a", a), root("claude", "b", b)], limits);
  assert.equal(d.coverage.complete, true);
  assert.equal(summar(d, "2026-12").coverage.complete, true);
  assert.equal(total(d, "2026-12"), 0);
  assert.equal(d.data.unresolved.length, 0);
});

test("explicit actual zero usage and normal usage both remain valid, even with assistant content", async t => {
  const dir = await sandbox(t), a = join(dir, "a"), b = join(dir, "b");
  await fixture(a, "zero.jsonl", [
    row(before, "session_meta", { id: "zero" }), row(before, "turn_context", { model: "gpt-5.5" }),
    count(before, tok(0)), assistant(before), emptyRate(before, {}),
  ]);
  await fixture(a, "nonzero.jsonl", [...codex("normal"), assistant(before), emptyRate(before, null)]);
  const explicitZero = claude("zero", before, 1);
  explicitZero.message.usage = { input_tokens: 0, output_tokens: 0 };
  await fixture(b, "zero.jsonl", [explicitZero]);
  await fixture(b, "normal.jsonl", [claude("normal", before, 1)]);
  const d = await discoverPeriodUsage([root("codex", "a", a), root("claude", "b", b)], limits);
  assert.equal(d.coverage.complete, true);
  assert.equal(d.data.unresolved.length, 0);
  assert.equal(total(d, "2026-12"), 22000);
});

test("valid usage in one Codex session in a source cannot mask another assistant-only session", async t => {
  const dir = await sandbox(t);
  await fixture(dir, "multi.jsonl", [
    row(before, "session_meta", { id: "without" }), row(before, "turn_context", { model: "gpt-5.5" }),
    assistant(before), ...codex("with"), assistant(before),
  ]);
  const d = await discoverPeriodUsage([root("codex", "c", dir)], limits);
  assert.equal(total(d, "2026-12"), 11000);
  assert.equal(d.coverage.complete, false);
  assert.deepEqual(d.data.unresolved.map(x => [x.evidence.sessionId, x.reason]), [["without", "assistant-without-cumulative-usage"]]);
});

test("Claude mixed same-message snapshots with missing usage are conservatively pending", async t => {
  const dir = await sandbox(t);
  const known = claude("mixed", before, 1), missing = structuredClone(known);
  delete missing.message.usage;
  await fixture(dir, "mixed.jsonl", [known, missing]);
  const d = await discoverPeriodUsage([root("claude", "c", dir)], limits);
  assert.equal(d.coverage.complete, false);
  assert.equal(total(d, "2026-12"), 0);
  assert.equal(d.data.unresolved[0]?.reason, "missing-assistant-usage");
});
test("rate-limit-only assistant session still lacks usage, and unidentified assistant source is pending", async t => {
  const dir = await sandbox(t);
  await fixture(dir, "known.jsonl", [
    row(before, "session_meta", { id: "known" }), row(before, "turn_context", { model: "gpt-5.5" }),
    assistant(before), emptyRate(before, null), emptyRate(before, {}), emptyRate(before, undefined),
  ]);
  await fixture(dir, "unknown.jsonl", [assistant(before)]);
  const d = await discoverPeriodUsage([root("codex", "c", dir)], limits);
  assert.equal(d.coverage.scanComplete, true);
  assert.equal(d.coverage.complete, false);
  assert.equal(total(d, "2026-12"), 0);
  assert.deepEqual(new Set(d.data.unresolved.map(x => x.reason)), new Set([
    "assistant-without-cumulative-usage", "assistant-without-session-identity", "unproved-source-session-identity",
  ]));
});
