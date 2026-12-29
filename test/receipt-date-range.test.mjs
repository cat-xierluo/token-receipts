import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

async function cli(t, args, instant, zone) {
  const home = await mkdtemp(join(tmpdir(), "receipt-date-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // Fix the clock only in the child. Empty synthetic HOME means no transcript,
  // exchange rate, device, or geolocation request is ever needed.
  const freeze = `const D = globalThis.Date; globalThis.Date = class extends D { constructor(...a) { super(...(a.length ? a : [${JSON.stringify(instant)}])); } static now() { return D.parse(${JSON.stringify(instant)}); } };`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(freeze)}`, "bin/token-receipts.js", ...args, "--output", "console", "--location", "Synthetic"], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), TZ: zone, FORCE_COLOR: "0", NO_COLOR: "1" },
    encoding: "utf8", input: "", timeout: 15000,
  });
  return result;
}

for (const [label, args, instant, zone, expected] of [
  ["today at UTC+8 midnight", ["daily", "--date", "today"], "2026-02-28T16:30:00Z", "Asia/Shanghai", "2026-03-01"],
  ["yesterday at UTC+8 midnight", ["daily", "--date", "yesterday"], "2026-02-28T16:30:00Z", "Asia/Shanghai", "2026-02-28"],
  ["today west of UTC", ["daily"], "2026-03-01T00:30:00Z", "America/Los_Angeles", "2026-02-28"],
  ["last month from March 31", ["monthly", "--month", "last-month"], "2026-03-31T12:00:00Z", "UTC", "2026-02"],
  ["last month crosses year", ["monthly", "--month", "last-month"], "2026-01-31T12:00:00Z", "UTC", "2025-12"],
  ["valid leap day", ["daily", "--date", "2024-02-29"], "2026-01-01T12:00:00Z", "UTC", "2024-02-29"],
]) {
  test(label, async (t) => {
    const result = await cli(t, args, instant, zone);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`No sessions found for ${expected}.`), result.stdout);
  });
}

for (const args of [["daily", "--date", "2026-02-29"], ["daily", "--date", "2026-13-01"], ["monthly", "--month", "2026-00"], ["monthly", "--month", "2026-13"]]) {
  test(`rejects impossible date ${args.at(-1)}`, async (t) => {
    const result = await cli(t, args, "2026-01-01T12:00:00Z", "UTC");
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Invalid (date|month)/);
    assert.doesNotMatch(result.stdout, /Scanning sessions/);
  });
}
