#!/usr/bin/env node
// AppBase skill: create an app from the template and publish it to an AppBase cloud through
// the developer deploy API (references/api.md). Node.js 20+ only, no packages.
//
//   appbase.mjs login <管理画面のURL> [--staging-data [--files] | --data] [--remote]   approve this terminal in the browser (start + wait)
//   appbase.mjs login-start <管理画面のURL> [--staging-data [--files] | --data] [--remote] / login-wait
//                                              the approval returns to this computer; --remote is for a terminal without a browser beside it
//   appbase.mjs logout | whoami | apps [--prefix <id>] [--after <cursor>] [--all] | status <app>
//   appbase.mjs new <dir> --id <app_id> --name <表示名> [--no-install]
//   appbase.mjs pull <app> <dir> [--env prod|staging] [--version <n>] [--no-install]
//                                              restore a published app's source workspace from the cloud
//   appbase.mjs check <app_dir>
//   appbase.mjs test <app_dir>                  run tests/*.js on this machine (no sign-in)
//   appbase.mjs dev <app_dir> [--port <n>] [--reset]
//                                              serve the app on this machine and rebuild on changes
//                                              (--reset: start again without the local data)
//   appbase.mjs verify-ui <app_dir> [--shots <dir>] [--json] [--role <id>]
//                                              verify built UI in a headless browser with mock data
//   appbase.mjs request-app <app> --purpose <何のアプリか> | request-app <app> --status
//                                              ask the tenant administrator for a new app ID (only where the company requires it)
//   appbase.mjs request <app_dir>               ask the tenant administrator to allow outside connections
//   appbase.mjs expose <app> --file <request.json> [--env staging|prod] | expose <app> --status
//                                              request what an environment lets members read from outside
//   appbase.mjs export <app> --table <table> [--env staging|prod] [--format json|csv] [--out <file>]
//                                              export all records of a table (requires login --data, or --staging-data for staging)
//   appbase.mjs files-prod <app> list | add --file <path> | get --id <id> --out <path>
//   appbase.mjs edit-prod <app> --table <table> --file <changes.json> [--dry-run]
//   appbase.mjs files-staging <app> list [--after <id>] | add --file <path> [--type <MIME>] | get --id <id> --out <path>
//                                              list, upload or download staging files (requires login --staging-data --files)
//   appbase.mjs edit-staging <app> --table <table> --file <changes.json> [--dry-run]
//                                              add, change and delete staging rows (requires login --staging-data)
//   appbase.mjs logs <app> [--env staging|prod] [--since 1h] [--until <time>] [--level warn|error]
//               [--grep <text>] [--limit <n>] [--json] [--out <file>]
//                                              what the app's server functions logged (requires login --data)
//   appbase.mjs reset-staging <app> --confirm <app> [--wait] [--timeout <sec>]
//                                              reset staging data only (requires login --staging-data or --data; prod always refused)
//   appbase.mjs trust-build <app_dir>         after reading a pulled app's ui/ build, let check, stage and dev run it
//   appbase.mjs stage <app_dir> [--notes <text>] [--no-typecheck] [--no-build]
//   appbase.mjs promote <app> --confirm-production [--expected-generation <uuid>] [--confirm-tests-removed]
//   appbase.mjs rerun-tests <app> [--source <source_id>]   run staging's tests again with the current engine
//   appbase.mjs rollback <app> --env staging|prod [--confirm-production]
//   appbase.mjs resume|cancel <operation> [--app <app>] [--confirm-production]
//
// The token is kept in ~/.config/appbase/credentials.json (0600) and is never printed.
// Options: --site <管理画面のURL> (or APPBASE_SITE) picks the cloud; APPBASE_CONFIG_DIR
// moves the credentials directory.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { misdirected, otherAddress } from './address.mjs';
import { dev, Fail, runTests, trustedBuild } from './local.mjs';

const SKILL = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API = '/_deploy/v1';
const DEFAULT_TOOLCHAIN = 'v1';
const TOOLCHAIN_RE = /^v[1-9][0-9]{0,3}$/;
const MAX_BUNDLE = 16 * 1024 * 1024;
const MAX_SOURCE_FILE = 512 * 1024;
const MAX_SOURCE_TOTAL = 2 * 1024 * 1024;
const MAX_SOURCE_FILES = 500;
const MAX_DOC_FILES = 20;
const MAX_DOC_FILE_BYTES = 32 * 1024;
const MAX_DOC_TOTAL_BYTES = 128 * 1024;
const MAX_DOC_PATH_LEN = 240;
const MAX_PROPERTY_KEYS = 200;
// The app's tests (docs/server-runtime.md): tests/*.js, flat, at most 200 files and 1 MiB.
const MAX_TEST_FILES = 200;
const MAX_TEST_BYTES = 1024 * 1024;
const TEST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.js$/;
const TESTS_FORMAT = 1;
const SOURCE_FORMAT = 4;
// AGENTS.md's line on the screens. The Mac app's Studio fills in its own, narrower one.
const SCREEN_RULES = '画面は `ui/` にあり、部品と道具は自由に選べます。ひな形は部品なしの TypeScript です。`ui/` で `npm run build` を実行すると `ui/dist/` に画面ができる約束だけを守ります。React・Vue・Svelte などを足す前に `reference/frameworks.md` を読みます。`ui/vendor/appbase-sdk` は変更しません。';
const MAX_UI_FILE = 3 * 1024 * 1024;
const MAX_UI_FILES = 1000;
const PROPERTY_SCAN_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs']);
const SERVER_EXTS = new Set(['.ts', '.js', '.mjs', '.json']);
const MAX_JSON = 60 * 1024; // the cloud's WAF refuses request bodies over 64 KiB
const CONFIG_DIR = process.env.APPBASE_CONFIG_DIR || join(homedir(), '.config', 'appbase');
const CREDENTIALS = join(CONFIG_DIR, 'credentials.json');
const PENDING = join(CONFIG_DIR, 'pending-login.json');

const UPDATE_CHECK = join(CONFIG_DIR, 'update-check.json');
const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 1500;

const say = (...lines) => console.log(lines.join('\n'));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// ---- plugin update check -----------------------------------------------------------------
// At most once a day, read the version of the published plugin (the manifest's repository on
// GitHub, or APPBASE_UPDATE_URL) and tell the user when a newer one is out. A plain GET without
// any user data; the request times out after UPDATE_TIMEOUT_MS and never fails a command.
// APPBASE_NO_UPDATE_CHECK=1 turns it off.
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
function newer(a, b) {
  const x = SEMVER.exec(a); const y = SEMVER.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}
