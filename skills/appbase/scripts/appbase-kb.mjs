#!/usr/bin/env node
// AppBase tenant-wide knowledge base CLI (#257, docs/design/knowledge-base/02.md §4.3).
// Node.js 20+ only, no external packages.
//
//   appbase-kb.mjs login <管理画面のURL> [--token <abk_...>] [--scope read|write] [--label <name>]
//   appbase-kb.mjs spaces                                           list readable spaces
//   appbase-kb.mjs tree <space> [--prefix <p>] [--limit <n>]        list directory index
//   appbase-kb.mjs search [--q <text>] [--space <s>] [--tag <t>]    search documents
//   appbase-kb.mjs read <space/path> [--offset <n>] [--limit <n>]   read document (range API for >256 KiB)
//   appbase-kb.mjs push <local-file> <space/path> [--message <m>] [--source <ref>]
//   appbase-kb.mjs pull <space[/prefix]> <local-dir>
//   appbase-kb.mjs upload-asset <image-file> <space>                upload PNG/JPEG/WebP (<= 2 MiB) and print Markdown link
//
// Credentials live in ~/.config/appbase/knowledge.json (mode 0600). Token is never printed.
import { isUtf8 } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, extname, join, parse, relative, resolve, sep } from 'node:path';
import { misdirected, otherAddress } from './address.mjs';

const API = '/knowledge-api/v1';
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const INLINE_MAX = 48 * 1024;
const MAX_JSON_BODY = 60 * 1024;
const PULL_CHUNK = 512 * 1024;
const STATE_FILE = '.appbase-kb.json';
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

const CONFIG_DIR = process.env.APPBASE_CONFIG_DIR || join(homedir(), '.config', 'appbase');
const CREDS_PATH = join(CONFIG_DIR, 'knowledge.json');

class Fail extends Error {}
/** For a fetch of the console: says so when its address is another one now. */
const moved = (site) => (e) => { throw misdirected(e) ? new Fail(otherAddress(site, 421, 'appbase-kb.mjs login')) : e; };
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function parseArgs(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        opts[k] = next;
        i++;
      } else {
        opts[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, opts };
}

function loadCreds(siteOverride) {
  if (!existsSync(CREDS_PATH)) {
    throw new Fail('ナレッジベースにログインしていません。`appbase-kb.mjs login <管理画面のURL> --token <abk_...>` を実行してください。');
  }
  const data = JSON.parse(readFileSync(CREDS_PATH, 'utf8'));
  const site = (siteOverride || process.env.APPBASE_SITE || data.default_site || '').replace(/\/+$/, '');
  const entry = data.sites?.[site];
  if (!site || !entry?.token) {
    throw new Fail(`サイト ${site || '(未指定)'} のトークンが見つかりません。`);
  }
  return { site: siteOrigin(site), token: entry.token };
}

function siteOrigin(value) {
  let url;
  try { url = new URL(String(value || '').replace(/\/+$/, '')); } catch {
    throw new Fail('サイト URL は <管理画面のURL> の形式で指定してください。');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Fail('サイト URL はパスなしの <管理画面のURL> 形式で指定してください。');
  }
  const local = url.hostname === 'localhost'
    || url.hostname === '127.0.0.1'
    || url.hostname === '[::1]'
    || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Fail('リモートサイトの URL は https:// で指定してください（ローカル開発のみ http:// を許可します）。');
  }
  return url.origin;
}

