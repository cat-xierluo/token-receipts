import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/token-receipts.js', import.meta.url));
const zone = process.env.TZ || 'UTC';
const frozen = '2027-01-01T12:34:15Z';
const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
  timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).formatToParts(new Date(frozen)).map(({type, value}) => [type, value]));
const stem = `magpie-bill-today-${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}`;
const fileMode = path => statSync(path).mode & 0o777;
const assertOwnerOnly = path => {
  if (process.platform !== 'win32') assert.equal(fileMode(path), 0o600, path);
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'magpie-receipt-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(join(bin, 'magpie'), '#!/bin/sh\ncat "$MAGPIE_FIXTURE_CSV"\n', { mode: 0o700 });
  const freeze = join(root, 'freeze.mjs');
  writeFileSync(freeze, `if (process.platform !== 'win32') process.umask(0o022);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : ['${frozen}'])); }
  static now() { return new RealDate('${frozen}').getTime(); }
};\n`);
  let invocation = 0;
  function invocationOptions(amount, out) {
    const csv = join(root, `usage-${invocation++}.csv`);
    writeFileSync(csv, 'time,agent,model,input_tokens,output_tokens,cost_usd,status,error\n' +
      `2027-01-01T12:00:00Z,fixture,model-a,100,20,${amount},200,false\n`);
    const args = ['--import', freeze, cli, 'magpie', 'today', '--output', 'html'];
    if (out) args.push('--out', out);
    const env = { ...process.env, HOME: home, TZ: zone, PATH: bin + ':' + process.env.PATH, MAGPIE_FIXTURE_CSV: csv };
    return { args, env };
  }
  function run(amount, out) {
    const { args, env } = invocationOptions(amount, out);
    const result = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result;
  }
  function runAsync(amount, out) {
    const { args, env } = invocationOptions(amount, out);
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.on('error', reject);
      child.on('close', code => {
        if (code === 0) resolve();
        else reject(new Error(output));
      });
    });
  }
  return { root, home, run, runAsync, invocationOptions };
}

test('two same-minute Magpie exports retain distinct completed receipts', t => {
  const {root, run} = fixture(t);
  const out = join(root, 'receipts');
  run('1.25', out);
  const first = readdirSync(out);
  assert.equal(first.length, 1);
  const original = readFileSync(join(out, first[0]), 'utf8');
  run('2.50', out);
  const files = readdirSync(out);
  assert.equal(files.length, 2);
  assert.equal(readFileSync(join(out, first[0]), 'utf8'), original);
  for (const file of files) assertOwnerOnly(join(out, file));
  assert.match(original, /\$1\.25/);
  assert.match(readFileSync(join(out, files.find(f => f !== first[0])), 'utf8'), /\$2\.50/);
});

test('Downloads mirror cannot overwrite an existing receipt with the same name', t => {
  const {home, run} = fixture(t);
  const downloads = join(home, 'Downloads');
  mkdirSync(downloads);
  const sentinel = join(downloads, stem + '.html');
  writeFileSync(sentinel, 'preserve previous receipt');
  if (process.platform !== 'win32') chmodSync(sentinel, 0o644);
  const originalMode = fileMode(sentinel);
  const originalDirectoryMode = fileMode(downloads);
  const result = run('3.75');
  assert.equal(readFileSync(sentinel, 'utf8'), 'preserve previous receipt');
  if (process.platform !== 'win32') {
    assert.equal(fileMode(sentinel), originalMode);
    assert.equal(fileMode(downloads), originalDirectoryMode);
  }
  const mirror = readdirSync(downloads).filter(f => f !== stem + '.html');
  assert.equal(mirror.length, 1);
  const archive = join(home, '.token-receipts', 'magpie');
  const archivedFiles = readdirSync(archive);
  assert.equal(archivedFiles.length, 1);
  assertOwnerOnly(join(archive, archivedFiles[0]));
  assertOwnerOnly(join(downloads, mirror[0]));
  assert.equal(readFileSync(join(downloads, mirror[0]), 'utf8'), readFileSync(join(archive, archivedFiles[0]), 'utf8'));
  assert.ok(result.stdout.includes(join(archive, archivedFiles[0])));
  assert.ok(result.stdout.includes(join(downloads, mirror[0])));
});