function installedManifest() {
  return readJson(join(SKILL, '..', '..', 'plugin.json'), null);
}
function updateSource(manifest) {
  if (process.env.APPBASE_UPDATE_URL) return process.env.APPBASE_UPDATE_URL;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(manifest?.repository || '');
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/main/plugin.json` : null;
}
async function updateNotice() {
  try {
    if (process.env.APPBASE_NO_UPDATE_CHECK === '1') return null;
    const manifest = installedManifest();
    const current = manifest?.version;
    const source = updateSource(manifest);
    if (!SEMVER.test(current || '') || !source) return null;
    const cached = readJson(UPDATE_CHECK, {});
    let latest = cached.source === source && typeof cached.latest === 'string' ? cached.latest : null;
    const fresh = cached.source === source && Date.now() - Date.parse(cached.checked_at || '') < UPDATE_EVERY_MS;
    if (!fresh) {
      try {
        const res = await fetch(source, { signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS), redirect: 'follow', headers: { accept: 'application/json' } });
        const version = res.ok ? (await res.json())?.version : null;
        if (SEMVER.test(version || '')) latest = version;
      } catch { /* offline or slow: try again tomorrow */ }
      try { writePrivate(UPDATE_CHECK, { source, checked_at: new Date().toISOString(), latest }); } catch { /* read-only home */ }
    }
    if (!latest || !newer(latest, current)) return null;
    return [
      `AppBase プラグインの新しいバージョン ${latest} があります（今は ${current}）。利用者に伝えて、更新するか確かめてください。`,
      '  Claude Code: claude plugin marketplace update appbase && claude plugin update appbase@appbase',
      '  Codex:       codex plugin marketplace upgrade appbase && codex plugin add appbase@appbase',
      '  Antigravity: agy plugin install https://github.com/ymasaki/appbase-plugin',
      '  更新したら Claude Code / Codex / Antigravity を起動し直します。',
    ].join('\n');
  } catch {
    return null;
  }
}

function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args.push(a); continue; }
    const key = a.slice(2);
    if (['confirm-production', 'confirm-tests-removed', 'no-install', 'no-build', 'no-typecheck', 'open', 'all', 'status', 'data', 'staging-data', 'files', 'remote', 'dry-run', 'wait', 'json', 'reset'].includes(key)) flags[key] = true;
    else if (i + 1 < argv.length) flags[key] = argv[++i];
    else throw new Fail(`--${key} に値がありません`);
  }
  return { args, flags };
}

// ---- credentials -------------------------------------------------------------------------
function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}
function writePrivate(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
function siteOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Fail(`サービスの URL が正しくありません: ${value}`); }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(local && process.env.APPBASE_ALLOW_HTTP === '1')) throw new Fail('サービスの URL は https:// で始まります（例: https://example.appbase.work）');
  return url.origin;
}
function currentSite(flags) {
  const creds = readJson(CREDENTIALS, { sites: {} });
  const site = flags.site || process.env.APPBASE_SITE || creds.default;
  if (!site) throw new Fail('ログインしていません。先に appbase.mjs login <管理画面のURL> を実行してください');
  return siteOrigin(site);
}
function tokenFor(site) {
  const entry = readJson(CREDENTIALS, { sites: {} }).sites?.[site];
  if (!entry?.token) throw new Fail(`${site} にログインしていません。appbase.mjs login ${site} を実行してください`);
  if (entry.expires_at && entry.expires_at <= new Date().toISOString()) throw new Fail(`${site} のログインは期限切れです。appbase.mjs login ${site} をやり直してください`);
  return entry.token;
}

// ---- HTTP --------------------------------------------------------------------------------
async function call(site, method, path, body, { token, allow = [], api = API } = {}) {
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  let response;
  try {
    response = await fetch(`${site}${api}${path}`, { method, headers, body: payload, redirect: 'error' });
  } catch (e) {
    if (misdirected(e)) throw Object.assign(new Fail(otherAddress(site, 421, 'appbase.mjs login')), { status: 421 });
    throw new Fail(`${site} に接続できませんでした（${e.cause?.code || e.message}）`);
  }
  let text;
  try {
    text = await response.text();
  } catch (e) {
    throw new Fail(`${site} の応答を最後まで受け取れませんでした（${e.cause?.code || e.message}）`);
  }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (response.ok || allow.includes(response.status)) return { status: response.status, data, text };
  // The cloud no longer accepts this terminal's login (expired early, revoked or signed out).
  if (response.status === 401 && token) {
    const error = new Fail(`${site} のログインが切れているか、取り消されています。appbase.mjs login ${site} をやり直してください`);
    error.status = 401;
    error.code = data?.error?.code;
    throw error;
  }
  const message = data?.error?.message || otherAddress(site, response.status, 'appbase.mjs login') || `HTTP ${response.status}`;
  const error = new Fail(message);
  error.status = response.status;
  error.code = data?.error?.code;
  error.details = data?.error?.details;
  throw error;
}

// ---- login -------------------------------------------------------------------------------
/** What a login may do besides publishing, by the scope the person approved. */
const SCOPES = {
  deploy_data: { label: '公開＋データ操作', note: '注意: --data を指定したため、承認するとデータの一括エクスポートとステージング初期化も許可されます。' },
  staging_data_files: { label: '公開＋ステージングの行・ファイル操作', note: 'この端末は 90 日間、本番を含む公開ができます。所有する各アプリのステージングでは、行の読み書き・削除とファイルの一覧・追加・取得ができます。アプリ内の閲覧制限にかかわらず、保存済みの全ファイルを取得できます。本番のデータは直接は読み書きできません。この端末でステージング全体を初期化すると、添付ファイルを含むすべてのデータが削除されます。' },
  staging_data: { label: '公開＋ステージングのデータ操作', note: '注意: --staging-data を指定したため、承認するとステージングのデータの読み出し・追加・修正・削除・初期化も許可されます（本番のデータは対象外です）。' },
};
// The usual login returns to this computer (RFC 8252's loopback): a listener on 127.0.0.1 takes
// what the console handed the browser, and the token is issued only for the secret together with
// it. Someone who started a login elsewhere and had it approved holds the secret alone.
const PROOF_RE = /^[0-9a-f]{64}$/;
const LOGIN_MS = 600_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Not a command: `login-start` starts this file again, detached, with this variable set. */
const LOGIN_LISTEN = 'APPBASE_LOGIN_LISTEN';
/** Lives until the login ends or is replaced. */
function loginListen() {
  const mine = readJson(PENDING, null)?.secret;
  if (!mine) return;
  const same = () => readJson(PENDING, null)?.secret === mine;
  const server = createServer((req, res) => {
    const page = (status, text) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>AppBase</title><p>${text}</p>`);
    };
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${server.address().port}`) return page(400, 'このアドレスは使えません。');
    if (url.pathname === '/done') return page(200, 'ログインの承認を受け取りました。この画面を閉じて、端末に戻ってください。');
    const proof = url.searchParams.get('proof') || '';
    if (url.pathname !== '/' || !PROOF_RE.test(proof) || !same()) return page(404, 'このアドレスは使えません。端末で appbase.mjs login をやり直してください。');
    // Kept beside the secret; a wrong one is refused by the cloud and replaced by the next.
    writePrivate(PENDING, { ...readJson(PENDING, {}), proof });
    // The proof leaves the address bar and the history.
    res.writeHead(302, { location: '/done', 'cache-control': 'no-store' });
    res.end();
  });
  server.listen(0, '127.0.0.1', () => {
    if (same()) writePrivate(PENDING, { ...readJson(PENDING, {}), port: server.address().port });
  });
  const until = Date.now() + LOGIN_MS;
  const timer = setInterval(() => {
    if (same() && Date.now() < until) return;
    clearInterval(timer);
    server.close();
    server.closeAllConnections?.();
  }, 1000);
}
async function loginStart(siteArg, flags = {}) {
  const site = siteOrigin(siteArg);
  const secret = randomBytes(32).toString('hex');
  const code = sha256(secret);
  if (flags.data && flags['staging-data']) throw new Fail('--data と --staging-data は同時に指定できません。ステージングのデータを変えるなら --staging-data だけを付けてください');
  if (flags.files && !flags['staging-data']) throw new Fail('--files には --staging-data も必要です');
  const scope = flags.files ? 'staging_data_files' : flags['staging-data'] ? 'staging_data' : flags.data ? 'deploy_data' : null;
  writePrivate(PENDING, { site, secret, ...(scope ? { scope } : {}), ...(flags.remote ? { remote: true } : {}), created_at: new Date().toISOString() });
  let port;
  if (!flags.remote) {
    spawn(process.execPath, [fileURLToPath(import.meta.url)], { detached: true, stdio: 'ignore', env: { ...process.env, [LOGIN_LISTEN]: '1', APPBASE_NO_UPDATE_CHECK: '1' } }).unref();
    for (let i = 0; i < 100 && !port; i++) {
      await sleep(50);
      const now = readJson(PENDING, null);
      if (now?.secret === secret) port = now.port;
    }
    if (!port) {
      rmSync(PENDING, { force: true });
      throw new Fail('このパソコンで承認の結果を待ち受けられませんでした。ブラウザのない環境では appbase.mjs login --remote を使ってください');
    }
  }
  const url = `${site}/deploy-login?code=${code}${scope ? `&scope=${scope}` : ''}${port ? `&port=${port}` : '&remote=1'}`;
  const extra = scope ? [SCOPES[scope].note] : [];
  say(
    port
      ? 'このパソコンのブラウザで次のアドレスを開き、AppBase にログインして「承認する」を押してください（10 分以内）:'
      : 'ブラウザで次のアドレスを開き、AppBase にログインして「承認する」を押してください（10 分以内）:',
    `  ${url}`,
    `照合コード: ${code.slice(0, 4).toUpperCase()}-${code.slice(4, 8).toUpperCase()}（画面の照合コードと同じか確かめてください）`,
    ...extra,
    port
      ? 'ブラウザが別のパソコンにあるときは、このログインは完了しません。appbase.mjs login --remote を使ってください。'
      : '注意: --remote のログインは、本番の操作に管理画面「端末のログイン」での許可が要ることがあります。ログインのあとに表示される案内を確かめてください。',
  );
  return { site, url };
}
async function loginWait({ timeoutSeconds = 600 } = {}) {
  const pending = readJson(PENDING, null);
  if (!pending?.secret) throw new Fail('始めたログインがありません。appbase.mjs login-start <管理画面のURL> を実行してください');
  const until = Date.now() + timeoutSeconds * 1000;
  let tried = null;
  while (Date.now() < until) {
    // What the browser brought to this computer; without `--remote` nothing is asked before it.
    const proof = pending.remote ? null : readJson(PENDING, null)?.proof;
    if (!pending.remote && (!proof || proof === tried)) {
      await sleep(300);
      continue;
    }
    tried = proof;
    const { status, data } = await call(pending.site, 'POST', '/token', { secret: pending.secret, ...(proof ? { proof } : {}) }, { allow: [428] });
    if (status === 200 && data?.token) {
      const creds = readJson(CREDENTIALS, { sites: {} });
      creds.sites ||= {};
      const scope = data.scope ?? pending.scope ?? null;
      creds.sites[pending.site] = {
        token: data.token,
        user: data.user,
        tenant: data.tenant,
        expires_at: data.expires_at,
        ...(scope ? { scope } : {}),
      };
      creds.default = pending.site;
      writePrivate(CREDENTIALS, creds);
      rmSync(PENDING, { force: true });
      const scopeText = SCOPES[scope] ? `（範囲: ${SCOPES[scope].label}）` : '';
      say(
        `ログインしました: ${data.user}（${data.tenant}）${scopeText}。${data.expires_at.slice(0, 10)} まで有効です。`,
        ...(data.production === false ? ['このログインはまだ本番の操作ができません。本番への公開や本番データの書き出しの前に、管理画面の「端末のログイン」でこのログインの本番の操作を許可してください。'] : []),
      );
      return;
    }
    await sleep(pending.remote ? 3000 : 300);
  }
  throw new Fail('承認を待つ時間が過ぎました。appbase.mjs login をやり直してください');
}
async function logout(flags) {
  const site = currentSite(flags);
  const creds = readJson(CREDENTIALS, { sites: {} });
  const token = creds.sites?.[site]?.token;
  if (token) await call(site, 'DELETE', '/token', undefined, { token, allow: [401, 403] });
  delete creds.sites?.[site];
  if (creds.default === site) delete creds.default;
  writePrivate(CREDENTIALS, creds);
  say(`${site} からログアウトしました。`);
}

// ---- app files ---------------------------------------------------------------------------
// The same boundary as the engine (artifact_boundary.rs): the chosen app folder is trusted,
// app.json must be a regular file. Source and output directories contain only real
// folders and files are allowed. Nothing outside the app is read or sent.
function appDir(dirArg, { dist = false } = {}) {
  let dir;
  try { dir = realpathSync(resolve(dirArg || '.')); } catch { throw new Fail(`${resolve(dirArg || '.')} がありません`); }
  for (const rel of dist ? ['server', 'ui', 'ui/dist'] : ['server', 'ui']) {
    let st;
    try { st = lstatSync(join(dir, rel)); } catch { st = null; }
    if (!st?.isDirectory()) {
      if (rel === 'ui/dist' && !st) throw new Fail('ui/dist/index.html がありません。ui で npm run build を実行し、ui/dist に画面を書き出してください');
      throw new Fail(`${rel} は実際のフォルダである必要があります（リンクは使えません）: ${dir}`);
    }
  }
  regularTree(join(dir, 'server'));
  if (dist) regularTree(join(dir, 'ui', 'dist'));
  const app = lstatSync(join(dir, 'app.json'), { throwIfNoEntry: false });
  if (!app?.isFile()) throw new Fail(`${dir} に app.json がありません（AppBase のアプリのフォルダを指定してください）`);
  return dir;
}
function regularTree(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isFile()) throw new Fail(`リンクや特殊なファイルは使えません: ${join(dir, entry.name)}`);
    if (entry.isDirectory()) regularTree(join(dir, entry.name));
  }
}

function readSettings(text) {
  let app;
  try { app = JSON.parse(text); } catch { throw new Fail('app.json を JSON として読めません'); }
  if (!app || typeof app !== 'object' || Array.isArray(app)) throw new Fail('app.json はオブジェクトにしてください');
  return app;
}
function settingsText(dir) {
  return readFileSync(join(dir, 'app.json'), 'utf8');
}
function readAppId(text) {
  const { id } = readSettings(text);
  return typeof id === 'string' && /^[a-z][a-z0-9_]{0,62}$/.test(id) ? id : null;
}
function readIcon(text) {
  const { icon } = readSettings(text);
  return typeof icon === 'string' ? icon : null;
}
/**
 * Every app shows its icon in the company's app list and as its favicon (app.json `icon`):
 * this tool does not check or publish an app without one.
 */
const ICON_HOW = 'references/icon.md の手順でアイコンを作ってください（アプリの目的から候補を描いて選ぶ「おまかせ」もできます）';

function iconPath(dir) {
  const icon = readIcon(readFileSync(join(dir, 'app.json'), 'utf8'));
  if (!icon) throw new Fail(`アプリのアイコンがありません。app.json に "icon": "icon.svg" のように書きます。${ICON_HOW}`);
  if (icon.length > 100 || !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\.(svg|png)$/.test(icon) || icon.split('/').some((p) => p === '.' || p === '..')) {
    throw new Fail(`app.json の icon（${icon}）は ui/public に置いた .svg か .png のファイルを、100 文字以内で icon.svg のように書いてください`);
  }
  return icon;
}

/** The icon as it is published: wherever the app keeps it, its build puts it in ui/dist. */
function requireIcon(dir) {
  const icon = iconPath(dir);
  const st = lstatSync(join(dir, 'ui', 'dist', icon), { throwIfNoEntry: false });
  if (!st?.isFile()) {
    throw new Fail(`アイコンのファイル ui/dist/${icon} がありません。ひな形のビルドは ui/public のファイルを ui/dist に写します。${ICON_HOW}`);
  }
  if (st.size === 0 || st.size > 65536) {
    throw new Fail(`アイコンのファイル ui/dist/${icon} は 1 バイト以上 64 KiB 以下にしてください。${ICON_HOW}`);
  }
  return icon;
}
function appId(dir) {
  const id = readAppId(readFileSync(join(dir, 'app.json'), 'utf8'));
  if (!id) throw new Fail('app.json の id が読めません（英小文字で始まり、英小文字・数字・_ の ID を書いてください）');
  return id;
}
function distFiles(dir) {
  const root = join(dir, 'ui', 'dist');
  if (!existsSync(join(dir, 'ui', 'dist', 'index.html'))) throw new Fail('ui/dist/index.html がありません。ui で npm run build を実行し、ui/dist に画面を書き出してください');
  const files = {};
  let total = 0;
  const visit = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) { visit(path); continue; }
      if (!entry.isFile()) throw new Fail(`ui/dist にリンクや特殊なファイルは置けません: ${relative(root, path)}`);
      const bytes = readFileSync(path);
      total += bytes.length;
      if (bytes.length > 3 * 1024 * 1024 || total > MAX_BUNDLE * 0.7) throw new Fail('ui/dist が大きすぎます（1 ファイル 3 MiB まで、全体で約 11 MiB まで）');
      files[relative(root, path).split(sep).join('/')] = bytes.toString('base64');
    }
  };
  visit(root);
  return files;
}
// Bundle the same private entry point as the Rust CLI and cloud builder.
const MAX_SERVER_BYTES = 1024 * 1024;
/** The real directories the server bundle may read from: the app (`dir`, already real; packages
 * installed in it are inside it) and, outside it, only the AppBase SDK the app is linked to: a
 * package that says it is `@appbase/sdk`. */
function allowedRoots(dir, modules) {
  const roots = [dir];
  let real;
  try { real = realpathSync(join(modules, '@appbase', 'sdk')); } catch { return roots; }
  let named = false;
  try { named = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')).name === '@appbase/sdk'; } catch { named = false; }
  const within = (a, b) => a === b || a.startsWith(b + sep);
  if (named && statSync(real).isDirectory() && !within(dir, real) && !within(real, dir)) roots.push(real);
  return roots;
}
/** Every input of esbuild's metafile (paths relative to `cwd`) must be a file under one of
 * `roots`, links followed. esbuild's `<..>` virtual inputs are refused, except a `data:` URL
 * import, whose text is part of the importing file that is itself checked. */
function checkInputs(metafile, cwd, roots) {
  let inputs;
  try { inputs = JSON.parse(metafile).inputs; } catch { inputs = null; }
  if (!inputs || typeof inputs !== 'object') throw new Fail(`サーバーコードを束ねたファイルの一覧を読めません`);
  for (const name of Object.keys(inputs)) {
    if (name.startsWith('<data:') && name.endsWith('>')) continue;
    let real = null;
    try { real = realpathSync(resolve(cwd, name)); if (!statSync(real).isFile()) real = null; } catch { real = null; }
    if (!real || !roots.some((root) => real.startsWith(root + sep))) {
      throw new Fail(`サーバーコードが読み込む ${name.slice(0, 300)} はアプリの外のファイルです。アプリの中のファイルと、アプリの外では AppBase の SDK（@appbase/sdk）だけを読み込めます`);
    }
  }
}
/** Builds the screens with whatever the app uses: `check` when it has one (types too), else
 * `build`. Either must leave ui/dist. */
function buildUi(dir, { typecheck = true, env } = {}) {
  trustedBuild(dir);
  const ui = join(dir, 'ui');
  let scripts;
  try { scripts = JSON.parse(readFileSync(join(ui, 'package.json'), 'utf8')).scripts || {}; } catch (e) {
    if (e.code === 'ENOENT') return; // plain files the author keeps in ui/dist
    throw new Fail('ui/package.json を JSON として読めません');
  }
  const script = typecheck && scripts.check ? 'check' : 'build';
  if (!scripts[script]) throw new Fail('ui/package.json の scripts に build がありません。ui/dist に画面を書き出すコマンドを書いてください');
  npm(ui, ['run', script], env);
}
function bundleServer(dir) {
  const modules = join(dir, 'ui', 'node_modules');
  const esbuild = join(modules, '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild');
  if (!existsSync(esbuild)) throw new Fail('サーバーコードの検査に使う esbuild がありません。ui で npm install -D esbuild を実行してください');
  const roots = allowedRoots(dir, modules);
  const out = mkdtempSync(join(tmpdir(), 'appbase-server-'));
  try {
    const entry = join(dir, 'server', 'index.ts');
    if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) throw new Fail('server/index.ts がありません');
    const target = join(out, 'server.js');
    const meta = join(out, 'server.meta.json');
    try {
      execFileSync(esbuild, [entry, '--bundle', '--platform=neutral', '--format=iife',
        '--global-name=appbaseServer', '--target=es2022', '--main-fields=module,main', '--log-level=error',
        `--outfile=${target}`, `--metafile=${meta}`], {
        cwd: dir, env: { ...process.env, NODE_PATH: modules }, stdio: ['ignore', 'ignore', 'pipe'], shell: process.platform === 'win32',
      });
    } catch (e) {
      throw new Fail(`server/index.ts をビルドできませんでした。\n${String(e.stderr || e.message).slice(0, 1600)}`);
    }
    const metafile = readFileSync(meta, 'utf8');
    checkInputs(metafile, dir, roots);
    const bytes = readFileSync(target);
    if (!bytes.length || bytes.length > MAX_SERVER_BYTES) throw new Fail('server.js のサイズを確認してください（1 MiB まで）');
    return bytes.toString('utf8');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
function npm(dir, args, env = process.env) {
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd: dir, stdio: 'inherit', env });
}

// ---- commands ----------------------------------------------------------------------------
function create(dirArg, flags) {
  const id = flags.id;
  const name = flags.name;
  if (!dirArg || !id || !name) throw new Fail('使い方: appbase.mjs new <作る場所> --id <アプリID> --name <表示名>');
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(id) || id === 'www') throw new Fail('アプリ ID は英小文字で始め、英小文字・数字・_ で 63 文字まで（www は不可）');
  if (!name.trim() || name.length > 60 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(name)) throw new Fail('表示名は 1〜60 文字で、改行や制御文字を含めないでください');
  const dir = resolve(dirArg);
  if (existsSync(dir)) throw new Fail(`${dir} はすでにあります`);
  const assets = join(SKILL, 'assets');
  const tmp = join(dirname(dir), `.${id}.new-${process.pid}`);
  mkdirSync(dirname(dir), { recursive: true });
  rmSync(tmp, { recursive: true, force: true });
  try {
    cpSync(join(assets, 'template'), tmp, { recursive: true });
    cpSync(join(assets, 'sdk'), join(tmp, 'ui', 'vendor', 'appbase-sdk'), { recursive: true });
    const reference = readFileSync(join(assets, 'server-README.md'), 'utf8');
    // Server and UI reference files (reference/<name>.md, beside AGENTS.md).
    cpSync(join(assets, 'server-reference'), join(tmp, 'reference'), { recursive: true });
    // The display name is quoted for each format it lands in: a JSON string, HTML text.
    const html = name.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const named = { 'app.json': JSON.stringify(name).slice(1,-1), 'ui/public/index.html': html };
    // Fixed edits of the template first, then every placeholder in one pass with a callback:
    // an inserted value is never read as a replacement pattern ($&) nor replaced again.
    const fill = (file, more = []) => {
      const path = join(tmp, file);
      let text = readFileSync(path, 'utf8');
      for (const [from, to] of more) {
        if (!text.includes(from)) throw new Fail(`ひな形が想定と違います（${file}）。プラグインを更新してください`);
        text = text.split(from).join(to);
      }
      const values = { APP_ID: id, APP_NAME: named[file] ?? name, SDK_DIR: 'vendor/appbase-sdk', SCREEN_RULES, SERVER_REFERENCE: reference };
      text = text.replace(/__(APP_ID|APP_NAME|SDK_DIR|SCREEN_RULES|SERVER_REFERENCE)__/g, (_, key) => values[key]);
      writeFileSync(path, text);
    };
    fill('app.json');
    fill('ui/public/index.html');
    // The app.json is checked by the cloud (appbase.mjs check), not by a local engine.
    fill('ui/package.json', [['"\\"__APPBASE_BIN__\\" check .. && ', '"']]);
    fill('AGENTS.md');
    fill('docs/app.md');
    writeAppBaseConfig(tmp, DEFAULT_TOOLCHAIN);
    // Without the packages' install scripts: the template names version ranges, so what npm
    // fetches is decided on the day the app is made. esbuild runs without its script.
    if (!flags['no-install']) npm(join(tmp, 'ui'), ['install', '--ignore-scripts', '--no-audit', '--no-fund']);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tmp });
    execFileSync('git', ['add', '-A'], { cwd: tmp });
    // The person's own git identity when there is one; a neutral one otherwise.
    let identity = [];
    try { execFileSync('git', ['config', 'user.email'], { cwd: tmp, stdio: 'ignore' }); } catch { identity = ['-c', 'user.name=AppBase', '-c', 'user.email=appbase@localhost']; }
    execFileSync('git', [...identity, 'commit', '-q', '--no-verify', '-m', `Create ${name}`], { cwd: tmp });
    renameSync(tmp, dir);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  say(`作りました: ${dir}（アプリ ID: ${id}）`, '次: app.json・server/・ui/src/・docs/app.md を書き、appbase.mjs test と check で検査してから、stage でステージングに出して試してください。');
}

function collectDocs(dir) {
  const root = join(dir, 'docs');
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st) return {};
  if (!st.isDirectory()) throw new Fail('docs は実際のフォルダである必要があります（リンクは使えません）');
  regularTree(root);
  const out = {};
  const seenLower = new Set();
  const entries = [];
  let total = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        throw new Fail(`docs に隠しファイルや node_modules は含められません: ${entry.name}`);
      }
      const full = join(at, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const rel = relative(root, full).split(sep).join('/');
      if (!isSafeRelPath(rel) || rel.length > MAX_DOC_PATH_LEN) throw new Fail(`docs に不正なパスがあります: ${rel}`);
      if (!rel.endsWith('.md')) throw new Fail(`docs 配下は小文字 .md のみ配置できます: docs/${rel}`);
      const lower = rel.toLowerCase();
      if (seenLower.has(lower)) throw new Fail(`大文字・小文字違いの重複ファイルがあります: docs/${rel}`);
      seenLower.add(lower);
      const raw = readFileSync(full);
      if (raw.length > MAX_DOC_FILE_BYTES) throw new Fail(`docs/${rel} が大きすぎます（32 KiB まで）`);
      if (raw.includes(0)) throw new Fail(`docs/${rel} に NUL バイトは使えません`);
      let text;
      try { text = decoder.decode(raw); } catch { throw new Fail(`docs/${rel} は UTF-8 テキストである必要があります`); }
      total += raw.length;
      if (entries.length + 1 > MAX_DOC_FILES) throw new Fail(`docs/ のファイル数が上限（${MAX_DOC_FILES} 件）を超えています`);
      if (total > MAX_DOC_TOTAL_BYTES) throw new Fail('docs/ の合計が大きすぎます（128 KiB まで）');
      entries.push([rel, text]);
    }
  };
  walk(root);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, v] of entries) out[k] = v;
  return out;
}

// The app's tests: the files of tests/ named *.js (not those starting with _ or .), as the
// local `appbase test` runs them. Other entries of tests/ are neither read nor sent.
function collectTests(dir) {
  const root = join(dir, 'tests');
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st) return {};
  if (!st.isDirectory()) throw new Fail('tests は実際のフォルダである必要があります（リンクは使えません）');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const out = {};
  let count = 0;
  let total = 0;
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name.startsWith('_') || entry.name.startsWith('.') || !entry.name.endsWith('.js')) continue;
    if (!entry.isFile()) throw new Fail(`tests/${entry.name} は通常のファイルにしてください（リンクやフォルダは使えません）`);
    if (!TEST_NAME_RE.test(entry.name) || entry.name.includes('..') || entry.name.length > 120) {
      throw new Fail(`tests/${entry.name} の名前に使えない文字があります（英数字・_・-・. で 120 文字まで、.. は不可、.js で終わる）`);
    }
    count += 1;
    if (count > MAX_TEST_FILES) throw new Fail(`tests/ のテストが上限（${MAX_TEST_FILES} ファイル）を超えています`);
    const raw = readFileSync(join(root, entry.name));
    total += raw.length;
    if (total > MAX_TEST_BYTES) throw new Fail(`tests/ の合計が上限（1 MiB）を超えています（tests/${entry.name} で ${total} バイト）`);
    if (raw.includes(0)) throw new Fail(`tests/${entry.name} に NUL バイトは使えません`);
    try { out[entry.name] = decoder.decode(raw); } catch { throw new Fail(`tests/${entry.name} は UTF-8 テキストである必要があります`); }
  }
  return out;
}

// A folder with tests says so in appbase.json (tests_format), so a plugin that does not know
// tests refuses the folder instead of publishing it without them (docs/server-runtime.md).
function markTests(dir, cfg, tests) {
  if (!cfg || cfg.testsFormat || !Object.keys(tests).length) return;
  writeAppBaseConfig(dir, cfg.toolchain, { unreviewed: cfg.uiBuild === 'unreviewed' });
  cfg.testsFormat = TESTS_FORMAT;
}

const RESULT_TEXT = { passed: '通過', failed: '失敗', unknown: '不明' };
const UNKNOWN_TEXT = { time: '時間切れ', deadline: '時間切れ' };

// The redacted results (file, step, kind of check, field, status codes; never values).
function printTestReport(report, indent = '') {
  if (!report || typeof report !== 'object') return;
  for (const f of report.files || []) {
    say(`${indent}tests/${f.file}: ${RESULT_TEXT[f.result] || f.result}（手順 OK ${f.passed} / NG ${f.failed} / 不明 ${f.unknown}）`);
  }
  for (const f of report.failures || []) {
    const where = f.step ? `手順 ${f.step}` : 'ファイル';
    const field = f.field ? ` 項目 ${f.field}` : '';
    const status = f.expected_status !== undefined || f.actual_status !== undefined
      ? `（期待 ${f.expected_status ?? '成功'} / 実際 ${f.actual_status ?? '-'}）`
      : '';
    say(`${indent}  NG tests/${f.file} ${where}: ${f.check}${field}${status}`);
  }
  for (const u of report.unknown || []) {
    say(`${indent}  不明 tests/${u.file} 手順 ${u.step}: ${UNKNOWN_TEXT[u.why] || u.why}`);
  }
}

function printCheckTests(t) {
  if (!t || typeof t !== 'object') return;
  if (t.state === 'done') {
    const files = t.report?.files?.length ?? (t.passed + t.failed + t.unknown);
    say(`テスト（${files} ファイル）: 通過 ${t.passed} / 失敗 ${t.failed} / 不明 ${t.unknown}`);
    printTestReport(t.report, '  ');
    if (t.failed || t.unknown) say('  手元に AppBase のエンジンがあれば、appbase test <アプリのフォルダ> で各手順の詳しい結果を見られます。');
  } else if (t.state === 'not_run') {
    say(`テストは流していません: ${t.message || t.reason}`);
  } else if (t.state === 'invalid') {
    say(`テストを受け付けられません: ${t.message || t.code}`);
  }
}

function extractPropertyKeys(dir) {
  const root = join(dir, 'server');
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return [];
  const keys = new Set();
  const re = /(?<![A-Za-z0-9_])properties\s*\.\s*get\s*\(\s*(?:"([^"\\\u0000-\u001f\u007f]{1,120})"|'([^'\\\u0000-\u001f\u007f]{1,120})')\s*\)/g;
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
      const full = join(at, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || !PROPERTY_SCAN_EXTS.has(extname(entry.name).toLowerCase())) continue;
      let fst;
      try { fst = lstatSync(full); } catch { continue; }
      if (!fst.isFile() || fst.size > MAX_SOURCE_FILE) continue;
      const text = readFileSync(full, 'utf8');
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        keys.add(m[1] ?? m[2]);
      }
    }
  };
  walk(root);
  return [...keys].sort().slice(0, MAX_PROPERTY_KEYS);
}

function formatWarning(w) {
  if (typeof w === 'string') return w;
  if (w && typeof w === 'object' && typeof w.message === 'string') {
    const where = w.file || w.target || '';
    const tag = w.rule || w.code || '';
    return `${w.message}${where ? ` (${where})` : ''}${tag ? ` [${tag}]` : ''}`;
  }
  return JSON.stringify(w);
}

function printDocCheck(dc) {
  if (!dc || typeof dc !== 'object' || dc.ok === false) return;
  if (dc.floor) {
    if (dc.floor.passes_prod_floor) {
      say('ドキュメント（docs/app.md）: 本番公開の基準を満たしています。');
    } else {
      const reasons = [];
      if (!dc.floor.has_app_md) reasons.push('docs/app.md がありません');
      if (dc.floor.has_template_marker) reasons.push('初期テンプレートマーカー <!-- appbase-doc-template --> が残っています');
      if (!dc.floor.has_overview_content) reasons.push('「## 概要と業務の流れ」に 20 文字以上の説明がありません');
      say(`ドキュメント（docs/app.md）: 本番公開の基準を満たしていません（${reasons.join('、')}）。本番へ出す前に補完してください。`);
    }
  }
  for (const w of dc.warnings || []) say(`ドキュメントの注意: ${formatWarning(w)}`);
}

async function check(dirArg, flags) {
  const dir = appDir(dirArg);
  const app = settingsText(dir);
  iconPath(dir);
  buildUi(dir);
  const icon = requireIcon(dir);
  const server = bundleServer(dir);
  const docs = collectDocs(dir);
  const propertyKeys = extractPropertyKeys(dir);
  const tests = collectTests(dir);
  markTests(dir, readAppBaseConfig(dir), tests);
  const body = { app };
  if (Object.keys(docs).length) body.docs = docs;
  if (propertyKeys.length) body.property_keys = propertyKeys;
  const hasTests = Object.keys(tests).length > 0;
  const withServer = { ...body, server };
  const withTests = hasTests ? { ...withServer, tests } : withServer;
  const fits = (b) => Buffer.byteLength(JSON.stringify(b), 'utf8') <= MAX_JSON;
  // Prefer checking exports over optional docs. Without the bundle /check only checks settings.
  const sendBody = [withTests, withServer, { app, server }, body, { app }].find(fits);
  if (!sendBody?.server) {
    say('サーバー処理を含めると送信上限を超えるため、手元の test で関数の説明とテストを確かめます。');
    const code = await runTests(dir).catch((e) => {
      throw new Fail(`手元で関数の説明とテストを確認できませんでした。${e.message}`);
    });
    if (code !== 0) throw new Fail('関数の説明かテストに問題があります。上の結果を確認してください');
  }
  if (sendBody) {
    if (hasTests && sendBody.server && !sendBody.tests) {
      say('テストを含めると大きすぎるため、check ではテストを流しません。stage のクラウドビルドの後に流れるので、結果は appbase.mjs status で確かめてください。');
    }
    if (body.docs && !sendBody.docs) {
      say('docs/ が大きいため、ドキュメントの事前検査は省きます（stage のクラウドビルド時に検査されます）。');
    }
    const site = currentSite(flags);
    const { data } = await call(site, 'POST', '/check', sendBody, { token: tokenFor(site) });
    for (const e of data.errors || []) say(`エラー: ${e}`);
    for (const w of data.warnings || []) say(`注意: ${formatWarning(w)}`);
    if (sendBody.docs || !body.docs) printDocCheck(data.doc_check);
    if (typeof data.publish_refusal === 'string') say(`注意: このままでは公開できません。${data.publish_refusal}`);
    printCheckTests(data.tests);
    if (!data.ok) throw new Fail('app.json を直してから、もう一度 check してください');
    if (data.tests?.state === 'not_run') throw new Fail('関数の説明を確かめられませんでした。時間をおいて、もう一度 check してください');
    if (data.tests?.state === 'done' && data.tests.failed > 0) throw new Fail('テストが失敗しました。サーバーの処理の誤りか、テストの期待が古いかを利用者に業務の言葉で確かめてから直してください');
    say(`app.json の検査に合格しました（${data.app}）。`);
  } else {
    say('app.json が大きいため、クラウドでの事前検査は省きます。stage の結果を確かめてください。');
  }
  say(`アイコン: ${icon}`);
}

// Outside connections the tenant's policy does not allow yet: one request per connection, decided
// by the tenant administrator on the organization page (docs/connections-design.md §12.3).
const REASONS = { needs_request: '申請が必要です', requested: '申請中（テナントの管理者の承認待ち）', rejected: '却下されました（定義を直して申請し直す）', unavailable: 'この環境ではまだ外部アクセスの方針を確かめられません' };
const REQUEST_STATES = { pending: '申請中', approved: '承認済み', rejected: '却下', withdrawn: '取り下げ', revoked: '取り消し済み' };

async function request(dirArg, flags) {
  const dir = appDir(dirArg);
  const app = appId(dir);
  const body = { app: settingsText(dir) };
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_JSON) throw new Fail('app.json が大きすぎて申請を送れません（60 KiB まで）');
  const site = currentSite(flags);
  const { data } = await call(site, 'POST', `/apps/${app}/external-access-requests`, body, { token: tokenFor(site) });
  const allowed = data?.allowed || [];
  const requests = data?.requests || [];
  for (const id of allowed) say(`${id}: 許可されています（申請は要りません）`);
  for (const r of requests) say(`${r.connection}: ${REQUEST_STATES[r.state] || r.state}（申請 ${r.id}）`);
  if (!allowed.length && !requests.length) say('外部の接続はありません。申請は要りません。');
  if (requests.some((r) => r.state === 'pending')) say('', 'テナントの管理者が管理画面の「管理」→「外部への接続」で承認すると公開できます。承認の後に、もう一度 stage してください。');
}

// A new app where the company has its administrators approve each one (docs: setup.md 2).
const CREATION_STATES = { pending: '申請中（テナント管理者の承認待ち）', approved: '承認済み', rejected: '却下' };
const CREATION = {
  allowed: '新しいアプリは、空いているアプリ ID を最初に stage すると自分のアプリとして登録されます（申請は要りません）。',
  request: '新しいアプリを作るには、テナント管理者の承認が必要です: appbase.mjs request-app <アプリID> --purpose "<何のアプリか>"',
  denied: '新しいアプリの作成は、テナント管理者が禁止しています。必要なときはテナント管理者に相談してください。',
};

async function requestApp(app, flags) {
  if (!app || !/^[a-z][a-z0-9_]{0,39}$/.test(app) || Boolean(flags.status) === Boolean(flags.purpose)) {
    throw new Fail('使い方: appbase.mjs request-app <アプリID> --purpose "<何のアプリか>"、または request-app <アプリID> --status');
  }
  const site = currentSite(flags);
  const token = tokenFor(site);
  const path = `/apps/${app}/creation-request`;
  if (flags.purpose) {
    const { data } = await call(site, 'POST', path, { purpose: flags.purpose }, { token });
    say(`${data.app}: 申請しました（申請 ${data.id}）。テナント管理者が管理画面の「管理」→「アプリの作成」で承認すると、このアプリ ID で stage できます。`);
    return;
  }
  const { data } = await call(site, 'GET', path, undefined, { token });
  const r = data.request;
  if (r) {
    say(`${data.app}: ${CREATION_STATES[r.state] || r.state}（申請 ${r.id}、${r.requested_at}）`);
    if (r.reason) say(`  管理者のメモ: ${r.reason}`);
  } else say(`${data.app}: 申請はありません`);
  if (r?.state !== 'approved') say(CREATION[data.creation] || '');
}

// Outside reads with members' tokens (docs/app-api-mcp-design.md 4): the app owner requests what one
// environment exposes (read-only functions) for the running build. An administrator
// reviews their names and descriptions on the organization page.
const EXPOSURE_KEYS = ['env', 'description', 'reads'];
const EXPOSURE_STATES = { pending: '許可待ち', approved: '許可済み', rejected: '却下', withdrawn: '取り下げ', revoked: '取り消し済み' };
const ENV_LABELS = { staging: 'ステージング', prod: '本番' };

function exposureRequest(file, env) {
  let value;
  try { value = JSON.parse(readFileSync(file, 'utf8')); } catch (e) {
    throw new Fail(e.code === 'ENOENT' ? `${file} がありません` : `${file} は JSON ではありません`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Fail(`${file} は JSON のオブジェクトではありません`);
  const unknownKeys = Object.keys(value).filter((k) => !EXPOSURE_KEYS.includes(k));
  if (unknownKeys.length) throw new Fail(`申請に書けるのは ${EXPOSURE_KEYS.join('・')} だけです: ${unknownKeys.join('、')}`);
  if (env) {
    if (value.env !== undefined && value.env !== env) throw new Fail(`--env ${env} と申請の env ${value.env} が違います`);
    value.env = env;
  }
  if (!['staging', 'prod'].includes(value.env)) throw new Fail('申請の env（または --env）は staging か prod です');
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_JSON) throw new Fail('申請が大きすぎます（60 KiB まで）');
  return value;
}

// The plain description the tenant administrator reads before approving.
function describeExposure(d, open) {
  if (!d || typeof d !== 'object') return;
  if (d.heading) say(`  ${d.heading}`);
  if (d.description) say(`  説明: ${d.description}`);
  for (const e of d.entries || []) say(`  - ${e.text}${open && e.open === false ? '（閉じています）' : ''}`);
}

async function expose(app, flags) {
  if (!app || !/^[a-z][a-z0-9_]{0,62}$/.test(app)) throw new Fail('使い方: appbase.mjs expose <アプリID> --file <申請の JSON> [--env staging|prod]、または expose <アプリID> --status');
  if (flags.status && flags.file) throw new Fail('--file と --status は一緒に使えません');
  if (!flags.status && !flags.file) throw new Fail('--file <申請の JSON> か --status を指定してください');
  if (flags.env && !flags.file) throw new Fail('--env は --file と一緒に使います');
  const site = currentSite(flags);
  const token = tokenFor(site);
  if (flags.file) {
    const body = exposureRequest(flags.file, flags.env);
    const { data } = await call(site, 'POST', `/apps/${app}/api-exposures`, body, { token });
    say(`申請しました（申請 ${data.id}）。テナントの管理者が管理画面の「管理」→「外部からの読み取り」で許可すると、メンバーが自分のアクセストークンで外から読めます。`);
    describeExposure(data.description, false);
    return;
  }
  const { data } = await call(site, 'GET', `/apps/${app}/api-exposures`, undefined, { token });
  const rows = data?.exposures || [];
  if (!rows.length) say(`${app}: 申請はありません`);
  for (const row of rows) {
    say(`${ENV_LABELS[row.env] || row.env}: ${EXPOSURE_STATES[row.state] || row.state}（申請 ${row.id}、${row.requested_at}）`);
    if (row.state === 'approved' || row.state === 'pending') describeExposure(row.description, row.state === 'approved');
    for (const key of row.closed || []) say(`  閉じています（定義が変わったため。申請し直して許可を受けてください）: ${key}`);
  }
}

// A publication refused for outside connections: which, why, and what to do.
function externalAccessHelp(e) {
  if (e?.code !== 'external_access_required') return;
  for (const d of e.details || []) console.error(`  ${d.connection}: ${REASONS[d.reason] || d.reason}`);
  // Where the policy cannot be checked yet, no request helps.
  if ((e.details || []).some((d) => d.reason === 'unavailable')) {
    console.error('appbase: 申請しても通りません。接続を外した版を公開するか、環境が整うのを待ってください');
    return;
  }
  console.error('appbase: appbase.mjs request <アプリのフォルダ> で申請し、テナントの管理者の承認を待ってから、もう一度実行してください');
}

// ---- cloud source builds (appbase.json / pull) ---------------------------------
function readAppBaseConfig(dir) {
  const path = join(dir, 'appbase.json');
  let st;
  try { st = lstatSync(path); } catch { return null; }
  if (!st.isFile()) throw new Fail('appbase.json は通常のファイルにしてください');
  let cfg;
  try { cfg = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Fail('appbase.json を JSON として読めません'); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Fail('appbase.json の形式が違います');
  const unknownKeys = Object.keys(cfg).filter((k) => !['toolchain', 'tests_format', 'ui_build'].includes(k));
  if (unknownKeys.length) throw new Fail(`appbase.json に未知の項目があります: ${unknownKeys.join('、')}`);
  if (typeof cfg.toolchain !== 'string' || !TOOLCHAIN_RE.test(cfg.toolchain)) {
    throw new Fail(`appbase.json の toolchain（${String(cfg.toolchain)}）が正しくありません`);
  }
  if (cfg.tests_format !== undefined && cfg.tests_format !== TESTS_FORMAT) {
    throw new Fail(`appbase.json の tests_format（${String(cfg.tests_format)}）にこのプラグインは対応していません。プラグインを更新してください`);
  }
  return { toolchain: cfg.toolchain, testsFormat: cfg.tests_format, uiBuild: cfg.ui_build };
}

// appbase.json: the toolchain, and tests_format when the folder has (or may get back) tests: a
// folder this plugin made or pulled, or one with tests/. A plugin that does not know tests
// refuses such a folder instead of publishing it without them (docs/server-runtime.md).
// `ui_build: 'unreviewed'`: pulled, and nobody has looked at its build yet (`trustedBuild`).
function writeAppBaseConfig(dir, toolchain, { unreviewed = false } = {}) {
  const cfg = { toolchain, tests_format: TESTS_FORMAT, ...(unreviewed ? { ui_build: 'unreviewed' } : {}) };
  writeFileSync(join(dir, 'appbase.json'), JSON.stringify(cfg, null, 2) + '\n');
}

function trustBuild(dirArg) {
  if (!dirArg) throw new Fail('使い方: appbase.mjs trust-build <アプリのフォルダ>');
  const dir = appDir(dirArg);
  const cfg = readAppBaseConfig(dir);
  if (cfg?.uiBuild === 'unreviewed') writeAppBaseConfig(dir, cfg.toolchain);
  say('画面のビルドを、確認済みにしました。ui で npm run build を実行できます。');
}

function isSafeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 240 || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
  const parts = rel.split('/');
  return parts.every((p) => p && p !== '.' && p !== '..' && !p.startsWith('.'));
}

function collectTextTree(root, label, exts, state) {
  const out = {};
  if (!existsSync(root)) return out;
  const st = lstatSync(root);
  if (!st.isDirectory()) throw new Fail(`${label} は実際のフォルダである必要があります（リンクは使えません）`);
  regularTree(root);
  const entries = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        throw new Fail(`${label} に隠しファイルや node_modules は含められません: ${entry.name}`);
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const rel = relative(root, full).split(sep).join('/');
      if (!isSafeRelPath(rel)) throw new Fail(`${label} に不正なパスがあります: ${rel}`);
      const ext = extname(rel).toLowerCase();
      if (!exts.has(ext)) throw new Fail(`${label} に使えない拡張子のファイルがあります: ${rel}`);
      const lower = `${label}/${rel}`.toLowerCase();
      if (state.seenLower.has(lower)) throw new Fail(`大文字・小文字違いの重複ファイルがあります: ${label}/${rel}`);
      state.seenLower.add(lower);
      const raw = readFileSync(full);
      if (raw.length > MAX_SOURCE_FILE) throw new Fail(`${label}/${rel} が大きすぎます（512 KiB まで）`);
      state.files += 1;
      state.bytes += raw.length;
      if (state.files > MAX_SOURCE_FILES) throw new Fail(`ソースファイル数が上限（${MAX_SOURCE_FILES} 件）を超えています`);
      if (state.bytes > MAX_SOURCE_TOTAL) throw new Fail('ソースファイルの合計が大きすぎます（2 MiB まで）');
      entries.push([rel, raw.toString('utf8')]);
    }
  };
  walk(root);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, v] of entries) out[k] = v;
  return out;
}

/** ui/ as its author wrote it, for any framework: everything but what is installed or built
 * (node_modules, dist, the SDK this plugin puts in) and hidden files, which may hold secrets. */
function collectUi(dir) {
  const root = join(dir, 'ui');
  const out = {};
  const hidden = [];
  let total = 0;
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(at, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (entry.name === 'node_modules' || rel === 'dist' || rel === 'vendor/appbase-sdk') continue;
      if (entry.name.startsWith('.')) { if (entry.name !== '.DS_Store') hidden.push(rel); continue; }
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) throw new Fail(`ui にリンクや特殊なファイルは置けません: ui/${rel}`);
      if (!isSafeRelPath(rel)) throw new Fail(`ui に不正なパスがあります: ${rel}`);
      const bytes = readFileSync(full);
      total += bytes.length;
      if (bytes.length > MAX_UI_FILE || total > MAX_BUNDLE * 0.7) throw new Fail(`ui のソースが大きすぎます（1 ファイル 3 MiB まで、全体で約 11 MiB まで）: ui/${rel}`);
      out[rel] = bytes.toString('base64');
      if (Object.keys(out).length > MAX_UI_FILES) throw new Fail(`ui のソースが多すぎます（${MAX_UI_FILES} 件まで）。ビルドの出力は ui/dist に書き出してください`);
    }
  };
  walk(root);
  if (out['package.json'] !== undefined && out['package-lock.json'] === undefined) {
    throw new Fail('ui/package-lock.json がありません。cd ui && npm install してから公開してください');
  }
  if (hidden.length) say(`注意: 名前が . で始まるファイルは送りません（公開する画面のビルドに使わず、取得したときにも戻りません）: ${hidden.map((f) => `ui/${f}`).join('、')}`);
  return out;
}

function collectSource(dir, toolchain) {
  const state = { files: 0, bytes: 0, seenLower: new Set() };
  const server = collectTextTree(join(dir, 'server'), 'server', SERVER_EXTS, state);
  const ui = collectUi(dir);
  const app = settingsText(dir);
  const docs = collectDocs(dir);
  const tests = collectTests(dir);
  const payload = { format: SOURCE_FORMAT, toolchain, app, ui, server };
  if (!Object.hasOwn(server, 'index.ts')) throw new Fail('server/index.ts がありません');
  if (Object.keys(docs).length) payload.docs = docs;
  if (Object.keys(tests).length) payload.tests = tests;
  return payload;
}

function buildErrorHelp(e) {
  if (!Array.isArray(e?.details) || !e.details.length) return;
  if (!['build_error', 'unsupported_toolchain', 'size_limit_exceeded', 'missing_entry', 'forbidden_path', 'forbidden_extension'].includes(e.code)) return;
  for (const d of e.details) {
    const loc = d.file ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''}: ` : '';
    console.error(`  ${loc}${d.reason || JSON.stringify(d)}`);
  }
}

