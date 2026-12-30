import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  utimesSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { TranscriptDataFetcher } from "../dist/core/transcript-data-fetcher.js";
import { CodexDataFetcher } from "../dist/core/codex-data-fetcher.js";
import { DailyAggregator } from "../dist/core/daily-aggregator.js";
import {
  combinedCostStatus,
  modelCostLabel,
  sessionPriceRows,
} from "../dist/utils/receipt-pricing.js";
import { ThermalPrinterRenderer } from "../dist/core/thermal-printer.js";

const cli = fileURLToPath(new URL("../bin/token-receipts.js", import.meta.url));
const date = "2026-12-30";
const timestamp = date + "T12:00:00Z";
const usage = { input_tokens: 1000000, output_tokens: 1000000 };
const unknown = "fictional-unpriced-model";
const free = "glm-4-flash";
const paid = "glm-4-plus";
const usd = "gpt-5.5";

function fixture(t, name, models, codex = false) {
  const home = mkdtempSync(join(tmpdir(), "receipt-unpriced-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(
    home,
    codex ? ".codex/sessions/2026/12/30" : ".claude/projects/synthetic",
  );
  for (const path of [
    folder,
    join(home, "Desktop"),
    join(home, ".token-receipts"),
    join(home, "shim"),
  ])
    mkdirSync(path, { recursive: true });
  const path = join(folder, name + ".jsonl");
  const rows = codex
    ? [
        { type: "session_meta", timestamp, payload: { id: name } },
        { type: "turn_context", timestamp, payload: { model: models[0] } },
        {
          type: "event_msg",
          timestamp,
          payload: {
            type: "user_message",
            message: "Synthetic receipt " + name,
          },
        },
        {
          type: "event_msg",
          timestamp,
          payload: { type: "token_count", info: { total_token_usage: usage } },
        },
        {
          type: "event_msg",
          timestamp,
          payload: {
            type: "task_complete",
            completed_at: Date.parse(timestamp) / 1000,
          },
        },
      ]
    : [
        {
          type: "user",
          timestamp,
          message: { content: "Synthetic receipt " + name },
          sessionId: name,
        },
        ...models.map((model) => ({
          type: "assistant",
          timestamp,
          message: { model, usage, content: "synthetic" },
          sessionId: name,
        })),
      ];
  writeFileSync(path, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  utimesSync(path, new Date(timestamp), new Date(timestamp));
  writeFileSync(
    join(home, ".token-receipts", "exchange-rate-cache.json"),
    JSON.stringify({
      rate: 7.25,
      fetchedAt: "2026-12-30T12:30:00Z",
    }),
  );
  writeFileSync(
    join(home, "no-network.mjs"),
    `const NativeDate=Date; globalThis.Date=class extends NativeDate {constructor(...args){super(...(args.length?args:["2026-12-30T12:30:00Z"]))} static now(){return NativeDate.parse("2026-12-30T12:30:00Z")}}; globalThis.fetch=()=>{throw Error("No fixture network")}`,
  );
  for (const opener of ["xdg-open", "open"])
    writeFileSync(join(home, "shim", opener), "#!/bin/sh\nexit 0\n", {
      mode: 0o700,
    });
  return { home, path };
}

function renderCLI(f, command) {
  const args =
    command === "generate"
      ? ["--session", f.path]
      : command === "daily"
        ? ["--date", date]
        : ["--month", "2026-12"];
  const run = spawnSync(
    process.execPath,
    [
      "--import",
      join(f.home, "no-network.mjs"),
      cli,
      command,
      ...args,
      "--output",
      "console,html",
      "--location",
      "Synthetic",
    ],
    {
      cwd: f.home,
      env: {
        PATH: join(f.home, "shim") + ":" + process.env.PATH,
        HOME: f.home,
        XDG_CONFIG_HOME: f.home,
        XDG_CACHE_HOME: f.home,
        TZ: "UTC",
        TMPDIR: f.home,
      },
      encoding: "utf8",
      input: "",
      timeout: 30000,
    },
  );
  assert.equal(run.status, 0, run.stderr);
  const files = readdirSync(join(f.home, "Desktop")).filter((x) =>
    x.endsWith(".html"),
  );
  const chosen = files.find((x) =>
    command === "daily"
      ? x.includes("daily-")
      : command === "monthly"
        ? x.includes("monthly-")
        : !x.includes("daily-") && !x.includes("monthly-"),
  );
  assert(chosen, JSON.stringify(files));
  return {
    text: run.stdout,
    html: readFileSync(join(f.home, "Desktop", chosen), "utf8"),
  };
}
function check(rendered, status, amount, extra) {
  const { text, html } = rendered;
  if (status === "unpriced") {
    assert.match(text, /ESTIMATE\s+Unpriced/);
    assert.match(html, /<span>ESTIMATE<\/span><span>Unpriced<\/span>/);
    assert.doesNotMatch(html, /<span>TOTAL<\/span>/);
    assert.doesNotMatch(html, /class="model-cost">[$¥]0\.00/);
  } else if (status === "partial") {
    assert(text.includes("PRICED SUBTOTAL") && text.includes(amount));
    assert(
      html.includes("<span>PRICED SUBTOTAL</span><span>" + amount + "</span>"),
      html.slice(-2000),
    );
    assert(html.includes("<span>UNPRICED USAGE</span><span>Excluded</span>"));
    assert.doesNotMatch(html, /<span>TOTAL<\/span>/);
    if (extra)
      assert(
        html.includes("<span>PRICED SUBTOTAL</span><span>" + extra + "</span>"),
      );
  } else {
    assert(text.includes("TOTAL") && text.includes(amount));
    assert(html.includes("<span>TOTAL</span><span>" + amount + "</span>"));
    assert(!html.includes("UNPRICED USAGE"));
  }
}
test(
  "real single/daily/monthly receipt separates unknown, known free, known paid and mixed native currencies",
  { timeout: 180000, skip: process.platform === "win32" },
  (t) => {
    for (const [name, models, status, sessionAmount, periodAmount, extra] of [
      ["unknown", [unknown], "unpriced", "", ""],
      ["free", [free], undefined, "¥0.00", "¥0.00"],
      ["paid", [paid], undefined, "¥10.00", "¥10.00"],
      [
        "mixed",
        [unknown, free, paid, usd],
        "partial",
        "¥10.00",
        "¥263.75",
        "$35.00",
      ],
    ]) {
      const f = fixture(t, name, models);
      const single = renderCLI(f, "generate");
      check(single, status, sessionAmount, extra);
      const embedded = JSON.parse(
        single.html.match(
          /<script id="receipt-data" type="application\/json">([\s\S]*?)<\/script>/,
        )[1],
      );
      assert.equal(embedded.costStatus, status);
      assert.equal(
        embedded.modelBreakdowns.find((m) => m.modelName === unknown)
          ?.costStatus,
        status ? "unpriced" : undefined,
      );
      if (status === "partial")
        assert.deepEqual(embedded.pricedSubtotals, { "¥": 10, $: 35 });
      if (status === "unpriced") assert.deepEqual(embedded.pricedSubtotals, {});
      for (const command of ["daily", "monthly"])
        check(renderCLI(f, command), status, periodAmount);
    }
  },
);
test(
  "real Codex unknown and free, with parser/adapter/summary/export and offline printer bytes",
  { timeout: 60000, skip: process.platform === "win32" },
  async (t) => {
    for (const [name, model, status] of [
      ["codex-unknown", unknown, "unpriced"],
      ["codex-free", free, undefined],
    ]) {
      const f = fixture(t, name, [model], true);
      const data = await new CodexDataFetcher().fetchFromTranscript(f.path);
      assert.equal(data.transcriptData.modelSummaries[0].costStatus, status);
      assert.equal(data.sessionData.modelBreakdowns[0].costStatus, status);
      assert.equal(data.sessionData.costStatus, status);
      const summary = await new DailyAggregator().aggregate(
        [f.path],
        date,
        7.25,
      );
      assert.equal(summary.costStatus, status);
      assert.equal(summary.modelSummaries[0].costStatus, status);
      assert.equal(summary.totalTokens, 2000000);
      assert.equal(summary.totalCostCNY, 0);
      check(renderCLI(f, "generate"), status, "¥0.00");
      check(renderCLI(f, "daily"), status, "¥0.00");
      const printerData = {
        ...data,
        location: "Synthetic",
        config: { timezone: "UTC" },
      };
      const render = new ThermalPrinterRenderer()
        .buildReceipt(printerData)
        .toString("utf8");
      assert.equal(render.includes("Unpriced"), status === "unpriced");
      assert.equal(render.includes("TOTAL"), status !== "unpriced");
    }
  },
);
test("status survives repeated model aggregation and distinguishes partial evidence from numeric zero", async (t) => {
  const one = fixture(t, "one", [unknown, free]);
  const two = fixture(t, "two", [unknown, paid]);
  const data = await new TranscriptDataFetcher().fetchFromTranscript(one.path);
  assert.equal(data.transcriptData.costStatus, "partial");
  assert.equal(data.sessionData.costStatus, "partial");
  assert.deepEqual(
    data.sessionData.modelBreakdowns.map((m) => m.costStatus),
    ["unpriced", undefined],
  );
  const summary = await new DailyAggregator().aggregate(
    [one.path, two.path],
    date,
    7.25,
  );
  assert.equal(summary.costStatus, "partial");
  assert.equal(
    summary.modelSummaries.find((m) => m.modelName === unknown).costStatus,
    "unpriced",
  );
  assert.equal(
    summary.modelSummaries.find((m) => m.modelName === unknown).totalTokens,
    4000000,
  );
  assert.equal(summary.totalCostCNY, 10);
  assert.equal(combinedCostStatus([{ costStatus: "unpriced" }, {}]), "partial");
  assert.equal(
    combinedCostStatus([{ costStatus: "partial" }, { costStatus: "unpriced" }]),
    "partial",
  );
  assert.equal(modelCostLabel("partial", 10, "¥"), "¥10.00 + unpriced");
  assert.deepEqual(
    sessionPriceRows({
      costStatus: "partial",
      modelBreakdowns: [{ modelName: paid, cost: 10, costStatus: "partial" }],
    }),
    [
      { label: "PRICED SUBTOTAL", value: "¥10.00" },
      { label: "UNPRICED USAGE", value: "Excluded" },
    ],
  );
});
