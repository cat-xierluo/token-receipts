import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm, realpath, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
const bin = fileURLToPath(new URL("../bin/token-receipts.js", import.meta.url));
const before = "2026-12-31T15:59:59Z", after = "2026-12-31T16:00:01Z";
const tok = (input, output = 0, cache = 0, reasoning = 0) => ({ input_tokens: input, cached_input_tokens: cache, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output });
const row = (timestamp, type, payload) => ({ timestamp, type, payload });
const count = (timestamp, total, last) => row(timestamp, "event_msg", { type: "token_count", info: { total_token_usage: total, last_token_usage: last } });
const claude = (sid, timestamp, n, model = "claude-sonnet-4-6", extra = {}) => ({ type: "assistant", sessionId: sid, requestId: "req" + n, timestamp, message: { id: "msg" + n, role: "assistant", model, usage: { input_tokens: n * 10000, output_tokens: n * 1000, ...extra } } });
async function sandbox(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "period-cli-fixture-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "empty-home");
  await mkdir(home);
  return { dir, home };
}
async function fixture(directory, relative, rows) {
  const file = join(directory, relative);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, rows.map(JSON.stringify).join("\n") + "\n");
}
async function run(home, period, zone, roots, format = "json", more = [], expected = 0) {
  const args = [bin, "period", period, "--time-zone", zone, ...roots.flatMap(r => ["--root", r]), "--output", format, ...more];
  const r = spawnSync(process.execPath, args, { env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" }, encoding: "utf8", timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(r.error, undefined);
  assert.equal(r.status, expected, r.stderr);
  if (expected === 1) { assert.ok(r.stderr); assert.equal(r.stdout, ""); }
  else assert.equal(r.stderr, "");
  assert.deepEqual(await readdir(home), []);
  return expected !== 1 && format === "json" ? JSON.parse(r.stdout) : r.stdout;
}
test("compiled CLI day/month use explicit IANA zone and exact duplicates count once", async t => {
  const { dir, home } = await sandbox(t);
  const a = join(dir, "a"), b = join(dir, "b"), c = join(dir, "c");
  const rows = [row(before, "session_meta", { id: "codex-fixture" }), row(before, "turn_context", { model: "gpt-5.5" }), count(before, tok(0)), count(before, tok(10000, 1000), tok(10000, 1000)), row(after, "turn_context", { model: "gpt-5.4" }), count(after, tok(30000,3000),tok(20000,2000))];
  await fixture(a, "wrong/date/active.jsonl", rows);
  await fixture(b, "archive.jsonl", rows);
  await fixture(c, "transcript.jsonl", [claude("other", before, 1), claude("other", after, 2)]);
  const roots = ["codex="+a, "codex="+b, "claude="+c];
  for (const [period, zone, tokens, amount] of [["2026-12-31","Asia/Shanghai",22000,"0.125"],["2026-12","Asia/Shanghai",22000,"0.125"],["2027-01-01","Asia/Shanghai",44000,"0.17"],["2027-01","Asia/Shanghai",44000,"0.17"],["2026-12-31","America/Los_Angeles",66000,"0.295"]]) {
    const r = await run(home, period, zone, roots);
    assert.equal(r.complete, true); assert.equal(r.attributedTokens, tokens);
    assert.deepEqual(r.pricedSubtotals, [{currency:"USD",amount}]);
    assert.equal(r.coverage.exactDuplicateSources, 1); assert.equal(r.coverage.rootCount,3);
    assert.deepEqual(r.unpricedModels,[]); assert.equal(r.pendingEvidence.total,0);
  }
});
test("mixed currencies, explicit zero, unpriced models and pending usage; HTML escaping", async t => {
  const { dir, home } = await sandbox(t), a = join(dir, "a");
  const rows = [
    claude("known", before, 1), claude("cny", before, 1,"deepseek-chat"),
    claude("free", before, 1,"glm-4-flash"), claude("unknown", before,1,"<script>fiction-unknown</script>"),
    claude("inherited", before,1,"toString"), claude("cache", before,1,"gpt-5.5",{cache_creation_input_tokens:5}),
    {type:"assistant",sessionId:"pending",requestId:"req",timestamp:before,message:{id:"msg",role:"assistant",model:"claude-sonnet-4-6",content:"fictional response"}}
  ];
  await fixture(a,"mixed.jsonl",rows);
  const roots=["claude="+a], period="2026-12-31", zone="Asia/Shanghai";
  const r=await run(home,period,zone,roots,"json",[],2);
  assert.deepEqual(r.pricedSubtotals,[{currency:"CNY",amount:"0.012"},{currency:"USD",amount:"0.045"}]);
  assert.equal(r.attributedTokens,66005); assert.equal(r.complete,false);
  assert.equal(r.pricedModels.find(m=>m.model==="glm-4-flash").amount,"0");
  assert.equal(r.unpricedModels.length,3);
  assert.ok(r.unpricedModels.every(m=>!Object.hasOwn(m,"amount")));
  assert.equal(r.unpricedModels.find(m=>m.model==="gpt-5.5").reason,"unavailable-cache-rate");
  assert.equal(r.pendingEvidence.total,1);
  const text=await run(home,period,zone,roots,"console",[],2);
  const html=await run(home,period,zone,roots,"html",[],2);
  assert.match(text,/INCOMPLETE estimate/); assert.match(text,/CNY 0.012/); assert.match(text,/USD 0.045/);
  assert.match(html,/&lt;script&gt;fiction-unknown&lt;\/script&gt;/); assert.doesNotMatch(html,/<script>/);
  assert.match(html,/CNY 0.012/); assert.match(html,/USD 0.045/);
});
test("reasoning subset and cached input are not double charged", async t=>{
  const {dir,home}=await sandbox(t),a=join(dir,"a");
  await fixture(a,"sample.jsonl",[row(before,"session_meta",{id:"s"}),row(before,"turn_context",{model:"gpt-5.5"}),count(before,tok(0)),count(before,tok(100,50,20,15),tok(100,50,20,15))]);
  const r=await run(home,"2026-12-31","Asia/Shanghai",["codex="+a]);
  assert.deepEqual(r.attributedUsage,{input:80,output:50,cacheRead:20,cacheCreation:0,reasoning:15});
  assert.equal(r.attributedTokens,150); assert.deepEqual(r.pricedSubtotals,[{currency:"USD",amount:"0.00191"}]);
});
test("all unpriced and scan bound never become priced zero",async t=>{
  const {dir,home}=await sandbox(t),a=join(dir,"a");
  await fixture(a,"unknown.jsonl",[claude("one",before,1,"fictional-unpriced")]);
  const roots=["claude="+a];
  const r=await run(home,"2026-12","Asia/Shanghai",roots,"json",[],2);
  assert.deepEqual(r.pricedSubtotals,[]);assert.equal(r.unpricedModels.length,1);
  const limited=await run(home,"2026-12","Asia/Shanghai",roots,"json",["--max-file-bytes","1"],2);
  assert.equal(limited.coverage.scanComplete,false); assert.deepEqual(limited.pricedSubtotals,[]);
  assert.equal(limited.coverage.issues[0].reason,"file-size-limit");
});
test("compiled CLI rejects invalid calendar, zone, roots, limits and output",async t=>{
  const {dir,home}=await sandbox(t),a=join(dir,"a");await mkdir(a);
  const roots=["claude="+a];
  for(const [period,zone,rs,format,more] of [
    ["2027-02-29","Asia/Shanghai",roots,"json",[]],
    ["2026-12","+08:00",roots,"json",[]],
    ["2026-12","Asia/Shanghai",[],"json",[]],
    ["2026-12","Asia/Shanghai",["claude=relative"],"json",[]],
    ["2026-12","Asia/Shanghai",roots,"json",["--max-entries","1e3"]],
    ["2026-12","Asia/Shanghai",roots,"bt",[]]
  ]) await run(home,period,zone,rs,format,more,1);
});
