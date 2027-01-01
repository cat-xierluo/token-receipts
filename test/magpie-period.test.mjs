import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { realpath, mkdtemp, readdir, rm, readFile, writeFile, symlink, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMagpiePeriod, parseMagpiePort, parseMagpieSummary } from "../dist/core/magpie-period.js";
import { renderMagpiePeriodHtml } from "../dist/core/magpie-period-html.js";

const bin = fileURLToPath(new URL("../bin/token-receipts.js", import.meta.url));

async function fixture(t, handler) {
  const home = await mkdtemp(join(tmpdir(), "magpie-period-fixture-"));
  const root = await realpath(home);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, method: req.method, authorization: req.headers.authorization });
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  return { home: root, requests, port: server.address().port };
}
function summary(range, override = {}) {
  return {
    period: range, since: range.split("..")[0] + "T00:00:00+04:00",
    calls: 5, errors: 1, canceled: 1, retried: 1,
    input: 100, output: 200, cache_read: 300, cache_write: 400, cache_write_1h: 29, reasoning: 50,
    cost: 1.25, unpriced: 0, credited: 6, credits: 1.5,
    accounts: [{ name: "fictional account never output" }],
    sessions: [{ id: "fictional session never output" }],
    path: "/fictional/private/log",
    ...override,
  };
}
function json(res, value, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}
function queriedRange(req) {
  return new URL(req.url, "http://127.0.0.1").searchParams.get("period");
}
async function run(f, args, code = 0, expectOutput = true) {
  const result = await new Promise(resolve => {
    execFile(process.execPath, [bin, ...args], {
      env: { ...process.env, HOME: f.home, USERPROFILE: f.home, NO_COLOR: "1" },
      timeout: 30_000, maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  assert.equal(result.error?.code ?? 0, code, result.stderr);
  if (code === 1) {
    assert.equal(result.stdout, "");
    assert.ok(result.stderr);
  } else {
    assert.equal(result.stderr, "");
    if (expectOutput) assert.ok(result.stdout);
    else assert.equal(result.stdout, "");
  }
  assert.deepEqual(await readdir(f.home), []);
  assert.doesNotMatch(result.stdout + result.stderr, /fictional account never output|fictional session never output|\/fictional\/private\/log/);
  return result;
}
const args = (period, port, format = "json") => ["magpie-period", period, "--port", String(port), "--output", format];

test("exact day and inclusive month ranges: leap years, no local zone conversion", () => {
  assert.deepEqual(parseMagpiePeriod("2028-02"), {
    label: "2028-02", from: "2028-02-01", through: "2028-02-29", range: "2028-02-01..2028-02-29",
  });
  assert.equal(parseMagpiePeriod("1900-02").through, "1900-02-28");
  assert.equal(parseMagpiePeriod("2000-02").through, "2000-02-29");
  assert.equal(parseMagpiePeriod("2027-01-01").range, "2027-01-01..2027-01-01");
  for (const bad of ["2027-02-29", "2026-04-31", "2027-13", "2027-00", "2027-01-00", "0000-12", "2027-1", "2027-01\n", "today", "2027-01..2027-02", "last:24h"]) {
    assert.throws(() => parseMagpiePeriod(bad), /date|month/);
  }
  for (const bad of ["0", "65536", "1e2", "012", "3425\n", "-1", "127.0.0.1", "3425/path"]) {
    assert.throws(() => parseMagpiePort(bad), /port/);
  }
});

test("compiled command sends exactly one local gateway request per day/month; no double counting", async t => {
  const f = await fixture(t, (req, res) => json(res, summary(queriedRange(req))));
  for (const [period, range] of [
    ["2026-12-31", "2026-12-31..2026-12-31"],
    ["2027-01", "2027-01-01..2027-01-31"],
    ["2028-02", "2028-02-01..2028-02-29"],
  ]) {
    const result = JSON.parse((await run(f, args(period, f.port))).stdout);
    assert.equal(result.source, "magpie-gateway-summary");
    assert.equal(result.period, period);
    assert.equal(result.range.from + ".." + result.range.through, range);
    assert.equal(result.range.since, range.split("..")[0] + "T00:00:00+04:00");
    assert.equal(result.range.calendar, "Magpie configured calendar");
    assert.deepEqual(result.requests, { total: 5, failed: 1, canceled: 1, answered: 3, answeredAfterRetry: 1 });
    assert.equal(result.usage.reportedTokens, 1000);
    assert.equal(result.usage.reasoningTokens, 50);
    assert.equal(result.usage.cacheWrite1hTokens, 29);
    assert.equal(result.pricedSubtotalUsd, 1.25);
    assert.deepEqual(result.credits, { amount: 1.5, reportedRecords: 6 });
    assert.equal(result.status, "reported");
    assert.equal(result.rowUsageCompleteness, "not-verifiable-from-summary");
    assert.doesNotMatch(JSON.stringify(result), /"accounts"|"sessions"|"path"/);
  }
  assert.deepEqual(f.requests, [
    { path: "/v1/magpie/usage?period=2026-12-31..2026-12-31", method: "GET", authorization: undefined },
    { path: "/v1/magpie/usage?period=2027-01-01..2027-01-31", method: "GET", authorization: undefined },
    { path: "/v1/magpie/usage?period=2028-02-01..2028-02-29", method: "GET", authorization: undefined },
  ]);
});

test("known gap report is partial, never equates zero priced subtotal or credits to actual free use", async t => {
  const f = await fixture(t, (req, res) => json(res, summary(queriedRange(req), {
    cost: 0, unpriced: 7, unread: "/fictional/private/log",
    cache_unknown: 20, cache_unknown_calls: 8, credited: 2, credits: 0,
  })));
  const report = JSON.parse((await run(f, args("2027-01-01", f.port), 2)).stdout);
  assert.equal(report.status, "partial");
  assert.deepEqual(report.partialReasons, ["unread-log", "unpriced-usage", "unknown-cache-usage"]);
  assert.deepEqual(report.credits, { amount: 0, reportedRecords: 2 });
  assert.equal(report.pricedSubtotalUsd, 0);
  const text = (await run(f, args("2027-01", f.port, "console"), 2)).stdout;
  assert.match(text, /PARTIAL/);
  assert.match(text, /Priced subtotal \(Magpie estimate\): USD 0/);
  assert.match(text, /Per-request missing usage cannot be verified/);
  assert.match(text, /plan units, not USD/);
});

test("zero summary with absent optional counters is reported, not completeness or free-use certification", () => {
  const period = parseMagpiePeriod("2027-01");
  const result = parseMagpieSummary({
    period: period.range, since: "2027-01-01T00:00:00Z",
    calls: 0, errors: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost: 0, unpriced: 0,
  }, period);
  assert.equal(result.credits, null);
  assert.equal(result.status, "reported");
  assert.equal(result.rowUsageCompleteness, "not-verifiable-from-summary");
  assert.ok(!Object.hasOwn(result, "complete"));
});

test("malformed summary fields cannot silently become zero or a different date", () => {
  const period = parseMagpiePeriod("2027-01");
  for (const fix of [
    { period: "30d" },
    { since: "2026-12-31T00:00:00Z" },
    { since: "2027-01-01" },
    { since: "2027-01-01T24:00:00Z" },
    { calls: "5" }, { input: null }, { output: -1 }, { reasoning: 0.5 }, { unpriced: undefined },
    { canceled: 4, errors: 2 }, { retried: 4 },
    { cache_write_1h: 500 }, { cache_unknown: 900 },
    { input: Number.MAX_SAFE_INTEGER }, { cost: -0.01 }, { cost: NaN },
    { unread: true }, { credits: 2, credited: 0 },
  ]) {
    assert.throws(() => parseMagpieSummary(summary(period.range, fix), period), /Invalid Magpie/);
  }
});

test("compiled CLI rejects invalid input before any request; old Magpie help contract stays unchanged", async t => {
  const f = await fixture(t, (req, res) => json(res, summary(queriedRange(req))));
  for (const a of [
    args("2027-02-29", f.port), args("2027-01", "127.0.0.1"), args("2027-01", f.port, "bt"),
    ["magpie-period", "2027-01", "--host", "example.invalid"],
    ["magpie-period", "2027-01", "--port", "0"],
  ]) await run(f, a, 1);
  const help = (await run(f, ["magpie", "--help"])).stdout;
  assert.match(help, /today \| 7d \| 30d/);
  assert.equal(f.requests.length, 0);
});

test("unsupported HTTP, redirect, wrong period, invalid JSON and excessive body fail without a receipt", async t => {
  let mode = "";
  const f = await fixture(t, (req, res) => {
    switch (mode) {
      case "bad-status": return json(res, { error: "fictional account never output" }, 404);
      case "permission": return json(res, {}, 403);
      case "redirect":
        res.writeHead(302, { location: "/unexpected-target" });
        return res.end();
      case "range": return json(res, summary("30d", { since: "2026-12-01T00:00:00Z" }));
      case "json":
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end('{"period":');
      case "type":
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end("<html>unrelated service</html>");
      case "bound":
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(32 * 1024 * 1024 + 1) });
        return res.end();
      case "chunk-bound": {
        res.writeHead(200, { "Content-Type": "application/json" });
        // No Content-Length; actual streamed body still must be bounded.
        const chunk = Buffer.alloc(1024 * 1024, 32);
        return res.end(Buffer.concat(Array(33).fill(chunk)));
      }
      case "broken":
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "10000" });
        res.write('{"period":');
        return res.destroy();
    }
  });
  for (mode of ["bad-status", "permission", "redirect", "range", "json", "type", "bound", "chunk-bound", "broken"]) {
    await run(f, args("2027-01", f.port), 1);
  }
  assert.equal(f.requests.length, 9);
  assert.ok(f.requests.every(r => r.path === "/v1/magpie/usage?period=2027-01-01..2027-01-31"));
});

