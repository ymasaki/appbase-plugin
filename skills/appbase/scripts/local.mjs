// Local development without the cloud (references/local.md): `test` runs the app's tests and
// `dev` serves the app, both with the same engine the cloud uses. The engine is a separate
// download: its address and SHA-256 come with the plugin (assets/engine.json, written when the
// plugin is published), and only a file with that digest is ever run. Node.js 20+, no packages.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export class Fail extends Error {}

const ASSETS = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'assets');
const HOME = process.env.APPBASE_LOCAL_DIR || join(homedir(), '.cache', 'appbase');
const DEFAULT_PORT = 4310;
const DIGEST = /^[0-9a-f]{64}$/;
const LOOK_MS = 500;
// What a change in the app folder must touch to build again.
const WATCHED = ['app.json', 'server', 'ui', 'docs'];
// Installed or built, never a source.
const NOT_SOURCES = new Set(['node_modules', 'dist', 'vendor']);

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

// ---- engine ------------------------------------------------------------------------------
/** The engine's path, downloaded the first time. A published plugin runs only the engine it
 *  records; APPBASE_ENGINE stands in where there is no record (AppBase's own checks). */
export async function engine() {
  const record = join(ASSETS, 'engine.json');
  if (process.env.APPBASE_ENGINE && !existsSync(record)) {
    if (!existsSync(process.env.APPBASE_ENGINE)) throw new Fail(`APPBASE_ENGINE のファイルがありません: ${process.env.APPBASE_ENGINE}`);
    return process.env.APPBASE_ENGINE;
  }
  const platform = `${process.platform}-${process.arch}`;
  const source = readJson(record)?.platforms?.[platform];
  if (!source || !DIGEST.test(source.sha256 || '')) {
    throw new Fail(`この環境（${platform}）で動くローカル用のエンジンはまだありません（Apple シリコンの Mac だけに対応しています）。テストと動作はステージングで確かめてください`);
  }
  const root = join(HOME, 'engine');
  const dir = join(root, source.sha256);
  const binary = join(dir, 'appbase');
  if (existsSync(binary)) return binary;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(root, '.download-'));
  try {
    console.error(`ローカル用のエンジンをダウンロードします（初回だけ、約 ${Math.round(source.size / 1e6)} MB）`);
    const archive = join(work, 'engine.tar.gz');
    const digest = await download(source.url, archive, source.size);
    if (digest !== source.sha256) throw new Fail('ダウンロードしたエンジンが、プラグインに記録されたものと一致しません。実行せずに消しました。時間を置いてやり直し、続くときはプラグインを更新してください');
    execFileSync('tar', ['-xzf', archive, '-C', work, '--strip-components', '1']);
    rmSync(archive);
    try { renameSync(work, dir); } catch (e) { if (!existsSync(binary)) throw e; } // another command was first
    for (const old of readdirSync(root)) {
      if (DIGEST.test(old) && old !== source.sha256) rmSync(join(root, old), { recursive: true, force: true });
    }
    console.error(`利用条件: ${join(dir, 'LICENSE.txt')}`);
    return binary;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function download(url, path, size) {
  const hash = createHash('sha256');
  try {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const out = createWriteStream(path, { mode: 0o600 });
    const closed = new Promise((ok, no) => { out.once('finish', ok); out.once('error', no); });
    closed.catch(() => {}); // reported by the await below
    let read = 0;
    for await (const chunk of res.body) {
      read += chunk.length;
      if (read > size) { out.destroy(); return ''; } // not the recorded file
      hash.update(chunk);
      if (!out.write(chunk)) await Promise.race([new Promise((r) => out.once('drain', r)), closed]);
    }
    out.end();
    await closed;
  } catch (e) {
    throw new Fail(`エンジンをダウンロードできませんでした（${e.cause?.code || e.message}）。通信を確かめて、もう一度実行してください`);
  }
  return hash.digest('hex');
}

function appFolder(dirArg, command) {
  if (!dirArg) throw new Fail(`使い方: appbase.mjs ${command} <アプリのフォルダ>`);
  if (!existsSync(join(dirArg, 'app.json'))) throw new Fail(`${resolve(dirArg)} に app.json がありません`);
  const dir = realpathSync(dirArg);
  trustedBuild(dir); // the engine, too, bundles the server with the esbuild in ui/node_modules
  if (!existsSync(join(dir, 'ui', 'node_modules'))) throw new Fail(`先に依存を入れてください: (cd "${join(dir, 'ui')}" && npm install)`);
  return dir;
}

function run(program, args, options = {}) {
  return new Promise((ok, no) => {
    const child = spawn(program, args, { stdio: 'inherit', ...options });
    child.once('error', no);
    child.once('exit', (code) => ok(code ?? 1));
  });
}

/** Refuses to run the build that came with a pulled app until a person has looked at it: its
 *  ui/ may be another person's, and a build runs with everything this person can do. */
export function trustedBuild(dir) {
  if (readJson(join(dir, 'appbase.json'))?.ui_build === 'unreviewed') {
    throw new Fail('この画面のビルドは、取得してから誰も確かめていません。ほかの人が書いた処理が、あなたの権限で動きます。ui/package.json の scripts と依存、ビルドの設定ファイルを読み、利用者に内容を伝えて了承を得てから appbase.mjs trust-build <アプリのフォルダ> を実行してください');
  }
}

// ---- test --------------------------------------------------------------------------------
/** Runs tests/*.js, each on its own new database. Returns the engine's exit code. */
export async function runTests(dirArg) {
  const dir = appFolder(dirArg, 'test');
  return run(await engine(), ['test', dir]);
}

// ---- dev ---------------------------------------------------------------------------------
/** Where this app folder's local data stays between runs. */
export function dataDir(dir, id) {
  return join(HOME, 'dev', `${id}-${createHash('sha256').update(dir).digest('hex').slice(0, 12)}`);
}

function portFree(port) {
  return new Promise((ok) => {
    const probe = createServer();
    probe.once('error', () => ok(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => ok(true)));
  });
}

/** The files a build reads, with their sizes and times: differs after any change. */
function sources(dir) {
  const found = [];
  const add = (path) => {
    const st = statSync(path, { throwIfNoEntry: false });
    if (st?.isDirectory()) for (const name of readdirSync(path)) { if (!name.startsWith('.') && !NOT_SOURCES.has(name)) add(join(path, name)); }
    else if (st) found.push(`${path} ${st.size} ${st.mtimeMs}`);
  };
  try { for (const at of WATCHED) add(join(dir, at)); } catch { /* removed while looking: the next look sees it */ }
  return found.join('\n');
}

/** Serves the app and builds it again after each change, until stopped. */
export async function dev(dirArg, flags = {}) {
  const dir = appFolder(dirArg, 'dev');
  const id = readJson(join(dir, 'app.json'))?.id;
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(id || '')) throw new Fail('app.json の id を確かめてください');
  if (flags.port !== undefined && !(/^\d{1,5}$/.test(flags.port) && Number(flags.port) <= 65535)) throw new Fail('--port は 0〜65535 の数字にしてください');
  const binary = await engine();
  const data = dataDir(dir, id);
  if (flags.reset) rmSync(data, { recursive: true, force: true });
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const port = flags.port ?? ((await portFree(DEFAULT_PORT)) ? DEFAULT_PORT : 0);

  const served = spawn(binary, ['--data-dir', data, 'dev', '--addr', `127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((ok) => { served.once('exit', (code) => ok(code ?? 0)); served.once('error', () => ok(1)); });
  let stopping = false;
  const stop = () => { stopping = true; served.kill(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.once('exit', () => served.kill());
  const url = await new Promise((ok) => {
    createInterface({ input: served.stdout }).on('line', (line) => {
      const at = /^AppBase dev on (http:\S+)$/.exec(line);
      if (at) ok(at[1]); else console.log(line);
    });
    ended.then(() => ok(null));
  });
  if (!url) {
    if (stopping) return 0;
    throw new Fail('ローカルのエンジンを起動できませんでした（上の表示を確かめてください。ポートが使用中なら --port で変えられます）');
  }

  const build = async () => {
    if (await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build', '--silent'], { cwd: join(dir, 'ui') }) !== 0) return console.error('画面のビルドに失敗しました。直して保存すると、もう一度ビルドします');
    let refused = '';
    const code = await new Promise((ok) => {
      const child = spawn(binary, ['--data-dir', data, 'stage', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.on('data', (chunk) => { refused += chunk; process.stderr.write(chunk); });
      child.once('error', () => ok(1));
      child.once('close', ok);
    });
    if (stopping) return undefined;
    if (code === 0) return console.log(`反映しました: ${url}（開く人を選ぶ画面。止めるには Ctrl+C）`);
    if (refused.includes('外部アクセス')) {
      await run(binary, ['--data-dir', data, 'request', dir]);
      return console.error(`外部の接続は、手元でも許可が要ります。${url} の「管理画面を開く」から「外部への接続」で許可し、app.json を保存し直してください`);
    }
    return console.error('反映できませんでした。直して保存すると、もう一度試します');
  };
  let building = null;
  let again = false;
  const rebuild = () => {
    if (building) { again = true; return; }
    building = (async () => {
      do { again = false; await build(); } while (again && !stopping);
    })().catch((e) => console.error(`反映できませんでした: ${e.message}`)).finally(() => { building = null; });
  };
  // Looked at rather than watched: the system's file watching has a limit all programs share,
  // and an app has only a few hundred files.
  let seen = sources(dir);
  let settled = true;
  const look = setInterval(() => {
    const now = sources(dir);
    if (now !== seen) { seen = now; settled = false; } // still being written: wait for a quiet look
    else if (!settled) { settled = true; rebuild(); }
  }, LOOK_MS);
  rebuild();
  const code = await ended;
  clearInterval(look);
  if (building) await building;
  return stopping ? 0 : code;
}
