#!/usr/bin/env node
// AppBase skill: create an app from the template and publish it to an AppBase cloud through
// the developer deploy API (references/api.md). Node.js 20+ only, no packages.
//
//   appbase.mjs login <管理画面のURL> [--data]   approve this terminal in the browser (start + wait)
//   appbase.mjs login-start <管理画面のURL> [--data] / login-wait
//   appbase.mjs logout | whoami | apps [--prefix <id>] [--after <cursor>] [--all] | status <app>
//   appbase.mjs new <dir> --id <app_id> --name <表示名> [--no-install]
//   appbase.mjs migrate <app_dir>               opt an existing workspace into cloud source builds (appbase.json)
//   appbase.mjs pull <app> <dir> [--env prod|staging] [--version <n>] [--no-install]
//                                              restore a published app's source workspace from the cloud
//   appbase.mjs check <app_dir> [--spec-only] [--rights]
//   appbase.mjs verify-ui <app_dir> [--shots <dir>] [--json] [--role <id>]
//                                              verify built UI in a headless browser with mock data
//   appbase.mjs request <app_dir>               ask the tenant administrator to allow outside connections
//   appbase.mjs expose <app> --file <request.json> [--env staging|prod] | expose <app> --status
//                                              request what an environment lets members read from outside
//   appbase.mjs export <app> --entity <entity> [--env staging|prod] [--format json|csv] [--out <file>]
//                                              export all records of an entity (requires login --data)
//   appbase.mjs reset-staging <app> --confirm <app> [--wait] [--timeout <sec>]
//                                              reset staging data only (requires login --data; prod always refused)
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
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { formatReport, verifyUi } from './verify-ui.mjs';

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
// The app's tests (docs/design/server-tests.md §3): tests/*.yaml, flat, at most 200 files and 1 MiB.
const MAX_TEST_FILES = 200;
const MAX_TEST_BYTES = 1024 * 1024;
const TEST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.yaml$/;
const TESTS_FORMAT = 1;
const UI_SRC_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.css', '.json']);
const PROPERTY_SCAN_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs']);
const SERVER_EXTS = new Set(['.ts', '.js', '.mjs', '.json']);
const MAX_JSON = 60 * 1024; // the cloud's WAF refuses request bodies over 64 KiB
const CONFIG_DIR = process.env.APPBASE_CONFIG_DIR || join(homedir(), '.config', 'appbase');
const CREDENTIALS = join(CONFIG_DIR, 'credentials.json');
const PENDING = join(CONFIG_DIR, 'pending-login.json');

const UPDATE_CHECK = join(CONFIG_DIR, 'update-check.json');
const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 1500;

class Fail extends Error {}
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
    if (['confirm-production', 'confirm-tests-removed', 'no-install', 'no-build', 'no-typecheck', 'spec-only', 'rights', 'open', 'all', 'status', 'data', 'wait', 'json'].includes(key)) flags[key] = true;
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
async function call(site, method, path, body, { token, allow = [] } = {}) {
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  let response;
  try {
    response = await fetch(`${site}${API}${path}`, { method, headers, body: payload, redirect: 'error' });
  } catch (e) {
    throw new Fail(`${site} に接続できませんでした（${e.cause?.code || e.message}）`);
  }
  const text = await response.text();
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
  const message = data?.error?.message || `HTTP ${response.status}`;
  const error = new Fail(message);
  error.status = response.status;
  error.code = data?.error?.code;
  error.details = data?.error?.details;
  throw error;
}

// ---- login -------------------------------------------------------------------------------
function loginStart(siteArg, flags = {}) {
  const site = siteOrigin(siteArg);
  const secret = randomBytes(32).toString('hex');
  const code = sha256(secret);
  const scope = flags.data ? 'deploy_data' : null;
  writePrivate(PENDING, { site, secret, ...(scope ? { scope } : {}), created_at: new Date().toISOString() });
  const url = scope ? `${site}/deploy-login?code=${code}&scope=${scope}` : `${site}/deploy-login?code=${code}`;
  const extra = scope === 'deploy_data'
    ? ['注意: --data を指定したため、承認するとデータの一括エクスポートとステージング初期化も許可されます。']
    : [];
  say(
    'ブラウザで次のアドレスを開き、AppBase にログインして「承認する」を押してください（10 分以内）:',
    `  ${url}`,
    `照合コード: ${code.slice(0, 4).toUpperCase()}-${code.slice(4, 8).toUpperCase()}（画面の照合コードと同じか確かめてください）`,
    ...extra,
  );
  return { site, url };
}
async function loginWait({ timeoutSeconds = 600 } = {}) {
  const pending = readJson(PENDING, null);
  if (!pending?.secret) throw new Fail('始めたログインがありません。appbase.mjs login-start <管理画面のURL> を実行してください');
  const until = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < until) {
    const { status, data } = await call(pending.site, 'POST', '/token', { secret: pending.secret }, { allow: [428] });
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
      const scopeText = scope === 'deploy_data' ? '（範囲: 公開＋データ操作）' : '';
      say(`ログインしました: ${data.user}（${data.tenant}）${scopeText}。${data.expires_at.slice(0, 10)} まで有効です。`);
      return;
    }
    await new Promise((r) => setTimeout(r, 3000));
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
// but spec/, ui/ and ui/dist/ must be real folders, and below spec/ and ui/dist/ only real
// folders and files are allowed. Nothing outside the app is read or sent.
function appDir(dirArg, { dist = false } = {}) {
  let dir;
  try { dir = realpathSync(resolve(dirArg || '.')); } catch { throw new Fail(`${resolve(dirArg || '.')} がありません`); }
  for (const rel of dist ? ['spec', 'ui', 'ui/dist'] : ['spec']) {
    let st;
    try { st = lstatSync(join(dir, rel)); } catch { st = null; }
    if (!st?.isDirectory()) {
      if (rel === 'ui/dist' && !st) throw new Fail('ui/dist/index.html がありません。先に cd ui && npm run check でビルドしてください');
      throw new Fail(`${rel} は実際のフォルダである必要があります（リンクは使えません）: ${dir}`);
    }
  }
  regularTree(join(dir, 'spec'));
  if (dist) regularTree(join(dir, 'ui', 'dist'));
  const app = lstatSync(join(dir, 'spec', 'app.yaml'), { throwIfNoEntry: false });
  if (!app?.isFile()) throw new Fail(`${dir} に spec/app.yaml がありません（AppBase のアプリのフォルダを指定してください）`);
  return dir;
}
function regularTree(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isFile()) throw new Fail(`リンクや特殊なファイルは使えません: ${join(dir, entry.name)}`);
    if (entry.isDirectory()) regularTree(join(dir, entry.name));
  }
}
/** `id: <id>` from spec/app.yaml: plain, single- or double-quoted, with an optional comment. */
function readAppId(text) {
  const line = text.split(/\r?\n/).find((l) => /^id\s*:/.test(l));
  let value = line?.replace(/^id\s*:\s*/, '').replace(/\s+#.*$/, '').trim() ?? '';
  const quoted = value.match(/^"([^"\\]*)"$/) || value.match(/^'([^']*)'$/);
  if (quoted) value = quoted[1];
  return /^[a-z][a-z0-9_]{0,62}$/.test(value) ? value : null;
}
/** `icon: <path>` from spec/app.yaml (null without one): plain or quoted, with an optional comment. */
function readIcon(text) {
  const line = text.split(/\r?\n/).find((l) => /^icon\s*:/.test(l));
  if (!line) return null;
  let value = line.replace(/^icon\s*:\s*/, '').replace(/\s+#.*$/, '').trim();
  const quoted = value.match(/^"([^"\\]*)"$/) || value.match(/^'([^']*)'$/);
  if (quoted) value = quoted[1];
  return value || null;
}
/**
 * Every app shows its icon in the company's app list and as its favicon (spec/app.yaml `icon`):
 * this tool does not check or publish an app without one. `dist`: the built file must be there.
 */