function group(id, calls, input, output, cache_read, cache_write, reasoning, cost, extra = {}) {
  return { id, calls, input, output, cache_read, cache_write, reasoning, cost, unpriced: 0, ...extra };
}
function grouped(range) {
  return summary(range, {
    agents: [
      group("agent-one", 2, 50, 80, 100, 200, 20, 0.5, {
        name: "private-display-fixture", account: "private-account-fixture",
      }),
      group("agent-two", 3, 50, 120, 200, 200, 30, 0.75),
    ],
    models: [
      group("provider-one/auto → general-model @ private-host-fixture", 1, 10, 20, 30, 40, 5, 0.125, {
        provider: "provider-one", model: "general-model", name: "private-model-display-fixture",
        host: "private-host-fixture", sub: "private-sub-fixture", asked: "private-asked-fixture",
        providerKeyId: "private-provider-key-fixture", callerKeyName: "private-caller-key-fixture",
        account: "private-model-account-fixture", path: "/fictional/private/log",
      }),
      group("provider-one/general-model @ other-private-host-fixture", 2, 40, 60, 70, 160, 15, 0.375, {
        provider: "provider-one", model: "general-model", host: "other-private-host-fixture",
      }),
      group("provider-two/general-model", 2, 50, 120, 200, 200, 30, 0.75, {
        provider: "provider-two", model: "general-model",
      }),
    ],
    // These are not fields of the gateway summary. A client must not
    // combine them with its totals or silently fall back to direct usage.
    direct: { calls: 99999, cost: 99999, agents: [{ id: "direct-only-fixture" }] },
    rows: [{ id: "request-only-fixture" }],
  });
}
const breakdownArgs = (period, port, format = "json") => [...args(period, port, format), "--breakdown"];