function saveCreds(site, token) {
  const cleanSite = siteOrigin(site);
  if (!token || !token.startsWith('abk_')) {
    throw new Fail('トークンは abk_ で始まるナレッジトークンを指定してください。');
  }
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  let data = { default_site: cleanSite, sites: {} };
  if (existsSync(CREDS_PATH)) {
    try { data = JSON.parse(readFileSync(CREDS_PATH, 'utf8')); } catch {}
  }
  data.default_site = cleanSite;
  data.sites = data.sites || {};
  data.sites[cleanSite] = { token, saved_at: new Date().toISOString() };
  writeFileSync(CREDS_PATH, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  chmodSync(CREDS_PATH, 0o600);
}

async function reqJson(creds, method, path, body) {
  const headers = {
    Authorization: `Bearer ${creds.token}`,
    Accept: 'application/json',
  };
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${creds.site}${API}${path}`, {
    method,
    headers,
    body: payload,
  }).catch(moved(creds.site));
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const msg = json?.message || json?.error || text || `HTTP ${res.status}`;
    const other = json ? null : otherAddress(creds.site, res.status, 'appbase-kb.mjs login');
    const err = new Fail(other || `${method} ${path} failed (${res.status}): ${msg}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

function splitSpacePath(spec) {
  const clean = spec.replace(/^\/+/, '');
  const idx = clean.indexOf('/');
  if (idx <= 0 || idx === clean.length - 1) {
    throw new Fail(`space/path の形式で指定してください（例: strategy/fy2026.md）: ${spec}`);
  }
  return { space: clean.slice(0, idx), docPath: clean.slice(idx + 1) };
}

function encodeDocPath(docPath) {
  return docPath.split('/').map(encodeURIComponent).join('/');
}

function tryLstat(p) {
  try {
    return lstatSync(p);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

function loadState(dir) {
  const realBase = realpathSync(dir);
  const p = ensureNoSymlinksAndInside(realBase, STATE_FILE);
  const st = tryLstat(p);
  if (!st) return { version: 1, files: {} };
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Fail(`状態ファイルが不正またはシンボリックリンクです: ${p}`);
  }
  try {
    const d = JSON.parse(readFileSync(p, 'utf8'));
    return { version: 1, files: d.files || {} };
  } catch {
    return { version: 1, files: {} };
  }
}

function saveState(dir, state) {
  const realBase = realpathSync(dir);
  const dest = ensureNoSymlinksAndInside(realBase, STATE_FILE);
  const tmpName = `${STATE_FILE}.tmp.${process.pid}.${Date.now()}`;
  const tmpPath = ensureNoSymlinksAndInside(realBase, tmpName);
  writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmpPath, dest);
}

function ensureNoSymlinksInAbsolutePath(absPath) {
  const { root } = parse(absPath);
  const rest = absPath.slice(root.length).split(sep).filter(Boolean);
  let cur = root;
  for (let i = 0; i < rest.length; i++) {
    cur = join(cur, rest[i]);
    // macOS standard top-level symlinks (/tmp -> /private/tmp, /var -> /private/var, /etc -> /private/etc)
    if (process.platform === 'darwin' && i === 0 && (cur === '/tmp' || cur === '/var' || cur === '/etc')) {
      continue;
    }
    const st = tryLstat(cur);
    if (st && st.isSymbolicLink()) {
      throw new Fail(`シンボリックリンクを検出したため拒否しました: ${cur}`);
    }
  }
}

function resolvePushContext(localFile, abs, key, docPath) {
  // 0. Check every component of abs BEFORE any state lookup or file read (R864-F2).
  ensureNoSymlinksInAbsolutePath(abs);

  // 1. Walk upward to locate an enclosing .appbase-kb.json whose relative path matches docPath (R864-F4).
  let cur = dirname(abs);
  const root = parse(cur).root;
  let matchingRootWithoutEntry = null;
  while (true) {
    const statePath = join(cur, STATE_FILE);
    const st = tryLstat(statePath);
    if (st) {
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Fail(`状態ファイルが不正またはシンボリックリンクです: ${statePath}`);
      }
      const rel = relative(cur, abs).split(sep).join('/');
      if (rel === docPath) {
        ensureNoSymlinksAndInside(cur, rel);
        const state = loadState(cur);
        if (state.files[key]) {
          return { stateDir: cur, state, tracked: state.files[key], canTrack: true };
        }
        if (!matchingRootWithoutEntry) {
          matchingRootWithoutEntry = { stateDir: cur, state };
        }
      }
    }
    if (cur === root) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (matchingRootWithoutEntry) {
    return {
      stateDir: matchingRootWithoutEntry.stateDir,
      state: matchingRootWithoutEntry.state,
      tracked: null,
      canTrack: true,
    };
  }

  // 2. If trailing segments match docPath (e.g. team/report.md -> hr/team/report.md), anchor sync root
  //    above those segments so subsequent pushes of the same file track rev cleanly (R863-F3).
  const segCount = docPath.split('/').length;
  let candidateRoot = abs;
  for (let i = 0; i < segCount; i++) {
    candidateRoot = dirname(candidateRoot);
  }
  const relFromCandidate = relative(candidateRoot, abs).split(sep).join('/');
  if (relFromCandidate === docPath) {
    ensureNoSymlinksAndInside(candidateRoot, relFromCandidate);
    return { stateDir: candidateRoot, state: loadState(candidateRoot), tracked: null, canTrack: true };
  }

  // 3. Standalone / aliased source file (e.g. draft.md -> hr/report.md): one-shot push, never saves
  //    tracking state under the destination filename so another file cannot inherit rev (R863-F1).
  return { stateDir: null, state: null, tracked: null, canTrack: false };
}

function ensureNoSymlinksAndInside(baseDir, relPath) {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\0')) {
    throw new Fail(`不正な相対パスです: ${relPath}`);
  }
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Fail(`ディレクトリ外を指すパスは拒否します: ${relPath}`);
  }
  const baseStat = tryLstat(baseDir);
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Fail(`同期先ディレクトリがシンボリックリンクまたは不正です: ${baseDir}`);
  }
  const realBase = realpathSync(baseDir);
  let cur = realBase;
  for (const part of parts) {
    cur = join(cur, part);
    const st = tryLstat(cur);
    if (st && st.isSymbolicLink()) {
      throw new Fail(`シンボリックリンクを検出したため拒否しました: ${relPath}`);
    }
  }
  const target = resolve(realBase, relPath);
  const rel = relative(realBase, target);
  if (rel.startsWith('..') || rel === '' || rel.includes(`..${sep}`)) {
    throw new Fail(`同期先ディレクトリ外への書き込みを拒否しました: ${relPath}`);
  }
  return target;
}

