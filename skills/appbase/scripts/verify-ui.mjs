// Pre-publish headless browser UI verification for AppBase apps (docs/design/ui-auto-verify.md).
// Node.js 20+ standard modules only, no external npm packages.
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';

// Same CSP as engine/crates/runtime/src/security.rs (APP_CSP).
export const APP_CSP =
  "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; frame-src 'none'; worker-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'";

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};

const READ_POST_RE = /^entities\/[^/]+\/(?:search|query|summaries\/[^/]+)$/;

// ---- Minimal YAML parser for AppSpec subset -----------------------------------------------
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i++; continue; }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevel(text, sep) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      cur += c;
      if (c === '\\' && quote === '"') { cur += text[++i] ?? ''; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '[' || c === '{') { depth++; cur += c; continue; }
    if (c === ']' || c === '}') { depth = Math.max(0, depth - 1); cur += c; continue; }
    if (c === sep && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\(["\\ntr])/g, (_, ch) => ({ n: '\n', t: '\t', r: '\r' }[ch] ?? ch)) : inner.replace(/''/g, "'");
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map(parseScalar);
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const pair of splitTopLevel(inner, ',')) {
      const idx = pair.indexOf(':');
      if (idx > 0) obj[pair.slice(0, idx).trim()] = parseScalar(pair.slice(idx + 1));
    }
    return obj;
  }
  return s;
}

export function parseSimpleYaml(text) {
  const lines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((raw) => {
      const cleaned = stripComment(raw);
      const trimmed = cleaned.trim();
      if (!trimmed) return null;
      const indent = cleaned.length - cleaned.trimStart().length;
      return { indent, text: trimmed };
    })
    .filter(Boolean);

  let pos = 0;
  function parseBlock(minIndent) {
    if (pos >= lines.length) return null;
    if (lines[pos].text.startsWith('- ') || lines[pos].text === '-') {
      return parseList(lines[pos].indent);
    }
    return parseMap(minIndent);
  }

  function parseList(listIndent) {
    const arr = [];
    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent < listIndent) break;
      if (cur.indent !== listIndent || !(cur.text.startsWith('- ') || cur.text === '-')) break;
      const rest = cur.text === '-' ? '' : cur.text.slice(2).trim();
      pos++;
      if (!rest) {
        arr.push(pos < lines.length && lines[pos].indent > listIndent ? parseBlock(lines[pos].indent) : null);
        continue;
      }
      if (rest.startsWith('{') || rest.startsWith('[') || rest.startsWith('"') || rest.startsWith("'")) {
        arr.push(parseScalar(rest));
        continue;
      }
      const colon = rest.indexOf(':');
      if (colon > 0 && (colon === rest.length - 1 || rest[colon + 1] === ' ')) {
        const obj = {};
        const key = rest.slice(0, colon).trim();
        const val = rest.slice(colon + 1).trim();
        if (val) obj[key] = parseScalar(val);
        else obj[key] = pos < lines.length && lines[pos].indent > listIndent + 2 ? parseBlock(lines[pos].indent) : null;
        while (pos < lines.length && lines[pos].indent > listIndent) {
          const itemLine = lines[pos];
          const c = itemLine.text.indexOf(':');
          if (c <= 0) { pos++; continue; }
          const k = itemLine.text.slice(0, c).trim();
          const v = itemLine.text.slice(c + 1).trim();
          pos++;
          if (v) obj[k] = parseScalar(v);
          else obj[k] = pos < lines.length && lines[pos].indent > itemLine.indent ? parseBlock(lines[pos].indent) : null;
        }
        arr.push(obj);
      } else {
        arr.push(parseScalar(rest));
      }
    }
    return arr;
  }

  function parseMap(mapIndent) {
    const obj = {};
    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent < mapIndent) break;
      if (cur.indent > mapIndent) { pos++; continue; }
      if (cur.text.startsWith('- ') || cur.text === '-') break;
      const colon = cur.text.indexOf(':');
      if (colon <= 0) { pos++; continue; }
      const key = cur.text.slice(0, colon).trim();
      const rest = cur.text.slice(colon + 1).trim();
      pos++;
      if (rest) {
        obj[key] = parseScalar(rest);
      } else if (pos < lines.length && lines[pos].indent > cur.indent) {
        obj[key] = parseBlock(lines[pos].indent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }

  return lines.length ? parseBlock(lines[0].indent) : {};
}

