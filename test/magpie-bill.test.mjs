import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { test as nodeTest } from "node:test";

// The fake executable is a POSIX shell script, never a real Magpie install.
const test = (name, fn) => nodeTest(name, { skip: process.platform === "win32" }, fn);

const head = "time,agent,model,cost_usd,input_tokens,output_tokens,status,error";
const row = (cost, input = "10", output = "20", status = "200", error = "false") =>
  `2026-01-01T00:00:00Z,synthetic-agent,synthetic-model,${cost},${input},${output},${status},${error}`;

async function run(t, csv) {
  const home = await mkdtemp(join(tmpdir(), "bill-fixture-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "magpie"), '#!/bin/sh\n[ "$1 $2 $3" = "usage 7d --csv" ] || exit 2\n/bin/cat "$SYNTHETIC_CSV"\n', { mode: 0o700 });
  const input = join(home, "fixture.csv");
  await writeFile(input, csv);
  return spawnSync(process.execPath, ["bin/token-receipts.js", "magpie", "7d", "--output", "console"], {
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, SYNTHETIC_CSV: input, FORCE_COLOR: "0", NO_COLOR: "1" },
    encoding: "utf8", input: "", timeout: 15000,
  });
}

function expectRejected(result) {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /invalid CSV/);
  assert.doesNotMatch(result.stdout, /API 总费用/);
}

test("normal, scientific-notation, unpriced, and failed rows aggregate correctly", async (t) => {
  const result = await run(t, `${head}\n${row("1.25")}\n${row("2.5e-1")}\n${row("")}\n${row("99", "", "", "500", "true")}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /API 总费用\s+\$1\.50/);
  assert.match(result.stdout, /请求数\s+3/);
  assert.match(result.stdout, /未计价\s+1\b/);
  assert.match(result.stdout, /失败请求\s+1\b/);
});

for (const [label, csv] of [
  ["malformed cost prefix", `${head}\n${row("1.25oops")}\n`],
  ["non-finite cost", `${head}\n${row("NaN")}\n`],
  ["malformed token count", `${head}\n${row("1.25", "ten")}\n`],
  ["fractional token count", `${head}\n${row("1.25", "1.5")}\n`],
  ["negative token count", `${head}\n${row("1.25", "-2")}\n`],
  ["malformed CSV quote in cost", `${head}\n${row('1".25"')}\n`],
  ["duplicate cost header", `${head},cost_usd\n${row("1.25")},0\n`],
  ["non-finite aggregate cost", `${head}\n${row("1e308")}\n${row("1e308")}\n`],
]) {
  test(`rejects ${label} rather than rendering a misleading receipt`, async (t) => {
    expectRejected(await run(t, csv));
  });
}

test("valid quoted fields, doubled quotes, and embedded newlines preserve the bill", async (t) => {
  const csv = `${head}\n2026-01-01T00:00:00Z,"agent, \"\"quoted\"\"\nname",synthetic-model,"1.25",10,20,200,false\n`;
  const result = await run(t, csv);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /API 总费用\s+\$1\.25/);
});