test("opt-in breakdown uses one gateway summary and separates same model across providers", async t => {
  const f = await fixture(t, (req, res) => json(res, grouped(queriedRange(req))));
  const ordinary = JSON.parse((await run(f, args("2027-01", f.port))).stdout);
  assert.ok(!Object.hasOwn(ordinary, "breakdown"));
  const got = JSON.parse((await run(f, breakdownArgs("2027-01", f.port))).stdout);
  const { breakdown, ...totals } = got;
  assert.deepEqual(totals, ordinary);
  assert.equal(breakdown.agents.status, "reported");
  assert.equal(breakdown.models.status, "reported");
  assert.equal(breakdown.models.sourceGroups, 3);
  assert.equal(breakdown.models.rows.length, 2);
  const byProvider = new Map(breakdown.models.rows.map(row => [row.provider, row]));
  assert.deepEqual(byProvider.get("provider-one"), {
    provider: "provider-one", model: "general-model",
    calls: 3, inputTokens: 50, outputTokens: 80, cacheReadTokens: 100,
    cacheWriteTokens: 200, reasoningTokens: 20, reportedTokens: 430,
    pricedSubtotalUsd: 0.5, unpricedCalls: 0,
  });
  assert.equal(byProvider.get("provider-two").model, "general-model");
  assert.equal(byProvider.get("provider-two").reportedTokens, 570);
  assert.equal(byProvider.get("provider-two").pricedSubtotalUsd, 0.75);
  assert.deepEqual(breakdown.agents.rows.map(row => row.agent).sort(), ["agent-one", "agent-two"]);
  assert.equal(got.pricedSubtotalUsd, 1.25);
  assert.equal(got.requests.total, 5);
  assert.doesNotMatch(JSON.stringify(got), /private-[a-z-]*fixture|direct-only-fixture|request-only-fixture|99999/);
  const text = (await run(f, breakdownArgs("2027-01", f.port, "console"))).stdout;
  assert.match(text, /separate views.*do not add them together/);
  assert.match(text, /provider-one \/ general-model/);
  assert.match(text, /provider-two \/ general-model/);
  assert.doesNotMatch(text, /private-[a-z-]*fixture|direct-only-fixture|99999/);
  assert.equal(f.requests.length, 3);
  assert.ok(f.requests.every(r => r.path === "/v1/magpie/usage?period=2027-01-01..2027-01-31" &&
    r.method === "GET" && r.authorization === undefined));
});