/** Writes a source as its next owner gets it: what was sent, with the SDK this plugin carries. */
function writeSource(dir, archive) {
  const docsEntries = archive.docs === undefined ? [] : (
    archive.docs && typeof archive.docs === 'object' && !Array.isArray(archive.docs)
      ? Object.entries(archive.docs)
      : null
  );
  if (docsEntries === null) throw new Fail('ソースアーカイブの docs 形式が不正です');
  const testEntries = archive.tests === undefined ? [] : (
    archive.tests && typeof archive.tests === 'object' && !Array.isArray(archive.tests)
      ? Object.entries(archive.tests)
      : null
  );
  if (testEntries === null) throw new Fail('ソースアーカイブの tests 形式が不正です');
  const writeSafe = (base, rel, content) => {
    if (!isSafeRelPath(rel)) throw new Fail(`アーカイブに不正なパスがあります: ${rel}`);
    const dest = resolve(base, rel);
    if (!dest.startsWith(resolve(base) + sep)) throw new Fail(`アーカイブに不正なパスがあります: ${rel}`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  };
  if (typeof archive.server?.['index.ts'] !== 'string') throw new Fail('server/index.ts が見つかりません');
  writeSafe(dir, 'app.json', archive.app);
  for (const [rel, b64] of Object.entries(archive.ui || {})) {
    if (typeof b64 !== 'string' || rel.split('/').includes('node_modules')) throw new Fail(`アーカイブに不正なパスがあります: ${rel}`);
    writeSafe(join(dir, 'ui'), rel, Buffer.from(b64, 'base64'));
  }
  for (const [rel, text] of Object.entries(archive.server || {})) {
    writeSafe(join(dir, 'server'), rel, text);
  }
  const seenDocLower = new Set();
  for (const [rel, text] of docsEntries) {
    if (typeof text !== 'string' || text.includes('\0') || !rel.endsWith('.md') || rel.length > MAX_DOC_PATH_LEN) {
      throw new Fail(`アーカイブに不正なドキュメントがあります: ${rel}`);
    }
    const lower = rel.toLowerCase();
    if (seenDocLower.has(lower)) throw new Fail(`アーカイブに重複するドキュメントパスがあります: ${rel}`);
    seenDocLower.add(lower);
    writeSafe(join(dir, 'docs'), rel, text);
  }
  const seenTestLower = new Set();
  for (const [name, text] of testEntries) {
    if (typeof text !== 'string' || text.includes('\0') || !TEST_NAME_RE.test(name) || name.includes('..') || name.length > 120) {
      throw new Fail(`アーカイブに不正なテストがあります: ${name}`);
    }
    const lower = name.toLowerCase();
    if (seenTestLower.has(lower)) throw new Fail(`アーカイブに大文字と小文字だけが違うテストがあります: ${name}`);
    seenTestLower.add(lower);
    writeSafe(join(dir, 'tests'), name, text);
  }
  cpSync(join(SKILL, 'assets', 'sdk'), join(dir, 'ui', 'vendor', 'appbase-sdk'), { recursive: true });
}
// Without the packages' install scripts: this ui/ may be another person's.
function installUi(dir, env) {
  if (existsSync(join(dir, 'ui', 'package-lock.json'))) npm(join(dir, 'ui'), ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], env);
}
/** An environment whose commands are Node, npm and the system's own. Packages installed globally
 * sit beside Node, so its folder cannot be on the PATH: `bin` gets links to these alone. */
