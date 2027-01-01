import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { realpath, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMagpiePeriod, parseMagpiePort, parseMagpieSummary } from "../dist/core/magpie-period.js";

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
async function run(f, args, code = 0) {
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
    assert.ok(result.stdout);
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
