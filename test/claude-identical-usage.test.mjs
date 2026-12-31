import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptParser } from '../dist/core/transcript-parser.js';
import { TranscriptDataFetcher } from '../dist/core/transcript-data-fetcher.js';
import { DailyAggregator } from '../dist/core/daily-aggregator.js';
import { calculateModelCost } from '../dist/utils/model-pricing.js';

const model = 'claude-sonnet-4-6';
const timestamp = '2026-12-20T12:00:00.000Z';
const usage = { input_tokens: 10000, output_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 2000 };
const row = (uuid, id, requestId, counters = usage, text = 'Synthetic response') => ({
  type: 'assistant', timestamp, uuid, ...(requestId === undefined ? {} : { requestId }),
  message: { ...(id === undefined ? {} : { id }), role: 'assistant', model, content: [{ type: 'text', text }], usage: counters },
});

async function fixture(t, rows) {
  const root = await mkdtemp(join(tmpdir(), 'receipt-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'sample.jsonl');
  await writeFile(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

function assertUsage(result, n) {
  assert.equal(result.totalInputTokens, usage.input_tokens * n);
  assert.equal(result.totalOutputTokens, usage.output_tokens * n);
  assert.equal(result.totalCacheCreationTokens, usage.cache_creation_input_tokens * n);
  assert.equal(result.totalCacheReadTokens, usage.cache_read_input_tokens * n);
  assert.equal(result.totalTokens, Object.values(usage).reduce((a,b)=>a+b, 0) * n);
  assert.equal(result.totalCost, calculateModelCost(model, usage.input_tokens*n, usage.output_tokens*n, usage.cache_creation_input_tokens*n, usage.cache_read_input_tokens*n));
}

test('the same response and request with identical usage across content blocks is counted once', async t => {
  const file = await fixture(t, [
    row('row-1', 'msg-demo-1', 'req-demo-1', usage, 'Synthetic thinking block'),
    row('row-2', 'msg-demo-1', 'req-demo-1', {...usage}, 'Synthetic text block'),
    row('row-3', 'msg-demo-2', 'req-demo-2', usage, 'Another response'),
  ]);
  const parsed = await new TranscriptParser().parseTranscript(file);
  assertUsage(parsed, 2);
  assert.equal(parsed.modelSummaries[0].messageCount, 2);
  // Keep original raw log message counts separate from billable usage groups.
  assert.equal(parsed.assistantMessageCount, 3);
  const { transcriptData, sessionData } = await new TranscriptDataFetcher().fetchFromTranscript(file);
  assertUsage(transcriptData, 2);
  assert.equal(sessionData.totalCost, parsed.totalCost);
  assert.equal(sessionData.totalTokens, parsed.totalTokens);
  const day = new Date(timestamp);
  const dayKey = [day.getFullYear(), String(day.getMonth()+1).padStart(2,'0'), String(day.getDate()).padStart(2,'0')].join('-');
  for (const period of [dayKey, dayKey.slice(0,7)]) {
    const result = await new DailyAggregator().aggregate([file], period, 7);
    assertUsage(result, 2);
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].totalCost, parsed.totalCost);
  }
});

test('incomplete identity, different requests and changed usage snapshots are never guessed to be duplicates', async t => {
  const changed = {...usage, output_tokens: 1500};
  const file = await fixture(t, [
    row('a','msg-demo','req-1'),
    row('b','msg-demo','req-2'), // distinct request
    row('c','msg-demo',undefined),
    row('d','msg-demo',undefined), // missing request identity
    row('e',undefined,'req-3'),
    row('f',undefined,'req-3'), // missing message identity
    row('g','msg-demo','req-1',changed), // differing reported amounts: unresolved
  ]);
  const result = await new TranscriptParser().parseTranscript(file);
  assert.equal(result.modelSummaries[0].messageCount, 7);
  assert.equal(result.totalInputTokens, usage.input_tokens * 7);
  assert.equal(result.totalOutputTokens, usage.output_tokens * 6 + changed.output_tokens);
  assert.equal(result.assistantMessageCount, 7);
});