function plainEnv(tmp) {
  // npm adds every ancestor's node_modules/.bin to PATH, and Node resolves
  // packages there too. Check the real path before even asking npm for its CLI.
  for (let parent = dirname(tmp); ; parent = dirname(parent)) {
    if (existsSync(join(parent, 'node_modules'))) {
      throw new Fail('一時フォルダの上位に node_modules があり、アプリに未登録の部品を使うおそれがあるため、公開しませんでした。TMPDIR をアプリやほかの npm プロジェクトの外に設定してください');
    }
    if (parent === dirname(parent)) break;
  }
  const bin = join(tmp, 'bin');
  const cli = execFileSync('npm', ['exec', '-c', 'node -p process.env.npm_execpath'], { cwd: tmp, encoding: 'utf8' }).trim();
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(cli, join(bin, 'npm'));
  symlinkSync(join(dirname(cli), 'npx-cli.js'), join(bin, 'npx'));
  const install = { ...process.env, PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':') };
  delete install.NODE_PATH;
  // npx and npm exec search the global prefix independently of PATH. Only npm ci
  // may use the author's cache and fetch packages. npm reads config keys in any case.
  const build = { ...install };
  for (const key of Object.keys(install)) {
    if (/^npm_config_prefix$/i.test(key)) delete install[key];
    if (/^npm_config_(prefix|cache|offline|yes)$/i.test(key)) delete build[key];
  }
  install.npm_config_prefix = build.npm_config_prefix = tmp;
  build.npm_config_cache = join(tmp, 'cache');
  build.npm_config_offline = 'true';
  build.npm_config_yes = 'false';
  return { install, build };
}
/** The screens as the source that is sent builds them, in an empty folder like the one `pull`
 * makes: what only this machine has is not published, and the next owner can build them again. */