// ---- Load AppSpec -------------------------------------------------------------------------
export function loadSpec(appDir) {
  const specDir = join(appDir, 'spec');
  const appPath = join(specDir, 'app.yaml');
  if (!existsSync(appPath)) throw new Error(`spec/app.yaml が見つかりません: ${appPath}`);
  const app = parseSimpleYaml(readFileSync(appPath, 'utf8')) || {};

  const roles = Array.isArray(app.roles) && app.roles.length
    ? app.roles.map((r) => (typeof r === 'string' ? { id: r, name: r } : { id: String(r.id), name: String(r.name || r.id) }))
    : [{ id: 'member', name: 'メンバー' }];

  const screens = Array.isArray(app.screens) && app.screens.length
    ? app.screens.map((s, idx) => ({
        id: String(s.id),
        name: String(s.name || s.id),
        path: idx === 0 ? '/' : `/${s.id}/`,
      }))
    : [{ id: 'main', name: String(app.name || app.id || 'App'), path: '/' }];

  const entities = {};
  const entDir = join(specDir, 'entities');
  if (existsSync(entDir)) {
    for (const file of readdirSync(entDir).sort()) {
      if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue;
      const parsed = parseSimpleYaml(readFileSync(join(entDir, file), 'utf8'));
      if (parsed && parsed.id) entities[String(parsed.id)] = parsed;
    }
  }

  const commands = {};
  const cmdDir = join(specDir, 'commands');
  if (existsSync(cmdDir)) {
    for (const file of readdirSync(cmdDir).sort()) {
      if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue;
      const parsed = parseSimpleYaml(readFileSync(join(cmdDir, file), 'utf8'));
      if (parsed && parsed.id) commands[String(parsed.id)] = parsed;
    }
  }

  return {
    id: String(app.id || 'app'),
    name: String(app.name || app.id || 'App'),
    icon: typeof app.icon === 'string' ? app.icon : null,
    roles,
    screens,
    entities,
    commands,
  };
}

// ---- Deterministic mock data from AppSpec -------------------------------------------------
function sampleValue(field, idx, ownerUserId, refIds) {
  const type = String(field.type || 'text');
  switch (type) {
    case 'text':
      return `${field.name || field.id}サンプル${idx + 1}`;
    case 'number': {
      const min = typeof field.min === 'number' ? field.min : 1;
      const step = typeof field.step === 'number' && field.step > 0 ? field.step : 1;
      return min + step * (idx + 1) * 10;
    }
    case 'boolean':
      return idx % 2 === 0;
    case 'date':
      return `2026-12-${String(10 + idx).padStart(2, '0')}`;
    case 'datetime':
      return `2026-12-${String(10 + idx).padStart(2, '0')}T09:30`;
    case 'time':
      return `${String(9 + idx).padStart(2, '0')}:30`;
    case 'select': {
      const opts = Array.isArray(field.options) ? field.options : [];
      if (!opts.length) return `option_${idx + 1}`;
      const chosen = opts[idx % opts.length];
      return typeof chosen === 'object' && chosen !== null ? String(chosen.id ?? chosen.value ?? chosen.name ?? '') : String(chosen);
    }
    case 'user':
      return ownerUserId;
    case 'reference': {
      const target = String(field.entity || '');
      return refIds[target]?.[0] || `rec-${target || 'ref'}-1`;
    }
    case 'file':
      return null;
    default:
      return `${field.id}-${idx + 1}`;
  }
}