async function fetchFullDocument(creds, docId, rev, expectedSha) {
  const chunks = [];
  let offset = 0;
  while (true) {
    const slice = await reqJson(
      creds,
      'GET',
      `/content/${encodeURIComponent(docId)}/${rev}?offset=${offset}&limit=${PULL_CHUNK}`,
    );
    if (slice.doc_id !== docId || slice.rev !== rev) {
      throw new Fail(`範囲読み取り中に版が食い違いました（${docId} rev ${rev}）`);
    }
    chunks.push(Buffer.from(slice.text, 'utf8'));
    if (!slice.has_more) break;
    if (typeof slice.next_offset !== 'number' || slice.next_offset <= offset) {
      throw new Fail('範囲読み取りのオフセットが進みませんでした');
    }
    offset = slice.next_offset;
  }
  const full = Buffer.concat(chunks);
  const actualSha = sha256(full);
  if (expectedSha && actualSha !== expectedSha) {
    throw new Fail(`SHA-256 が一致しません（期待: ${expectedSha}, 実際: ${actualSha}）`);
  }
  return full;
}

async function cmdSpaces(creds) {
  const res = await reqJson(creds, 'GET', '/spaces');
  for (const s of res.spaces || []) {
    console.log(`${s.space_id}\t[${s.role}]\t${s.name}\t${s.description || ''}`);
  }
}

async function cmdTree(creds, pos, opts) {
  const space = pos[0];
  if (!space) throw new Fail('space を指定してください。');
  const qs = new URLSearchParams({ space });
  if (opts.prefix) qs.set('prefix', String(opts.prefix));
  if (opts.limit) qs.set('limit', String(opts.limit));
  const res = await reqJson(creds, 'GET', `/tree?${qs}`);
  for (const item of res.items || []) {
    console.log(`${item.path}\trev=${item.rev}\t${item.size_bytes}B\t[${item.freshness_status}]\t${item.title}`);
  }
}