function screensOf(source, options) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'appbase-build-')));
  const dir = join(tmp, 'app');
  try {
    const { install, build } = plainEnv(tmp);
    writeSource(dir, source);
    writeAppBaseConfig(dir, source.toolchain);
    try {
      installUi(dir, install);
      buildUi(dir, { ...options, env: build });
    } catch (e) {
      if (e instanceof Fail) throw e;
      throw new Fail('送る内容だけでは画面をビルドできなかったため、公開しませんでした。上のエラーを直してください。手元では通るときは、ui/node_modules に直接入れた部品、この PC に別に入れたコマンド（npm install -g など）、アプリのフォルダの外や名前が . で始まるファイル、package-lock.json の更新漏れ、導入時の処理（install scripts）が要る部品に頼っていないかを確かめます');
    }
    appDir(dir, { dist: true });
    requireIcon(dir);
    return distFiles(dir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function pull(appArg, outArg, flags) {
  if (!appArg || !/^[a-z][a-z0-9_]{0,62}$/.test(appArg) || !outArg) {
    throw new Fail('使い方: appbase.mjs pull <アプリID> <展開先フォルダ> [--env prod|staging] [--version <番号>] [--no-install]');
  }
  const env = flags.env || 'prod';
  if (!['prod', 'staging'].includes(env)) throw new Fail('--env は prod か staging を指定してください');
  if (flags.version !== undefined && !/^[1-9][0-9]*$/.test(String(flags.version))) {
    throw new Fail('--version は 1 以上の整数で指定してください');
  }
  const dir = resolve(outArg);
  if (existsSync(dir)) throw new Fail(`${dir} はすでにあります`);
  const site = currentSite(flags);
  const token = tokenFor(site);
  const query = new URLSearchParams({ env });
  if (flags.version !== undefined) query.set('version', String(flags.version));
  const { data } = await call(site, 'GET', `/apps/${appArg}/source?${query}`, undefined, { token });
  if (!data || typeof data.url !== 'string' || !/^[0-9a-f]{64}$/.test(data.source_id || '') || !TOOLCHAIN_RE.test(data.toolchain || '')) {
    throw new Fail('ソース取得の応答が正しくありません');
  }
  if (data.toolchain !== DEFAULT_TOOLCHAIN) {
    throw new Fail(`このプラグインはツールチェーン ${data.toolchain} に対応していません。プラグインを更新してください`);
  }
  let res;
  try {
    res = await fetch(data.url, { method: 'GET', redirect: 'error' });
  } catch (e) {
    throw new Fail(`ソースのダウンロードに失敗しました（${e.cause?.code || e.message}）`);
  }
  if (!res.ok) throw new Fail(`ソースのダウンロードに失敗しました（HTTP ${res.status}）`);
  const gz = Buffer.from(await res.arrayBuffer());
  if (gz.length > MAX_BUNDLE) throw new Fail('ダウンロードしたソースが大きすぎます');
  let plain;
  try {
    plain = gunzipSync(gz, { maxOutputLength: MAX_BUNDLE });
  } catch {
    throw new Fail('ダウンロードしたソースを展開できませんでした');
  }
  if (sha256(plain) !== data.source_id) {
    throw new Fail('ダウンロードしたソースの SHA-256 が一致しません。中止しました');
  }
  let archive;
  try { archive = JSON.parse(plain.toString('utf8')); } catch { throw new Fail('ソースアーカイブの JSON が壊れています'); }
  if ([1, 2, 3].includes(archive.format)) {
    throw new Fail('このバージョンは古い形式で保存されています。プラグイン 0.26.0 で取得し、ui/package.json の scripts に build があることを確かめてから、今のプラグインで公開し直してください');
  }
  if (archive.format !== SOURCE_FORMAT || archive.toolchain !== data.toolchain) {
    throw new Fail('ソースアーカイブの形式またはツールチェーンがこのプラグインと一致しません。プラグインを更新してからやり直してください');
  }

  const assets = join(SKILL, 'assets');
  mkdirSync(dirname(dir), { recursive: true });
  const tmp = mkdtempSync(join(dirname(dir), `.${appArg}.pull-`));
  try {
    if (typeof archive.app !== 'string' || readAppId(archive.app) !== appArg) throw new Fail('アプリ ID が一致しません');
    writeSource(tmp, archive);
    writeAppBaseConfig(tmp, data.toolchain, { unreviewed: true });
    const reference = readFileSync(join(assets, 'server-README.md'), 'utf8');
    cpSync(join(assets, 'server-reference'), join(tmp, 'reference'), { recursive: true });
    const appName = readSettings(archive.app).name || appArg;
    const tplAgents = readFileSync(join(assets, 'template', 'AGENTS.md'), 'utf8')
      .replace(/__(APP_ID|APP_NAME|SDK_DIR|SCREEN_RULES|SERVER_REFERENCE)__/g, (_, key) => ({
        APP_ID: appArg,
        APP_NAME: appName,
        SDK_DIR: 'vendor/appbase-sdk',
        SCREEN_RULES,
        SERVER_REFERENCE: reference,
      })[key]);
    writeFileSync(join(tmp, 'AGENTS.md'), tplAgents);
    if (existsSync(join(assets, 'template', 'CLAUDE.md'))) {
      cpSync(join(assets, 'template', 'CLAUDE.md'), join(tmp, 'CLAUDE.md'));
    }
    if (existsSync(join(assets, 'template', '.gitignore'))) {
      cpSync(join(assets, 'template', '.gitignore'), join(tmp, '.gitignore'));
    }
    if (!flags['no-install']) installUi(tmp);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tmp });
    execFileSync('git', ['add', '-A'], { cwd: tmp });
    let identity = [];
    try { execFileSync('git', ['config', 'user.email'], { cwd: tmp, stdio: 'ignore' }); } catch { identity = ['-c', 'user.name=AppBase', '-c', 'user.email=appbase@localhost']; }
    execFileSync('git', [...identity, 'commit', '-q', '--no-verify', '-m', `Pull ${appArg} (${env} v${data.version})`], { cwd: tmp });
    renameSync(tmp, dir);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  say(`取得しました: ${dir}（${appArg} ${env === 'prod' ? '本番' : 'ステージング'} バージョン ${data.version}）`, '次: ui/package.json の scripts と依存、ビルドの設定を読み、問題がなければ appbase.mjs trust-build <フォルダ> を実行してください。それまで check・stage・dev は画面をビルドしません。');
}

async function stage(dirArg, flags) {
  const dir = appDir(dirArg);
  const cfg = readAppBaseConfig(dir) || { toolchain: DEFAULT_TOOLCHAIN };
  const site = currentSite(flags);
  const token = tokenFor(site);
  const notes = flags.notes || undefined;

  const app = appId(dir);
  iconPath(dir);
  if (!flags['no-build']) trustedBuild(dir);
  // Files the author keeps in ui/dist (no ui/package.json) are sent as they are.
  const builds = !flags['no-build'] && existsSync(join(dir, 'ui', 'package.json'));
  if (!builds) {
    appDir(dirArg, { dist: true });
    requireIcon(dir);
  }
  const source = collectSource(dir, cfg.toolchain);
  markTests(dir, cfg, source.tests || {});
  const payload = { ...source, ui_dist: builds ? screensOf(source, { typecheck: !flags['no-typecheck'] }) : distFiles(dir) };
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length > MAX_BUNDLE) throw new Fail('ソースアップロードが大きすぎます（16 MiB まで）');
  const digest = sha256(bytes);
  const { data: upload } = await call(site, 'POST', '/uploads', { app, size: bytes.length, sha256: digest }, { token });
  const headers = { ...upload.headers };
  delete headers['content-length'];
  let put;
  try {
    put = await fetch(upload.url, { method: upload.method || 'PUT', headers, body: bytes, redirect: 'error' });
  } catch (e) {
    throw new Fail(`アップロードに失敗しました（${e.cause?.code || e.message}）`);
  }
  if (!put.ok) throw new Fail(`アップロードに失敗しました（HTTP ${put.status}）。もう一度 stage してください`);
  let built;
  try {
    ({ data: built } = await call(site, 'POST', `/apps/${app}/builds`, { upload_id: upload.upload_id }, { token }));
  } catch (e) {
    if (unknown(e)) {
      throw new Fail(`クラウドビルドの結果がわかりませんでした（${e.message}）。公開中の環境は変わっていないため、もう一度 stage を実行してください`);
    }
    throw e;
  }
  for (const w of built.warnings || []) say(`注意: ${formatWarning(w)}`);
  printDocCheck(built.doc_check);
  if (built.tests?.state === 'running') say('テストをクラウドで実行中です。status で結果を確かめてください。');
  else if (built.tests?.state === 'not_run') say(`テストはまだクラウドで流せません（${built.tests.reason || '-'}）。本番へ出す前に appbase.mjs rerun-tests ${app} で流し直してください。`);
  try {
    const { data } = await call(site, 'POST', `/apps/${app}/stage`, { candidate_id: built.candidate_id, notes }, { token });
    published(data);
  } catch (e) {
    if (!unknown(e)) throw e;
    await afterUnknown(site, token, app, e, 'stage');
  }
}

function published(data) {
  say(`公開しました: ${data.app} ${data.env === 'prod' ? '本番' : 'ステージング'} 版 ${data.version}`);
  if (data.urls) say(`  ステージング: ${data.urls.staging}`, `  本番: ${data.urls.prod}`, `  管理画面: ${data.urls.console}`);
  for (const w of data.warnings || []) say(`注意: ${formatWarning(w)}`);
  for (const a of data.advisories || []) say(`脆弱性の注意: ${a}`);
}