function buildSampleRecords(spec, currentUserId) {
  const refIds = {};
  for (const entId of Object.keys(spec.entities)) {
    refIds[entId] = [`rec-${entId}-1`, `rec-${entId}-2`];
  }
  const byEntity = {};
  for (const [entId, ent] of Object.entries(spec.entities)) {
    const states = Array.isArray(ent.states?.values)
      ? ent.states.values.map((v) => (typeof v === 'string' ? v : String(v.id)))
      : [];
    const initialState = ent.states?.initial ? String(ent.states.initial) : states[0];
    const fields = Array.isArray(ent.fields) ? ent.fields : [];
    const rows = [0, 1].map((idx) => {
      const rec = {
        id: refIds[entId][idx],
        revision: 1,
        created_at: `2026-12-10T0${9 + idx}:00:00Z`,
        updated_at: `2026-12-10T0${9 + idx}:00:00Z`,
      };
      if (states.length) {
        rec.state = idx === 0 ? initialState : states[Math.min(1, states.length - 1)];
      }
      for (const f of fields) {
        if (!f || !f.id) continue;
        rec[String(f.id)] = sampleValue(f, idx, currentUserId, refIds);
      }
      if (ent.owner_field) rec[String(ent.owner_field)] = currentUserId;
      return rec;
    });
    byEntity[entId] = rows;
  }
  return byEntity;
}

function matchesWhere(record, filters) {
  if (!Array.isArray(filters) || !filters.length) return true;
  for (const f of filters) {
    if (!f || typeof f.field !== 'string') continue;
    const v = record[f.field];
    switch (f.op) {
      case 'eq': if (v !== f.value) return false; break;
      case 'ne': if (v === f.value) return false; break;
      case 'in': if (!Array.isArray(f.value) || !f.value.includes(v)) return false; break;
      case 'contains': if (typeof v !== 'string' || !v.includes(String(f.value ?? ''))) return false; break;
      case 'gt': if (!(v > f.value)) return false; break;
      case 'gte': if (!(v >= f.value)) return false; break;
      case 'lt': if (!(v < f.value)) return false; break;
      case 'lte': if (!(v <= f.value)) return false; break;
      default: break;
    }
  }
  return true;
}