function requireIcon(dir, { dist = false } = {}) {
  const icon = readIcon(readFileSync(join(dir, 'spec', 'app.yaml'), 'utf8'));
  const how = 'references/icon.md の手順でアイコンを作ってください（アプリの目的から候補を描いて選ぶ「おまかせ」もできます）';
  if (!icon) throw new Fail(`アプリのアイコンがありません。spec/app.yaml に icon: icon.svg のように書きます。${how}`);
  if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\.(svg|png)$/.test(icon) || icon.split('/').some((p) => p === '.' || p === '..')) {
    throw new Fail(`spec/app.yaml の icon（${icon}）は ui/public に置いた .svg か .png のファイルを、icon.svg のように書いてください`);
  }
  const places = dist ? ['dist'] : ['public', 'dist'];
  if (!places.some((p) => lstatSync(join(dir, 'ui', p, icon), { throwIfNoEntry: false })?.isFile())) {
    throw new Fail(`アイコンのファイル ui/${dist ? 'dist' : 'public'}/${icon} がありません。${how}`);
  }
  return icon;
}
function appId(dir) {
  const id = readAppId(readFileSync(join(dir, 'spec', 'app.yaml'), 'utf8'));
  if (!id) throw new Fail('spec/app.yaml の id が読めません（英小文字で始まり、英小文字・数字・_ の ID を書いてください）');
  return id;
}
function specSources(dir) {
  const spec = {};
  const add = (rel) => { spec[rel] = readFileSync(join(dir, 'spec', rel), 'utf8'); };
  add('app.yaml');
  for (const sub of ['entities', 'commands', 'templates']) {
    const at = join(dir, 'spec', sub);
    if (!existsSync(at)) continue;
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isFile() && /^[^.][^/\\]*\.ya?ml$/.test(entry.name)) add(`${sub}/${entry.name}`);
      // A template's design (Typst), as text.
      if (sub === 'templates' && entry.isFile() && /^[a-z0-9_-]+\.typ$/.test(entry.name)) add(`${sub}/${entry.name}`);
    }
  }
  // A template's images, in base64 (the server checks their names, kinds and sizes).
  const assets = join(dir, 'spec', 'templates', 'assets');
  if (existsSync(assets)) {
    for (const entry of readdirSync(assets, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isFile() && /^[a-z0-9_-]+\.(png|jpe?g|svg|pdf)$/.test(entry.name)) {
        spec[`templates/assets/${entry.name}`] = readFileSync(join(assets, entry.name)).toString('base64');
      }
    }
  }
  return spec;
}
function distFiles(dir) {
  const root = join(dir, 'ui', 'dist');
  if (!existsSync(join(root, 'index.html'))) throw new Fail('ui/dist/index.html がありません。先に cd ui && npm run check でビルドしてください');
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
// Scheduled jobs (spec/app.yaml `jobs`): each job's `code` bundled into one ES module, as the
// engine bundles it for a local build (job_bundle.rs), sent as `jobs` (job id -> module text).
// The script has no YAML library: it reads each item of the top-level `jobs:` list as one unit
// (block style at any indentation, or flow `- { id: .., code: .. }` / `jobs: [ .. ]`) and takes
// that item's `id` and `code`. The cloud checks that the jobs sent are exactly the spec's, so a
// misread is refused there rather than published.
const MAX_JOB = 1024 * 1024;
const readFail = (why) => new Fail(`spec/app.yaml の jobs が読めません（${why}）`);
/** `line` without its ` # comment` (a `#` outside quotes, at the start or after a space). */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}
/** Reads a quoted scalar at `text[i]`: `[value, next index]`. */
function quoted(text, i) {
  const q = text[i];
  let value = '';
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (q === "'" && c === "'") {
      if (text[j + 1] === "'") { value += "'"; j++; continue; }
      return [value, j + 1];
    }
    if (q === '"' && c === '"') return [value, j + 1];
    if (q === '"' && c === '\\') {
      const e = text[++j];
      value += { n: '\n', t: '\t', '"': '"', '\\': '\\', '/': '/' }[e] ?? `\\${e}`;
      continue;
    }
    value += c;
  }
  throw readFail('閉じていない引用符があります');
}
/** A YAML flow value (`{..}`, `[..]`, quoted or plain scalar) of the jobs block. */
function parseFlow(text) {
  let i = 0;
  const space = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const scalar = (stops) => {
    space();
    if (text[i] === '"' || text[i] === "'") { const [v, next] = quoted(text, i); i = next; return v; }
    const start = i;
    while (i < text.length && !stops.includes(text[i]) && !(text[i] === ':' && /[\s,}\]]/.test(text[i + 1] ?? ' '))) i++;
    return text.slice(start, i).trim();
  };
  const value = () => {
    space();
    if (text[i] === '{') {
      i++;
      const map = {};
      for (;;) {
        space();
        if (text[i] === '}') { i++; return map; }
        const key = scalar(',}');
        space();
        if (text[i] !== ':') throw readFail(`${key} の値がありません`);
        i++;
        map[key] = value();
        space();
        if (text[i] === ',') i++;
        else if (text[i] !== '}') throw readFail('{ } が閉じていません');
      }
    }
    if (text[i] === '[') {
      i++;
      const list = [];
      for (;;) {
        space();
        if (text[i] === ']') { i++; return list; }
        list.push(value());
        space();
        if (text[i] === ',') i++;
        else if (text[i] !== ']') throw readFail('[ ] が閉じていません');
      }
    }
    return scalar(',}]');
  };
  const out = value();
  space();
  if (i < text.length) throw readFail(`読めない書き方です: ${text.slice(i, i + 40)}`);
  return out;
}
const indentOf = (line) => line.length - line.trimStart().length;
/** The `id` and `code` of a block-style mapping (keys at the first line's indentation). */
function blockKeys(lines) {
  const keys = {};
  const first = lines.find((l) => l.trim());
  if (first === undefined) return keys;
  const indent = indentOf(first);
  for (const line of lines) {
    if (!line.trim() || indentOf(line) !== indent) continue;
    const text = line.trim();
    let key;
    let rest;
    if (text[0] === '"' || text[0] === "'") {
      const [v, next] = quoted(text, 0);
      key = v;
      rest = text.slice(next).trimStart();
      if (rest[0] !== ':') throw readFail(`読めない行です: ${text}`);
      rest = rest.slice(1);
    } else {
      const m = text.match(/^([^:]+?)\s*:(?:\s|$)(.*)$/);
      if (!m) throw readFail(`読めない行です: ${text}`);
      key = m[1];
      rest = m[2];
    }
    // Only `id` and `code` are read; a value on its own lines or a `|`, `&`.. form is not.
    if (key !== 'id' && key !== 'code') continue;
    const value = rest.trim();
    keys[key] = /^["']/.test(value) ? parseFlow(value) : /^[|>&*!{[]/.test(value) ? undefined : value;
  }
  return keys;
}
/** The `[{id, code}]` of spec/app.yaml's `jobs:`, or `[]` when there is none. */
function readJobs(text) {
  const lines = text.split(/\r?\n/).map(stripComment);
  // The key may be quoted (`"jobs":` or `'jobs':`), as YAML allows.
  const key = /^(?:jobs|"jobs"|'jobs')\s*:/;
  const start = lines.findIndex((l) => new RegExp(key.source + '(\\s|$)').test(l));
  if (start < 0) return [];
  const head = lines[start].replace(key, '').trim();
  let items;
  if (head) {
    // `jobs: [ .. ]`, possibly over the indented lines that follow.
    let flow = head;
    for (let k = start + 1; k < lines.length && (!lines[k].trim() || indentOf(lines[k]) > 0); k++) flow += ` ${lines[k].trim()}`;
    const list = parseFlow(flow);
    if (!Array.isArray(list)) throw readFail('jobs は一覧にしてください');
    items = list;
  } else {
    // Block style: the items are the `-` lines at the first item's indentation (0 included).
    const body = [];
    let itemIndent = null;
    for (const line of lines.slice(start + 1)) {
      if (!line.trim()) { body.push(line); continue; }
      const indent = indentOf(line);
      const dash = /^-(\s|$)/.test(line.trimStart());
      if (itemIndent === null) {
        if (!dash) { if (indent === 0) break; throw readFail('jobs の各ジョブは - で始めてください'); }
        itemIndent = indent;
      }
      if (indent < itemIndent || (indent === itemIndent && !dash)) break;
      body.push(line);
    }
    items = [];
    for (const line of body) {
      if (line.trim() && indentOf(line) === itemIndent) {
        // `- key: v` becomes `  key: v`, so the item's keys line up.
        items.push([' '.repeat(itemIndent + 1) + line.trimStart().slice(1)]);
      } else if (items.length) {
        items.at(-1).push(line);
      }
    }
    items = items.map((item) => {
      const first = item.find((l) => l.trim());
      if (first === undefined) return null;
      const text = first.trim();
      if (text[0] === '{' || text[0] === '[') return parseFlow(item.map((l) => l.trim()).join(' '));
      if (text[0] === '"' || text[0] === "'" || /^[^:]+?\s*:(\s|$)/.test(text)) return blockKeys(item);
      return parseFlow(item.map((l) => l.trim()).join(' '));
    });
  }
  return items.map((item, n) => {
    const id = item && typeof item === 'object' && !Array.isArray(item) ? item.id : undefined;
    const code = item && typeof item === 'object' && !Array.isArray(item) ? item.code : undefined;
    if (typeof id !== 'string' || !id || typeof code !== 'string' || !code) {
      throw readFail(`${n + 1} 番目のジョブ${typeof id === 'string' && id ? `（${id}）` : ''}に id と code を書いてください`);
    }
    return { id, code };
  });
}
/** The real directories a job's bundle may read from: the app (`dir`, already real; packages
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
function checkInputs(id, metafile, cwd, roots) {
  let inputs;
  try { inputs = JSON.parse(metafile).inputs; } catch { inputs = null; }
  if (!inputs || typeof inputs !== 'object') throw new Fail(`ジョブ ${id} を束ねたファイルの一覧を読めません`);
  for (const name of Object.keys(inputs)) {
    if (name.startsWith('<data:') && name.endsWith('>')) continue;
    let real = null;
    try { real = realpathSync(resolve(cwd, name)); if (!statSync(real).isFile()) real = null; } catch { real = null; }
    if (!real || !roots.some((root) => real.startsWith(root + sep))) {
      throw new Fail(`ジョブ ${id} が読み込む ${name.slice(0, 300)} はアプリの外のファイルです。アプリの中のファイルと、アプリの外では AppBase の SDK（@appbase/sdk）だけを読み込めます`);
    }
  }
}
/** The npm packages a build takes in (#219), as {name, version} sorted by name then version
 * without repeats. With ui/.build-meta.json (esbuild's metafile, which the template's build.mjs
 * writes) newer than the build: each file it and the jobs took in from node_modules/, as
 * ui/package-lock.json records that package (development ones too: they are served; links,
 * as the SDK, not). Without it: every package installed for use (not dev, not a link). The
 * engine reads them the same way (cloud/advisories.rs from_inputs and from_lockfile); both are
 * tested on plugin/test/fixtures. The deploy API checks the list against the open
 * vulnerability database (OSV) and refuses known vulnerable versions. */
const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const UI_META = join('ui', '.build-meta.json');
function readLock(dir) {
  const path = join(dir, 'ui', 'package-lock.json');
  let st;
  try { st = lstatSync(path); } catch { throw new Fail('ui/package-lock.json がありません。cd ui && npm install してから公開してください'); }
  if (!st.isFile() || st.size > 8 * 1024 * 1024) throw new Fail('ui/package-lock.json は 8 MiB までの通常のファイルにしてください');
  let lock;
  try { lock = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Fail('ui/package-lock.json を読めません'); }
  if (!(lock.lockfileVersion >= 2)) throw new Fail('ui/package-lock.json が古い形式です。npm 7 以上で npm install をやり直してください');
  if (!lock.packages || typeof lock.packages !== 'object') throw new Fail('ui/package-lock.json に packages がありません');
  return lock.packages;
}
const lockPackage = (key, entry) => {
  const at = key.lastIndexOf('node_modules/');
  if (at < 0 || !entry || typeof entry.version !== 'string') return null;
  return { name: typeof entry.name === 'string' ? entry.name : key.slice(at + 'node_modules/'.length), version: entry.version };
};
/** The lock key of the package an input path is in: from the first node_modules/ (a job's
 * inputs start with ui/) to the package's folder after the last one (@scope/name is two). */
function packageKey(input) {
  const first = input.indexOf('node_modules/');
  if (first < 0) return null;
  const path = input.slice(first);
  const last = path.lastIndexOf('node_modules/') + 'node_modules/'.length;
  const parts = path.slice(last).split('/');
  if (!parts[0]) return null;
  let name = parts[0];
  if (name.startsWith('@')) { if (!parts[1]) return null; name = `${name}/${parts[1]}`; }
  return path.slice(0, last) + name;
}
function sortedPackages(seen) {
  // Byte order, as the engine sorts its strings.
  const bytes = (s) => Buffer.from(s, 'utf8');
  const list = [...seen.values()].sort((a, b) => Buffer.compare(bytes(a.name), bytes(b.name)) || Buffer.compare(bytes(a.version), bytes(b.version)));
  if (list.length > 2000) throw new Fail('依存パッケージが多すぎます（2000 まで）');
  for (const p of list) {
    if (p.name.length > 214 || !NPM_NAME.test(p.name) || !/^[0-9][0-9A-Za-z.+-]{0,63}$/.test(p.version)) {
      throw new Fail(`依存パッケージの名前か版が読めません: ${p.name.slice(0, 80)}@${p.version.slice(0, 40)}`);
    }
  }
  return list;
}
function lockPackages(dir) {
  const seen = new Map();
  for (const [key, entry] of Object.entries(readLock(dir))) {
    if (!entry || entry.dev === true || entry.link === true) continue;
    const p = lockPackage(key, entry);
    if (p) seen.set(`${p.name}\u0000${p.version}`, p);
  }
  return sortedPackages(seen);
}
function usedPackages(dir, inputs) {
  const lock = readLock(dir);
  const seen = new Map();
  for (const input of inputs) {
    const key = packageKey(input);
    if (!key) continue;
    const entry = lock[key];
    if (!entry) throw new Fail(`ビルドに取り込まれた ${key.slice(0, 200)} が ui/package-lock.json にありません。cd ui && npm install し直してから公開してください`);
    if (entry.link === true) continue;
    const p = lockPackage(key, entry);
    if (!p) throw new Fail(`ui/package-lock.json の ${key.slice(0, 200)} に版がありません`);
    seen.set(`${p.name}\u0000${p.version}`, p);
  }
  return sortedPackages(seen);
}
/** What the build took in, when its metafile is there and not older than the build. */
function buildPackages(dir, jobInputs) {
  const meta = join(dir, UI_META);
  let st, built;
  try { st = lstatSync(meta); } catch { st = null; }
  try { built = statSync(join(dir, 'ui', 'dist', 'index.html')).mtimeMs; } catch { built = null; }
  if (!st || !st.isFile() || st.size > 16 * 1024 * 1024 || built === null || st.mtimeMs + 60_000 < built) return lockPackages(dir);
  let inputs;
  try { inputs = JSON.parse(readFileSync(meta, 'utf8')).inputs; } catch { inputs = null; }
  if (!inputs || typeof inputs !== 'object') throw new Fail('ui/.build-meta.json を読めません。cd ui && npm run build し直してください');
  return usedPackages(dir, [...Object.keys(inputs), ...jobInputs]);
}
function bundleJobs(dir, taken = []) {
  const jobs = readJobs(readFileSync(join(dir, 'spec', 'app.yaml'), 'utf8'));
  if (!jobs.length) return {};
  const modules = join(dir, 'ui', 'node_modules');
  const esbuild = join(modules, '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild');
  if (!existsSync(esbuild)) throw new Fail('ジョブを束ねる esbuild がありません。ui で npm install してから公開してください');
  const roots = allowedRoots(dir, modules);
  const out = mkdtempSync(join(tmpdir(), 'appbase-jobs-'));
  try {
    const bundled = {};
    for (const job of jobs) {
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(job.id)) throw new Fail(`spec/app.yaml のジョブ ID が読めません: ${job.id}`);
      let real;
      try { real = realpathSync(resolve(dir, job.code)); } catch { throw new Fail(`ジョブ ${job.id} の code ${job.code} がありません`); }
      if (!real.startsWith(dir + sep) || !lstatSync(real).isFile()) throw new Fail(`ジョブ ${job.id} の code ${job.code} はアプリの中のファイルにしてください`);
      const target = join(out, `${job.id}.mjs`);
      const meta = join(out, `${job.id}.meta.json`);
      try {
        execFileSync(esbuild, [real, '--bundle', '--platform=node', '--format=esm', '--target=node22', '--log-level=error', `--outfile=${target}`, `--metafile=${meta}`], {
          cwd: dir, env: { ...process.env, NODE_PATH: modules }, stdio: ['ignore', 'ignore', 'pipe'], shell: process.platform === 'win32',
        });
      } catch (e) {
        throw new Fail(`ジョブ ${job.id} を束ねられませんでした:\n${String(e.stderr || e.message).trim().slice(0, 4000)}`);
      }
      let metafile;
      try { metafile = readFileSync(meta, 'utf8'); } catch { throw new Fail(`ジョブ ${job.id} を束ねたファイルの一覧を読めません`); }
      checkInputs(job.id, metafile, dir, roots);
      taken.push(...Object.keys(JSON.parse(metafile).inputs));
      const bytes = readFileSync(target);
      if (bytes.length > MAX_JOB) throw new Fail(`ジョブ ${job.id} を束ねたコードが ${bytes.length} バイトで、上限の 1 MiB を超えています`);
      bundled[job.id] = bytes.toString('utf8');
    }
    return bundled;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
function npm(dir, args) {
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd: dir, stdio: 'inherit' });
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
    const reference = readFileSync(join(assets, 'spec-README.md'), 'utf8');
    // The separate references the AppSpec core points to (reference/<name>.md, beside AGENTS.md).
    cpSync(join(assets, 'spec-reference'), join(tmp, 'reference'), { recursive: true });
    // The display name is quoted for each format it lands in: a YAML (JSON) string, HTML text.
    const html = name.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const named = { 'spec/app.yaml': JSON.stringify(name), 'ui/public/index.html': html };
    // Fixed edits of the template first, then every placeholder in one pass with a callback:
    // an inserted value is never read as a replacement pattern ($&) nor replaced again.
    const fill = (file, more = []) => {
      const path = join(tmp, file);
      let text = readFileSync(path, 'utf8');
      for (const [from, to] of more) {
        if (!text.includes(from)) throw new Fail(`ひな形が想定と違います（${file}）。プラグインを更新してください`);
        text = text.split(from).join(to);
      }
      const values = { APP_ID: id, APP_NAME: named[file] ?? name, SDK_DIR: 'vendor/appbase-sdk', SPEC_REFERENCE: reference };
      text = text.replace(/__(APP_ID|APP_NAME|SDK_DIR|SPEC_REFERENCE)__/g, (_, key) => values[key]);
      writeFileSync(path, text);
    };
    fill('spec/app.yaml');
    fill('ui/public/index.html');
    // The spec is checked by the cloud (appbase.mjs check), not by a local engine.
    fill('ui/package.json', [['"\\"__APPBASE_BIN__\\" check .. && ', '"']]);
    fill('AGENTS.md', [[
      'run `cd ui && npm run check` (validates spec/, type-checks and builds\n  the UI)',
      'run the AppBase skill\'s `appbase.mjs check .` (the cloud validates spec/, type-checks\n  and builds the UI)',
    ]]);
    fill('docs/app.md');
    writeAppBaseConfig(tmp, DEFAULT_TOOLCHAIN);
    if (!flags['no-install']) npm(join(tmp, 'ui'), ['install', '--no-audit', '--no-fund']);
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
  say(`作りました: ${dir}（アプリ ID: ${id}）`, '次: spec/・ui/src/・docs/app.md を書き、appbase.mjs check で検査してください。');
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

// The app's tests: the files of tests/ named *.yaml (not those starting with _ or .), as the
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
    if (entry.name.startsWith('_') || entry.name.startsWith('.') || !entry.name.endsWith('.yaml')) continue;
    if (!entry.isFile()) throw new Fail(`tests/${entry.name} は通常のファイルにしてください（リンクやフォルダは使えません）`);
    if (!TEST_NAME_RE.test(entry.name) || entry.name.length > 120) {
      throw new Fail(`tests/${entry.name} の名前に使えない文字があります（英数字・_・-・. で 120 文字まで、.yaml で終わる）`);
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
// tests refuses the folder instead of publishing it without them (docs/design/server-tests.md §3).
function markTests(dir, cfg, tests) {
  if (!cfg || cfg.testsFormat || !Object.keys(tests).length) return;
  writeAppBaseConfig(dir, cfg.toolchain);
  cfg.testsFormat = TESTS_FORMAT;
}

const RESULT_TEXT = { passed: '通過', failed: '失敗', unknown: '不明' };
const UNKNOWN_TEXT = { seed: 'seed の手順（まだクラウドで流せません）', time: '時間切れ' };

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
  const root = join(dir, 'ui', 'src');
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
  const spec = specSources(dir);
  const docs = collectDocs(dir);
  const propertyKeys = extractPropertyKeys(dir);
  const tests = collectTests(dir);
  markTests(dir, readAppBaseConfig(dir), tests);
  const body = { spec };
  if (Object.keys(docs).length) body.docs = docs;
  if (propertyKeys.length) body.property_keys = propertyKeys;
  const hasTests = Object.keys(tests).length > 0;
  const withTests = hasTests ? { ...body, tests } : body;
  let ok = true;
  let testsFailed = false;
  const specOnly = { spec };
  const fits = (b) => Buffer.byteLength(JSON.stringify(b), 'utf8') <= MAX_JSON;
  const sendBody = fits(withTests) ? withTests : fits(body) ? body : (fits(specOnly) ? specOnly : null);
  if (!sendBody) {
    say('spec が大きいため、事前の検査は省きます（公開のときに同じ検査が行われます）。');
  } else {
    if (hasTests && sendBody !== withTests) {
      say('テストを含めると大きすぎるため、check ではテストを流しません。stage のクラウドビルドの後に流れるので、結果は appbase.mjs status で確かめてください。');
    }
    if (sendBody === specOnly && body !== specOnly) {
      say('docs/ が大きいため、ドキュメントの事前検査は省きます（stage のクラウドビルド時に検査されます）。');
    }
    const site = currentSite(flags);
    const { data } = await call(site, 'POST', '/check', sendBody, { token: tokenFor(site) });
    for (const e of data.errors || []) say(`エラー: ${e}`);
    for (const w of data.warnings || []) say(`注意: ${formatWarning(w)}`);
    printDocCheck(data.doc_check);
    // Rights: findings always, the whole list (who may see and change what) with --rights.
    const findings = data.rights?.findings || [];
    for (const f of findings) say(`${f.level === 'error' ? '権限の誤り' : '権限の確認'}: ${f.text}`);
    if (flags.rights && typeof data.rights_text === 'string') say('', '権限の一覧:', data.rights_text.trimEnd());
    ok = data.ok;
    say(ok ? `spec の検査に合格しました（${data.app}）。` : 'spec の検査でエラーがありました。');
    printCheckTests(data.tests);
    testsFailed = data.tests?.state === 'done' && data.tests.failed > 0;
  }
  if (!flags['spec-only']) npm(join(dir, 'ui'), ['run', 'check']);
  if (!ok) throw new Fail('spec を直してから、もう一度 check してください');
  if (testsFailed) throw new Fail('テストが失敗しました。spec の誤りか、テストの期待が古いかを利用者に業務の言葉で確かめてから直してください');
  say(`アイコン: ${requireIcon(dir)}`);
}

// Outside connections the tenant's policy does not allow yet: one request per connection, decided
// by the tenant administrator on the organization page (docs/connections-design.md §12.3).
const REASONS = { needs_request: '申請が必要です', requested: '申請中（テナントの管理者の承認待ち）', rejected: '却下されました（定義を直して申請し直す）', unavailable: 'この環境ではまだ外部アクセスの方針を確かめられません' };
const REQUEST_STATES = { pending: '申請中', approved: '承認済み', rejected: '却下', withdrawn: '取り下げ', revoked: '取り消し済み' };

async function request(dirArg, flags) {
  const dir = appDir(dirArg);
  const app = appId(dir);
  const body = { spec: specSources(dir) };
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_JSON) throw new Fail('spec が大きすぎて申請を送れません（60 KiB まで）');
  const site = currentSite(flags);
  const { data } = await call(site, 'POST', `/apps/${app}/external-access-requests`, body, { token: tokenFor(site) });
  const allowed = data?.allowed || [];
  const requests = data?.requests || [];
  for (const id of allowed) say(`${id}: 許可されています（申請は要りません）`);
  for (const r of requests) say(`${r.connection}: ${REQUEST_STATES[r.state] || r.state}（申請 ${r.id}）`);
  if (!allowed.length && !requests.length) say('外部の接続はありません。申請は要りません。');
  if (requests.some((r) => r.state === 'pending')) say('', 'テナントの管理者が組織ページの「外部アクセス」で承認すると公開できます。承認の後に、もう一度 stage してください。');
}

