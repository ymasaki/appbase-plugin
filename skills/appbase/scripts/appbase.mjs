#!/usr/bin/env node
// AppBase skill: create an app from the template and publish it to an AppBase cloud through
// the developer deploy API (references/api.md). Node.js 20+ only, no packages.
//
//   appbase.mjs login <https://www.<domain>>    approve this terminal in the browser (start + wait)
//   appbase.mjs login-start <https://www.<domain>> / login-wait
//   appbase.mjs logout | whoami | apps | status <app>
//   appbase.mjs new <dir> --id <app_id> --name <表示名> [--no-install]
//   appbase.mjs check <app_dir> [--spec-only]
//   appbase.mjs stage <app_dir> [--notes <text>] [--no-build]
//   appbase.mjs promote <app> --confirm-production
//   appbase.mjs rollback <app> --env staging|prod [--confirm-production]
//   appbase.mjs resume|cancel <operation> [--app <app>] [--confirm-production]
//
// The token is kept in ~/.config/appbase/credentials.json (0600) and is never printed.
// Options: --site <https://www.<domain>> (or APPBASE_SITE) picks the cloud; APPBASE_CONFIG_DIR
// moves the credentials directory.
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API = '/_deploy/v1';
const MAX_BUNDLE = 16 * 1024 * 1024;
const MAX_JSON = 60 * 1024; // the cloud's WAF refuses request bodies over 64 KiB
const CONFIG_DIR = process.env.APPBASE_CONFIG_DIR || join(homedir(), '.config', 'appbase');
const CREDENTIALS = join(CONFIG_DIR, 'credentials.json');
const PENDING = join(CONFIG_DIR, 'pending-login.json');

class Fail extends Error {}
const say = (...lines) => console.log(lines.join('\n'));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args.push(a); continue; }
    const key = a.slice(2);
    if (['confirm-production', 'no-install', 'no-build', 'spec-only', 'open'].includes(key)) flags[key] = true;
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
  if (url.protocol !== 'https:' && !(local && process.env.APPBASE_ALLOW_HTTP === '1')) throw new Fail('サービスの URL は https:// で始まります（例: https://www.example.appbase.work）');
  return url.origin;
}
function currentSite(flags) {
  const creds = readJson(CREDENTIALS, { sites: {} });
  const site = flags.site || process.env.APPBASE_SITE || creds.default;
  if (!site) throw new Fail('ログインしていません。先に appbase.mjs login https://www.<domain> を実行してください');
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
  if (response.ok || allow.includes(response.status)) return { status: response.status, data };
  const message = data?.error?.message || `HTTP ${response.status}`;
  const error = new Fail(message);
  error.status = response.status;
  error.code = data?.error?.code;
  throw error;
}

// ---- login -------------------------------------------------------------------------------
function loginStart(siteArg) {
  const site = siteOrigin(siteArg);
  const secret = randomBytes(32).toString('hex');
  const code = sha256(secret);
  writePrivate(PENDING, { site, secret, created_at: new Date().toISOString() });
  const url = `${site}/deploy-login?code=${code}`;
  say(
    'ブラウザで次のアドレスを開き、AppBase にログインして「承認する」を押してください（10 分以内）:',
    `  ${url}`,
    `照合コード: ${code.slice(0, 4).toUpperCase()}-${code.slice(4, 8).toUpperCase()}（画面の照合コードと同じか確かめてください）`,
  );
  return { site, url };
}
async function loginWait({ timeoutSeconds = 600 } = {}) {
  const pending = readJson(PENDING, null);
  if (!pending?.secret) throw new Fail('始めたログインがありません。appbase.mjs login-start https://www.<domain> を実行してください');
  const until = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < until) {
    const { status, data } = await call(pending.site, 'POST', '/token', { secret: pending.secret }, { allow: [428] });
    if (status === 200 && data?.token) {
      const creds = readJson(CREDENTIALS, { sites: {} });
      creds.sites ||= {};
      creds.sites[pending.site] = { token: data.token, user: data.user, tenant: data.tenant, expires_at: data.expires_at };
      creds.default = pending.site;
      writePrivate(CREDENTIALS, creds);
      rmSync(PENDING, { force: true });
      say(`ログインしました: ${data.user}（${data.tenant}）。${data.expires_at.slice(0, 10)} まで有効です。`);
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
function appId(dir) {
  const id = readAppId(readFileSync(join(dir, 'spec', 'app.yaml'), 'utf8'));
  if (!id) throw new Fail('spec/app.yaml の id が読めません（英小文字で始まり、英小文字・数字・_ の ID を書いてください）');
  return id;
}
function specSources(dir) {
  const spec = {};
  const add = (rel) => { spec[rel] = readFileSync(join(dir, 'spec', rel), 'utf8'); };
  add('app.yaml');
  for (const sub of ['entities', 'commands']) {
    const at = join(dir, 'spec', sub);
    if (!existsSync(at)) continue;
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isFile() && /^[^.][^/\\]*\.ya?ml$/.test(entry.name)) add(`${sub}/${entry.name}`);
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
  say(`作りました: ${dir}（アプリ ID: ${id}）`, '次: spec/ と ui/src/ を書き、appbase.mjs check で検査してください。');
}

async function check(dirArg, flags) {
  const dir = appDir(dirArg);
  const spec = specSources(dir);
  const body = { spec };
  let ok = true;
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_JSON) {
    say('spec が大きいため、事前の検査は省きます（公開のときに同じ検査が行われます）。');
  } else {
    const site = currentSite(flags);
    const { data } = await call(site, 'POST', '/check', body, { token: tokenFor(site) });
    for (const e of data.errors || []) say(`エラー: ${e}`);
    for (const w of data.warnings || []) say(`注意: ${typeof w === 'string' ? w : JSON.stringify(w)}`);
    ok = data.ok;
    say(ok ? `spec の検査に合格しました（${data.app}）。` : 'spec の検査でエラーがありました。');
  }
  if (!flags['spec-only']) npm(join(dir, 'ui'), ['run', 'check']);
  if (!ok) throw new Fail('spec を直してから、もう一度 check してください');
}

async function stage(dirArg, flags) {
  appDir(dirArg);
  const site = currentSite(flags);
  const token = tokenFor(site);
  if (!flags['no-build']) npm(join(appDir(dirArg), 'ui'), ['run', 'check']);
  const dir = appDir(dirArg, { dist: true });
  const app = appId(dir);
  const bytes = Buffer.from(JSON.stringify({ spec: specSources(dir), files: distFiles(dir) }));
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
  const notes = flags.notes || undefined;
  try {
    const { data } = await call(site, 'POST', `/apps/${app}/stage`, { upload_id: upload.upload_id, notes }, { token });
    published(data);
  } catch (e) {
    if (!unknown(e)) throw e;
    await afterUnknown(site, token, app, e, 'stage');
  }
}

function published(data) {
  say(`公開しました: ${data.app} ${data.env === 'prod' ? '本番' : 'ステージング'} 版 ${data.version}`);
  if (data.urls) say(`  ステージング: ${data.urls.staging}`, `  本番: ${data.urls.prod}`, `  管理画面: ${data.urls.console}`);
  for (const w of data.warnings || []) say(`注意: ${typeof w === 'string' ? w : JSON.stringify(w)}`);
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
    say(`${name === 'prod' ? '本番' : 'ステージング'}: ${e ? `版 ${e.version}（${e.state === 'active' ? '公開中' : '公開作業中'}）` : '未公開'}`);
  }
  for (const op of data.unfinished_operations || []) say(`止まっている操作: ${op.operation}（${op.env} の ${op.action}、版 ${op.version}）`);
  if (data.urls) say(`ステージング: ${data.urls.staging}`, `本番: ${data.urls.prod}`);
}