// The answer was lost (time limit or network): look before doing anything again.
async function afterUnknown(site, token, app, error, kind) {
  say(`結果がわかりませんでした（${error.message}）。状態を確かめます。`);
  const { data } = await call(site, 'GET', `/apps/${app}`, undefined, { token });
  report(data);
  if (data.unfinished_operations?.length) {
    throw new Fail('公開作業が途中で止まっています。利用者に確かめてから appbase.mjs resume <操作ID> か cancel <操作ID> を実行してください（本番の操作は --confirm-production が必要です）');
  }
  if (kind === 'stage') {
    throw new Fail('止まっている操作はありません。ステージングの版が期待どおりでなければ、アップロードからやり直してください（stage をもう一度）');
  }
  // Production and recovery operations: never suggest another, different change.
  throw new Fail(`止まっている操作はありません。${kind} が終わったかどうかは、上の各環境の版と見比べて判断してください。同じ操作も別の操作も、利用者に状況を伝えて確かめるまで実行しないでください`);
}

function report(data) {
  const env = data.environments || {};
  for (const name of ['staging', 'prod']) {
    const e = env[name];
    const gen = e?.generation ? `、世代 ${e.generation}` : '';
    say(`${name === 'prod' ? '本番' : 'ステージング'}: ${e ? `版 ${e.version}（${e.state === 'active' ? '公開中' : '公開作業中'}${gen}）` : '未公開'}`);
  }
  if (data.doc_summary) {
    const ds = data.doc_summary;
    if (ds.source_available === false) {
      say('ドキュメント確認（ステージング）: 旧形式ビルド（本番昇格時のドキュメント検査は対象外）');
    } else {
      const floorText = ds.passes_prod_floor ? '合格' : '未達（本番昇格前に docs/app.md を記入してください）';
      say(`ドキュメント確認（ステージング世代 ${ds.staging_generation || '-'}）: ${floorText}`);
      if (ds.overview_excerpt) say(`  概要抜粋: ${ds.overview_excerpt}`);
      for (const w of ds.warnings || []) say(`  ドキュメントの注意: ${formatWarning(w)}`);
      if (env.staging?.generation) {
        say(`本番昇格の指定例: appbase.mjs promote ${data.app} --confirm-production --expected-generation ${env.staging.generation}`);
      }
    }
  }
  reportTests(data.tests, data.app);
  for (const op of data.unfinished_operations || []) say(`止まっている操作: ${op.operation}（${op.env} の ${op.action}、版 ${op.version}）`);
  if (data.urls) say(`ステージング: ${data.urls.staging}`, `本番: ${data.urls.prod}`);
}

const TESTS_STATE = { none: 'テストなし', running: '実行中', pending: '結果待ち（今のエンジンでの結果がまだありません）', unavailable: 'このセルではまだ流せません' };

// Staging's tests (docs/server-runtime.md) and whether production may take staging now.
function reportTests(t, app) {
  if (!t || typeof t !== 'object') return;
  const s = t.staging;
  if (!s) {
    say('テスト（ステージング）: オンラインソースのビルドではないため対象外');
  } else if (s.state === 'done') {
    say(`テスト（ステージング）: ${RESULT_TEXT[s.result] || s.result || '-'}（通過 ${s.passed} / 失敗 ${s.failed} / 不明 ${s.unknown}、${s.ran_at || '-'} に実行）`);
    if (s.error === 'features_required') say('  app.json の features と関数が合っていません。appbase.mjs check で、名前や AI 向けの説明が足りない関数を確かめてください');
    printTestReport(s.report, '  ');
  } else {
    say(`テスト（ステージング）: ${TESTS_STATE[s.state] || s.state}`);
  }
  if (t.prod_has_tests && s && !s.has_tests) say('  注意: 本番のソースにはテストがありますが、ステージングのソースにはありません。');
  const p = t.promote;
  if (p) {
    if (p.allowed) say('本番への公開（テストの条件）: 出せます');
    else say(`本番への公開（テストの条件）: 止まります（${p.code || '-'}）${p.message ? `: ${p.message}` : ''}`);
    if (['tests_pending', 'tests_unknown'].includes(p.code) && s?.state !== 'running') {
      say(`  流し直し: appbase.mjs rerun-tests ${app}`);
    }
  }
}

// No answer, or a gateway's: the request may or may not have been carried out.
// A refusal with its own code was decided before anything started (advisories_unavailable: the
// packages could not be checked, nothing was published): only an answer without one is unknown.
const unknown = (e) => (!e.status || e.status === 502 || e.status === 503 || e.status === 504) && !['advisories_unavailable', 'sources_not_available', 'source_docs_not_available'].includes(e.code);

function promoteDocHelp(e) {
  if (e?.code === 'tests_failed') {
    printTestReport(e.details?.report ?? e.details);
    console.error('appbase: テストが失敗したため本番に出していません。今回の変更でその決まりを変えたいのかを利用者に業務の言葉で確かめ、サーバーの処理・app.json・テストを直して stage からやり直してください');
    return;
  }
  if (e?.code === 'tests_pending') {
    console.error(`appbase: テストの結果がまだありません。appbase.mjs status で終わるのを待つか、appbase.mjs rerun-tests <アプリID> で今のエンジンで流し直してから promote してください`);
    return;
  }
  if (e?.code === 'tests_unknown') {
    console.error('appbase: テストの結果が不明（時間切れや実行の失敗）のため本番に出していません。appbase.mjs rerun-tests <アプリID> で流し直してください');
    return;
  }
  if (e?.code === 'tests_removed') {
    console.error('appbase: 本番のソースにあったテストが、ステージングのソースにありません。テストを外すことを利用者が明示して同意したときだけ --confirm-tests-removed を付けて promote してください');
    return;
  }
  if (e?.code === 'doc_required') {
    for (const m of e.details?.missing || []) console.error(`  - ${m}`);
    console.error('appbase: AI に既存コードや仕様から docs/app.md の下書き・補完を作成してもらい、check → stage → status で確認してから promote をやり直してください');
    return;
  }
  if (e?.code === 'generation_required') {
    console.error('appbase: appbase.mjs status <アプリID> で確認したステージング世代を --expected-generation <世代> に指定して実行してください');
    return;
  }
  if (e?.code === 'staging_changed') {
    console.error('appbase: 確認後にステージングが更新されています。appbase.mjs status <アプリID> で確認し直してから、新しい世代で promote を実行してください');
  }
}

async function production(kind, target, flags) {
  if (!target) throw new Fail(`使い方: appbase.mjs ${kind} <${kind === 'promote' || kind === 'rollback' ? 'アプリID' : '操作ID'}>`);
  const site = currentSite(flags);
  const token = tokenFor(site);
  const confirm = Boolean(flags['confirm-production']);
  // Before anything is sent: production needs the requester's explicit go-ahead.
  if (kind === 'promote' && !confirm) throw new Fail('本番に出す操作です。利用者に確かめてから --confirm-production を付けてください');
  if (kind === 'promote' && flags['expected-generation'] !== undefined) {
    if (typeof flags['expected-generation'] !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(flags['expected-generation'])) {
      throw new Fail('--expected-generation は英数字・_・- の 1〜128 文字で指定してください');
    }
  }
  if (kind === 'rollback' && !['staging', 'prod'].includes(flags.env)) throw new Fail('--env staging か --env prod を指定してください');
  if (kind === 'rollback' && flags.env === 'prod' && !confirm) throw new Fail('本番を戻す操作です。利用者に確かめてから --confirm-production を付けてください');
  const app = kind === 'promote' || kind === 'rollback' ? target : flags.app;
  const path = kind === 'promote' || kind === 'rollback' ? `/apps/${target}/${kind}` : `/operations/${target}/${kind}`;
  const body = kind === 'rollback'
    ? { env: flags.env, confirm_production: confirm }
    : kind === 'promote'
      ? { confirm_production: true, ...(flags['expected-generation'] !== undefined ? { expected_staging_generation: flags['expected-generation'] } : {}), ...(flags['confirm-tests-removed'] ? { confirm_tests_removed: true } : {}) }
      : { confirm_production: confirm };
  let data;
  try {
    ({ data } = await call(site, 'POST', path, body, { token }));
  } catch (e) {
    if (!unknown(e)) throw e;
    if (app) return afterUnknown(site, token, app, e, kind);
    throw new Fail(`結果がわかりませんでした（${e.message}）。同じ操作を繰り返さず、appbase.mjs status <アプリID> で状態を確かめてから、利用者に確かめて決めてください`);
  }
  if (kind === 'promote' || kind === 'rollback') return published(data);
  if (kind === 'cancel') say(`取り消しました。${data.app} の ${data.env} は前の版で動いています。`);
  else published(data);
}

// Runs the tests of staging's source (or the given source) again with the current engine.
async function rerunTests(app, flags) {
  if (!app || !/^[a-z][a-z0-9_]{0,62}$/.test(app)) throw new Fail('使い方: appbase.mjs rerun-tests <アプリID> [--source <source_id>]');
  const body = {};
  if (flags.source !== undefined) {
    if (!/^[0-9a-f]{64}$/.test(String(flags.source))) throw new Fail('--source はソース ID（64 文字の 16 進数）で指定してください');
    body.source_id = flags.source;
  }
  const site = currentSite(flags);
  const { data } = await call(site, 'POST', `/apps/${app}/tests`, body, { token: tokenFor(site) });
  say(`テストを流し直しています（ソース ${data?.source_id || '-'}、エンジン ${data?.engine_commit || '-'}）。appbase.mjs status ${app} で結果を確かめてください。`);
}

const CURSOR_RE = /^[A-Za-z0-9_-]+$/;
const APP_ID_LIST_RE = /^[a-z][a-z0-9_]{0,39}$/;

function validateListCursor(cursor) {
  return typeof cursor === 'string' && cursor.length <= 2048 && CURSOR_RE.test(cursor);
}

function validateAppsPage(data, prefix, catalog, cursor) {
  if (!Array.isArray(data?.apps) || data.apps.length > 20) {
    throw new Fail('一覧の応答が正しくありません。全件取得は完了していません');
  }
  // An older server has at most 20 registrations. Filter/sort that one bounded page locally.
  const legacy = data.catalog_id == null || data.catalog_id === 'legacy';
  if (legacy && cursor) throw new Fail('登録の版が変わりました。先頭から一覧を取得してください');
  const revision = data.catalog_id || 'legacy';
  if (catalog !== undefined && catalog !== revision) {
    throw new Fail('登録の版が変わりました。ここまでの一覧は全件取得済みではありません');
  }
  const apps = legacy
    ? data.apps.filter((a) => a.app?.startsWith(prefix)).sort((a, b) => (a.app < b.app ? -1 : a.app > b.app ? 1 : 0))
    : data.apps;
  return { legacy, revision, apps };
}

function nextAppsCursor(data, legacy, apps, cursor) {
  const next = data.next_cursor;
  if (next == null) return null;
  if (legacy || !apps.length || !validateListCursor(next) || next === cursor) {
    throw new Fail('一覧の継続情報が正しくありません。全件取得は完了していません');
  }
  return next;
}

async function listApps(flags) {
  const site = currentSite(flags);
  const token = tokenFor(site);
  const prefix = flags.prefix || '';
  if (!/^[a-z0-9_]{0,40}$/.test(prefix)) throw new Fail('--prefix はアプリIDの先頭40文字以内で指定してください');
  let cursor = flags.after;
  if (cursor && !validateListCursor(cursor)) throw new Fail('--after が正しくありません');
  let catalog;
  let last = '';
  let count = 0;
  for (let page = 0; page < 5000; page++) {
    const query = new URLSearchParams({ page: '1' });
    if (prefix) query.set('prefix', prefix);
    if (cursor) query.set('cursor', cursor);
    const { data } = await call(site, 'GET', `/apps?${query}`, undefined, { token });
    const { legacy, revision, apps } = validateAppsPage(data, prefix, catalog, cursor);
    catalog = revision;
    for (const app of apps) {
      if (typeof app.app !== 'string' || !APP_ID_LIST_RE.test(app.app) || !app.app.startsWith(prefix) || app.app <= last) {
        throw new Fail('一覧の順序・検索範囲・重複が正しくありません。全件取得は完了していません');
      }
      last = app.app;
      if (++count > 100000) throw new Fail('一覧が登録上限を超えています');
      say(`${app.app}: ${app.owner === 'you' ? 'あなたのアプリ' : '未使用（最初に公開した人がアプリオーナーになります）'}`);
    }
    const next = nextAppsCursor(data, legacy, apps, cursor);
    if (next == null) {
      if (!count) say(prefix ? '条件に一致するアプリIDはありません。' : CREATION[data.creation] ? 'まだ自分のアプリはありません。' : '使えるアプリ ID はありません。運用者にアプリ ID の登録を依頼してください。');
      if (!prefix && CREATION[data.creation]) say(CREATION[data.creation]);
      return;
    }
    if (!flags.all) {
      say(`続き: appbase.mjs apps --after ${next}${prefix ? ` --prefix ${prefix}` : ''}`);
      return;
    }
    cursor = next;
  }
  throw new Fail('一覧のページ数が上限を超えました。全件取得は完了していません');
}