test("missing, empty and malformed breakdown sections do not become zero usage", async t => {
  const f = await fixture(t, (req, res) => json(res, summary(queriedRange(req), {
    models: [],
  })));
  const normal = JSON.parse((await run(f, args("2027-01", f.port))).stdout);
  assert.equal(normal.status, "reported");
  assert.ok(!Object.hasOwn(normal, "breakdown"));
  const got = JSON.parse((await run(f, breakdownArgs("2027-01", f.port), 2)).stdout);
  assert.equal(got.status, "partial");
  assert.deepEqual(got.partialReasons, ["breakdown-incomplete"]);
  assert.equal(got.requests.total, 5);
  assert.equal(got.pricedSubtotalUsd, 1.25);
  assert.deepEqual(got.breakdown.agents, { status: "unavailable", reasons: ["missing-section"] });
  assert.equal(got.breakdown.models.status, "partial");
  assert.deepEqual(got.breakdown.models.reasons, ["summary-mismatch"]);
  const period = parseMagpiePeriod("2027-01");
  const bad = parseMagpieSummary(summary(period.range, { agents: null, models: "not an array" }), period, true);
  assert.deepEqual(bad.breakdown.agents, { status: "unavailable", reasons: ["invalid-section"] });
  assert.deepEqual(bad.breakdown.models, { status: "unavailable", reasons: ["invalid-section"] });
  assert.equal(f.requests.length, 2);
});