// No answer, or a gateway's: the request may or may not have been carried out.
const unknown = (e) => !e.status || e.status === 502 || e.status === 503 || e.status === 504;

async function production(kind, target, flags) {
  if (!target) throw new Fail(`使い方: appbase.mjs ${kind} <${kind === 'promote' || kind === 'rollback' ? 'アプリID' : '操作ID'}>`);
  const site = currentSite(flags);
  const token = tokenFor(site);
  const confirm = Boolean(flags['confirm-production']);
  // Before anything is sent: production needs the requester's explicit go-ahead.
  if (kind === 'promote' && !confirm) throw new Fail('本番に出す操作です。利用者に確かめてから --confirm-production を付けてください');
  if (kind === 'rollback' && !['staging', 'prod'].includes(flags.env)) throw new Fail('--env staging か --env prod を指定してください');
  if (kind === 'rollback' && flags.env === 'prod' && !confirm) throw new Fail('本番を戻す操作です。利用者に確かめてから --confirm-production を付けてください');
  const app = kind === 'promote' || kind === 'rollback' ? target : flags.app;
  const path = kind === 'promote' || kind === 'rollback' ? `/apps/${target}/${kind}` : `/operations/${target}/${kind}`;
  const body = kind === 'rollback' ? { env: flags.env, confirm_production: confirm } : { confirm_production: kind === 'promote' ? true : confirm };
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

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { args, flags } = parse(rest);
  switch (command) {
    case 'login': loginStart(args[0] || flags.site || ''); return loginWait();
    case 'login-start': loginStart(args[0] || flags.site || ''); return;
    case 'login-wait': return loginWait({ timeoutSeconds: Number(flags.timeout || 600) });
    case 'logout': return logout(flags);
    case 'whoami': {
      const site = currentSite(flags);
      const { data } = await call(site, 'GET', '/me', undefined, { token: tokenFor(site) });
      return say(`${data.name ?? data.user}（${data.user}）、会社: ${data.tenant}、サービス: ${data.service}、ログインの期限: ${data.expires_at}`);
    }
    case 'apps': {
      const site = currentSite(flags);
      const { data } = await call(site, 'GET', '/apps', undefined, { token: tokenFor(site) });
      if (!data.apps.length) return say('使えるアプリ ID はありません。運用者にアプリ ID の登録を依頼してください。');
      for (const a of data.apps) say(`${a.app}: ${a.owner === 'you' ? 'あなたのアプリ' : '未使用（最初に公開した人がオーナーになります）'}`);
      return;
    }
    case 'status': {
      if (!args[0]) throw new Fail('使い方: appbase.mjs status <アプリID>');
      const site = currentSite(flags);
      return report((await call(site, 'GET', `/apps/${args[0]}`, undefined, { token: tokenFor(site) })).data);
    }
    case 'new': return create(args[0], flags);
    case 'check': return check(args[0], flags);
    case 'stage': return stage(args[0], flags);
    case 'promote':
    case 'rollback':
    case 'resume':
    case 'cancel':
      return production(command, args[0], flags);
    default:
      say(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 15).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      if (command && command !== 'help') process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(e instanceof Fail ? `appbase: ${e.message}` : `appbase: ${e.stack || e}`);
  process.exitCode = 1;
});