const FORMULA_START = /^[ \u3000]*[=+\-@\t\r\n＝＋－＠]/;
function csvField(value) {
  let text;
  if (value === null || value === undefined) text = '';
  else if (typeof value === 'boolean' || typeof value === 'number') text = String(value);
  else if (typeof value === 'string') text = FORMULA_START.test(value) ? `'${value}` : value;
  else {
    const serialized = JSON.stringify(value);
    text = FORMULA_START.test(serialized) ? `'${serialized}` : serialized;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function formatRecordsCsv(records) {
  const lines = ['id,data'];
  for (const { id, revision, created_at, updated_at, ...data } of records) {
    lines.push([csvField(id), csvField(JSON.stringify(data))].join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function withDataScopeHint(site, e, flag = '--data') {
  if (e?.status === 403 && (e?.code === 'insufficient_scope' || /データ|deploy_data|権限/.test(e.message || ''))) {
    const err = new Fail(`${e.message}\nデータ操作の権限を付けて appbase.mjs login ${site} ${flag} でログインし直してください`);
    err.status = e.status;
    err.code = e.code;
    return err;
  }
  return e;
}

const MAX_SAFE_DIGITS = '9007199254740991';
const JSON_NUM_PARSE_RE = /^[+-]?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
function unsafeJsNumberReason(raw) {
  const s = String(raw).trim();
  const m = JSON_NUM_PARSE_RE.exec(s);
  if (!m) return null;
  const intPart = m[1] ?? '';
  const fracPart = m[2] ?? m[3] ?? '';
  const trimmedLeading = (intPart + fracPart).replace(/^0+/, '');
  if (!trimmedLeading) return null;
  const stripped = trimmedLeading.replace(/0+$/, '');
  const trailingZeros = trimmedLeading.length - stripped.length;
  let exp = 0;
  if (m[4]) {
    const expNeg = m[4].startsWith('-');
    const expDigits = m[4].replace(/^[+-]/, '').replace(/^0+/, '') || '0';
    if (expDigits.length > 9) return 'non_finite';
    exp = expNeg ? -Number(expDigits) : Number(expDigits);
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n === 0) return 'non_finite';
  const scale = exp - fracPart.length + trailingZeros;
  const intDigitsCount = stripped.length + scale;
  if (intDigitsCount > MAX_SAFE_DIGITS.length) return 'unsafe_int';
  if (intDigitsCount === MAX_SAFE_DIGITS.length) {
    if (scale >= 0) {
      if (stripped + '0'.repeat(scale) > MAX_SAFE_DIGITS) return 'unsafe_int';
    } else if (stripped.slice(0, MAX_SAFE_DIGITS.length) >= MAX_SAFE_DIGITS) {
      return 'unsafe_int';
    }
  }
  return null;
}

function findUnsafeJsonNumber(rawText) {
  if (typeof rawText !== 'string') return null;
  const numRe = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let i = 0;
  while (i < rawText.length) {
    const ch = rawText[i];
    if (ch === '"') {
      i++;
      while (i < rawText.length) {
        if (rawText[i] === '\\') i += 2;
        else if (rawText[i] === '"') { i++; break; }
        else i++;
      }
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      numRe.lastIndex = i;
      const m = numRe.exec(rawText);
      if (m) {
        const tok = m[0];
        const reason = unsafeJsNumberReason(tok);
        if (reason) return { token: tok, reason };
        i += tok.length;
        continue;
      }
    }
    i++;
  }
  return null;
}

function createExportSink(outPath, format) {
  let tmpPath = null;
  let fd = null;
  let opened = false;
  const write = (str) => {
    if (fd === null) {
      process.stdout.write(str);
      return;
    }
    const buf = Buffer.from(str, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      const n = writeSync(fd, buf, offset, buf.length - offset);
      if (n <= 0) throw new Error('short write');
      offset += n;
    }
  };
  return {
    ensureOpen() {
      if (opened) return;
      if (outPath) {
        tmpPath = join(dirname(outPath), `.appbase-export-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
        fd = openSync(tmpPath, 'wx', 0o600);
      }
      write(format === 'csv' ? '\uFEFFid,data\r\n' : '[');
      opened = true;
    },
    write,
    commit(total, displayOut) {
      if (format === 'json') write(total === 0 ? ']\n' : '\n]\n');
      if (fd !== null) {
        closeSync(fd);
        fd = null;
        renameSync(tmpPath, outPath);
        tmpPath = null;
        say(`書き出しました: ${displayOut}（${total} 件）`);
      }
    },
    abort() {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
        fd = null;
      }
      if (tmpPath) {
        try { rmSync(tmpPath, { force: true }); } catch {}
      }
    },
  };
}

function validateExportPage(data, text) {
  const unsafeNum = findUnsafeJsonNumber(text);
  if (unsafeNum !== null) {
    const kind = unsafeNum.reason === 'non_finite' ? '扱えない数値' : '正確に扱えない大きな整数';
    throw new Fail(`JavaScript で${kind}（${unsafeNum.token}）が含まれているため書き出せません。ローカル CLI（appbase export）または API の生応答をご利用ください`);
  }
  const validRecords = Array.isArray(data?.records)
    && data.records.every((r) => Boolean(r) && typeof r === 'object' && !Array.isArray(r) && typeof r.id === 'string' && r.id.length > 0);
  if (!data || typeof data !== 'object' || Array.isArray(data) || !validRecords || typeof data.has_more !== 'boolean') {
    throw new Fail('エクスポート応答の形式が正しくありません');
  }
}

function formatExportBatch(records, format, totalBefore) {
  if (!records.length) return '';
  if (format === 'csv') {
    return records.map(({ id, revision, created_at, updated_at, ...rest }) => `${csvField(id)},${csvField(JSON.stringify(rest))}\r\n`).join('');
  }
  let buf = '';
  for (let i = 0; i < records.length; i++) {
    buf += totalBefore + i === 0 ? '\n' : ',\n';
    buf += `  ${JSON.stringify(records[i], null, 2).replaceAll('\n', '\n  ')}`;
  }
  return buf;
}

async function exportData(app, flags) {
  if (!app || !/^[a-z][a-z0-9_]{0,62}$/.test(app)) {
    throw new Fail('使い方: appbase.mjs export <アプリID> --table <テーブルID> [--env staging|prod] [--format json|csv] [--out <パス>]');
  }
  const table = flags.table;
  if (!table || !/^[a-z][a-zA-Z0-9_]{0,63}$/.test(table)) {
    throw new Fail('テーブル ID（--table <テーブルID>）を指定してください');
  }
  const env = flags.env || 'staging';
  if (!['staging', 'prod'].includes(env)) throw new Fail('--env は staging か prod を指定してください');
  const format = flags.format || 'json';
  if (!['json', 'csv'].includes(format)) throw new Fail('--format は json か csv を指定してください');

  const site = currentSite(flags);
  const token = tokenFor(site);
  const sink = createExportSink(flags.out ? resolve(flags.out) : null, format);
  let total = 0;
  let after = null;
  try {
    for (let page = 0; page < 10000; page++) {
      const query = new URLSearchParams({ format: 'json', limit: '500' });
      if (after) query.set('after', after);
      let data;
      let text;
      try {
        ({ data, text } = await call(site, 'GET', `/apps/${app}/${env}/tables/${table}/export?${query}`, undefined, { token }));
      } catch (e) {
        throw withDataScopeHint(site, e);
      }
      validateExportPage(data, text);
      sink.ensureOpen();
      const batch = formatExportBatch(data.records, format, total);
      if (batch) sink.write(batch);
      total += data.records.length;
      if (!data.has_more) {
        sink.commit(total, flags.out);
        return;
      }
      const next = data.next_after;
      if (typeof next !== 'string' || !next || next === after) {
        throw new Fail('エクスポートの継続位置が正しくありません。最初からやり直してください');
      }
      after = next;
    }
    throw new Fail('エクスポートのページ数が上限を超えました');
  } catch (e) {
    sink.abort();
    throw e;
  }
}

const MAX_LOG_ENTRIES = 10000;
// `30m`, `6h` or `7d` before now, or a time of its own.
function logTime(value, name) {
  const ago = /^([1-9]\d{0,4})([mhd])$/.exec(value);
  const at = ago ? Date.now() - Number(ago[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[ago[2]] : Date.parse(value);
  if (!Number.isFinite(at)) throw new Fail(`--${name} は 30m・6h・7d か、2026-01-31T09:00:00+09:00 の形で指定してください`);
  return new Date(at).toISOString();
}

// What an app's code logged may hold what its users typed: no control character reaches the terminal.
const plain = (text) => String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '\ufffd');

// The same form as the local engine's (engine/crates/runtime/src/app_logs.rs `text`), after its time.
function logText(e) {
  const at = new Date(e.at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false });
  const lines = [`${at} ${e.entry}.${e.function} ${e.ms}ms${e.error ? ` 失敗 ${e.error.code}: ${e.error.message}` : ''}（${e.id}）`];
  for (const [level, line] of e.lines ?? []) lines.push(`  ${level.padEnd(5)} ${line.replaceAll('\n', '\n        ')}`);
  if (e.dropped) lines.push(`  （上限を超えた ${e.dropped} 行は残していません）`);
  return plain(lines.join('\n'));
}

async function logs(app, flags) {
  if (!app || !/^[a-z][a-z0-9_]{0,62}$/.test(app)) {
    throw new Fail('使い方: appbase.mjs logs <アプリID> [--env staging|prod] [--since 1h] [--until <時刻>] [--level warn|error] [--grep <文字>] [--limit <件数>] [--json] [--out <パス>]');
  }
  const env = flags.env || 'staging';
  if (!['staging', 'prod'].includes(env)) throw new Fail('--env は staging か prod を指定してください');
  if (flags.level && !['warn', 'error'].includes(flags.level)) throw new Fail('--level は warn か error を指定してください');
  const limit = Number(flags.limit ?? 100);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LOG_ENTRIES) throw new Fail(`--limit は 1〜${MAX_LOG_ENTRIES} で指定してください`);
  // Both ends are fixed, so that every page looks at the same range.
  const until = flags.until ? logTime(flags.until, 'until') : new Date(Date.now() + 60_000).toISOString();
  const since = logTime(flags.since || '24h', 'since');

  const site = currentSite(flags);
  const token = tokenFor(site);
  const entries = [];
  let after = null;
  let today;
  do {
    const query = new URLSearchParams({ since, until, limit: String(Math.min(limit - entries.length, 1000)) });
    if (flags.level) query.set('level', flags.level);
    if (flags.grep) query.set('q', flags.grep);
    if (after) query.set('after', after);
    let data;
    try {
      ({ data } = await call(site, 'GET', `/apps/${app}/${env}/logs?${query}`, undefined, { token }));
    } catch (e) {
      throw withDataScopeHint(site, e);
    }
    if (!Array.isArray(data?.entries) || (data.next && data.next === after)) throw new Fail('ログの応答の形式が正しくありません');
    entries.push(...data.entries);
    today ??= data.today;
    after = data.next ?? null;
  } while (after && entries.length < limit);
  const more = Boolean(after) || entries.length > limit;
  entries.length = Math.min(entries.length, limit);
  // Read newest first; shown so that the latest is the last on the terminal.
  entries.reverse();

  const output = flags.json ? JSON.stringify(entries, null, 2) + '\n' : entries.map((e) => logText(e) + '\n').join('');
  if (flags.out) {
    writeFileSync(flags.out, output, 'utf8');
    say(`書き出しました: ${flags.out}（${entries.length} 件）`);
  } else {
    process.stdout.write(output);
  }
  // Apart from the entries, so that `--json` can be piped.
  if (!entries.length) console.error('この範囲のログはありません。console を使った呼び出しと、失敗した呼び出しだけが残ります');
  if (more) console.error(`新しいほうから ${entries.length} 件です。続きは --limit を増やすか、--until で古い範囲を指定してください`);
  if (today) {
    const mb = (n) => (n / 1048576).toFixed(1);
    console.error(`今日のログ: ${app}（${env}）約 ${mb(today.app_used_bytes)} / ${mb(today.app_limit_bytes)} MB、会社全体 ${today.used_bytes == null ? '未測定' : mb(today.used_bytes)} / ${mb(today.limit_bytes)} MB`);
  }
  if (today?.used_bytes != null && today.used_bytes >= today.limit_bytes) console.error('会社全体の今日のログの上限に達しています。日本時間の 0 時まで、新しいログは残りません');
  else if (today && today.app_used_bytes >= today.app_limit_bytes) console.error(`${app}（${env}）の今日のログの上限に達しています。日本時間の 0 時まで、新しいログは残りません`);
}

const DATA_API = '/data-api/v1';
const envName = (env) => env === 'prod' ? '本番' : 'ステージング';
const MAX_EDIT_CHANGES = 50; // the engine takes at most this many in one request
/** The file's changes, each new row with an ID of its own: sending the same request again then
 * finds the row already there instead of adding it twice. */
function readChanges(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { throw new Fail(`${file} を読めません`); }
  let value;
  try { value = JSON.parse(text); } catch (e) { throw new Fail(`${file} が JSON として正しくありません（${e.message}）`); }
  const changes = Array.isArray(value) ? value : value?.changes;
  if (!Array.isArray(value) && Object.keys(value ?? {}).some((key) => key !== 'changes')) {
    throw new Fail(`${file} には changes だけを書いてください。試し実行はコマンドに --dry-run を付けます`);
  }
  if (!Array.isArray(changes) || !changes.length) throw new Fail(`${file} には変更の配列（1 件以上）を書いてください`);
  const unsafe = findUnsafeJsonNumber(text);
  if (unsafe) throw new Fail(`${file} に JavaScript で正確に扱えない数値（${unsafe.token}）があります`);
  return changes.map((change, i) => {
    if (!change || typeof change !== 'object' || !['create', 'update', 'delete'].includes(change.op)) {
      throw new Fail(`${i + 1}件目: op は create・update・delete のどれかを指定してください`);
    }
    return change.op === 'create' && change.id == null ? { ...change, id: randomUUID() } : change;
  });
}
/** Consecutive requests within the engine's count and the cloud's body size. */
function editRequests(changes) {
  const requests = [];
  let size = 0;
  for (const [i, change] of changes.entries()) {
    const bytes = Buffer.byteLength(JSON.stringify(change)) + 1;
    if (bytes > MAX_JSON - 100) throw new Fail(`${i + 1}件目が大きすぎます（1 件は約 ${Math.floor(MAX_JSON / 1024)}KiB まで）`);
    const last = requests.at(-1);
    if (!last || last.changes.length >= MAX_EDIT_CHANGES || size + bytes > MAX_JSON - 100) {
      requests.push({ start: i, changes: [change] });
      size = bytes;
    } else {
      last.changes.push(change);
      size += bytes;
    }
  }
  return requests;
}

// The signed URL is a short-lived credential. Neither print it nor forward the login to storage.
async function transferFile(url, options) {
  try {
    siteOrigin(url);
    const response = await fetch(url, { ...options, redirect: 'error' });
    if (!response.ok) throw new Error();
    return Buffer.from(await response.arrayBuffer());
  } catch {
    throw new Fail('ファイルを転送できませんでした。保存先と通信状態を確認してください');
  }
}

async function terminalFiles(env, [app, op, ...rest], flags) {
  const options = { list: ['after'], get: ['id', 'out'], add: ['file', 'type'] };
  const validId = (id) => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
  if (!app || !/^[a-z][a-z0-9_]{0,62}$/.test(app) || rest.length || !Object.hasOwn(options, op)
    || Object.keys(flags).some((key) => key !== 'site' && !options[op].includes(key))
    || (op === 'get' && (!validId(flags.id) || !flags.out)) || (op === 'add' && !flags.file)
    || (op === 'list' && flags.after !== undefined && !validId(flags.after))) {
    throw new Fail(`${envName(env)}専用です。files-${env} <アプリID> の後に list [--after ID]、add --file パス [--type MIME]、get --id ID --out 保存先 のいずれかを指定してください`);
  }
  const site = currentSite(flags);
  const token = tokenFor(site);
  const request = async (method, suffix, body) => {
    const { data } = await call(site, method, `/apps/${app}/${env}/files${suffix}`, body, { token, api: DATA_API });
    return data;
  };
  if (op === 'list') {
    const page = await request('GET', flags.after ? `?after=${flags.after}` : '');
    if (!Array.isArray(page?.files) || !(page.next_after === null || validId(page.next_after))) throw new Fail('一覧を確認できませんでした');
    say(JSON.stringify(page, null, 2));
    return;
  }
  if (op === 'get') {
    const meta = await request('GET', `/${flags.id}`);
    if (meta?.id !== flags.id || !meta.url) throw new Fail('取得するファイルを確認できませんでした');
    const bytes = await transferFile(meta.url, { method: 'GET' });
    if (bytes.length !== meta.size || sha256(bytes) !== meta.sha256) throw new Fail('サイズか SHA-256 が一致しないため保存していません');
    writeFileSync(flags.out, bytes, { flag: 'wx', mode: 0o600 });
    say(`保存しました ${flags.out}（${meta.id}）`);
    return;
  }
  const info = statSync(flags.file);
  if (!info.isFile() || !info.size || info.size > 25 * 1024 * 1024) throw new Fail('1 バイトから 25 MiB までのファイルを指定してください');
  const types = {
    '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.xml': 'application/xml', '.zip': 'application/zip',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  const bytes = readFileSync(flags.file);
  const type = flags.type || types[extname(flags.file).toLowerCase()] || 'application/octet-stream';
  const file = { name: basename(flags.file), type, size: bytes.length, sha256: sha256(bytes) };
  const start = await request('POST', '', file);
  if (!validId(start?.id) || start.upload?.method !== 'PUT' || !start.upload.url) throw new Fail('ファイルの追加先を確認できませんでした');
  const { id, upload } = start;
  await transferFile(upload.url, { method: 'PUT', headers: upload.headers, body: bytes });
  try {
    const done = await request('POST', `/${id}/complete`, {});
    if (done?.id !== id) throw new Fail('応答の形式が正しくありません');
  } catch (e) {
    if (confirmedRefusal(e)) throw e;
    throw new Fail(`追加結果が不明です。送り直さず、appbase.mjs files-${env} ${app} list --site ${site} で ID ${id} を確認してください。次のページは --after に next_after を指定してください`);
  }
  say(`${envName(env)}に追加しました ${app}（ファイル ID ${id}）`);
}

function confirmedRefusal(e) {
  // A 409 can also mean commit_unknown. Only a known refusal is safe to resume from.
  return e.status >= 400 && e.status < 500 && e.code !== 'commit_unknown'
    && (e.status !== 409 || ['conflict', 'not_restorable', 'staging_not_active', 'production_not_active', 'app_deleted', 'aborted'].includes(e.code));
}

function validateEditResponse(data, dryRun, changes) {
  const validIds = Array.isArray(data?.ids)
    && data.ids.length === changes.length
    && data.ids.every((id, i) => typeof id === 'string' && id === changes[i].id);
  if (data?.dry_run !== dryRun || data.count !== changes.length || !validIds || typeof data.request_id !== 'string') {
    throw new Fail('応答の形式が正しくありません');
  }
}

function formatEditFailure(e, { env, app, table, site, dryRun, start, changes }) {
  const kept = dryRun || !start ? '' : `\n1〜${start}件目は反映済みです。`;
  if (!dryRun && !confirmedRefusal(e)) {
    const range = `${start + 1}〜${start + changes.length}件目`;
    const sent = changes.map((c) => `  ${c.op} ${c.id}`).join('\n');
    return new Fail(`${range}は反映されたか分かりません。このファイルは送り直さず、次の ID が appbase.mjs export ${app} --table ${table} --env ${env} --site ${site} にどう出るかで確かめてください:\n${sent}${kept}`);
  }
  const index = e.details?.index;
  const where = Number.isInteger(index) && start ? `\nファイルの ${start + index + 1} 件目です` : '';
  const resume = kept ? `続きは ${start + 1} 件目から送ってください（同じファイルをそのまま送り直さないでください）` : '';
  const err = env === 'prod' ? e : withDataScopeHint(site, e, '--staging-data');
  return new Fail(`${err.message}${where}${kept}${resume}`);
}

async function editRows(env, [app, ...rest], flags) {
  if (!app || !/^[a-z][a-z0-9_]{0,62}$/.test(app) || !flags.file || rest.length
    || Object.keys(flags).some((key) => !['env', 'table', 'file', 'dry-run', 'site'].includes(key))) {
    throw new Fail(`使い方: appbase.mjs edit-${env} <アプリID> --table <テーブルID> --file <変更.json> [--dry-run]`);
  }
  if (flags.env !== undefined && flags.env !== env) throw new Fail(env === 'prod' ? 'edit-prod は本番専用です' : 'edit-staging では本番環境（prod）のデータは変更できません');
  const table = flags.table;
  if (!table || !/^[a-z][a-zA-Z0-9_]{0,63}$/.test(table)) throw new Fail('テーブル ID（--table <テーブルID>）を指定してください');
  const requests = editRequests(readChanges(flags.file));
  const site = currentSite(flags);
  const token = tokenFor(site);
  const dryRun = Boolean(flags['dry-run']);
  const ids = [];
  const requestIds = [];
  for (const { start, changes } of requests) {
    let data;
    try {
      ({ data } = await call(site, 'POST', `/apps/${app}/${env}/tables/${table}/changes`, { changes, dry_run: dryRun }, { token, api: DATA_API }));
      validateEditResponse(data, dryRun, changes);
    } catch (e) {
      throw formatEditFailure(e, { env, app, table, site, dryRun, start, changes });
    }
    ids.push(...data.ids);
    if (data.request_id) requestIds.push(data.request_id);
  }
  if (dryRun) {
    say(`${envName(env)}の試し実行: ${ids.length} 件とも受け付けられます。データは変わっていません。`);
    if (requests.length > 1) say(`${requests.length} 回に分けて送るため、試し実行では前の回の変更を踏まえた確認はしていません。`);
    return;
  }
  say(`${envName(env)}の ${table} を ${ids.length} 件変更しました: ${app}`, ...ids.map((id) => `  ${id}`));
  if (requestIds.length) say('管理画面のアプリの「データ」→「一括で戻す」で使うリクエスト ID:', ...requestIds.map((id) => `  ${id}`));
}

const RESET_ACTIVE_STATES = new Set(['requested', 'stopping', 'purging', 'restoring']);
function printResetDeleted(data) {
  const d = data?.deleted;
  if (!d || typeof d !== 'object') return;
  say(`消去件数: レコード ${d.records ?? 0} 件、履歴 ${d.history ?? 0} 件、ファイル ${d.files ?? 0} 件`);
}

async function resetStaging(app, flags) {
  if (!app || !/^[a-z][a-z0-9_]{0,62}$/.test(app)) {
    throw new Fail('使い方: appbase.mjs reset-staging <アプリID> --confirm <アプリID> [--wait] [--timeout <秒>]');
  }
  if (flags.env && flags.env !== 'staging') {
    throw new Fail('本番環境（prod）のデータは初期化できません');
  }
  if (flags.confirm !== app) {
    throw new Fail(`確認のため --confirm ${app} を指定してください`);
  }
  const site = currentSite(flags);
  const token = tokenFor(site);
  const fetchStatus = async () => {
    try {
      const { data } = await call(site, 'GET', `/apps/${app}/staging/reset`, undefined, { token });
      if (!data || typeof data !== 'object' || typeof data.state !== 'string') {
        throw new Fail('ステージング初期化の応答形式が正しくありません');
      }
      return data;
    } catch (e) {
      throw withDataScopeHint(site, e);
    }
  };
  let cur = await fetchStatus();
  if (!cur.available) {
    throw new Fail('この環境ではまだステージングデータの初期化を使えません');
  }
  if (!RESET_ACTIVE_STATES.has(cur.state)) {
    let res;
    try {
      ({ data: res } = await call(site, 'POST', `/apps/${app}/staging/reset`, {
        confirm: app,
        request_id: randomUUID(),
        expected_seq: Number(cur.seq ?? 0),
      }, { token }));
    } catch (e) {
      throw withDataScopeHint(site, e);
    }
    if (!res || typeof res !== 'object' || typeof res.state !== 'string') {
      throw new Fail('ステージング初期化の応答形式が正しくありません');
    }
    cur = res;
    if (cur.state === 'done') {
      say(`ステージングデータを初期化しました: ${app}（reset_id: ${cur.reset_id ?? '-'}）`);
      printResetDeleted(cur);
      return;
    }
    say(`ステージングデータの初期化を受け付けました: ${app}（状態: ${cur.state}、reset_id: ${cur.reset_id ?? '-'}）`);
  } else {
    say(`ステージングデータの初期化が実行中です: ${app}（状態: ${cur.state}、reset_id: ${cur.reset_id ?? '-'}）`);
  }
  if (!flags.wait) return;
  const targetId = cur.reset_id || null;
  const timeoutSec = Number(flags.timeout || 900);
  const pollMs = Math.max(20, Number(process.env.APPBASE_POLL_MS || 2000));
  const until = Date.now() + timeoutSec * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, pollMs));
    cur = await fetchStatus();
    if (targetId && cur.reset_id && cur.reset_id !== targetId) {
      throw new Fail('別のステージング初期化が開始されたため、この依頼の結果を確認できません');
    }
    if (cur.state === 'done') {
      say(`ステージングデータの初期化が完了しました: ${app}（reset_id: ${cur.reset_id ?? '-'}）`);
      printResetDeleted(cur);
      return;
    }
    if (cur.state === 'failed') {
      throw new Fail(`ステージングデータの初期化に失敗しました: ${cur.failed_reason || '理由不明'}`);
    }
  }
  const latestStage = cur?.stage ? ` / ${cur.stage}` : '';
  throw new Fail(`ステージングデータの初期化の完了待ちが時間切れになりました（reset_id: ${targetId ?? '-'}、最新状態: ${cur?.state ?? '-'}${latestStage}）。新しい初期化をやり直さず、GET /_deploy/v1/apps/${app}/staging/reset または管理画面で状態を確認してください`);
}

async function main() {
  if (process.env[LOGIN_LISTEN] === '1') return loginListen();
  const [command, ...rest] = process.argv.slice(2);
  const { args, flags } = parse(rest);
  switch (command) {
    case 'login': await loginStart(args[0] || flags.site || '', flags); return loginWait();
    case 'login-start': await loginStart(args[0] || flags.site || '', flags); return;
    case 'login-wait': return loginWait({ timeoutSeconds: Number(flags.timeout || 600) });
    case 'logout': return logout(flags);
    case 'whoami': {
      const site = currentSite(flags);
      const { data } = await call(site, 'GET', '/me', undefined, { token: tokenFor(site) });
      const scopeLabel = SCOPES[data.scope]?.label ?? '公開のみ';
      const access = data.login_id ? `、ログイン ID: ${data.login_id.slice(0, 8)}、${typeof data.production === 'boolean' ? `本番の操作: ${data.production ? '許可' : '未許可'}、` : ''}本番データ操作: ${data.prod_app ?? 'オフ'}` : '';
      return say(`${data.name ?? data.user}（${data.user}）、会社: ${data.tenant}、サービス: ${data.service}、承認時の範囲: ${scopeLabel}${access}、ログインの期限: ${data.expires_at}`);
    }
    case 'apps': {
      return listApps(flags);
    }
    case 'status': {
      if (!args[0]) throw new Fail('使い方: appbase.mjs status <アプリID>');
      const site = currentSite(flags);
      const token = tokenFor(site);
      let data = (await call(site, 'GET', `/apps/${args[0]}`, undefined, { token })).data;
      if (data.environments?.staging?.generation && data.doc_summary?.staging_generation && data.environments.staging.generation !== data.doc_summary.staging_generation) {
        data = (await call(site, 'GET', `/apps/${args[0]}`, undefined, { token })).data;
        if (data.environments?.staging?.generation && data.doc_summary?.staging_generation && data.environments.staging.generation !== data.doc_summary.staging_generation) {
          throw new Fail('ステージング世代とドキュメント確認対象の世代が一致しませんでした。もう一度 status を実行してください');
        }
      }
      return report(data);
    }
    case 'new': return create(args[0], flags);
    case 'pull': return pull(args[0], args[1], flags);
    case 'trust-build': return trustBuild(args[0]);
    case 'check': return check(args[0], flags);
    case 'test': process.exitCode = await runTests(args[0]); return;
    case 'dev': process.exitCode = await dev(args[0], flags); return;
    case 'verify-ui': {
      const { formatReport, verifyUi } = await import('./verify-ui.mjs');
      const report = await verifyUi(args[0] || '.', {
        shots: flags.shots || null,
        role: flags.role || null,
      });
      say(flags.json ? JSON.stringify(report, null, 2) : formatReport(report));
      if (report.status === 'fail') process.exitCode = 1;
      return;
    }
    case 'request-app': return requestApp(args[0], flags);
    case 'request': return request(args[0], flags);
    case 'expose': return expose(args[0], flags);
    case 'export': return exportData(args[0], flags);
    case 'files-staging': return terminalFiles('staging', args, flags);
    case 'files-prod': return terminalFiles('prod', args, flags);
    case 'edit-staging': return editRows('staging', args, flags);
    case 'edit-prod': return editRows('prod', args, flags);
    case 'logs': return logs(args[0], flags);
    case 'reset-staging': return resetStaging(args[0], flags);
    case 'stage': return stage(args[0], flags);
    case 'rerun-tests': return rerunTests(args[0], flags);
    case 'promote':
    case 'rollback':
    case 'resume':
    case 'cancel':
      return production(command, args[0], flags);
    default:
      say(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 43).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      if (command && command !== 'help') process.exitCode = 2;
  }
}

const notice = updateNotice();
main().catch((e) => {
  console.error(e instanceof Fail ? `appbase: ${e.message}` : `appbase: ${e.stack || e}`);
  externalAccessHelp(e);
  promoteDocHelp(e);
  buildErrorHelp(e);
  process.exitCode = 1;
}).finally(async () => {
  const text = await notice;
  if (text) console.error(text);
});