// Outside reads with members' tokens (docs/app-api-mcp-design.md 4): the app owner requests what one
// environment exposes (summaries and lists), checked against the build it runs now; a tenant
// administrator approves AppBase's plain description on the organization page.
const EXPOSURE_KEYS = ['env', 'description', 'summaries', 'lists'];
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
    say(`申請しました（申請 ${data.id}）。テナントの管理者が管理画面の組織ページ「外からの読み取り」で許可すると、メンバーが自分のアクセストークンで外から読めます。`);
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

// ---- cloud source builds (appbase.json / migrate / pull) ---------------------------------
function readAppBaseConfig(dir) {
  const path = join(dir, 'appbase.json');
  let st;
  try { st = lstatSync(path); } catch { return null; }
  if (!st.isFile()) throw new Fail('appbase.json は通常のファイルにしてください');
  let cfg;
  try { cfg = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Fail('appbase.json を JSON として読めません'); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Fail('appbase.json の形式が違います');
  const unknownKeys = Object.keys(cfg).filter((k) => k !== 'toolchain' && k !== 'tests_format');
  if (unknownKeys.length) throw new Fail(`appbase.json に未知の項目があります: ${unknownKeys.join('、')}`);
  if (typeof cfg.toolchain !== 'string' || !TOOLCHAIN_RE.test(cfg.toolchain)) {
    throw new Fail(`appbase.json の toolchain（${String(cfg.toolchain)}）が正しくありません`);
  }
  if (cfg.tests_format !== undefined && cfg.tests_format !== TESTS_FORMAT) {
    throw new Fail(`appbase.json の tests_format（${String(cfg.tests_format)}）にこのプラグインは対応していません。プラグインを更新してください`);
  }
  return { toolchain: cfg.toolchain, testsFormat: cfg.tests_format };
}

// appbase.json: the toolchain, and tests_format when the folder has (or may get back) tests: a
// folder this plugin made or pulled, or one with tests/. A plugin that does not know tests
// refuses such a folder instead of publishing it without them (docs/design/server-tests.md §3).
function writeAppBaseConfig(dir, toolchain, tests = true) {
  const cfg = tests ? { toolchain, tests_format: TESTS_FORMAT } : { toolchain };
  writeFileSync(join(dir, 'appbase.json'), JSON.stringify(cfg, null, 2) + '\n');
}

function toolchainAssetDir(toolchain) {
  const dir = join(SKILL, 'assets', 'toolchains', toolchain);
  if (!existsSync(join(dir, 'ui', 'package.json'))) {
    throw new Fail(`このプラグインはツールチェーン ${toolchain} に対応していません。プラグインを更新してください`);
  }
  return dir;
}

function readAppName(text, fallback) {
  const line = text.split(/\r?\n/).find((l) => /^name\s*:/.test(l));
  if (!line) return fallback;
  let value = line.replace(/^name\s*:\s*/, '').replace(/\s+#.*$/, '').trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value); } catch { /* fall through */ }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value || fallback;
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

function collectPublicFiles(dir) {
  const root = join(dir, 'ui', 'public');
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st?.isDirectory()) throw new Fail('ui/public は実際のフォルダである必要があります（リンクは使えません）');
  regularTree(root);
  const out = {};
  let total = 0;
  const entries = [];
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.')) throw new Fail(`ui/public に隠しファイルは含められません: ${entry.name}`);
      const full = join(at, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const rel = relative(root, full).split(sep).join('/');
      if (!isSafeRelPath(rel)) throw new Fail(`ui/public に不正なパスがあります: ${rel}`);
      const bytes = readFileSync(full);
      total += bytes.length;
      if (bytes.length > 3 * 1024 * 1024 || total > MAX_BUNDLE * 0.7) {
        throw new Fail('ui/public が大きすぎます（1 ファイル 3 MiB まで、全体で約 11 MiB まで）');
      }
      entries.push([rel, bytes.toString('base64')]);
    }
  };
  walk(root);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, v] of entries) out[k] = v;
  if (!('index.html' in out)) throw new Fail('ui/public/index.html がありません');
  return out;
}