async function cmdSearch(creds, opts) {
  const qs = new URLSearchParams();
  if (opts.q) qs.set('q', String(opts.q));
  if (opts.space) qs.set('space', String(opts.space));
  if (opts.tag) qs.set('tag', String(opts.tag));
  if (opts.limit) qs.set('limit', String(opts.limit));
  const res = await reqJson(creds, 'GET', `/search?${qs}`);
  for (const item of res.items || []) {
    console.log(`${item.space_id}/${item.path}\trev=${item.rev}\t${item.title}\t${item.summary || ''}`);
  }
}

async function cmdRead(creds, pos, opts) {
  if (!pos[0]) throw new Fail('space/path を指定してください。');
  const { space, docPath } = splitSpacePath(pos[0]);
  const res = await reqJson(creds, 'GET', `/docs/${encodeURIComponent(space)}/${encodeDocPath(docPath)}?inline=1`);
  const doc = res.doc || res;
  const inlineContent = typeof res.content === 'string' ? res.content : null;
  if (inlineContent !== null && !opts.offset && !opts.limit) {
    process.stdout.write(inlineContent);
    return;
  }
  if (opts.offset || opts.limit) {
    const qs = new URLSearchParams();
    if (opts.offset) qs.set('offset', String(opts.offset));
    if (opts.limit) qs.set('limit', String(opts.limit));
    const slice = await reqJson(creds, 'GET', `/content/${encodeURIComponent(doc.doc_id)}/${doc.rev}?${qs}`);
    process.stdout.write(slice.text);
    return;
  }
  const full = await fetchFullDocument(creds, doc.doc_id, doc.rev, doc.content_sha256);
  process.stdout.write(full);
}

async function cmdPush(creds, pos, opts) {
  const [localFile, target] = pos;
  if (!localFile || !target) throw new Fail('使い方: appbase-kb.mjs push <local-file> <space/path>');
  const { space, docPath } = splitSpacePath(target);
  const abs = resolve(localFile);
  const key = `${space}/${docPath}`;
  // Establish sync root and verify all symlink boundaries BEFORE reading the file (R863-F2).
  const { stateDir, state, tracked, canTrack } = resolvePushContext(localFile, abs, key, docPath);
  const st = tryLstat(abs);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Fail(`通常ファイルではありません: ${localFile}`);
  }
  const bytes = readFileSync(abs);
  if (bytes.byteLength > MAX_DOC_BYTES) {
    throw new Fail(`ファイルサイズが上限（10 MiB）を超えています: ${bytes.byteLength} bytes`);
  }
  // Validate UTF-8 and no NUL
  if (!isUtf8(bytes)) throw new Fail('UTF-8 として読めないファイルです。');
  if (bytes.includes(0)) throw new Fail('NUL バイトを含むファイルは保存できません。');

  const expectedDocId = tracked?.doc_id ?? null;
  const expectedRev = tracked?.rev ?? 0;

  let result;
  const inlinePayload = bytes.byteLength <= INLINE_MAX ? {
    content: new TextDecoder().decode(bytes),
    expected_doc_id: expectedDocId,
    expected_rev: expectedRev,
    source_ref: opts.source || undefined,
    commit_message: opts.message || undefined,
  } : null;
  if (inlinePayload && Buffer.byteLength(JSON.stringify(inlinePayload), 'utf8') <= MAX_JSON_BODY) {
    result = await reqJson(creds, 'PUT', `/docs/${encodeURIComponent(space)}/${encodeDocPath(docPath)}`, inlinePayload);
  } else {
    const sha = sha256(bytes);
    const reserved = await reqJson(creds, 'POST', '/uploads', {
      space,
      path: docPath,
      size_bytes: bytes.byteLength,
      content_sha256: sha,
      expected_doc_id: expectedDocId,
      expected_rev: expectedRev,
    });
    if (reserved.status === 'unchanged') {
      console.log(`unchanged ${space}/${docPath} (doc_id=${reserved.doc_id}, rev=${reserved.rev})`);
      return;
    }
    const isLocal = reserved.upload_url.startsWith('/') || reserved.upload_url.startsWith(creds.site);
    const putUrl = reserved.upload_url.startsWith('/') ? `${creds.site}${reserved.upload_url}` : reserved.upload_url;
    const putHeaders = {
      'Content-Type': 'text/markdown; charset=utf-8',
      ...(reserved.upload_headers || {}),
      ...(isLocal ? { Authorization: `Bearer ${creds.token}` } : {}),
    };
    const putRes = await fetch(putUrl, { method: 'PUT', headers: putHeaders, body: bytes });
    if (!putRes.ok) {
      throw new Fail(`本文アップロードに失敗しました（${putRes.status}）`);
    }
    result = await reqJson(creds, 'PUT', `/docs/${encodeURIComponent(space)}/${encodeDocPath(docPath)}`, {
      blob_id: reserved.blob_id,
      expected_doc_id: expectedDocId,
      expected_rev: expectedRev,
      source_ref: opts.source || undefined,
      commit_message: opts.message || undefined,
    });
  }
  const doc = result.doc || result;
  if (canTrack && stateDir && state) {
    state.files[key] = {
      doc_id: doc.doc_id,
      space,
      path: doc.path || docPath,
      rev: doc.rev,
      content_sha256: doc.content_sha256 || sha256(bytes),
    };
    saveState(stateDir, state);
  }
  console.log(`pushed ${space}/${doc.path || docPath} (doc_id=${doc.doc_id}, rev=${doc.rev})`);
}

