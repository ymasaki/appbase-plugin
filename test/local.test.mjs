// The plugin's local development (scripts/local.mjs): fetching the engine, `test` and `dev`,
// with a stand-in engine served from this machine. The real engine's side is
// engine/crates/appbase/tests/dev.rs; both together are scripts/test-plugin-local.sh.
//   PLUGIN_DIR=<built plugin> node --test plugin/test/local.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const plugin = process.env.PLUGIN_DIR;
assert(plugin, 'PLUGIN_DIR (the output of scripts/build-plugin.sh) is required');
const PLATFORM = `${process.platform}-${process.arch}`;

// Records its arguments; `test` fails for an app folder holding `fail`, `dev` announces a page.
const ENGINE = `#!/usr/bin/env node
const { appendFileSync, existsSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.ENGINE_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'test') process.exit(existsSync(args[1] + '/fail') ? 1 : 0);
if (args[2] === 'dev') { console.log('AppBase dev on http://127.0.0.1:4999/'); setInterval(() => {}, 1000); }
if (args[2] === 'stage' && existsSync(args[3] + '/server/refused')) { console.error('外部アクセスの申請が必要です'); process.exit(1); }
`;

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'appbase-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The stand-in engine is a script without an extension: its format must not come from a parent.
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  const copy = join(root, 'plugin');
  cpSync(plugin, copy, { recursive: true });
  const made = join(root, 'engine');
  mkdirSync(made);
  writeFileSync(join(made, 'appbase'), ENGINE);
  chmodSync(join(made, 'appbase'), 0o755);
  writeFileSync(join(made, 'LICENSE.txt'), 'terms');
  execFileSync('tar', ['-czf', join(root, 'engine.tar.gz'), '-C', root, 'engine']);
  const archive = readFileSync(join(root, 'engine.tar.gz'));
  const state = { body: archive, requests: 0 };
  const server = createServer((req, res) => {
    state.requests += 1;
    res.writeHead(state.body ? 200 : 404);
    res.end(state.body ?? '');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  writeFileSync(join(copy, 'skills/appbase/assets/engine.json'), JSON.stringify({ platforms: { [PLATFORM]: {
    url: `http://127.0.0.1:${server.address().port}/engine.tar.gz`,
    sha256: createHash('sha256').update(archive).digest('hex'),
    size: archive.length,
  } } }));
  const app = join(root, 'app');
  for (const dir of ['server', 'ui/src', 'ui/node_modules', 'tests']) mkdirSync(join(app, dir), { recursive: true });
  writeFileSync(join(app, 'app.json'), '{"id":"demo_app","name":"Demo","roles":[]}');
  writeFileSync(join(app, 'server/index.ts'), '');
  // The app's own `npm run build`, whatever it is.
  writeFileSync(join(app, 'ui/package.json'), JSON.stringify({ scripts: { build: 'node -e ""' } }));
  const log = join(root, 'log');
  const env = { ...process.env, APPBASE_NO_UPDATE_CHECK: '1', APPBASE_LOCAL_DIR: join(root, 'local'), ENGINE_LOG: log };
  // A published plugin records its engine and must not run this one instead.
  env.APPBASE_ENGINE = '/usr/bin/true';
  const script = join(copy, 'skills/appbase/scripts/appbase.mjs');
  const start = (...args) => {
    const child = spawn(process.execPath, [script, ...args], { env });
    const seen = { child, text: '' };
    child.stdout.on('data', (d) => { seen.text += d; });
    child.stderr.on('data', (d) => { seen.text += d; });
    seen.done = new Promise((ok) => child.once('close', ok));
    t.after(() => child.kill('SIGKILL'));
    return seen;
  };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { root, copy, app, archive, state, env, start, calls, engines: join(root, 'local/engine') };
}
async function until(what, check) {
  for (const end = Date.now() + 20_000; Date.now() < end;) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out: ${what}`);
}

test('test fetches the engine once, runs it on the app and returns its result', async (t) => {
  const s = await setup(t);
  const first = s.start('test', s.app);
  assert.equal(await first.done, 0, first.text);
  assert.match(first.text, /ダウンロードします/);
  assert.match(first.text, /LICENSE\.txt/);
  writeFileSync(join(s.app, 'fail'), '');
  assert.equal(await s.start('test', s.app).done, 1);
  assert.equal(s.state.requests, 1);
  assert.deepEqual(s.calls().map((c) => c[0]), ['test', 'test']);
});

test('an engine that is not the recorded one, or cannot be fetched, is never run', async (t) => {
  const s = await setup(t);
  const changed = Buffer.from(s.archive);
  changed[changed.length - 1] ^= 1;
  for (const [body, says] of [[changed, /一致しません/], [Buffer.concat([s.archive, Buffer.from('x')]), /一致しません/], [null, /ダウンロードできませんでした/]]) {
    s.state.body = body;
    const run = s.start('test', s.app);
    assert.equal(await run.done, 1);
    assert.match(run.text, says);
    assert.deepEqual(readdirSync(s.engines), []);
  }
  assert.deepEqual(s.calls(), []);
  // The same command works once the right file is there.
  s.state.body = s.archive;
  assert.equal(await s.start('test', s.app).done, 0);
});

test('without an engine for this machine it says so', async (t) => {
  const s = await setup(t);
  rmSync(join(s.copy, 'skills/appbase/assets/engine.json'));
  delete s.env.APPBASE_ENGINE;
  const run = s.start('test', s.app);
  assert.equal(await run.done, 1);
  assert.match(run.text, /ステージングで確かめてください/);
});

test('dev serves the app, stages each change, keeps the data and stops its engine', async (t) => {
  const s = await setup(t);
  const run = s.start('dev', s.app, '--port', '4999');
  const staged = () => s.calls().filter((c) => c[2] === 'stage').length;
  const shown = () => run.text.split('反映しました').length - 1;
  await until('first build', () => shown() === 1);
  assert.match(run.text, /http:\/\/127\.0\.0\.1:4999\//);
  const [served] = s.calls();
  assert.deepEqual(served.slice(2), ['dev', '--addr', '127.0.0.1:4999']);
  writeFileSync(join(s.app, 'server/index.ts'), '// changed');
  await until('rebuild', () => staged() === 2 && shown() === 2);
  // A refused outside connection asks for permission and says where to give it.
  writeFileSync(join(s.app, 'server/refused'), '');
  await until('refusal', () => /127\.0\.0\.1:4999\/ の「管理画面を開く」/.test(run.text));
  assert(s.calls().some((c) => c[2] === 'request'));
  run.child.kill('SIGTERM');
  assert.equal(await run.done, 0, run.text);

  const data = served[1];
  writeFileSync(join(data, 'kept'), '');
  rmSync(join(s.app, 'server/refused'));
  const again = s.start('dev', s.app);
  await until('second run', () => /反映しました/.test(again.text));
  assert(existsSync(join(data, 'kept')));
  again.child.kill('SIGTERM');
  await again.done;
  const reset = s.start('dev', s.app, '--reset');
  await until('reset run', () => /反映しました/.test(reset.text));
  assert(!existsSync(join(data, 'kept')));
  reset.child.kill('SIGTERM');
  await reset.done;
});