function collectSourceUpload(dir, toolchain) {
  const state = { files: 0, bytes: 0, seenLower: new Set() };
  const ui_src = collectTextTree(join(dir, 'ui', 'src'), 'ui/src', UI_SRC_EXTS, state);
  if (!('main.tsx' in ui_src)) throw new Fail('ui/src/main.tsx がありません');
  const server = collectTextTree(join(dir, 'server'), 'server', SERVER_EXTS, state);
  const ui_public = collectPublicFiles(dir);
  const spec = specSources(dir);
  const docs = collectDocs(dir);
  const tests = collectTests(dir);
  const hasDocs = Object.keys(docs).length > 0;
  const hasTests = Object.keys(tests).length > 0;
  const payload = { format: hasTests ? 3 : hasDocs ? 2 : 1, toolchain, spec, ui_src, ui_public };
  if (Object.keys(server).length) payload.server = server;
  if (hasDocs) payload.docs = docs;
  if (hasTests) payload.tests = tests;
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

const LEGACY_STANDARD_BUILDS = [
  `import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist");
await build({
  entryPoints: ["src/main.tsx"],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  outfile: "dist/app.js",
  logLevel: "warning",
});
cpSync("public", "dist", { recursive: true });`,
  `import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist");
const result = await build({
  entryPoints: ["src/main.tsx"],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  outfile: "dist/app.js",
  logLevel: "warning",
  metafile: true,
});
// What the build took in: publishing checks only these packages for known vulnerabilities.
writeFileSync(".build-meta.json", JSON.stringify(result.metafile));
cpSync("public", "dist", { recursive: true });`,
];

function normalizeSourceText(text) {
  return text.replace(/\r\n/g, '\n').trim();
}

function assertRealSourceDirs(dir) {
  for (const rel of ['ui', 'ui/src', 'ui/public']) {
    const st = lstatSync(join(dir, rel), { throwIfNoEntry: false });
    if (!st?.isDirectory()) {
      throw new Fail(`${rel} は実際のフォルダである必要があります（リンクは使えません）: ${dir}`);
    }
  }
  const srv = lstatSync(join(dir, 'server'), { throwIfNoEntry: false });
  if (srv && !srv.isDirectory()) {
    throw new Fail(`server は実際のフォルダである必要があります（リンクは使えません）: ${dir}`);
  }
}

function migrate(dirArg) {
  const dir = appDir(dirArg);
  const docsPath = join(dir, 'docs');
  const docsSt = lstatSync(docsPath, { throwIfNoEntry: false });
  if (docsSt && !docsSt.isDirectory()) {
    throw new Fail(`docs は実際のフォルダである必要があります（リンクは使えません）: ${dir}`);
  }
  const hasAppDoc = lstatSync(join(dir, 'docs', 'app.md'), { throwIfNoEntry: false })?.isFile();
  const existing = readAppBaseConfig(dir);
  if (existing) {
    say(`すでにオンラインソースビルドへ移行済みです（appbase.json: toolchain ${existing.toolchain}）。`);
    if (!hasAppDoc) {
      say('案内: docs/app.md がまだありません。AI に既存コードから下書きを作成してもらってから本番公開してください。');
    }
    return;
  }
  const tcDir = toolchainAssetDir(DEFAULT_TOOLCHAIN);
  assertRealSourceDirs(dir);
  regularTree(join(dir, 'ui', 'src'));
  regularTree(join(dir, 'ui', 'public'));
  const pkgPath = join(dir, 'ui', 'package.json');
  if (!lstatSync(pkgPath, { throwIfNoEntry: false })?.isFile()) throw new Fail('ui/package.json がありません');
  const stdPkg = JSON.parse(readFileSync(join(tcDir, 'ui', 'package.json'), 'utf8'));
  const appPkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const allowedDeps = new Set(Object.keys(stdPkg.dependencies || {}));
  const allowedDev = new Set(Object.keys(stdPkg.devDependencies || {}));
  const extraDeps = Object.keys(appPkg.dependencies || {}).filter((k) => !allowedDeps.has(k));
  const extraDev = Object.keys(appPkg.devDependencies || {}).filter((k) => !allowedDev.has(k));
  if (extraDeps.length || extraDev.length) {
    throw new Fail(
      `標準テンプレートにない依存パッケージがあります（${[...extraDeps, ...extraDev].join('、')}）。クラウドビルドでは固定ライブラリ（React・@appbase/sdk）のみ使えるため、外してから migrate してください`,
    );
  }
  const buildPath = join(dir, 'ui', 'build.mjs');
  if (!lstatSync(buildPath, { throwIfNoEntry: false })?.isFile()) throw new Fail('ui/build.mjs がありません');
  const stdBuild = normalizeSourceText(readFileSync(join(tcDir, 'ui', 'build.mjs'), 'utf8'));
  const appBuild = normalizeSourceText(readFileSync(buildPath, 'utf8'));
  if (appBuild !== stdBuild) {
    if (LEGACY_STANDARD_BUILDS.includes(appBuild)) {
      writeFileSync(buildPath, stdBuild + '\n');
    } else {
      throw new Fail('ui/build.mjs が標準テンプレートから変更されています。クラウドビルドは標準規約（ui/src/main.tsx・ui/src/<id>/main.tsx）でビルドするため、ui/build.mjs を標準構成へ戻してから migrate してください');
    }
  }
  writeAppBaseConfig(dir, DEFAULT_TOOLCHAIN, Object.keys(collectTests(dir)).length > 0);
  say(`オンラインソースビルド（toolchain: ${DEFAULT_TOOLCHAIN}）へ移行しました（appbase.json を作成）。`, '次回から appbase.mjs stage でソースをクラウドに保存してビルドします。');
  if (!hasAppDoc) {
    say('案内: docs/app.md がまだありません。AI に既存コードから下書きを作成してもらってから本番公開してください。');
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
  const tcDir = toolchainAssetDir(data.toolchain);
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
  if (![1, 2, 3].includes(archive.format) || archive.toolchain !== data.toolchain) {
    throw new Fail('ソースアーカイブの形式またはツールチェーンがこのプラグインと一致しません。プラグインを更新してからやり直してください');
  }
  const docsEntries = archive.docs === undefined ? [] : (
    archive.docs && typeof archive.docs === 'object' && !Array.isArray(archive.docs)
      ? Object.entries(archive.docs)
      : null
  );
  if (docsEntries === null) throw new Fail('ソースアーカイブの docs 形式が不正です');
  if (archive.format === 1 && docsEntries.length > 0) {
    throw new Fail('ソースアーカイブの形式とドキュメント内容が一致しません（format=1 に docs が含まれています）');
  }
  if (archive.format === 2 && docsEntries.length === 0) {
    throw new Fail('ソースアーカイブの形式とドキュメント内容が一致しません（format=2 に docs がありません）');
  }
  const testEntries = archive.tests === undefined ? [] : (
    archive.tests && typeof archive.tests === 'object' && !Array.isArray(archive.tests)
      ? Object.entries(archive.tests)
      : null
  );
  if (testEntries === null) throw new Fail('ソースアーカイブの tests 形式が不正です');
  if ((archive.format === 3) !== (testEntries.length > 0)) {
    throw new Fail(`ソースアーカイブの形式とテストの内容が一致しません（format=${archive.format}）`);
  }

  const assets = join(SKILL, 'assets');
  mkdirSync(dirname(dir), { recursive: true });
  const tmp = mkdtempSync(join(dirname(dir), `.${appArg}.pull-`));
  const writeSafe = (base, rel, content) => {
    if (!isSafeRelPath(rel)) throw new Fail(`アーカイブに不正なパスがあります: ${rel}`);
    const dest = resolve(base, rel);
    if (!dest.startsWith(resolve(base) + sep)) throw new Fail(`アーカイブに不正なパスがあります: ${rel}`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  };
  try {
    for (const [rel, text] of Object.entries(archive.spec || {})) {
      const content = rel.startsWith('templates/assets/') ? Buffer.from(text, 'base64') : text;
      writeSafe(join(tmp, 'spec'), rel, content);
    }
    for (const [rel, text] of Object.entries(archive.ui_src || {})) {
      writeSafe(join(tmp, 'ui', 'src'), rel, text);
    }
    for (const [rel, b64] of Object.entries(archive.ui_public || {})) {
      writeSafe(join(tmp, 'ui', 'public'), rel, Buffer.from(b64, 'base64'));
    }
    for (const [rel, text] of Object.entries(archive.server || {})) {
      writeSafe(join(tmp, 'server'), rel, text);
    }
    const seenDocLower = new Set();
    for (const [rel, text] of docsEntries) {
      if (typeof text !== 'string' || text.includes('\0') || !rel.endsWith('.md') || rel.length > MAX_DOC_PATH_LEN) {
        throw new Fail(`アーカイブに不正なドキュメントがあります: ${rel}`);
      }
      const lower = rel.toLowerCase();
      if (seenDocLower.has(lower)) throw new Fail(`アーカイブに重複するドキュメントパスがあります: ${rel}`);
      seenDocLower.add(lower);
      writeSafe(join(tmp, 'docs'), rel, text);
    }
    const seenTestLower = new Set();
    for (const [name, text] of testEntries) {
      if (typeof text !== 'string' || text.includes('\0') || !TEST_NAME_RE.test(name) || name.length > 120) {
        throw new Fail(`アーカイブに不正なテストがあります: ${name}`);
      }
      const lower = name.toLowerCase();
      if (seenTestLower.has(lower)) throw new Fail(`アーカイブに大文字と小文字だけが違うテストがあります: ${name}`);
      seenTestLower.add(lower);
      writeSafe(join(tmp, 'tests'), name, text);
    }
    cpSync(join(tcDir, 'ui'), join(tmp, 'ui'), { recursive: true });
    cpSync(join(tcDir, 'sdk'), join(tmp, 'ui', 'vendor', 'appbase-sdk'), { recursive: true });
    writeAppBaseConfig(tmp, data.toolchain);
    const reference = readFileSync(join(assets, 'spec-README.md'), 'utf8');
    cpSync(join(assets, 'spec-reference'), join(tmp, 'reference'), { recursive: true });
    const appName = readAppName(archive.spec?.['app.yaml'] || '', appArg);
    const tplAgents = readFileSync(join(assets, 'template', 'AGENTS.md'), 'utf8')
      .replace(
        'run `cd ui && npm run check` (validates spec/, type-checks and builds\n  the UI)',
        'run the AppBase skill\'s `appbase.mjs check .` (the cloud validates spec/, type-checks\n  and builds the UI)',
      )
      .replace(/__(APP_ID|APP_NAME|SDK_DIR|SPEC_REFERENCE)__/g, (_, key) => ({
        APP_ID: appArg,
        APP_NAME: appName,
        SDK_DIR: 'vendor/appbase-sdk',
        SPEC_REFERENCE: reference,
      })[key]);
    writeFileSync(join(tmp, 'AGENTS.md'), tplAgents);
    if (existsSync(join(assets, 'template', 'CLAUDE.md'))) {
      cpSync(join(assets, 'template', 'CLAUDE.md'), join(tmp, 'CLAUDE.md'));
    }
    if (existsSync(join(assets, 'template', '.gitignore'))) {
      cpSync(join(assets, 'template', '.gitignore'), join(tmp, '.gitignore'));
    }
    if (!flags['no-install']) npm(join(tmp, 'ui'), ['install', '--no-audit', '--no-fund']);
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
  say(`取得しました: ${dir}（${appArg} ${env === 'prod' ? '本番' : 'ステージング'} バージョン ${data.version}、toolchain: ${data.toolchain}）`);
}

async function stage(dirArg, flags) {
  const dir = appDir(dirArg);
  const cfg = readAppBaseConfig(dir);
  const site = currentSite(flags);
  const token = tokenFor(site);
  const notes = flags.notes || undefined;

  if (cfg) {
    assertRealSourceDirs(dir);
    const app = appId(dir);
    requireIcon(dir, { dist: false });
    if (!flags['no-typecheck'] && !flags['no-build']) npm(join(dir, 'ui'), ['run', 'typecheck']);
    const payload = collectSourceUpload(dir, cfg.toolchain);
    markTests(dir, cfg, payload.tests || {});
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
    return;
  }

  // Legacy path (workspace without appbase.json): build locally and upload {spec, files, jobs, packages}.
  // A legacy upload carries no tests: stop rather than publish without them (#299).
  if (Object.keys(collectTests(dir)).length) {
    throw new Fail(`このフォルダはまだ旧形式のため、tests/ のテストを公開物に含められません。先に appbase.mjs migrate ${dirArg || '.'} で移行してから stage してください`);
  }
  if (!flags['no-build']) npm(join(dir, 'ui'), ['run', 'check']);
  const builtDir = appDir(dirArg, { dist: true });
  const app = appId(builtDir);
  requireIcon(builtDir, { dist: true });
  const jobInputs = [];
  const jobs = bundleJobs(builtDir, jobInputs);
  const source = { spec: specSources(builtDir), files: distFiles(builtDir) };
  if (Object.keys(jobs).length) source.jobs = jobs;
  source.packages = buildPackages(builtDir, jobInputs);
  const bytes = Buffer.from(JSON.stringify(source));
  if (bytes.length > MAX_BUNDLE) throw new Fail('ビルドが大きすぎます（16 MiB まで）');
  const digest = sha256(bytes);
  const { data: upload } = await call(site, 'POST', '/uploads', { app, size: bytes.length, sha256: digest }, { token });
  const headers = { ...upload.headers };
  delete headers['content-length']; // fetch sets the exact length of the body itself
  let put;
  try {
    put = await fetch(upload.url, { method: upload.method || 'PUT', headers, body: bytes, redirect: 'error' });
  } catch (e) {
    throw new Fail(`アップロードに失敗しました（${e.cause?.code || e.message}）`);
  }
  if (!put.ok) throw new Fail(`アップロードに失敗しました（HTTP ${put.status}）。もう一度 stage してください`);
  try {
    const { data } = await call(site, 'POST', `/apps/${app}/stage`, { upload_id: upload.upload_id, notes }, { token });
    published(data);
    say('案内: このフォルダはまだ旧形式（ビルド済みアップロード）です。オンラインソース管理へ移行するには appbase.mjs migrate <アプリのフォルダ> を実行してください。');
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

// Staging's tests (docs/design/server-tests.md §4) and whether production may take staging now.
function reportTests(t, app) {
  if (!t || typeof t !== 'object') return;
  const s = t.staging;
  if (!s) {
    say('テスト（ステージング）: オンラインソースのビルドではないため対象外');
  } else if (s.state === 'done') {
    say(`テスト（ステージング）: ${RESULT_TEXT[s.result] || s.result || '-'}（通過 ${s.passed} / 失敗 ${s.failed} / 不明 ${s.unknown}、${s.ran_at || '-'} に実行）`);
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
    console.error('appbase: テストが失敗したため本番に出していません。今回の変更でその決まりを変えたいのかを利用者に業務の言葉で確かめ、spec かテストを直して stage からやり直してください');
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

async function listApps(flags) {
  const site = currentSite(flags);
  const token = tokenFor(site);
  const prefix = flags.prefix || '';
  if (!/^[a-z0-9_]{0,40}$/.test(prefix)) throw new Fail('--prefix はアプリIDの先頭40文字以内で指定してください');
  let cursor = flags.after;
  if (cursor && (typeof cursor !== 'string' || cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor))) throw new Fail('--after が正しくありません');
  let catalog;
  let last = '';
  let count = 0;
  for (let page = 0; page < 5000; page++) {
    const query = new URLSearchParams({ page: '1' });
    if (prefix) query.set('prefix', prefix);
    if (cursor) query.set('cursor', cursor);
    const { data } = await call(site, 'GET', `/apps?${query}`, undefined, { token });
    if (!Array.isArray(data?.apps) || data.apps.length > 20) throw new Fail('一覧の応答が正しくありません。全件取得は完了していません');
    // An older server has at most 20 registrations. Filter/sort that one bounded page locally.
    const legacy = data.catalog_id == null || data.catalog_id === 'legacy';
    if (legacy && cursor) throw new Fail('登録の版が変わりました。先頭から一覧を取得してください');
    const revision = data.catalog_id || 'legacy';
    if (catalog !== undefined && catalog !== revision) throw new Fail('登録の版が変わりました。ここまでの一覧は全件取得済みではありません');
    catalog = revision;
    const apps = legacy ? data.apps.filter((a) => a.app?.startsWith(prefix)).sort((a, b) => a.app < b.app ? -1 : a.app > b.app ? 1 : 0) : data.apps;
    for (const app of apps) {
      if (typeof app.app !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(app.app) || !app.app.startsWith(prefix) || app.app <= last) throw new Fail('一覧の順序・検索範囲・重複が正しくありません。全件取得は完了していません');
      last = app.app;
      if (++count > 100000) throw new Fail('一覧が登録上限を超えています');
      say(`${app.app}: ${app.owner === 'you' ? 'あなたのアプリ' : '未使用（最初に公開した人がアプリオーナーになります）'}`);
    }
    const next = data.next_cursor;
    if (next == null) {
      if (!count) say(prefix ? '条件に一致する使えるアプリIDはありません。' : '使えるアプリ ID はありません。運用者にアプリ ID の登録を依頼してください。');
      return;
    }
    if (legacy || !apps.length || typeof next !== 'string' || next.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(next) || next === cursor) throw new Fail('一覧の継続情報が正しくありません。全件取得は完了していません');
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

function formatRecordsCsv(hasStates, fields, records) {
  const headers = ['id', ...(hasStates ? ['state'] : []), ...fields.map((f) => f.id), 'created_at', 'updated_at'];
  const lines = [headers.map((h) => csvField(h)).join(',')];
  for (const rec of records) {
    lines.push(headers.map((h) => csvField(rec?.[h] ?? null)).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function withDataScopeHint(site, e) {
  if (e?.status === 403 && (e?.code === 'insufficient_scope' || /データ|deploy_data|権限/.test(e.message || ''))) {
    const err = new Fail(`${e.message}\nデータ操作の権限を付けて appbase.mjs login ${site} --data でログインし直してください`);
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

async function exportData(app, flags) {
  if (!app || !/^[a-z][a-z0-9_]{0,62}$/.test(app)) {
    throw new Fail('使い方: appbase.mjs export <アプリID> --entity <エンティティID> [--env staging|prod] [--format json|csv] [--out <パス>]');
  }
  const entity = flags.entity;
  if (!entity || !/^[a-z][a-z0-9_]{0,63}$/.test(entity)) {
    throw new Fail('エンティティ ID（--entity <エンティティID>）を指定してください');
  }
  const env = flags.env || 'staging';
  if (!['staging', 'prod'].includes(env)) throw new Fail('--env は staging か prod を指定してください');
  const format = flags.format || 'json';
  if (!['json', 'csv'].includes(format)) throw new Fail('--format は json か csv を指定してください');

  const site = currentSite(flags);
  const token = tokenFor(site);
  const records = [];
  let after = null;
  let hasStates = false;
  let fields = null;
  for (let page = 0; page < 10000; page++) {
    const query = new URLSearchParams({ format: 'json', limit: '500' });
    if (after) query.set('after', after);
    let data;
    let text;
    try {
      ({ data, text } = await call(site, 'GET', `/apps/${app}/${env}/entities/${entity}/export?${query}`, undefined, { token }));
    } catch (e) {
      throw withDataScopeHint(site, e);
    }
    const unsafeNum = findUnsafeJsonNumber(text);
    if (unsafeNum !== null) {
      if (unsafeNum.reason === 'non_finite') {
        throw new Fail(`JavaScript で扱えない数値（${unsafeNum.token}）が含まれているため書き出せません。ローカル CLI（appbase export）または API の生応答をご利用ください`);
      }
      throw new Fail(`JavaScript で正確に扱えない大きな整数（${unsafeNum.token}）が含まれているため書き出せません。ローカル CLI（appbase export）または API の生応答をご利用ください`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)
      || !Array.isArray(data.records) || typeof data.has_more !== 'boolean'
      || !data.records.every((r) => Boolean(r) && typeof r === 'object' && !Array.isArray(r) && typeof r.id === 'string' && r.id.length > 0)
      || (page === 0 && (typeof data.has_states !== 'boolean' || !Array.isArray(data.fields)))) {
      throw new Fail('エクスポート応答の形式が正しくありません');
    }
    if (page === 0) {
      hasStates = data.has_states;
      fields = data.fields;
    }
    records.push(...data.records);
    if (!data.has_more) {
      const output = format === 'csv'
        ? formatRecordsCsv(hasStates, fields || [], records)
        : JSON.stringify(records, null, 2) + '\n';
      if (flags.out) {
        writeFileSync(flags.out, output, 'utf8');
        say(`書き出しました: ${flags.out}（${records.length} 件）`);
      } else {
        process.stdout.write(output);
      }
      return;
    }
    const next = data.next_after;
    if (typeof next !== 'string' || !next || next === after) {
      throw new Fail('エクスポートの継続位置が正しくありません。最初からやり直してください');
    }
    after = next;
  }
  throw new Fail('エクスポートのページ数が上限を超えました');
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
  const [command, ...rest] = process.argv.slice(2);
  const { args, flags } = parse(rest);
  switch (command) {
    case 'login': loginStart(args[0] || flags.site || '', flags); return loginWait();
    case 'login-start': loginStart(args[0] || flags.site || '', flags); return;
    case 'login-wait': return loginWait({ timeoutSeconds: Number(flags.timeout || 600) });
    case 'logout': return logout(flags);
    case 'whoami': {
      const site = currentSite(flags);
      const { data } = await call(site, 'GET', '/me', undefined, { token: tokenFor(site) });
      const scopeLabel = data.scope === 'deploy_data' ? '公開＋データ操作' : '公開のみ';
      return say(`${data.name ?? data.user}（${data.user}）、会社: ${data.tenant}、サービス: ${data.service}、範囲: ${scopeLabel}、ログインの期限: ${data.expires_at}`);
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
    case 'migrate': return migrate(args[0]);
    case 'pull': return pull(args[0], args[1], flags);
    case 'check': return check(args[0], flags);
    case 'verify-ui': {
      const report = await verifyUi(args[0] || '.', {
        shots: flags.shots || null,
        role: flags.role || null,
      });
      say(flags.json ? JSON.stringify(report, null, 2) : formatReport(report));
      if (report.status === 'fail') process.exitCode = 1;
      return;
    }
    case 'request': return request(args[0], flags);
    case 'expose': return expose(args[0], flags);
    case 'export': return exportData(args[0], flags);
    case 'reset-staging': return resetStaging(args[0], flags);
    case 'stage': return stage(args[0], flags);
    case 'rerun-tests': return rerunTests(args[0], flags);
    case 'promote':
    case 'rollback':
    case 'resume':
    case 'cancel':
      return production(command, args[0], flags);
    default:
      say(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 30).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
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