// ---- AppSpec-driven mock HTTP server ------------------------------------------------------
export async function startMockServer(appDir, spec) {
  const distDir = resolve(appDir, 'ui', 'dist');
  if (!existsSync(distDir)) throw new Error(`ビルド済みの ui/dist が見つかりません。先に npm run build を実行してください: ${distDir}`);

  const state = {
    role: spec.roles[0],
    mode: 'sample', // 'sample' | 'empty'
    writes: [],
  };

  function currentUser() {
    return `verify_${state.role.id}`;
  }
  function members() {
    return spec.roles.map((r) => ({
      id: `verify_${r.id}`,
      name: `${r.name}（検証用）`,
      roles: [r.id],
      attributes: {},
    }));
  }
  function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }
  function readBody(req) {
    return new Promise((resolveBody) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolveBody(text ? JSON.parse(text) : {}); } catch { resolveBody({}); }
      });
      req.on('error', () => resolveBody({}));
    });
  }
  function serveFile(res, filePath, isIcon = false) {
    const ext = extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': isIcon
        ? "default-src 'none'; style-src 'unsafe-inline'; sandbox"
        : APP_CSP,
    };
    res.writeHead(200, headers);
    res.end(readFileSync(filePath));
  }

  const server = createServer(async (req, res) => {
    try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/_icon') {
      if (spec.icon) {
        const iconPath = resolve(distDir, spec.icon);
        if (iconPath.startsWith(distDir) && existsSync(iconPath) && statSync(iconPath).isFile()) {
          return serveFile(res, iconPath, true);
        }
      }
      res.writeHead(404);
      res.end();
      return;
    }

    if (pathname.startsWith('/api/')) {
      const apiPath = pathname.slice(5);
      const isRead = method === 'GET' || (method === 'POST' && READ_POST_RE.test(apiPath));
      if (!isRead) {
        state.writes.push({ method, path: pathname });
      }
      const recordsByEntity = state.mode === 'empty' ? {} : buildSampleRecords(spec, currentUser());

      if (method === 'GET' && apiPath === 'me') {
        return sendJson(res, 200, {
          user: currentUser(),
          name: `${state.role.name}（検証用）`,
          roles: [state.role.id],
          app: { id: spec.id, name: spec.name, env: 'staging' },
          screens: spec.screens,
          attributes: {},
        });
      }
      if (method === 'GET' && apiPath === 'users') {
        return sendJson(res, 200, members().map(({ id, name, roles }) => ({ id, name, roles })));
      }
      if (method === 'GET' && apiPath === 'people') {
        return sendJson(res, 200, { people: members(), next: null });
      }
      if (method === 'GET' && apiPath.startsWith('people/')) {
        const pid = decodeURIComponent(apiPath.slice('people/'.length));
        const found = members().find((m) => m.id === pid);
        return found ? sendJson(res, 200, found) : sendJson(res, 404, { error: 'not_found', message: '見つかりません' });
      }
      if (method === 'GET' && apiPath === 'user-attributes') {
        return sendJson(res, 200, { attributes: [] });
      }
      if (method === 'GET' && apiPath === 'properties') {
        return sendJson(res, 200, {});
      }
      if (method === 'GET' && apiPath === 'notifications') {
        return sendJson(res, 200, { notifications: [] });
      }
      if (method === 'POST' && apiPath === 'notifications/read') {
        return sendJson(res, 200, { read: 0 });
      }
      if (method === 'POST' && apiPath === 'logout') {
        return sendJson(res, 200, { ok: true });
      }

      // Entity routes
      const queryMatch = /^entities\/([^/]+)\/query$/.exec(apiPath);
      if (method === 'POST' && queryMatch) {
        const entId = decodeURIComponent(queryMatch[1]);
        if (!spec.entities[entId]) return sendJson(res, 404, { error: 'not_found', message: `unknown entity: ${entId}` });
        const body = await readBody(req);
        const all = (recordsByEntity[entId] || []).filter((r) => matchesWhere(r, body.where));
        const limit = typeof body.limit === 'number' && body.limit > 0 ? body.limit : 100;
        const out = { records: all.slice(0, limit), next: null };
        if (body.count || body.offset !== undefined) out.total = { value: all.length, exact: true };
        return sendJson(res, 200, out);
      }
      const searchMatch = /^entities\/([^/]+)\/search$/.exec(apiPath);
      if (method === 'POST' && searchMatch) {
        const entId = decodeURIComponent(searchMatch[1]);
        if (!spec.entities[entId]) return sendJson(res, 404, { error: 'not_found', message: `unknown entity: ${entId}` });
        return sendJson(res, 200, { records: recordsByEntity[entId] || [], next: null, mode: 'contains' });
      }
      const summaryMatch = /^entities\/([^/]+)\/summaries\/([^/]+)$/.exec(apiPath);
      if (method === 'POST' && summaryMatch) {
        const entId = decodeURIComponent(summaryMatch[1]);
        if (!spec.entities[entId]) return sendJson(res, 404, { error: 'not_found', message: `unknown entity: ${entId}` });
        return sendJson(res, 200, { rows: [] });
      }
      const histMatch = /^entities\/([^/]+)\/([^/]+)\/history$/.exec(apiPath);
      if (method === 'GET' && histMatch) {
        const entId = decodeURIComponent(histMatch[1]);
        if (!spec.entities[entId]) return sendJson(res, 404, { error: 'not_found', message: `unknown entity: ${entId}` });
        return sendJson(res, 200, {
          history: [{ revision: 1, action: 'create', actor: currentUser(), state: null, at: '2026-12-10T09:00:00Z' }],
        });
      }
      const getOneMatch = /^entities\/([^/]+)\/([^/]+)$/.exec(apiPath);
      if (method === 'GET' && getOneMatch) {
        const entId = decodeURIComponent(getOneMatch[1]);
        const recId = decodeURIComponent(getOneMatch[2]);
        if (!spec.entities[entId]) return sendJson(res, 404, { error: 'not_found', message: `unknown entity: ${entId}` });
        const found = (recordsByEntity[entId] || []).find((r) => r.id === recId) || (recordsByEntity[entId] || [])[0];
        return found ? sendJson(res, 200, found) : sendJson(res, 404, { error: 'not_found', message: '見つかりません' });
      }
      const createMatch = /^entities\/([^/]+)$/.exec(apiPath);
      if (method === 'POST' && createMatch) {
        const entId = decodeURIComponent(createMatch[1]);
        if (!spec.entities[entId]) return sendJson(res, 404, { error: 'not_found', message: `unknown entity: ${entId}` });
        const body = await readBody(req);
        return sendJson(res, 201, {
          id: `rec-${entId}-new`,
          revision: 1,
          created_at: '2026-12-10T10:00:00Z',
          updated_at: '2026-12-10T10:00:00Z',
          ...(body.data || {}),
        });
      }
      const updateMatch = /^entities\/([^/]+)\/([^/]+)$/.exec(apiPath);
      if (method === 'PATCH' && updateMatch) {
        const entId = decodeURIComponent(updateMatch[1]);
        const recId = decodeURIComponent(updateMatch[2]);
        if (!spec.entities[entId]) return sendJson(res, 404, { error: 'not_found', message: `unknown entity: ${entId}` });
        const body = await readBody(req);
        return sendJson(res, 200, {
          id: recId,
          revision: (body.expectedRevision || 1) + 1,
          created_at: '2026-12-10T09:00:00Z',
          updated_at: '2026-12-10T10:00:00Z',
          ...(body.data || {}),
        });
      }
      const cmdMatch = /^commands\/([^/]+)$/.exec(apiPath);
      if (method === 'POST' && cmdMatch) {
        const cmdId = decodeURIComponent(cmdMatch[1]);
        if (!spec.commands[cmdId]) return sendJson(res, 404, { error: 'not_found', message: `unknown command: ${cmdId}` });
        return sendJson(res, 200, {
          id: `rec-cmd-1`,
          revision: 2,
          created_at: '2026-12-10T09:00:00Z',
          updated_at: '2026-12-10T10:00:00Z',
        });
      }
      const connMatch = /^connections\/([^/]+)\/request$/.exec(apiPath);
      if (method === 'POST' && connMatch) {
        // Never touch outside APIs during verification.
        return sendJson(res, 200, { status: 200, body: '{}' });
      }
      return sendJson(res, 404, { error: 'not_found', message: `unknown api path: ${pathname}` });
    }

    // Static assets & SPA fallback under ui/dist
    const safeRel = normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '').replace(/^\/+/, '');
    const candidate = resolve(distDir, safeRel);
    if (candidate.startsWith(distDir) && existsSync(candidate) && statSync(candidate).isFile()) {
      return serveFile(res, candidate);
    }
    // Check screen index.html fallback
    for (const s of spec.screens) {
      if (s.path !== '/' && pathname.startsWith(s.path)) {
        const screenIndex = resolve(distDir, s.id, 'index.html');
        if (existsSync(screenIndex)) return serveFile(res, screenIndex);
      }
    }
    const rootIndex = resolve(distDir, 'index.html');
    if (existsSync(rootIndex)) return serveFile(res, rootIndex);
    res.writeHead(404);
    res.end('not found');
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err?.message || err));
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = server.address().port;
  return {
    origin: `http://127.0.0.1:${port}`,
    setContext(role, mode) {
      state.role = role;
      state.mode = mode;
      state.writes = [];
    },
    getWrites() {
      return [...state.writes];
    },
    close() {
      return new Promise((r) => server.close(() => r()));
    },
  };
}