async function cmdPull(creds, pos) {
  const [target, localDir] = pos;
  if (!target || !localDir) throw new Fail('使い方: appbase-kb.mjs pull <space[/prefix]> <local-dir>');
  const clean = target.replace(/^\/+/, '');
  const slash = clean.indexOf('/');
  const space = slash === -1 ? clean : clean.slice(0, slash);
  const prefix = slash === -1 ? '' : clean.slice(slash + 1);

  const absDir = resolve(localDir);
  const preStat = tryLstat(absDir);
  if (preStat && (preStat.isSymbolicLink() || !preStat.isDirectory())) {
    throw new Fail(`同期先ディレクトリがシンボリックリンクまたは不正です: ${localDir}`);
  }
  if (!preStat) {
    mkdirSync(absDir, { recursive: true });
  }
  const baseStat = tryLstat(absDir);
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Fail(`同期先ディレクトリが不正です: ${localDir}`);
  }

  // Fetch complete remote listing
  const remote = [];
  let after = '';
  while (true) {
    const qs = new URLSearchParams({ space, limit: '200' });
    if (prefix) qs.set('prefix', prefix);
    if (after) qs.set('after', after);
    const page = await reqJson(creds, 'GET', `/tree?${qs}`);
    remote.push(...(page.items || []));
    const next = page.next ?? page.next_after;
    if (!next) break;
    after = next;
  }

  // Pre-flight collision check (case-insensitive + Unicode NFC & NFD) before ANY write!
  const seenNfc = new Map();
  const seenNfd = new Map();
  for (const item of remote) {
    ensureNoSymlinksAndInside(absDir, item.path);
    const nfcKey = item.path.normalize('NFC').toLowerCase();
    const nfdKey = item.path.normalize('NFD').toLowerCase();
    if (seenNfc.has(nfcKey) || seenNfd.has(nfdKey)) {
      const other = seenNfc.get(nfcKey) || seenNfd.get(nfdKey);
      throw new Fail(`同期先で同じファイル名になる衝突を検出したため全体を停止しました: "${other}" と "${item.path}"`);
    }
    seenNfc.set(nfcKey, item.path);
    seenNfd.set(nfdKey, item.path);
  }

  const state = loadState(absDir);
  const skipped = [];
  const toFetch = [];
  const checkLocal = (item, key) => {
    const dest = ensureNoSymlinksAndInside(absDir, item.path);
    const tracked = state.files[key];
    if (tryLstat(dest)) {
      const curHash = sha256(readFileSync(dest));
      if (!tracked || tracked.doc_id !== item.doc_id || tracked.path !== item.path) {
        return { dest, skip: `${item.path} (未追跡の既存ファイルを保護)` };
      }
      if (curHash !== tracked.content_sha256) {
        return { dest, skip: `${item.path} (手元で変更された未送信原稿を保護)` };
      }
      if (tracked.rev === item.rev && curHash === item.content_sha256) {
        return { dest, unchanged: true };
      }
    }
    return { dest };
  };

  for (const item of remote) {
    const key = `${space}/${item.path}`;
    const local = checkLocal(item, key);
    if (local.skip) {
      skipped.push(local.skip);
      continue;
    }
    if (local.unchanged) continue;
    toFetch.push({ item, key });
  }

  let written = 0;
  let nextIdx = 0;
  const concurrency = Math.min(6, toFetch.length);
  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= toFetch.length) return;
      const { item, key } = toFetch[idx];
      const res = await reqJson(creds, 'GET', `/docs/${encodeURIComponent(space)}/${encodeDocPath(item.path)}?inline=1`);
      const doc = res.doc || res;
      const inlineContent = typeof res.content === 'string' ? res.content : null;
      let full;
      if (inlineContent !== null) {
        full = Buffer.from(inlineContent, 'utf8');
        if (sha256(full) !== doc.content_sha256) {
          throw new Fail(`SHA-256 不一致: ${item.path}`);
        }
      } else {
        full = await fetchFullDocument(creds, doc.doc_id, doc.rev, doc.content_sha256);
      }
      // Re-verify path safety and local draft state right before writing (no await between check and write).
      const local = checkLocal(item, key);
      if (local.skip) {
        skipped.push(local.skip);
        continue;
      }
      if (local.unchanged) continue;
      mkdirSync(dirname(local.dest), { recursive: true });
      writeFileSync(local.dest, full);
      state.files[key] = {
        doc_id: doc.doc_id,
        space,
        path: item.path,
        rev: doc.rev,
        content_sha256: doc.content_sha256,
      };
      written++;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  saveState(absDir, state);
  console.log(`pulled ${written} file(s) into ${absDir}`);
  if (skipped.length) {
    console.log('保護対象（上書きせず残しました）:');
    for (const s of skipped) console.log(`  - ${s}`);
  }
}