test("duplicate groups, invalid counts and unsafe labels are withheld without exposing private fields", async t => {
  const f = await fixture(t, (req, res) => json(res, summary(queriedRange(req), {
    agents: [
      group("duplicate-agent", 1, 1, 1, 1, 1, 1, 1),
      group("duplicate-agent", 2, 1, 1, 1, 1, 1, 1),
      group("bad-agent", "1", 1, 1, 1, 1, 1, 1),
      group("fictional@example.invalid", 1, 1, 1, 1, 1, 1, 1),
      group("good-agent", 1, 1, 1, 1, 1, 1, 1),
    ],
    models: [
      group("group-one", 1, 1, 1, 1, 1, 1, 1, {
        provider: "192.0.2.1", model: "public-model",
      }),
      group("group-two", 1, 1, 1, 1, 1, 1, 1, {
        provider: "model-provider", model: "accounts/private-account-fixture/models/name",
      }),
      group("group-three", 1, 1, 1, 1, 1, 1, 1, {
        provider: "private-key-fixture", model: "public-model",
      }),
      group("group-four", 1, 1, 1, 1, 1, 1, 1, {
        provider: "model-provider", model: "openai/gpt-5.5", providerKeyId: "private-key-fixture",
      }),
      group("group-five", 1, Number.MAX_SAFE_INTEGER, 1, 1, 1, 1, 1, {
        provider: "model-provider", model: "overflow-model",
      }),
    ],
  })));
  const r = JSON.parse((await run(f, breakdownArgs("2027-01", f.port), 2)).stdout);
  assert.equal(r.pricedSubtotalUsd, 1.25);
  assert.equal(r.breakdown.agents.status, "partial");
  assert.equal(r.breakdown.agents.invalidGroups, 3);
  assert.equal(r.breakdown.agents.redactedGroups, 1);
  assert.deepEqual(r.breakdown.agents.rows.map(row => row.agent), ["good-agent"]);
  assert.equal(r.breakdown.models.status, "partial");
  assert.equal(r.breakdown.models.invalidGroups, 1);
  assert.equal(r.breakdown.models.redactedGroups, 3);
  assert.deepEqual(r.breakdown.models.rows.map(row => row.model), ["openai/gpt-5.5"]);
  assert.doesNotMatch(JSON.stringify(r), /duplicate-agent|bad-agent|fictional@example.invalid|192\.0\.2\.1|private-[a-z-]*fixture|overflow-model|"id"|"host"|"account"/);
  assert.equal(f.requests.length, 1);
});

test("breakdown group and display bounds stay explicit; empty zero summaries are not invented", () => {
  const p = parseMagpiePeriod("2027-01");
  const zero = {
    period: p.range, since: p.from + "T00:00:00Z", calls: 0, errors: 0,
    input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost: 0, unpriced: 0,
  };
  const empty = parseMagpieSummary({ ...zero, agents: [], models: [] }, p, true);
  assert.equal(empty.status, "reported");
  assert.deepEqual(empty.breakdown.agents.rows, []);
  const many = Array.from({ length: 101 }, (_, i) => group("agent-" + i, 0, 0, 0, 0, 0, 0, 0));
  const bounded = parseMagpieSummary({
    ...zero, agents: many, models: Array.from({ length: 1001 }, (_, i) => ({ id: "unneeded-" + i })),
  }, p, true);
  assert.equal(bounded.status, "partial");
  assert.equal(bounded.breakdown.agents.rows.length, 100);
  assert.equal(bounded.breakdown.agents.omittedRows, 1);
  assert.deepEqual(bounded.breakdown.agents.reasons, ["row-limit"]);
  assert.deepEqual(bounded.breakdown.models, { status: "unavailable", reasons: ["group-limit"] });
});

