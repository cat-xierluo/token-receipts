import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

// Both renderers consume a synthetic aggregate only. No transcript discovery,
// external exchange-rate service, browser, printer, or user HOME is involved.
function render(date, instant, timeZone) {
  const code = `
    import { ReceiptGenerator } from "./dist/core/receipt-generator.js";
    import { HtmlRenderer } from "./dist/core/html-renderer.js";
    const RealDate = globalThis.Date;
    const frozen = ${JSON.stringify(instant)};
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [frozen])); }
      static now() { return RealDate.parse(frozen); }
    };
    const summary = { date: ${JSON.stringify(date)}, sessions: [], sessionCount: 0,
      earliestStart: new Date(), latestEnd: new Date(), modelSummaries: [],
      totalCost: 0, totalTokens: 0, totalInputTokens: 0, totalOutputTokens: 0,
      totalCacheCreationTokens: 0, totalCacheReadTokens: 0, totalUserMessages: 0,
      totalAssistantMessages: 0, allModelsUsed: [], totalCostCNY: 0,
      exchangeRate: 7.25, hasUsdModel: false };
    const data = { summary, location: "Synthetic", config: { version: "1.0.0" } };
    console.log(JSON.stringify({ text: new ReceiptGenerator().generateDailyReceipt(data),
       html: await new HtmlRenderer().generateDailyHtml(data) }));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", code], {
    env: { ...process.env, TZ: timeZone }, encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

for (const [name, date, instant, timeZone, ending, duration] of [
  ["local today east of UTC", "2026-03-01", "2026-02-28T16:30:00Z", "Asia/Shanghai", "00:30", "30m"],
  ["local today west of UTC", "2026-02-28", "2026-03-01T00:30:00Z", "America/Los_Angeles", "16:30", "16h 30m"],
  ["the local previous day is complete, even when UTC still says that day", "2026-02-28", "2026-02-28T16:30:00Z", "Asia/Shanghai", "23:59", "23h 59m"],
  ["ordinary UTC today", "2026-03-01", "2026-03-01T12:15:00Z", "UTC", "12:15", "12h 15m"],
]) {
  test(name, () => {
    const { text, html } = render(date, instant, timeZone);
    const label = `${date}  00:00 ~ ${ending}`;
    assert.ok(text.includes(label), `text date range should be ${label}`);
    assert.ok(html.includes(label), `HTML date range should be ${label}`);
    assert.ok(text.includes(`0 sessions | ${duration}`), `text duration should be ${duration}`);
    assert.ok(html.includes(`>${duration}</div>`), `HTML duration should be ${duration}`);
  });
}