// ---- Headless browser discovery (zero external packages) ----------------------------------
export function findBrowser() {
  if (process.env.APPBASE_BROWSER) {
    return existsSync(process.env.APPBASE_BROWSER) ? process.env.APPBASE_BROWSER : null;
  }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  // Playwright browser cache fallback (macOS / Linux)
  for (const base of [join(homedir(), 'Library', 'Caches', 'ms-playwright'), join(homedir(), '.cache', 'ms-playwright')]) {
    if (!existsSync(base)) continue;
    const dirs = readdirSync(base).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      const macBins = [
        join(base, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        join(base, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(base, d, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(base, d, 'chrome-linux', 'chrome'),
      ];
      for (const b of macBins) {
        if (existsSync(b)) return b;
      }
    }
  }
  return null;
}

// ---- Minimal RFC 6455 WebSocket fallback for Node 20 without global WebSocket -------------
function openWs(wsUrl) {
  if (typeof globalThis.WebSocket === 'function') {
    return new Promise((resolveWs, rejectWs) => {
      const ws = new globalThis.WebSocket(wsUrl);
      const listeners = new Set();
      ws.addEventListener('open', () => resolveWs({
        send: (txt) => ws.send(txt),
        onMessage: (fn) => listeners.add(fn),
        close: () => { try { ws.close(); } catch { /* ignore */ } },
      }));
      ws.addEventListener('message', (ev) => {
        const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
        for (const fn of listeners) fn(text);
      });
      ws.addEventListener('error', (err) => rejectWs(new Error(`CDP WebSocket error: ${err?.message || 'failed'}`)));
    });
  }

  // Fallback for Node 20 where global WebSocket is absent (localhost CDP only).
  return new Promise((resolveWs, rejectWs) => {
    const u = new URL(wsUrl);
    const sock = netConnect({ host: u.hostname, port: Number(u.port) });
    const key = randomBytes(16).toString('base64');
    const expected = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const listeners = new Set();
    let upgraded = false;
    let buf = Buffer.alloc(0);

    sock.on('connect', () => {
      sock.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
        `Host: ${u.host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    sock.on('error', rejectWs);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = buf.slice(0, end).toString('utf8');
        buf = buf.slice(end + 4);
        if (!head.includes(expected)) {
          sock.destroy();
          return rejectWs(new Error('CDP WebSocket handshake failed'));
        }
        upgraded = true;
        resolveWs({
          send(text) {
            const payload = Buffer.from(text, 'utf8');
            const mask = randomBytes(4);
            let header;
            if (payload.length < 126) {
              header = Buffer.from([0x81, 0x80 | payload.length]);
            } else if (payload.length < 65536) {
              header = Buffer.alloc(4);
              header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2);
            } else {
              header = Buffer.alloc(10);
              header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
            }
            const masked = Buffer.alloc(payload.length);
            for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
            sock.write(Buffer.concat([header, mask, masked]));
          },
          onMessage: (fn) => listeners.add(fn),
          close: () => { try { sock.end(); sock.destroy(); } catch { /* ignore */ } },
        });
      }
      // Decode server frames (unmasked)
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2); off = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2)); off = 10;
        }
        if (buf.length < off + len) break;
        const payload = buf.slice(off, off + len);
        buf = buf.slice(off + len);
        if (opcode === 1) {
          const text = payload.toString('utf8');
          for (const fn of listeners) fn(text);
        }
      }
    });
  });
}

async function launchBrowser(browserPath) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'appbase-verify-ui-'));
  const proc = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--disable-crash-reporter',
    '--no-crash-upload',
    '--use-mock-keychain',
    '--password-store=basic',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--no-proxy-server',
    '--mute-audio',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XDG_CONFIG_HOME: userDataDir, XDG_CACHE_HOME: userDataDir },
  });

  const wsBrowserUrl = await new Promise((resolveUrl, rejectUrl) => {
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      rejectUrl(new Error(`ヘッドレスブラウザの起動が時間切れになりました: ${stderr.slice(-400)}`));
    }, 15_000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`ヘッドレスブラウザが終了しました（code=${code}）: ${stderr.slice(-400)}`));
    });
  });

  const port = new URL(wsBrowserUrl).port;
  const targetsRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pageTarget) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    rmSync(userDataDir, { recursive: true, force: true });
    throw new Error('ヘッドレスブラウザのページターゲットを取得できませんでした');
  }

  const ws = await openWs(pageTarget.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();
  const eventHandlers = new Map();
  ws.onMessage((raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res, reject: rej, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
      else res(msg.result);
    } else if (msg.method && eventHandlers.has(msg.method)) {
      for (const fn of eventHandlers.get(msg.method)) fn(msg.params || {});
    }
  });

  function send(method, params = {}, timeoutMs = 10_000) {
    return new Promise((res, rej) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve: res, reject: rej, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  function on(method, fn) {
    if (!eventHandlers.has(method)) eventHandlers.set(method, new Set());
    eventHandlers.get(method).add(fn);
    return () => eventHandlers.get(method)?.delete(fn);
  }

  return {
    send,
    on,
    async close() {
      ws.close();
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      await new Promise((r) => {
        const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } r(); }, 2000);
        proc.once('exit', () => { clearTimeout(t); r(); });
      });
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

// ---- Run 6-point verification -------------------------------------------------------------
async function runCase(cdp, mock, { screen, role, mode, viewport, shotsDir }) {
  mock.setContext(role, mode);
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const pendingReqUrls = new Map();

  const offConsole = cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      consoleErrors.push(text);
    }
  });
  const offLog = cdp.on('Log.entryAdded', (p) => {
    if (p.entry?.level === 'error') {
      consoleErrors.push(p.entry.text || 'log error');
    }
  });
  const offExc = cdp.on('Runtime.exceptionThrown', (p) => {
    const d = p.exceptionDetails || {};
    const msg = d.exception?.description || d.text || 'uncaught exception';
    pageErrors.push(msg);
  });
  const offReq = cdp.on('Network.requestWillBeSent', (p) => {
    pendingReqUrls.set(p.requestId, p.request?.url || '');
  });
  const offResp = cdp.on('Network.responseReceived', (p) => {
    const status = p.response?.status ?? 0;
    const url = p.response?.url || '';
    if (status >= 400 && !url.endsWith('/_icon')) {
      failedRequests.push({ url, status });
    }
  });
  const offFail = cdp.on('Network.loadingFailed', (p) => {
    if (p.canceled) return;
    const url = pendingReqUrls.get(p.requestId) || '';
    if (url.endsWith('/_icon')) return;
    failedRequests.push({ url, error: p.errorText || 'loading_failed' });
  });

  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: viewport.mobile,
    });
    await cdp.send('Network.clearBrowserCache');

    const loadDone = new Promise((res) => {
      const off = cdp.on('Page.loadEventFired', () => { off(); res(); });
      setTimeout(() => { off(); res(); }, 8000);
    });
    const targetUrl = `${mock.origin}${screen.path}`;
    await cdp.send('Page.navigate', { url: targetUrl });
    await loadDone;
    // Allow React effects & initial API calls to settle.
    await new Promise((r) => setTimeout(r, 700));

    const evalRes = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const bodyText = (document.body?.innerText || '').trim();
        const root = document.getElementById('root') || document.body;
        const childCount = root ? root.childElementCount : 0;
        const doc = document.documentElement;
        const overflowPx = Math.max(0, Math.round((doc?.scrollWidth || 0) - (doc?.clientWidth || 0)));
        const csp = Array.isArray(window.__appbaseVerifyCsp) ? window.__appbaseVerifyCsp : [];
        return {
          rendered: bodyText.length > 0 && childCount > 0,
          textSample: bodyText.slice(0, 120),
          childCount,
          overflowPx,
          cspViolations: csp,
        };
      })()`,
    });
    const dom = evalRes?.result?.value || { rendered: false, textSample: '', childCount: 0, overflowPx: 0, cspViolations: [] };
    const initialWrites = mock.getWrites();

    let shotPath = null;
    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const fileName = `${screen.id}-${role.id}-${mode}-${viewport.name}.png`;
      shotPath = join(shotsDir, fileName);
      writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    }

    const checks = {
      rendered: dom.rendered ? 'pass' : 'fail',
      console_and_exceptions: consoleErrors.length === 0 && pageErrors.length === 0 ? 'pass' : 'fail',
      network_and_csp: failedRequests.length === 0 && dom.cspViolations.length === 0 ? 'pass' : 'fail',
      no_initial_writes: initialWrites.length === 0 ? 'pass' : 'fail',
      layout: dom.overflowPx <= 2 ? 'pass' : 'warn',
    };
    const status = Object.values(checks).includes('fail') ? 'fail' : 'pass';
    return {
      screen: screen.id,
      role: role.id,
      mode,
      viewport: viewport.name,
      status,
      checks,
      details: {
        text_sample: dom.textSample,
        console_errors: consoleErrors,
        page_errors: pageErrors,
        failed_requests: failedRequests,
        csp_violations: dom.cspViolations,
        initial_writes: initialWrites,
        horizontal_overflow_px: dom.overflowPx,
        screenshot: shotPath,
      },
    };
  } finally {
    offConsole();
    offLog();
    offExc();
    offReq();
    offResp();
    offFail();
  }
}

export async function verifyUi(appDir, options = {}) {
  const dir = resolve(appDir || '.');
  const spec = loadSpec(dir);
  const browserPath = findBrowser();
  if (!browserPath) {
    return {
      status: 'untested',
      reason: 'browser_not_found',
      message: 'Chrome / Chromium が見つからないため画面自動検証をスキップしました（公開は続行できます）。Google Chrome または Chromium を導入すると自動検証が有効になります。',
      app: { id: spec.id, name: spec.name },
      cases: [],
    };
  }

  const roles = options.role
    ? spec.roles.filter((r) => r.id === options.role)
    : spec.roles;
  if (!roles.length) {
    throw new Error(`指定された役割が spec/app.yaml にありません: ${options.role}`);
  }

  const desktop = { name: 'desktop', width: 1280, height: 800, mobile: false };
  const mobile = { name: 'mobile', width: 390, height: 844, mobile: true };
  const plan = [];
  for (const screen of spec.screens) {
    for (const role of roles) {
      plan.push({ screen, role, mode: 'sample', viewport: desktop });
    }
    plan.push({ screen, role: roles[0], mode: 'empty', viewport: desktop });
    plan.push({ screen, role: roles[0], mode: 'sample', viewport: mobile });
  }

  const mock = await startMockServer(dir, spec);
  let cdp;
  try {
    cdp = await launchBrowser(browserPath);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__appbaseVerifyCsp = [];
        window.addEventListener('securitypolicyviolation', (e) => {
          window.__appbaseVerifyCsp.push({
            directive: e.violatedDirective || e.effectiveDirective || '',
            blocked_uri: e.blockedURI || '',
          });
        });`,
    });

    const cases = [];
    for (const item of plan) {
      cases.push(await runCase(cdp, mock, { ...item, shotsDir: options.shots || null }));
    }
    const failed = cases.filter((c) => c.status === 'fail').length;
    const warnings = cases.filter((c) => c.checks.layout === 'warn').length;
    return {
      status: failed > 0 ? 'fail' : 'pass',
      app: { id: spec.id, name: spec.name },
      browser: browserPath,
      summary: { total: cases.length, passed: cases.length - failed, failed, layout_warnings: warnings },
      cases,
    };
  } finally {
    if (cdp) await cdp.close();
    await mock.close();
  }
}

export function formatReport(report) {
  if (report.status === 'untested') {
    return `画面自動検証: 未実行（${report.message}）`;
  }
  const lines = [
    `画面自動検証: ${report.status === 'pass' ? '合格' : '不合格'}（アプリ: ${report.app.name} / ${report.app.id}、全 ${report.summary.total} ケース中 合格 ${report.summary.passed}・不合格 ${report.summary.failed}・レイアウト注意 ${report.summary.layout_warnings}）`,
  ];
  for (const c of report.cases) {
    const mark = c.status === 'pass' ? (c.checks.layout === 'warn' ? 'WARN' : 'PASS') : 'FAIL';
    lines.push(`  [${mark}] screen=${c.screen} role=${c.role} data=${c.mode} view=${c.viewport}`);
    if (c.checks.rendered === 'fail') lines.push('    - 描画確認: 画面が空です（白画面または描画未完了）');
    for (const e of c.details.console_errors) lines.push(`    - Console エラー: ${e}`);
    for (const e of c.details.page_errors) lines.push(`    - 例外: ${e}`);
    for (const r of c.details.failed_requests) lines.push(`    - 通信失敗: ${r.url} (${r.status ?? r.error})`);
    for (const v of c.details.csp_violations) lines.push(`    - CSP 違反: ${v.directive} (${v.blocked_uri || 'inline'})`);
    for (const w of c.details.initial_writes) lines.push(`    - 初回表示の書き込み: ${w.method} ${w.path}`);
    if (c.checks.layout === 'warn') lines.push(`    - レイアウト注意: 横はみ出し ${c.details.horizontal_overflow_px}px`);
    if (c.details.screenshot) lines.push(`    - スクリーンショット: ${c.details.screenshot}`);
  }
  return lines.join('\n');
}