test("group unpriced records may exceed final request count; a cost-only discrepancy cannot replace the root subtotal", () => {
  const period = parseMagpiePeriod("2027-01");
  const agent = group("agent-one", 5, 100, 200, 300, 400, 50, 1.25, { unpriced: 7 });
  const model = group("provider-one/general-model", 5, 100, 200, 300, 400, 50, 1.25, {
    provider: "provider-one", model: "general-model", unpriced: 7,
  });
  const base = summary(period.range, { unpriced: 7, agents: [agent], models: [model] });
  const known = parseMagpieSummary(base, period, true);
  assert.equal(known.breakdown.models.status, "reported");
  assert.deepEqual(known.partialReasons, ["unpriced-usage"]);
  assert.equal(known.breakdown.models.rows[0].unpricedCalls, 7);
  assert.equal(known.breakdown.models.rows[0].calls, 5);
  const mismatch = parseMagpieSummary({ ...base, models: [{ ...model, cost: 0.75 }] }, period, true);
  assert.equal(mismatch.pricedSubtotalUsd, 1.25);
  assert.equal(mismatch.breakdown.models.status, "partial");
  assert.deepEqual(mismatch.breakdown.models.reasons, ["summary-mismatch"]);
  assert.deepEqual(mismatch.partialReasons, ["unpriced-usage", "breakdown-incomplete"]);
});