async function cmdLoginBrowser(siteRaw, opts) {
  const cleanSite = siteOrigin(siteRaw);
  const code = randomBytes(32).toString('hex');
  const codeHash = sha256(Buffer.from(code, 'utf8'));
  const label = String(opts.label || hostname() || 'cli').slice(0, 80);
  const scope = opts.scope === 'write' ? 'write' : 'read';
  const qs = new URLSearchParams({ code: codeHash, label, scope });
  if (opts['space-prefix']) qs.set('space_prefix', String(opts['space-prefix']));
  if (opts.days) qs.set('days', String(opts.days));
  const approveUrl = `${cleanSite}/#/knowledge-login?${qs.toString()}`;
  console.log('ブラウザで次の URL を開いて端末を承認してください:');
  console.log(approveUrl);

  const timeoutMs = Number(opts.timeout) > 0 ? Number(opts.timeout) * 1000 : 300_000;
  const pollMs = Number(opts['poll-ms']) > 0 ? Number(opts['poll-ms']) : 2000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${cleanSite}${API}/login/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ code }),
      redirect: 'error',
    }).catch(moved(cleanSite));
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (res.ok && json?.secret) {
      saveCreds(cleanSite, json.secret);
      console.log(`端末が承認されました。トークンを保存しました: ${CREDS_PATH}`);
      return;
    }
    if (res.status !== 404) {
      const other = json ? null : otherAddress(cleanSite, res.status, 'appbase-kb.mjs login');
      throw new Fail(other || `ログイン承認の交換に失敗しました（${res.status}）: ${json?.message || text}`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Fail('ブラウザでの承認が時間内に完了しませんでした。');
}

async function cmdUploadAsset(creds, pos) {
  const [localFile, space] = pos;
  if (!localFile || !space) throw new Fail('使い方: upload-asset <image-file> <space>');
  const abs = resolve(localFile);
  ensureNoSymlinksInAbsolutePath(abs);
  const st = tryLstat(abs);
  if (!st || !st.isFile()) throw new Fail(`画像ファイルが見つかりません: ${localFile}`);
  if (!st.size || st.size > MAX_ASSET_BYTES) {
    throw new Fail('添付画像は 1 バイト以上 2 MiB 以下にしてください。');
  }
  const ext = extname(abs).toLowerCase();
  const contentType = IMAGE_MIME[ext];
  if (!contentType) throw new Fail('添付画像は PNG / JPEG / WebP（.png / .jpg / .jpeg / .webp）のみ対応しています。');
  const buf = readFileSync(abs);
  if (!buf.byteLength || buf.byteLength > MAX_ASSET_BYTES) {
    throw new Fail('添付画像は 1 バイト以上 2 MiB 以下にしてください。');
  }
  const digest = sha256(buf);
  const reserved = await reqJson(creds, 'POST', '/assets/uploads', {
    space_id: space,
    content_type: contentType,
    size_bytes: buf.byteLength,
    content_sha256: digest,
  });
  const isLocalUpload = reserved.upload_url.startsWith('/');
  const uploadUrl = isLocalUpload ? `${creds.site}${reserved.upload_url}` : reserved.upload_url;
  const headers = { 'Content-Type': contentType, ...(reserved.upload_headers || {}) };
  if (isLocalUpload) headers.Authorization = `Bearer ${creds.token}`;
  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers,
    body: buf,
    redirect: 'error',
  });
  if (!putRes.ok) throw new Fail(`画像のアップロードに失敗しました（${putRes.status}）`);
  const committed = await reqJson(creds, 'POST', '/assets/commit', {
    space_id: space,
    asset_id: reserved.asset_id,
  });
  const assetId = committed.asset?.asset_id || reserved.asset_id;
  const alt = (basename(abs, ext) || 'image').replace(/[\[\]\r\n]/g, '_');
  console.log(`![${alt}](kb-asset://${assetId})`);
}

async function main() {
  const { pos, opts } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  const rest = pos.slice(1);
  if (!cmd || cmd === 'help' || opts.help) {
    console.log('使い方: appbase-kb.mjs <login|spaces|tree|search|read|push|pull|upload-asset> ...');
    return;
  }
  if (cmd === 'login') {
    if (opts.token) {
      saveCreds(rest[0], opts.token);
      console.log(`トークンを保存しました: ${CREDS_PATH}`);
    } else {
      await cmdLoginBrowser(rest[0], opts);
    }
    return;
  }
  const creds = loadCreds(opts.site);
  if (cmd === 'spaces') await cmdSpaces(creds);
  else if (cmd === 'tree') await cmdTree(creds, rest, opts);
  else if (cmd === 'search') await cmdSearch(creds, opts);
  else if (cmd === 'read') await cmdRead(creds, rest, opts);
  else if (cmd === 'push') await cmdPush(creds, rest, opts);
  else if (cmd === 'pull') await cmdPull(creds, rest);
  else if (cmd === 'upload-asset') await cmdUploadAsset(creds, rest);
  else throw new Fail(`不明なコマンドです: ${cmd}`);
}

main().catch((e) => {
  console.error(e instanceof Fail ? e.message : String(e));
  process.exit(1);
});
