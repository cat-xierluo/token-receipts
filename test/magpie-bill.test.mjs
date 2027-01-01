import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm, readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { test as nodeTest } from "node:test";

// The fake executable is a POSIX shell script, never a real Magpie install.
const test = (name, fn) => nodeTest(name, { skip: process.platform === "win32" }, fn);

const head = "time,agent,model,cost_usd,input_tokens,output_tokens,status,error";
const row = (cost, input = "10", output = "20", status = "200", error = "false") =>
  `2026-01-01T00:00:00Z,synthetic-agent,synthetic-model,${cost},${input},${output},${status},${error}`;

async function run(t, csv, { format = "console", exit = 0, span = "7d", tz } = {}) {
  const home = await mkdtemp(join(tmpdir(), "bill-fixture-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "magpie"), '#!/bin/sh\n[ "$1 $2 $3" = "usage $SYNTHETIC_SPAN --csv" ] || exit 2\n/bin/cat "$SYNTHETIC_CSV" || exit 1\nexit "$SYNTHETIC_EXIT_CODE"\n', { mode: 0o700 });
  const input = join(home, "fixture.csv");
  await writeFile(input, csv);
  const out = join(home, "out");
  const result = spawnSync(process.execPath, ["bin/token-receipts.js", "magpie", span, "--output", format, "--out", out], {
    env: { ...process.env, ...(tz ? { TZ: tz } : {}), HOME: home, USERPROFILE: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, SYNTHETIC_CSV: input, SYNTHETIC_SPAN: span, SYNTHETIC_EXIT_CODE: String(exit), FORCE_COLOR: "0", NO_COLOR: "1" },
    encoding: "utf8", input: "", timeout: 15000,
  });
  if (format === "html" && result.status === 0) {
    const names = await readdir(out);
    assert.equal(names.length, 1);
    result.html = await readFile(join(out, names[0]), "utf8");
  }
  if (format === "html" && result.status !== 0) {
    await assert.rejects(readdir(out), { code: "ENOENT" });
  }
  return result;
}

const receiptText = (result, format) => format === "html"
  ? result.html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")
  : result.stdout;

function expectRejected(result) {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /invalid CSV/);
  assert.doesNotMatch(result.stdout, /API 总费用|API 已计价小计/);
}

test("normal, scientific-notation, unpriced, and failed rows aggregate correctly", async (t) => {
  const result = await run(t, `${head}\n${row("1.25")}\n${row("2.5e-1")}\n${row("")}\n${row("99", "", "", "500", "true")}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /API 已计价小计\s+\$100\.50/);
  assert.match(result.stdout, /请求数\s+4/);
  assert.match(result.stdout, /旧版 CSV/);
  assert.match(result.stdout, /未计价记录\s+1\b/);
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

// Wire column names from the documented Magpie ledger CSV format.
const currentHeader = "time,agent,requested_model,provider,host,model,served_model,swapped,effort,input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,reasoning_tokens,cost_usd,duration_ms,ttft_ms,status,error,session,kind,provider_key_id,provider_key_name,provider_account,route_id,request_id,endpoint,error_message,error_type,source,rejected,session_provider,session_account,session_official_login,caller_key_id,caller_key_name,response_id,upstream,cache_write_5m_tokens,cache_write_1h_tokens,tries,handed_on,tier_asked,tier_sent,tier_served,upstream_stop,credits,sent_model";
function ledgerRow(overrides = {}) {
  const fields = {
    time: "2026-01-01T00:00:00+08:00", agent: "fictional-agent", model: "fictional-model",
    provider: "fictional-provider", status: "200", error: "false", handed_on: "false",
    rejected: "false", swapped: "false", session_official_login: "false",
    input_tokens: "0", output_tokens: "0", cache_write_tokens: "0", cache_read_tokens: "0",
    cache_write_5m_tokens: "0", cache_write_1h_tokens: "0", reasoning_tokens: "0",
    duration_ms: "0", ...overrides,
  };
  return currentHeader.split(",").map(name => fields[name] ?? "").join(",");
}
const ledgerCsv = (...rows) => currentHeader + "\n" + rows.map(ledgerRow).join("\n") + "\n";

test("Magpie outcome rows keep known amounts for attempts, failed and canceled final requests", async t => {
  const csv = ledgerCsv(
    {route_id:"1",requested_model:"requested",model:"final",served_model:"served-final",tries:"3",cost_usd:"0.20",input_tokens:"10",output_tokens:"20",cache_write_tokens:"5",cache_write_5m_tokens:"3",cache_write_1h_tokens:"2",cache_read_tokens:"6"},
    {route_id:"1",model:"first",served_model:"served-first",status:"429",error:"true",handed_on:"true",cost_usd:"0.30",input_tokens:"5",output_tokens:"3",cache_write_tokens:"2",cache_write_5m_tokens:"2",cache_read_tokens:"1"},
    {route_id:"1",model:"second",status:"429",error:"true",handed_on:"true",input_tokens:"2",output_tokens:"1"},
    {route_id:"2",model:"failed",status:"502",error:"true",cost_usd:"0.40",input_tokens:"4",output_tokens:"2",provider_key_name:"fictional-key-hidden",provider_account:"fictional-account-hidden",error_message:"fictional-error-hidden"},
    {route_id:"3",model:"canceled",status:"499",error:"false",error_type:"agent_canceled",cost_usd:"0.10",input_tokens:"2",output_tokens:"1"},
    {model:"session-error",status:"0",error:"true",source:"log",cost_usd:"0.05",input_tokens:"1"},
    {model:"locally-rejected",provider:"",status:"403",error:"true",rejected:"true"},
    {model:"explicit-zero",cost_usd:"0",input_tokens:"1",output_tokens:"2"},
    {model:"plan-only",credits:"2.25",input_tokens:"3"},
  );
  for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
    const result = await run(t,csv,{format});
    assert.equal(result.status,0,result.stderr);
    const output = receiptText(result, format);
    const field = (label, value) => assert.match(output,new RegExp(label+"\\s+"+value));
    field("API 已计价小计","\\$1\\.05");
    field("请求数","6");
    field("失败请求","2");
    field("取消请求","1");
    field("重试成功","1");
    field("转交尝试","2");
    field("本地拒绝","1");
    field("未计价记录","2");
    field("积分记录","1");
    field("输入","28");
    field("输出","29");
    field("缓存写入","7");
    field("缓存读取","7");
    assert.match(output,/served-final(?:<[^>]+>)*\s*\$0\.20/);
    assert.match(output,/served-first(?:<[^>]+>)*\s*\$0\.30/);
    assert.match(output,/failed(?:<[^>]+>)*\s*\$0\.40/);
    assert.doesNotMatch(output,/locally-rejected|fictional-(?:key|account|error)-hidden/);
    assert.doesNotMatch(output,/旧版 CSV/);
  }
});

test("no USD amounts is not a zero bill, explicit zero still is", async t => {
  for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
    const unknown = await run(t,ledgerCsv({model:"unknown-price",credits:"0",input_tokens:"1"}),{format});
    assert.equal(unknown.status,0,unknown.stderr);
    const u = receiptText(unknown, format);
    assert.match(u,/API 已计价小计(?:<[^>]+>)*\s*未计价/);
    assert.match(u,/unknown-price(?:<[^>]+>)*\s*未计价/);
    assert.doesNotMatch(u,/\$0\.00/);
    const zero = await run(t,ledgerCsv({model:"known-zero",cost_usd:"0",input_tokens:"1"}),{format});
    assert.equal(zero.status,0,zero.stderr);
    const z = receiptText(zero, format);
    assert.match(z,/API 总费用(?:<[^>]+>)*\s*\$0\.00/);
    assert.match(z,/known-zero(?:<[^>]+>)*\s*\$0\.00/);
    assert.doesNotMatch(z,/未计价/);
  }
});

for (const [label, fields] of [
  ["invalid status",{status:"500junk",error:"true"}],
  ["invalid error flag",{error:"unknown"}],
  ["invalid handed_on flag",{handed_on:"unknown"}],
  ["invalid rejected flag",{rejected:"unknown"}],
  ["invalid tries",{tries:"1.5"}],
  ["malformed cost even on a failed row",{status:"500",error:"true",cost_usd:"NaN"}],
]) {
  test(`rejects ${label} rather than publishing incomplete accounting`,async t=>{
    expectRejected(await run(t,ledgerCsv(fields)));
  });
}
test("a partial CSV followed by a nonzero Magpie exit does not publish a receipt", async t=>{
  const result = await run(t,ledgerCsv({cost_usd:"1.00"}),{exit:2});
  assert.equal(result.status,1);
  assert.match(result.stderr,/magpie usage failed/);
  assert.doesNotMatch(result.stdout,/API 总费用|API 已计价小计/);
});


test("legacy missing classification fields remain explicitly unknown", async t => {
  const result = await run(t, "time,agent,model,cost_usd\n2026-01-01T00:00:00Z,fixture,m,1.00\n");
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/旧版 CSV/);
  assert.match(result.stdout,/状态未明请求\s+1/);
  assert.match(result.stdout,/API 总费用\s+\$1\.00/);
  assert.doesNotMatch(result.stdout,/失败请求|取消请求|重试成功/);
});

test("status 499 with the error flag true is a failure, not a cancellation", async t => {
  const result = await run(t, ledgerCsv(
    {model:"failed-499",status:"499",error:"true",cost_usd:"0.25"},
    {model:"cancel-499",status:"499",error:"false",cost_usd:"0.50",error_type:"agent_canceled"},
  ));
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/API 总费用\s+\$0\.75/);
  assert.match(result.stdout,/请求数\s+2/);
  assert.match(result.stdout,/失败请求\s+1/);
  assert.match(result.stdout,/取消请求\s+1/);
});

test("six-decimal exported amounts stay distinct from explicit zero and unknown", async t => {
  const csv = ledgerCsv(
    {model:"known-micro",cost_usd:"0.000001"},
    {model:"known-zero",cost_usd:"0.000000"},
    {model:"unknown",cost_usd:""},
  );
  for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
    const result = await run(t, csv, {format});
    assert.equal(result.status,0,result.stderr);
    const output = receiptText(result,format);
    assert.match(output,/API 已计价小计\s+\$0\.000001\b/);
    assert.match(output,/known-micro\s+\$0\.000001\b/);
    assert.match(output,/known-zero\s+\$0\.00\b/);
    assert.match(output,/unknown\s+未计价/);
  }
});

test("legacy nonzero amounts below one microdollar never display as zero", async t => {
  for (const [amount, sign] of [["1e-7","<"],["-1e-7",">-"]]) {
    for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
      const result = await run(t, head + "\n" + row(amount) + "\n", {format});
      assert.equal(result.status,0,result.stderr);
      const output = receiptText(result,format);
      const prefix = format === "html" ? (sign === "<" ? "&lt;" : "&gt;-") : sign;
      assert.ok(output.includes("API 总费用") && output.includes(prefix + "$0.000001"),output);
      assert.doesNotMatch(output,/\$0\.00(?:\s|$)/);
    }
  }
});

test("larger known amounts retain wire precision without adding unnecessary zeros", async t => {
  const result = await run(t,ledgerCsv({model:"six-digits",cost_usd:"1.234567"},{model:"two-digits",cost_usd:"2.50"}));
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/API 总费用\s+\$3\.734567\b/);
  assert.match(result.stdout,/six-digits\s+\$1\.234567\b/);
  assert.match(result.stdout,/two-digits\s+\$2\.50\b/);
});

test("current CSV separates source subtotals, counts final requests, and distinguishes billed providers", async t => {
  const csv = ledgerCsv(
    {route_id:"1",source:"",provider:"vendor-a",requested_model:"alias-hidden",model:"wire-a",served_model:"shared-model",tries:"2",cost_usd:"0.100000",input_tokens:"10"},
    {route_id:"1",source:"",provider:"vendor-b",model:"wire-b",served_model:"shared-model",handed_on:"true",status:"429",error:"true",cost_usd:"0.200000",input_tokens:"2"},
    {source:"log",provider:"session-unknown",session_provider:"session-metadata-not-biller",model:"direct-model",status:"0",error:"false",cost_usd:"0.000001"},
    {source:"reported",provider:"vendor-b",model:"wire-reported",served_model:"shared-model",cost_usd:"0.300000"},
    {source:"future-source-not-classified",provider:"",served_model:"shared-model",cost_usd:"0"},
    {source:"session",provider:"vendor-c",served_model:"shared-model",cost_usd:""},
    {source:"",provider:"",status:"403",error:"true",rejected:"true"},
  );
  for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
    const result = await run(t, csv, {format});
    assert.equal(result.status, 0, result.stderr);
    const output = receiptText(result,format);
    assert.match(output,/API 已计价小计\s+\$0\.600001\b/);
    assert.match(output,/请求数\s+5\b/);
    assert.match(output,/转交尝试\s+1\b/);
    assert.match(output,/本地拒绝\s+1\b/);
    assert.match(output,/网关\s+请求 1 · 记录 2 · \$0\.30 · 转交尝试 1\b/);
    assert.match(output,/Agent 直连\s+请求 1 · 记录 1 · \$0\.000001\b/);
    assert.match(output,/上报\s+请求 1 · 记录 1 · \$0\.30\b/);
    assert.match(output,/来源未知\s+请求 2 · 记录 2 · \$0\.00 \+ 1 条未计价/);
    assert.match(output,/vendor-a · shared-model\s+\$0\.10\b/);
    assert.match(output,/vendor-b · shared-model\s+\$0\.50\b/);
    assert.match(output,/未知供应商 · \[记录型号\] direct-model\s+\$0\.000001\b/);
    assert.match(output,/未知供应商 · shared-model\s+\$0\.00\b/);
    assert.match(output,/vendor-c · shared-model\s+未计价/);
    assert.match(output,/不与单独网关账单相加/);
    assert.match(output,/缓存计量完整性无法核实/);
    assert.doesNotMatch(output,/session-metadata-not-biller|session-unknown|alias-hidden|wire-a|future-source-not-classified/);
  }
});

test("legacy CSV without source and provider stays unknown rather than inferring gateway", async t => {
  const result = await run(t, head + "\n" + row("0.50") + "\n");
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/来源未知\s+请求 1 · 记录 1 · \$0\.50\b/);
  assert.match(result.stdout,/旧版 CSV 未提供来源字段/);
  assert.match(result.stdout,/未知供应商 · \[记录型号\] synthetic-model\s+\$0\.50\b/);
  assert.doesNotMatch(result.stdout,/网关\s+请求|Agent 直连\s+请求/);
});

test("served and fallback model identity do not merge even at the same priced provider", async t => {
  const result = await run(t, ledgerCsv(
    {provider:"vendor",model:"same",served_model:"same",cost_usd:"0.10"},
    {provider:"vendor",model:"same",served_model:"",cost_usd:"0.20"},
    {provider:"vendor",model:"",requested_model:"same",cost_usd:"0.30"},
  ));
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/API 总费用\s+\$0\.60\b/);
  assert.match(result.stdout,/vendor · same\s+\$0\.10\b/);
  assert.match(result.stdout,/vendor · \[记录型号\] same\s+\$0\.20\b/);
  assert.match(result.stdout,/vendor · \[请求型号\] same\s+\$0\.30\b/);
});

test("URL/account/key-shaped labels are hidden without merging distinct provider buckets", async t => {
  const csv = ledgerCsv(
    {agent:"fixture-agent",provider:"https://fictional-provider-hidden.invalid/path",served_model:"fixture-model",cost_usd:"0.20",host:"https://fictional-host-hidden.invalid",provider_account:"fictional-account-hidden@example.invalid",provider_key_id:"fictional-key-id-hidden",provider_key_name:"fictional-key-name-hidden"},
    {agent:"fixture-agent",provider:"fixture-user-hidden@example.invalid",served_model:"fixture-model",cost_usd:"0.30"},
    {agent:"https://fictional-agent-hidden.invalid",provider:"sk-fictional-key-hidden",served_model:"fixture-model-hidden@example.invalid",cost_usd:"0.40"},
  );
  for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
    const result = await run(t,csv,{format});
    assert.equal(result.status,0,result.stderr);
    const output = receiptText(result,format);
    assert.match(output,/API 总费用\s+\$0\.90\b/);
    const first = output.match(/供应商#(\d+)（隐藏） · fixture-model\s+\$0\.20\b/);
    const second = output.match(/供应商#(\d+)（隐藏） · fixture-model\s+\$0\.30\b/);
    assert.ok(first && second);
    assert.notEqual(first[1],second[1]);
    assert.match(output,/供应商#\d+（隐藏） · 型号#\d+（隐藏）\s+\$0\.40\b/);
    assert.match(output,/Agent#\d+（隐藏）/);
    assert.doesNotMatch(output,/fictional-(?:provider|host|account|key|agent)-hidden|fixture-user-hidden|fixture-model-hidden/);
  }
});


test("bounded labels keep normal model namespaces and hide control/path labels without losing group identity", async t => {
  const prefix = "vendor-" + "x".repeat(50);
  const csv = ledgerCsv(
    {agent:"fixture",provider:prefix+"A-hidden-tail",served_model:"openai/gpt-fixture-v2",cost_usd:"0.21"},
    {agent:"fixture",provider:prefix+"B-hidden-tail",served_model:"openai/gpt-fixture-v2",cost_usd:"0.22"},
    {agent:"\x1b[31mcontrol-agent-hidden",provider:"api.fixture-endpoint-hidden.invalid",served_model:"C:/fixtures/path-model-hidden/receipt.json",cost_usd:"0.03"},
  );
  for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
    const result = await run(t,csv,{format});
    assert.equal(result.status,0,result.stderr);
    const output = receiptText(result,format);
    assert.match(output,/API 总费用\s+\$0\.46\b/);
    const first = output.match(/vendor-x+…#(\d+) · openai\/gpt-fixture-v2\s+\$0\.21\b/);
    const second = output.match(/vendor-x+…#(\d+) · openai\/gpt-fixture-v2\s+\$0\.22\b/);
    assert.ok(first && second);
    assert.notEqual(first[1],second[1]);
    assert.match(output,/供应商#\d+（隐藏） · 型号#\d+（隐藏）\s+\$0\.03\b/);
    assert.match(output,/Agent#\d+（隐藏）/);
    assert.doesNotMatch(output,/A-hidden-tail|B-hidden-tail|control-agent-hidden|fixture-endpoint-hidden|path-model-hidden/);
  }
});

test("relative nested paths and embedded credential-shaped identifiers are masked", async t => {
  const csv = ledgerCsv(
    {provider:"relay-sk-credential-marker-hidden",served_model:"work/client/notes",cost_usd:"0.10"},
    {provider:"vendor",served_model:"openai/customer/nested-notes",cost_usd:"0.20"},
    {agent:"case-account-marker-hidden",provider:"vendor",served_model:"model-token-marker-hidden",cost_usd:"0.30"},
    {provider:"vendor",served_model:"relative-folder/notes",cost_usd:"0.40"},
    {provider:"vendor",served_model:"openai/gpt-fixture-v3",cost_usd:"0.50"},
  );
  for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
    const result = await run(t,csv,{format});
    assert.equal(result.status,0,result.stderr);
    const output = receiptText(result,format);
    assert.match(output,/API 总费用\s+\$1\.50\b/);
    assert.match(output,/供应商#\d+（隐藏） · 型号#\d+（隐藏）\s+\$0\.10\b/);
    assert.match(output,/vendor · 型号#\d+（隐藏）\s+\$0\.20\b/);
    assert.match(output,/vendor · 型号#\d+（隐藏）\s+\$0\.30\b/);
    assert.match(output,/vendor · 型号#\d+（隐藏）\s+\$0\.40\b/);
    assert.match(output,/vendor · openai\/gpt-fixture-v3\s+\$0\.50\b/);
    assert.match(output,/Agent#\d+（隐藏）/);
    assert.doesNotMatch(output,/credential-marker-hidden|work\/client\/notes|openai\/customer\/nested-notes|account-marker-hidden|token-marker-hidden|relative-folder\/notes/);
  }
});

test("invalid Gregorian, missing or zoneless CSV timestamps never publish a priced bill", async t => {
  for (const time of ["", "not-a-time", "2027-02-29T00:00:00Z", "2026-04-31T00:00:00Z",
    "2027-01-01", "2027-01-01T00:00:00", "2027-01-01T24:00:00Z", "2027-01-01T00:00:00+08:60",
    "2027-01-01T00:00:00+24:00", "2027-01-01T00:00:00Z ",
    "2027-01-01T00:00:60Z", "2027-01-01T00:00:00.1Z", "1900-02-29T00:00:00Z",
    "0000-01-01T00:00:00Z", "9999-12-31T23:59:59-23:59"]) {
    const csv = ledgerCsv({cost_usd: "1.25"}, {time, cost_usd: "9.00", input_tokens: "100"});
    expectRejected(await run(t, csv));
  }
  expectRejected(await run(t, ledgerCsv({cost_usd: "1.25"}, {
    time: "2027-02-30T00:00:00Z", cost_usd: "9.00",
  }), {format: "html"}));
  expectRejected(await run(t, ledgerCsv({
    time: "invalid", rejected: "true", status: "403", error: "true",
  })));
});

test("today receipt preserves both observed local date bounds from valid offset timestamps", async t => {
  const csv = ledgerCsv(
    {time: "2027-01-01T00:30:00-08:00", cost_usd: "1.25", input_tokens: "10"},
    {time: "2027-01-01T00:30:00+09:00", cost_usd: "2.00", input_tokens: "20"},
  );
  // Crossings depend on the client's local time zone. Fix synthetic child
  // TZ rather than assuming the test runner lives in either chosen zone.
  for (const tz of ["Asia/Shanghai", "America/Los_Angeles"]) {
    for (const format of ["console", ...(process.platform === "darwin" ? [] : ["html"])]) {
      const result = await run(t, csv, {span: "today", format, tz});
      assert.equal(result.status, 0, result.stderr);
      const output = receiptText(result, format);
      assert.match(output, /今日/);
      assert.match(output, /记录日期（本机时区）：2026-12-31 ~ 2027-01-01/);
      assert.match(output, /API 总费用\s+\$3\.25/);
      assert.match(output, /输入\s+30/);
    }
  }
  for (const tz of ["Pacific/Kiritimati", "Etc/GMT+12"]) {
    const result = await run(t, csv, {span: "today", tz});
    assert.equal(result.status, 0, result.stderr);
    const expected = tz === "Pacific/Kiritimati" ? "2027-01-01" : "2026-12-31";
    assert.ok(result.stdout.includes("记录日期（本机时区）：" + expected));
    assert.doesNotMatch(result.stdout, /2026-12-31 ~ 2027-01-01/);
  }
});

test("header-only CSV is a legitimate empty receipt; invalid observation is not", async t => {
  const result = await run(t, currentHeader + "\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /请求数\s+0/);
  assert.match(result.stdout, /记录日期（本机时区）：无记录/);
});


test("valid leap date, explicit zero offsets and Gregorian year padding stay accountable", async t => {
  const csv = ledgerCsv(
    {time: "2000-02-29T15:30:00+00:00", cost_usd: "1.00"},
    {time: "2000-02-29T23:59:59Z", cost_usd: "2.00"},
  );
  const result = await run(t, csv);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /API 总费用\s+\$3\.00/);
  const low = await run(t, ledgerCsv({time: "0099-05-01T12:00:00Z", cost_usd: "1.00"}), {tz: "UTC"});
  assert.equal(low.status, 0, low.stderr);
  assert.match(low.stdout, /0099-05-01/);
});

test("legacy missing token columns are not reported as known zero", async t => {
  const csv = "time,agent,model,cost_usd\n2026-01-01T00:00:00Z,fixture,m,1.00\n";
  for (const format of ["console", "html"]) {
    const result = await run(t, csv, {format});
    assert.equal(result.status, 0, result.stderr);
    const output = receiptText(result, format);
    assert.match(output, /API 总费用\s+\$1\.00/);
    for (const label of ["输入", "输出", "缓存写入", "缓存读取"]) {
      assert.match(output, new RegExp(label + "\\s+未知（1 条）"));
    }
    assert.match(output, /Token 缺失不等于零/);
  }
});

test("token count completeness is per metric and excludes locally rejected records", async t => {
  const csv = ledgerCsv(
    {cost_usd: "1.25", input_tokens: "10", output_tokens: "0", cache_write_tokens: "", cache_read_tokens: "3"},
    {cost_usd: "0.25", input_tokens: "", output_tokens: "0", cache_write_tokens: "", cache_read_tokens: "4"},
    {cost_usd: "99", input_tokens: "", output_tokens: "", cache_write_tokens: "", cache_read_tokens: "", rejected: "true"},
  );
  for (const format of ["console", "html"]) {
    const result = await run(t, csv, {format});
    assert.equal(result.status, 0, result.stderr);
    const output = receiptText(result, format);
    assert.match(output, /API 总费用\s+\$1\.50/);
    assert.match(output, /请求数\s+2/);
    assert.match(output, /输入\s+已报告 10（1 条未知）/);
    assert.match(output, /输出\s+0\b/);
    assert.match(output, /缓存写入\s+未知（2 条）/);
    assert.match(output, /缓存读取\s+7\b/);
    assert.match(output, /本地拒绝\s+1/);
    assert.match(output, /Token 缺失不等于零/);
  }
});

test("observed zero with a missing count remains an incomplete subtotal", async t => {
  const csv = ledgerCsv(
    {cost_usd: "0", input_tokens: "0", output_tokens: "0"},
    {cost_usd: "", input_tokens: "", output_tokens: "0"},
  );
  for (const format of ["console", "html"]) {
    const result = await run(t, csv, {format});
    assert.equal(result.status, 0, result.stderr);
    const output = receiptText(result, format);
    assert.match(output, /API 已计价小计\s+\$0\.00/);
    assert.match(output, /未计价记录\s+1/);
    assert.match(output, /输入\s+已报告 0（1 条未知）/);
    assert.match(output, /输出\s+0\b/);
    assert.match(output, /Token 缺失不等于零/);
  }
});