test("compiled HTML receipt uses the gateway calendar, source subtotal and known-gap semantics", async t => {
  const f = await fixture(t, (req, res) => json(res, summary(queriedRange(req), { cost: 0.00023 })));
  const day = (await run(f, args("2027-01-01", f.port, "html"))).stdout;
  assert.match(day, /^<!DOCTYPE html>/);
  assert.match(day, /Magpie 网关用量小票/);
  assert.match(day, /Gateway-only/);
  assert.match(day, /2027-01-01 — 2027-01-01（含首尾日期）/);
  assert.match(day, /2027-01-01T00:00:00\+04:00/);
  assert.match(day, /REPORTED · 已报告/);
  assert.match(day, /已计价估算小计/);
  assert.match(day, /USD 0\.00023/);
  assert.match(day, /不是实际扣费、发票或订阅费用/);
  assert.match(day, /不包括 Agent 直接会话日志/);
  assert.doesNotMatch(day, /class="receipt-section breakdown"/);
  assert.doesNotMatch(day, /<script|<iframe|<link|<img|window\.print|https?:\/\//i);
  assert.match(day, /default-src 'none'/);
  const month = (await run(f, args("2028-02", f.port, "html"))).stdout;
  assert.match(month, /2028-02-01 — 2028-02-29（含首尾日期）/);
  assert.match(month, /2028-02-01T00:00:00\+04:00/);
  assert.deepEqual(f.requests.map(r => r.path), [
    "/v1/magpie/usage?period=2027-01-01..2027-01-01",
    "/v1/magpie/usage?period=2028-02-01..2028-02-29",
  ]);
});

test("partial HTML and optional breakdown visibly preserve uncertainty and do not disclose private labels", async t => {
  const f = await fixture(t, (req, res) => {
    const payload = grouped(queriedRange(req));
    payload.unread = "/fictional/private/log";
    payload.unpriced = 7;
    payload.cache_unknown = 20;
    payload.cache_unknown_calls = 8;
    payload.credits = 0;
    payload.cost = 0;
    payload.models = undefined;
    json(res, payload);
  });
  const html = (await run(f, breakdownArgs("2027-01", f.port, "html"), 2)).stdout;
  assert.match(html, /PARTIAL · 部分数据/);
  assert.match(html, /部分用量日志未读/);
  assert.match(html, /存在未计价记录/);
  assert.match(html, /存在未知缓存用量/);
  assert.match(html, /分组明细不完整/);
  assert.match(html, /USD 0/);
  assert.match(html, /未计价记录不是零费用/);
  assert.match(html, /计划积分（非 USD）/);
  assert.match(html, /不能相加/);
  assert.match(html, /agent-one/);
  assert.match(html, /UNAVAILABLE · 暂不可用/);
  assert.match(html, /没有可展示的分组；不代表零用量/);
  assert.doesNotMatch(html, /private-[a-z-]*fixture|direct-only-fixture|request-only-fixture|99999/);
  assert.equal(f.requests.length, 1);

  // Even the renderer's public typed entry point must escape dynamic labels.
  const p = parseMagpiePeriod("2027-01");
  const report = parseMagpieSummary(grouped(p.range), p, true);
  const group = report.breakdown.models.rows[0];
  group.model = '<script>fixture_markup</script>';
  const escaped = renderMagpiePeriodHtml(report);
  assert.doesNotMatch(escaped, /<script>fixture_markup<\/script>/);
  assert.match(escaped, /&lt;script&gt;fixture_markup&lt;\/script&gt;/);
});

test("explicit HTML file output exclusively creates a new file and never overwrites an existing receipt", async t => {
  const f = await fixture(t, (req, res) => json(res, summary(queriedRange(req))));
  const outputDir = await mkdtemp(join(tmpdir(), "magpie-period-html-fixture-"));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const out = join(outputDir, "period.html");
  const output = [...args("2027-01", f.port, "html"), "--out", out];
  await run(f, output, 0, false);
  const saved = await readFile(out, "utf8");
  assert.match(saved, /Magpie 网关用量小票/);
  assert.match(saved, /2027-01-01 — 2027-01-31/);
  if (process.platform !== "win32") assert.equal((await lstat(out)).mode & 0o777, 0o600);

  // An existing ordinary file and symlink must be left byte-identical.
  await writeFile(out, "preserve this fictional receipt", "utf8");
  const denied = await run(f, output, 1);
  assert.match(denied.stderr, /already exists; no file was replaced/);
  assert.equal(await readFile(out, "utf8"), "preserve this fictional receipt");
  if (process.platform !== "win32") {
    const link = join(outputDir, "existing-link.html");
    await symlink(out, link);
    await run(f, [...args("2027-01", f.port, "html"), "--out", link], 1);
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.equal(await readFile(out, "utf8"), "preserve this fictional receipt");
  }
  const missing = join(outputDir, "no-parent", "period.html");
  await run(f, [...args("2027-01", f.port, "html"), "--out", missing], 1);
  await assert.rejects(lstat(join(outputDir, "no-parent")), { code: "ENOENT" });
});

test("invalid output options fail before a gateway request; partial file is labelled and bad response creates no file", async t => {
  let mode = "partial";
  const f = await fixture(t, (req, res) => {
    if (mode === "invalid") return json(res, { period: "30d" });
    json(res, summary(queriedRange(req), { unpriced: 1, cost: 0 }));
  });
  const dir = await mkdtemp(join(tmpdir(), "magpie-period-html-options-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = join(dir, "partial.html");
  await run(f, [...args("2027-01", f.port, "json"), "--out", filename], 1);
  await run(f, [...args("2027-01", f.port, "html"), "--out", join(dir, "invalid.txt")], 1);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(await readdir(dir), []);

  await run(f, [...args("2027-01", f.port, "html"), "--out", filename], 2, false);
  const html = await readFile(filename, "utf8");
  assert.match(html, /PARTIAL · 部分数据/);
  assert.match(html, /存在未计价记录/);
  assert.match(html, /USD 0/);
  mode = "invalid";
  const bad = join(dir, "bad.html");
  await run(f, [...args("2027-01", f.port, "html"), "--out", bad], 1);
  await assert.rejects(lstat(bad), { code: "ENOENT" });
  assert.deepEqual(await readdir(dir), ["partial.html"]);
  assert.equal(f.requests.length, 2);
});
