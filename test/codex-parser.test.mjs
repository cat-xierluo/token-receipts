import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { CodexParser } from "../dist/core/codex-parser.js";

function line(type, payload) {
  return { timestamp: "2026-01-01T00:00:00Z", type, payload };
}
const event = (type, fields) => line("event_msg", { type, ...fields });
const tokenCount = (usage) => event("token_count", {
  info: { total_token_usage: usage },
});

async function fixture(t, records) {
  const home = await mkdtemp(join(tmpdir(), "receipt-fixture-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, ".codex", "sessions");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "synthetic.jsonl");
  await writeFile(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return { home, path };
}

const records = [
  line("session_meta", { id: "synthetic-session" }),
  line("turn_context", { model: "gpt-5.5" }),
  event("user_message", { message: "Synthetic first task" }),
  tokenCount({ input_tokens: 40000, cached_input_tokens: 10000, output_tokens: 10000, reasoning_output_tokens: 4000, total_tokens: 50000 }),
  event("user_message", { message: "Synthetic second task" }),
  tokenCount({ input_tokens: 100000, cached_input_tokens: 40000, output_tokens: 100000, reasoning_output_tokens: 30000, total_tokens: 200000 }),
];

test("cumulative Codex usage counts reasoning exactly once", async (t) => {
  const { path } = await fixture(t, records);
  const parsed = await new CodexParser().parseTranscript(path);
  assert.equal(parsed.totalInputTokens, 60000);
  assert.equal(parsed.totalCacheReadTokens, 40000);
  assert.equal(parsed.totalOutputTokens, 100000);
  assert.equal(parsed.totalTokens, 200000);
  assert.equal(parsed.totalTokens, parsed.totalInputTokens + parsed.totalCacheReadTokens + parsed.totalOutputTokens);
  assert.ok(Math.abs(parsed.totalCost - 3.32) < 1e-8);
  assert.equal(parsed.modelSummaries[0].outputTokens, 100000);
});

test("counts every user message without replacing the first prompt", async (t) => {
  const { path } = await fixture(t, records);
  const parsed = await new CodexParser().parseTranscript(path);
  assert.equal(parsed.userMessageCount, 2);
  assert.equal(parsed.firstPrompt, "Synthetic first task");
  assert.equal(parsed.sessionSlug, "synthetic-first-task");
});

test("first real prompt equal to the fallback text is not replaced", async (t) => {
  const { path } = await fixture(t, [
    event("user_message", { message: "" }),
    event("user_message", { message: "No prompt available" }),
    event("user_message", { message: "Synthetic later prompt" }),
  ]);
  const parsed = await new CodexParser().parseTranscript(path);
  assert.equal(parsed.userMessageCount, 3);
  assert.equal(parsed.firstPrompt, "No prompt available");
  assert.equal(parsed.sessionSlug, "no-prompt-available");
});

test("legacy reports without reasoning fields still aggregate", async (t) => {
  const { path } = await fixture(t, [tokenCount({ input_tokens: 10, output_tokens: 20 })]);
  const parsed = await new CodexParser().parseTranscript(path);
  assert.equal(parsed.totalInputTokens, 10);
  assert.equal(parsed.totalOutputTokens, 20);
  assert.equal(parsed.totalTokens, 30);
  assert.equal(parsed.firstPrompt, "No prompt available");
  assert.equal(parsed.sessionSlug, "untitled-session");
});

test("public generate CLI reports the corrected output quantity and total", async (t) => {
  const { home, path } = await fixture(t, records);
  const result = spawnSync(process.execPath, ["bin/token-receipts.js", "generate", "--session", path, "--output", "console", "--location", "Synthetic"], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), FORCE_COLOR: "0", NO_COLOR: "1" },
    encoding: "utf8", input: "", timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Output tokens\s+100,000/);
  assert.match(result.stdout, /TOTAL\s+\$3\.32/);
});