test('concurrent same-stamp exports assign each receipt a new file', async t => {
  const {root, runAsync} = fixture(t);
  const out = join(root, 'parallel');
  await Promise.all(['4.25', '5.50', '6.75'].map(value => runAsync(value, out)));
  const files = readdirSync(out);
  assert.equal(files.length, 3);
  const amounts = files.map(f => {
    assertOwnerOnly(join(out, f));
    const html = readFileSync(join(out, f), 'utf8');
    return html.match(/class="bill-total">([^<]+)</)?.[1];
  }).sort();
  assert.deepEqual(amounts, ['$4.25', '$5.50', '$6.75']);
});


test('primary receipt is reported and retained when optional Downloads copy fails', t => {
  const {home, run} = fixture(t);
  const downloads = join(home, 'Downloads');
  writeFileSync(downloads, 'not a directory');
  const result = run('7.25');
  const archive = join(home, '.token-receipts', 'magpie');
  const names = readdirSync(archive);
  assert.equal(names.length, 1);
  const receipt = join(archive, names[0]);
  assert.ok(result.stdout.includes(receipt));
  assert.match(result.stderr, /Downloads/);
  assert.match(readFileSync(receipt, 'utf8'), /\$7\.25/);
  assertOwnerOnly(receipt);
  assert.equal(readFileSync(downloads, 'utf8'), 'not a directory');
});

test('primary output failure remains an error and does not claim a saved receipt', t => {
  const {root, invocationOptions} = fixture(t);
  const out = join(root, 'not-a-directory');
  writeFileSync(out, 'sentinel');
  const {args, env} = invocationOptions('8.25', out);
  const result = spawnSync(process.execPath, args, {env, encoding: 'utf8'});
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /HTML:/);
  assert.equal(readFileSync(out, 'utf8'), 'sentinel');
});


test('missing Downloads directory leaves only the primary receipt without a warning', t => {
  const {home, run} = fixture(t);
  const result = run('9.25');
  const archive = join(home, '.token-receipts', 'magpie');
  const names = readdirSync(archive);
  assert.equal(names.length, 1);
  assert.ok(result.stdout.includes(join(archive, names[0])));
  assert.doesNotMatch(result.stderr, /Downloads copy failed/);
  assertOwnerOnly(join(archive, names[0]));
});


test('new private receipts leave existing archive and explicit output files and directories unchanged', t => {
  const {root, home, run} = fixture(t);
  const archive = join(home, '.token-receipts', 'magpie');
  const explicit = join(root, 'explicit');
  const downloads = join(home, 'Downloads');
  for (const directory of [archive, explicit, downloads]) mkdirSync(directory, { recursive: true });
  for (const directory of [archive, explicit]) {
    if (process.platform !== 'win32') chmodSync(directory, 0o755);
    const sentinel = join(directory, stem + '.html');
    writeFileSync(sentinel, 'legacy ' + directory);
    if (process.platform !== 'win32') chmodSync(sentinel, 0o640);
    const previousMode = fileMode(sentinel), previousBytes = readFileSync(sentinel), directoryMode = fileMode(directory);
    const result = run('10.25', directory === explicit ? explicit : undefined);
    const newFile = join(directory, stem + '-2.html');
    assert.ok(result.stdout.includes(newFile));
    assert.deepEqual(readFileSync(sentinel), previousBytes);
    if (process.platform !== 'win32') {
      assert.equal(fileMode(sentinel), previousMode);
      assert.equal(fileMode(directory), directoryMode);
    }
    assertOwnerOnly(newFile);
    assert.match(readFileSync(newFile, 'utf8'), /\$10\.25/);
  }
  const mirrors = readdirSync(downloads);
  assert.equal(mirrors.length, 1, 'explicit output does not create a Downloads copy');
  assertOwnerOnly(join(downloads, mirrors[0]));
  assert.deepEqual(readFileSync(join(downloads, mirrors[0])), readFileSync(join(archive, stem + '-2.html')));
});
