import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  copyFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DailyAggregator } from "../dist/core/daily-aggregator.js";
import { CodexParser } from "../dist/core/codex-parser.js";

const cli = fileURLToPath(new URL("../bin/token-receipts.js", import.meta.url));
const date = "2026-12-30";
const timestamp = date + "T12:00:00Z";
const model = "glm-4-plus";
const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const fname = "rollout-" + date + "T12-00-00-fixture.jsonl";

function stream(session, n = 1000000, conflictingMeta = false) {
  const rows = [
    { type: "session_meta", timestamp, payload: { id: session } },
    ...(conflictingMeta
      ? [{ type: "session_meta", timestamp, payload: { id: other } }]
      : []),
    { type: "turn_context", timestamp, payload: { model } },
    {
      type: "event_msg",
      timestamp,
      payload: { type: "user_message", message: "Fictional test only" },
    },
    {
      type: "event_msg",
      timestamp,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 500000,
            output_tokens: 500000,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  if (n > 500000)
    rows.push({
      type: "event_msg",
      timestamp,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: n,
            output_tokens: n,
            reasoning_output_tokens: 0,
          },
        },
      },
    });
  rows.push({
    type: "event_msg",
    timestamp,
    payload: {
      type: "task_complete",
      completed_at: Date.parse(timestamp) / 1000,
    },
  });
  return rows.map((x) => JSON.stringify(x)).join("\n") + "\n";
}
function sha(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

for (const [scenario, count, amount, tokens] of [
  ["single", 1, "¥10.00", "1,000,000"],
  ["exact-copy", 1, "¥10.00", "1,000,000"],
  ["same-id-renamed-copy", 1, "¥10.00", "1,000,000"],
  ["same-id-conflict", 2, "¥15.00", "1,500,000"],
  ["different-id-same-name", 2, "¥20.00", "2,000,000"],
  ["missing-id-copy", 2, "¥20.00", "2,000,000"],
  ["contradictory-id-copy", 2, "¥20.00", "2,000,000"],
]) {
  test(
    "daily and monthly preserve safe copy identity: " + scenario,
    { timeout: 90000, skip: process.platform === "win32" },
    async (t) => {
      const home = mkdtempSync(join(tmpdir(), "receipt-copy-identity-"));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const active = join(home, ".codex", "sessions", "2026", "12", "30");
      const archive = join(home, ".codex", "archived_sessions");
      for (const dir of [
        active,
        archive,
        join(home, "Desktop"),
        join(home, ".token-receipts"),
        join(home, "shim"),
      ])
        mkdirSync(dir, { recursive: true });
      for (const op of ["open", "xdg-open"])
        writeFileSync(join(home, "shim", op), "#!/bin/sh\nexit 0\n", {
          mode: 0o700,
        });
      writeFileSync(
        join(home, ".token-receipts", "exchange-rate-cache.json"),
        JSON.stringify({ rate: 7.25, fetchedAt: date + "T12:10:00Z" }),
      );
      const preload = join(home, "fixture.mjs");
      writeFileSync(
        preload,
        `const NativeDate=Date; globalThis.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:["${date}T12:30:00Z"]))}static now(){return NativeDate.parse("${date}T12:30:00Z")}};globalThis.fetch=()=>{throw Error("Fixture network disabled")}`,
      );
      const a = join(active, fname);
      const b = join(
        archive,
        scenario === "same-id-renamed-copy"
          ? "rollout-" + date + "T12-01-00-renamed.jsonl"
          : fname,
      );
      writeFileSync(
        a,
        stream(
          scenario === "missing-id-copy" ? "" : id,
          1000000,
          scenario === "contradictory-id-copy",
        ),
      );
      if (
        [
          "exact-copy",
          "same-id-renamed-copy",
          "missing-id-copy",
          "contradictory-id-copy",
        ].includes(scenario)
      )
        copyFileSync(a, b);
      if (scenario === "same-id-conflict") writeFileSync(b, stream(id, 500000));
      if (scenario === "different-id-same-name")
        writeFileSync(b, stream(other));
      const paths = scenario === "single" ? [a] : [a, b];
      const before = paths.map(sha);
      if (scenario.endsWith("-copy")) assert.equal(before[0], before[1]);
      if (
        scenario === "same-id-conflict" ||
        scenario === "different-id-same-name"
      )
        assert.notEqual(before[0], before[1]);

      for (const [command, args] of [
        ["daily", ["--date", date]],
        ["monthly", ["--month", "2026-12"]],
      ]) {
        const run = spawnSync(
          process.execPath,
          [
            "--import",
            preload,
            cli,
            command,
            ...args,
            "--output",
            "console,html",
            "--location",
            "Synthetic",
          ],
          {
            cwd: home,
            env: {
              PATH: join(home, "shim") + ":" + process.env.PATH,
              HOME: home,
              XDG_CONFIG_HOME: home,
              XDG_CACHE_HOME: home,
              TZ: "UTC",
              TMPDIR: home,
            },
            input: "",
            encoding: "utf8",
            timeout: 30000,
          },
        );
        assert.equal(run.status, 0, run.stderr);
        const text = run.stdout.match(/(\d+) sessions, (¥[\d.]+) total/);
        assert(text, run.stdout);
        assert.equal(Number(text[1]), count);
        assert.equal(text[2], amount);
        const file = readdirSync(join(home, "Desktop")).find(
          (x) =>
            x.startsWith(command === "daily" ? "daily-" : "monthly-") &&
            x.endsWith(".html"),
        );
        assert(file);
        const html = readFileSync(join(home, "Desktop", file), "utf8");
        assert.equal(
          html.match(/<span>TOTAL<\/span>\s*<span>(¥[\d.]+)<\/span>/)?.[1],
          amount,
        );
        assert.equal(
          html.match(
            /<div>Sessions<\/div>.*?<div class="value">(\d+)<\/div>/,
          )?.[1],
          String(count),
        );
        assert.equal(
          html.match(/Input tokens<\/span>\s*<span>([\d,]+)<\/span>/)?.[1],
          tokens,
        );
        for (const secret of [id, other, ...before]) {
          assert(!html.includes(secret));
          assert(!run.stdout.includes(secret));
        }
      }
      const parsed = await new CodexParser().parseTranscript(a);
      const summary = await new DailyAggregator().aggregate(paths, date, 7.25);
      assert.equal(summary.sessionCount, count);
      assert(!("snapshotKey" in parsed));
      assert(!("snapshotKey" in summary));
      for (const secret of [id, other, ...before])
        assert(!JSON.stringify(summary).includes(secret));
      assert.deepEqual(paths.map(sha), before);
    },
  );
}
