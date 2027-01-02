// appbase.mjs against a local server that follows references/api.md (no AppBase cloud, no S3).
//   PLUGIN_DIR=<built plugin> node --test plugin/test/appbase.test.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const plugin = process.env.PLUGIN_DIR;
assert(plugin, 'PLUGIN_DIR (the output of scripts/build-plugin.sh) is required');
const script = join(plugin, 'skills/appbase/scripts/appbase.mjs');
const run = promisify(execFile);
const sha = (data) => createHash('sha256').update(data).digest('hex');
const TOKEN = 'tok_' + 'x'.repeat(40);
// The plugin update check reads GitHub; only the test written for it turns it on (against a local double).

function settings(dir) {
  return JSON.parse(readFileSync(join(dir,'app.json'),'utf8'));
}
function update(dir,changes) {
  writeFileSync(join(dir,'app.json'),JSON.stringify({...settings(dir),...changes}));
}
// A build that only copies ui/public to ui/dist: publishing asks no more of an app's own build.
const COPY=`node -e "const fs=require('fs');fs.rmSync('dist',{recursive:true,force:true});fs.cpSync('public','dist',{recursive:true})"`;
const LOCK='{"lockfileVersion":3,"packages":{}}';
const text=(b64)=>Buffer.from(b64,'base64').toString();
// This contract uses a simulated toolchain. The real esbuild and QuickJS run
// in the compiler, integration and browser suites.
function prepare(dir) {
  const app=dir;
  const path=join(dir,'ui/package.json');
  const pkg=JSON.parse(readFileSync(path,'utf8'));
  pkg.scripts.check=pkg.scripts.build=COPY;
  // `stage` installs the lockfile's packages for real: none, so no registry is asked.
  delete pkg.dependencies; delete pkg.devDependencies;
  writeFileSync(path,JSON.stringify(pkg));
  writeFileSync(join(dir,'ui/package-lock.json'),LOCK);
    const bin = join(app, 'ui/node_modules/.bin');
    mkdirSync(bin, { recursive: true });
    // A stand-in for esbuild: records its arguments and NODE_PATH, writes a module named after the
    // input and a metafile listing the input and $SERVER_INPUTS (more `"path":{}` entries).
    writeFileSync(join(bin, 'esbuild'), `#!/bin/sh\nfor a; do case $a in --outfile=*) out="\${a#--outfile=}";; --metafile=*) meta="\${a#--metafile=}";; -*) ;; *) in="$a";; esac; done\nprintf '{"inputs":{"%s":{}%s},"outputs":{}}' "$in" "$SERVER_INPUTS" > "$meta"\nif [ -n "$SERVER_SIZE" ]; then head -c "$SERVER_SIZE" /dev/zero | tr '\\0' x > "$out"; exit 0; fi\nprintf 'export default "%s"; // %s %s' "$(basename "$in")" "$*" "$NODE_PATH" > "$out"\n`, { mode: 0o755 });

}
process.env.APPBASE_NO_UPDATE_CHECK = '1';

function server() {
  const state = { unfinished: true, approved: false, uploads: {}, objects: {}, builds: {}, sources: {}, staged: [], promoted: 0, buildStatus: 200, stageStatus: 200, promoteStatus: 200, resumeStatus: 200, seen: [] };
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
    state.seen.push(`${req.method} ${url.pathname}`);
    if (url.pathname.startsWith('/s3')) assert.equal(req.headers.authorization, undefined);
    if (url.pathname.startsWith('/s3-get/') && req.method === 'GET') {
      const key = url.pathname.slice(8);
      const buf = state.sources[key];
      if (!buf) return send(404, { error: 'NoSuchKey' });
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(buf);
      return;
    }
    if (url.pathname.startsWith('/s3/')) {
      const key = url.pathname.slice(4);
      const upload = state.uploads[key];
      const checksum = Buffer.from(upload.sha256, 'hex').toString('base64');
      // What S3 enforces for the signed headers and the checksum.
      if (req.headers['content-type'] !== 'application/json' || req.headers['if-none-match'] !== '*' || req.headers['x-amz-checksum-sha256'] !== checksum || Number(req.headers['content-length']) !== upload.size || sha(raw) !== upload.sha256) return send(400, { error: 'BadDigest' });
      state.objects[key] = raw;
      return send(200, {});
    }
    if (req.headers.origin) return send(403, { error: { code: 'forbidden', message: 'ブラウザからは呼び出せません' } });
    const body = raw.length ? JSON.parse(raw) : undefined;
    const path = url.pathname.replace('/_deploy/v1', '');
    if (path === '/token' && req.method === 'POST') {
      assert.match(body.secret, /^[0-9a-f]{64}$/);
      state.code = sha(body.secret);
      state.redeemed = (state.redeemed || 0) + 1;
      // The usual login: the cloud issues the token only with what the browser carried.
      if (state.proof && body.proof !== state.proof) return send(428, { error: { code: 'pending', message: 'まだ承認されていません' } });
      if (state.proof) return send(200, { token: TOKEN, expires_at: '2099-01-01T00:00:00.000Z', user: 'ann', tenant: 'acme', production: true });
      return state.approved
        ? send(200, { token: TOKEN, expires_at: '2099-01-01T00:00:00.000Z', user: 'ann', tenant: 'acme', ...(state.tokenScope ? { scope: state.tokenScope } : {}) })
        : send(428, { error: { code: 'pending', message: 'まだ承認されていません' } });
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: 'unauthorized', message: 'ログインが必要です' } });
    const dataPath = path.match(/^\/data-api\/v1\/apps\/demo_app\/(staging|prod)\/(.*)$/);
    if (dataPath?.[1] === 'prod' && !state.production) return send(403, { error: { code: 'forbidden', message: '本番のデータ操作は許可されていません' } });
    if (dataPath && (dataPath[1] === 'prod' || state.tokenScope === 'staging_data_files')) {
      const [kind, id, suffix] = dataPath[2].split('/');
      if (kind === 'files') {
        if (req.method === 'GET') return state.onFile(id ? { op: 'get', id } : { op: 'list', after: url.searchParams.get('after') }, send);
        assert.equal(req.method, 'POST');
        if (!id) return state.onFile({ op: 'start', file: body }, send);
        assert.equal(suffix, 'complete');
        assert.deepEqual(body, {});
        return state.onFile({ op: 'complete', id }, send);
      }
    }
    if (dataPath?.[2] === 'tables/expense/changes' && req.method === 'POST') {
      if (dataPath[1] === 'staging' && state.tokenScope !== 'staging_data') return send(403, { error: { code: 'forbidden', message: 'この端末のトークンにはステージングのデータを変える権限（staging_data）がありません' } });
      assert.ok(raw.length <= 64 * 1024 && body.changes.length <= 50);
      if (state.onEdit && state.onEdit(body, send, res) !== false) return;
      (state.edits ||= []).push({ path, body });
      return send(200, { dry_run: body.dry_run, count: body.changes.length, ids: body.changes.map((c) => c.id), request_id: 'req-1' });
    }
    if (path === '/token' && req.method === 'DELETE') return send(204);
    if (path === '/me') return send(200, { user: 'ann', name: 'Ann', tenant: 'acme', service: 'https://www.example/', login_id: 'a1234567-1234', prod_app: state.production ? 'demo_app' : null, expires_at: '2099-01-01', ...(state.tokenScope ? { scope: state.tokenScope } : {}), ...(state.proof ? { production: true } : {}) });
    if (path === '/apps') {
      if (state.appPages) return send(200, state.appPages[url.searchParams.get('cursor') || '']);
      return send(200, { apps: [{ app: 'demo_app', owner: null, environments: {}, urls: {} }] });
    }
    if (path === '/check') {
      state.lastCheck = body;
      if (state.checkOverride) return send(200, state.checkOverride(body));
      return send(200, { ok: Boolean(JSON.parse(body.app).id), app:'demo_app',errors:[],warnings:[] });
    }
    if (path === '/uploads') {
      const key = `acme/_uploads/u${Object.keys(state.uploads).length}.json`;
      state.uploads[key] = { ...body, id: `id-${key}` };
      return send(200, { upload_id: `id-${key}`, method: 'PUT', url: `http://127.0.0.1:${srv.address().port}/s3/${key}`, headers: { 'content-length': String(body.size), 'content-type': 'application/json', 'if-none-match': '*', 'x-amz-checksum-sha256': Buffer.from(body.sha256, 'hex').toString('base64') }, expires_at: '2099' });
    }
    if (path === '/apps/demo_app/builds' && req.method === 'POST') {
      if (state.buildStatus !== 200) return send(state.buildStatus, state.buildBody);
      const [key, upload] = Object.entries(state.uploads).find(([, u]) => u.id === body.upload_id);
      const rawBytes = state.objects[key];
      const source = JSON.parse(rawBytes);
      const sourceId = sha(rawBytes);
      const candId = `cand-${Object.keys(state.builds).length + 1}`;
      const buildId = sha(`built:${sourceId}`);
      state.sources[sourceId] = gzipSync(rawBytes);
      state.builds[candId] = { upload, source, sourceId, buildId, toolchain: source.toolchain };
      const docCheck = state.buildDocCheck ?? (source.docs?.['app.md'] ? {
        doc_count: Object.keys(source.docs).length,
        floor: {
          has_app_md: true,
          has_template_marker: source.docs['app.md'].includes('<!-- appbase-doc-template -->'),
          has_overview_content: !source.docs['app.md'].includes('<!-- appbase-doc-template -->'),
          passes_prod_floor: !source.docs['app.md'].includes('<!-- appbase-doc-template -->'),
        },
        warnings: state.buildDocWarnings || [],
      } : undefined);
      const tests = source.tests ? { tests: state.buildTests || { state: 'running' } } : {};
      return send(200, { candidate_id: candId, build_id: buildId, source_id: sourceId, toolchain: source.toolchain, warnings: state.buildWarnings || [], ...(docCheck ? { doc_check: docCheck } : {}), ...tests });
    }
    if (path === '/apps/demo_app/source' && req.method === 'GET') {
      if (state.sourceOverride) return send(200, state.sourceOverride);
      const env = url.searchParams.get('env') || 'prod';
      const version = Number(url.searchParams.get('version') || 1);
      const rec = state.publishedSource;
      if (!rec) return send(404, { error: { code: 'source_not_available', message: 'このバージョンにはオンラインソースが保存されていません' } });
      return send(200, {
        app: 'demo_app', env, version, generation: 'gen-1', build_id: rec.buildId, source_id: rec.sourceId, toolchain: rec.toolchain,
        url: `http://127.0.0.1:${srv.address().port}/s3-get/${rec.sourceId}`, expires_at: '2099-01-01T00:00:00.000Z',
      });
    }
    if (path === '/apps/demo_app/stage') {
      const cand = state.builds[body.candidate_id];
      state.staged.push({ candidate: cand, notes: body.notes });
      if (state.stageStatus !== 200) return send(state.stageStatus, state.stageBody);
      state.publishedSource = cand;
      return send(200, { published: true, app: 'demo_app', env: 'staging', version: state.staged.length, operation: 'op', warnings: state.stageWarnings || [], doc_warnings: state.stageDocWarnings || [], advisories: state.stageAdvisories, urls: { staging: 'https://staging.demo-app.example/', prod: 'https://demo-app.example/', console: 'https://www.example/login' } });
    }
    // A new app where the company requires a request.
    if (path === '/apps/meeting_notes/creation-request') {
      if (req.method === 'POST') { state.creationAsked = body; return send(200, { id: 'ac-1', app: 'meeting_notes', state: 'pending' }); }
      return send(200, { app: 'meeting_notes', creation: state.creation || 'request', request: state.creationRequest || null });
    }
    // Outside connections the tenant's policy does not allow: one request per connection.
    if (path === '/apps/demo_app/external-access-requests' && req.method === 'POST') {
      state.requested = body;
      return send(200, { requests: [{ id: 'req-1', connection: 'weather', state: 'pending' }], allowed: ['chat'] });
    }
    // Outside reads: the owner's request of what an environment exposes, and the app's requests.
    if (path === '/apps/demo_app/api-exposures' && req.method === 'POST') {
      state.exposed = body;
      if (body.env === 'prod') return send(409, { error: { code: 'not_published', message: 'アプリ demo_app の本番では、いま動いている版がありません。先に公開してください' } });
      if (body.reads?.[0]?.function === 'bad-name') return send(422, { error:{code:'invalid',message:'関数名が使えません'} });
      return send(200, { id: 'exp-1', state: 'pending', description: { env: 'staging', env_label: 'ステージング', heading: 'デモ（ステージング）のデータを、メンバーのトークンで外から読めるようにします', description: body.description, entries: [{ key: 'expense', kind: 'list', entity: 'expense', text: '申請を取得', digest: 'd1' }] } });
    }
    if (path === '/apps/demo_app/api-exposures' && req.method === 'GET') {
      return send(200, { exposures: state.exposures || [] });
    }
    if (path === '/apps/demo_app') {
      if (state.statusResponses?.length) return send(200, state.statusResponses.shift());
      if (state.statusOverride) return send(200, state.statusOverride);
      return send(200, { app: 'demo_app', environments: { staging: { state: 'maintenance', version: 1 } }, unfinished_operations: state.unfinished ? [{ operation: 'op-1', env: 'staging', action: 'stage', version: 2 }] : [], history: [], urls: {} });
    }
    if (path === '/apps/demo_app/tests' && req.method === 'POST') {
      state.lastRerun = body;
      return send(202, { state: 'running', source_id: body.source_id || 'a'.repeat(64), engine_commit: 'c0ffee' });
    }
    if (path === '/operations/op-1/resume') return send(state.resumeStatus, state.resumeStatus === 200 ? { published: true, app: 'demo_app', env: 'staging', version: 2, warnings: [] } : undefined);
    if (path === '/apps/demo_app/promote') {
      state.lastPromoteBody = body;
      if (state.promoteStatus !== 200) return send(state.promoteStatus, state.promoteBody);
      if (body.confirm_production !== true) return send(428, { error: { code: 'confirmation_required', message: '確認が必要です' } });
      state.promoted++;
      return send(200, { published: true, app: 'demo_app', env: 'prod', version: 1, warnings: [], urls: {} });
    }
    const exportMatch = path.match(/^\/apps\/demo_app\/(staging|prod)\/tables\/([^/]+)\/export$/);
    if (exportMatch && req.method === 'GET') {
      if (state.tokenScope !== 'deploy_data') return send(403, { error: { code: 'insufficient_scope', message: 'この端末のログインにはデータ操作の許可（scope=deploy_data）がありません' } });
      const entity = decodeURIComponent(exportMatch[2]);
      if (state.onExport) return state.onExport({ res, entity, after: url.searchParams.get('after') || '', send });
      if (entity !== 'expense' && entity.length !== 64) return send(404, { error: { code: 'not_found', message: `${entity} というデータはありません` } });
      const after = url.searchParams.get('after') || '';
      const fields = [{ id: 'title', name: '件名', type: 'text' }, { id: 'amount', name: '金額', type: 'number' }];
      if (!after) {
        return send(200, {
          entity, has_states: true, fields,
          records: [{ id: 'r1', state: 'applied', title: '=SUM(A1)', amount: -10, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z' }],
          next_after: 'r1', has_more: true,
        });
      }
      if (after === 'r1') {
        return send(200, {
          entity, has_states: true, fields,
          records: [{ id: 'r2', state: 'approved', title: '交通費, "新幹線"', amount: 12000, created_at: '2026-11-02T00:00:00Z', updated_at: '2026-11-02T00:00:00Z' }],
          next_after: null, has_more: false,
        });
      }
      return send(400, { error: { code: 'invalid_request', message: 'bad after' } });
    }
    const logsMatch = path.match(/^\/apps\/demo_app\/(staging|prod)\/logs$/);
    if (logsMatch && req.method === 'GET') {
      if (state.tokenScope !== 'deploy_data') return send(403, { error: { code: 'insufficient_scope', message: 'この端末のログインにはログの権限（scope=deploy_data）がありません' } });
      const query = Object.fromEntries(url.searchParams);
      (state.logQueries ||= []).push({ env: logsMatch[1], ...query });
      const entry = (id, minute, extra) => ({ id, at: `2026-11-01T00:0${minute}:00Z`, entry: 'actions', function: 'approve', build: 'b1', ms: 12, lines: [], dropped: 0, ...extra });
      const today = { used_bytes: state.logsMissing ? null : state.logsFull ? 100 : 1, limit_bytes: 100, app_used_bytes: state.logsAppFull ? 50 : 1, app_limit_bytes: 50 };
      if (query.q === 'nothing') return send(200, { entries: [], next: null, today });
      if (!query.after) return send(200, { entries: [entry('e3', 3, { error: { code: 'internal', message: '失敗しました' }, lines: [['warn', 'one\ntwo \u001b[31m']], dropped: 2 })], next: 'p2', today });
      if (query.after === 'p2') return send(200, { entries: [], next: 'p3', today });
      return send(200, { entries: [entry('e1', 1, { lines: [['info', 'first']] })], next: null, today });
    }
    const resetMatch = path.match(/^\/apps\/demo_app\/(staging|prod)\/reset$/);
    if (resetMatch) {
      if (state.tokenScope !== 'deploy_data') return send(403, { error: { code: 'insufficient_scope', message: 'この端末のログインにはデータ操作の許可（scope=deploy_data）がありません' } });
      if (resetMatch[1] !== 'staging') return send(403, { error: { code: 'forbidden', message: 'ステージング環境（staging）以外は初期化できません' } });
      if (req.method === 'GET') {
        if (state.onResetGet) state.onResetGet(state);
        if (state.resetPolls && state.resetStatus?.state === 'requested') {
          state.resetStatus = { ...state.resetStatus, state: 'purging' };
        } else if (state.resetPolls && state.resetStatus?.state === 'purging') {
          state.resetStatus = { available: true, mode: 'async', state: 'done', seq: 1, reset_id: state.resetStatus.reset_id, finished_at: '2026-11-28T00:00:00Z', deleted: { records: 2, history: 3, files: 1 } };
        }
        return send(200, state.resetStatus || { available: true, mode: 'async', state: 'idle', seq: 0, reset_id: null, finished_at: null, failed_reason: null, deleted: null });
      }
      if (req.method === 'POST') {
        if (body.confirm !== 'demo_app') return send(400, { error: { code: 'invalid_request', message: 'confirm が違います' } });
        state.resetRequests ||= [];
        state.resetRequests.push(body);
        const seq = Number(body.expected_seq ?? 0) + 1;
        state.resetStatus = { available: true, mode: 'async', state: 'requested', seq, reset_id: `rst-${seq}`, finished_at: null, failed_reason: null, deleted: null };
        state.resetPolls = true;
        return send(200, state.resetStatus);
      }
    }
    return send(404, { error: { code: 'not_found', message: 'その API はありません' } });
  });
  return new Promise((done) => srv.listen(0, '127.0.0.1', () => done({ srv, state, site: `http://127.0.0.1:${srv.address().port}` })));
}

test('files-staging requires explicit approval, verifies transfers and stops on uncertain completion', async () => {
  const { srv, state, site } = await server();
  const home = mkdtempSync(join(tmpdir(), 'appbase-files-'));
  const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), APPBASE_ALLOW_HTTP: '1' };
  const cli = (...args) => run(process.execPath, [script, ...args], { env, cwd: home });
  const files = (...args) => cli('files-staging', 'demo_app', ...args);
  const id = '1'.repeat(32);
  const bytes = Buffer.from('{"sample":true}');
  writeFileSync(join(home, 'sample.json'), bytes);
  try {
    await assert.rejects(cli('login-start', site, '--remote', '--files'), /--staging-data/);
    const approval = await cli('login-start', site, '--remote', '--staging-data', '--files');
    assert.match(approval.stdout, /scope=staging_data_files/);
    assert.match(approval.stdout, /ステージング全体を初期化すると、添付ファイルを含むすべてのデータが削除されます/);
    state.approved = true;
    state.tokenScope = 'staging_data_files';
    assert.match((await cli('login-wait')).stdout, /ファイル/);
    await assert.rejects(files('list', '--env', 'prod'), /ステージング専用/);
    await assert.rejects(files('add', '--file', 'sample.json', '--dry-run'), /ステージング専用/);
    state.onFile = (body, send) => {
      switch (body.op) {
        case 'start':
          state.uploads[id] = body.file;
          return send(200, { id, upload: { method: 'PUT', url: `${site}/s3/${id}?secret=private`, headers: {
            'content-type': body.file.type, 'content-length': String(body.file.size), 'if-none-match': '*',
            'x-amz-checksum-sha256': Buffer.from(body.file.sha256, 'hex').toString('base64'),
          } } });
        case 'complete':
          assert.equal(body.id, id);
          state.sources[id] = state.objects[id];
          return state.unknown ? send(500, { error: { message: 'やり直してください' } }) : send(200, { id });
        case 'list': return send(200, { files: body.after ? [] : [{ id, ...state.uploads[id] }], next_after: body.after ? null : id });
        case 'get': return send(200, { id, ...state.uploads[id], url: `${site}/s3-get/${id}?secret=private` });
        default: assert.fail(body.op);
      }
    };
    const added = await files('add', '--file', 'sample.json');
    assert.ok(added.stdout.includes(id) && !added.stdout.includes('private'));
    assert.deepEqual(state.objects[id], bytes);
    assert.equal(JSON.parse((await files('list')).stdout).files[0].name, 'sample.json');
    assert.equal(JSON.parse((await files('list', '--after', id)).stdout).files.length, 0);
    const get = (out) => files('get', '--id', id, '--out', out);
    assert.doesNotMatch((await get('copy')).stdout, /private/);
    assert.deepEqual(readFileSync(join(home, 'copy')), bytes);
    await assert.rejects(get('copy'), /EEXIST/);
    const prod = (...args) => cli('files-prod', 'demo_app', ...args);
    await assert.rejects(prod('list'), /本番のデータ操作は許可されていません/);
    state.production = true;
    assert.match((await prod('add', '--file', 'sample.json')).stdout, /本番に追加/);
    assert.equal(JSON.parse((await prod('list')).stdout).files[0].id, id);
    await prod('get', '--id', id, '--out', 'prod-copy');
    assert.deepEqual(readFileSync(join(home, 'prod-copy')), bytes);
    state.sources[id] = Buffer.alloc(bytes.length);
    await assert.rejects(get('invalid'), /SHA-256/);
    assert.ok(!existsSync(join(home, 'invalid')));
    state.unknown = true;
    await assert.rejects(files('add', '--file', 'sample.json'), (e) => {
      assert.ok(e.stderr.includes(id) && e.stderr.includes(`list --site ${site}`));
      assert.doesNotMatch(e.stderr, /やり直し|private/);
      return true;
    });
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('edit-staging changes staging rows alone and distinguishes refusals from unknown results', async () => {
  const { srv, state, site } = await server();
  const home = mkdtempSync(join(tmpdir(), 'appbase-plugin-'));
  const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), APPBASE_ALLOW_HTTP: '1' };
  const cli = (...args) => run(process.execPath, [script, ...args], { env, cwd: home });
  const fails = (args, pattern) => assert.rejects(cli(...args), (e) => { assert.match(e.stderr, pattern); return true; });
  const file = join(home, 'changes.json');
  const edit = (changes, ...more) => {
    writeFileSync(file, JSON.stringify(changes));
    return ['edit-staging', 'demo_app', '--table', 'expense', '--file', file, ...more];
  };
  try {
    await fails(['login-start', site, '--remote', '--data', '--staging-data'], /同時に指定できません/);
    const start = await cli('login-start', site, '--remote', '--staging-data');
    assert.ok(start.stdout.includes('&scope=staging_data'));
    assert.match(start.stdout, /本番のデータは対象外/);
    state.tokenScope = 'staging_data';
    state.approved = true;
    assert.match((await cli('login-wait')).stdout, /範囲: 公開＋ステージングのデータ操作/);
    assert.match((await cli('whoami')).stdout, /範囲: 公開＋ステージングのデータ操作/);

    const three = [
      { op: 'create', data: { title: '架空の交通費' } },
      { op: 'update', id: 'r1', revision: 2, data: { amount: 5 } },
      { op: 'delete', id: 'r2' },
    ];
    assert.match((await cli(...edit(three, '--dry-run'))).stdout, /試し実行: 3 件とも受け付けられます。データは変わっていません/);
    assert.equal(state.edits[0].body.dry_run, true);
    assert.match((await cli(...edit({ changes: three }))).stdout, /3 件変更しました[\s\S]*リクエスト ID:\n {2}req-1/);
    const sent = state.edits[1];
    assert.equal(sent.path, '/data-api/v1/apps/demo_app/staging/tables/expense/changes');
    assert.match(sent.body.changes[0].id, /^[0-9a-f-]{36}$/, 'a new row has its ID before it is sent');
    assert.deepEqual(sent.body.changes.slice(1), three.slice(1));

    // Refused here, before anything is sent.
    const production = (...args) => ['edit-prod', ...edit(three, ...args).slice(1)];
    await fails(production(), /本番のデータ操作は許可されていません/);
    state.production = true;
    assert.match((await cli('whoami')).stdout, /ログイン ID: a1234567、本番データ操作: demo_app/);
    await fails(production('--env', 'staging'), /本番専用/);
    assert.match((await cli(...production('--dry-run'))).stdout, /本番の試し実行/);
    assert.equal(state.edits.at(-1).path, '/data-api/v1/apps/demo_app/prod/tables/expense/changes');
    assert.match((await cli(...production())).stdout, /本番の expense/);
    state.onEdit = (_, send) => send(500, { error: { message: 'やり直してください' } });
    await fails(production(), /--env prod --site/);
    state.onEdit = null;
    const before = state.edits.length;
    await fails(edit(three, '--env', 'prod'), /本番環境（prod）のデータは変更できません/);
    await fails(edit([]), /1 件以上/);
    await fails(edit([{ op: 'upsert', id: 'a' }]), /1件目: op は/);
    await fails(edit([{ op: 'create', data: { memo: 'x'.repeat(70000) } }]), /1件目が大きすぎます/);
    writeFileSync(file, '[{"op":"update","id":"a","data":{"n":9007199254740993}}]');
    await fails(['edit-staging', 'demo_app', '--table', 'expense', '--file', file], /正確に扱えない数値/);
    assert.equal(state.edits.length, before);

    // A long file goes in several requests; a refusal says what stays and which change it was.
    const many = Array.from({ length: 60 }, (_, i) => ({ op: 'delete', id: `d${i}` }));
    await cli(...edit(many));
    assert.deepEqual(state.edits.slice(before).map((e) => e.body.changes.length), [50, 10]);
    const wide = Array.from({ length: 4 }, (_, i) => ({ op: 'create', id: `w${i}`, data: { memo: 'あ'.repeat(9000) } }));
    await cli(...edit(wide));
    assert.deepEqual(state.edits.slice(before + 2).map((e) => e.body.changes.length), [2, 2]);
    state.onEdit = (body, send) => (body.changes[0].id === 'd50'
      ? send(409, { error: { code: 'conflict', message: '3件目: 競合しました（どの行も変更していません）', details: { index: 2 } } })
      : false);
    await fails(edit(many), /ファイルの 53 件目です[\s\S]*1〜50件目は反映済み[\s\S]*51 件目から/);
    state.onEdit = (_body, send) => send(503, { error: { code: 'unavailable', message: '混み合っています' } });
    await fails(edit(three), /反映されたか分かりません[\s\S]*export demo_app --table expense/);

    // An unknown result of a later request: what is kept, what is unknown, and no way to add twice.
    env.APPBASE_SITE = 'https://other.invalid';
    const added = Array.from({ length: 51 }, () => ({ op: 'create', data: {} }));
    for (const unknown of [
      (send) => send(409),
      (_send, res) => { res.writeHead(409); res.end('{"error":'); },
      (send) => send(409, { error: { code: 'unrecognized', message: 'やり直してください' } }),
      (send) => send(500, { error: { code: 'internal', message: 'サーバーで失敗しました。少し待ってやり直してください' } }),
      (_send, res) => res.destroy(),
      (send) => send(409, { error: { code: 'commit_unknown', message: '更新結果を確認できませんでした' } }),
      (_send, res) => { res.writeHead(200, { 'content-length': '900' }); res.write('{"ids"'); setTimeout(() => res.destroy(), 20); },
      (send) => send(200, {}),
      (send) => send(200, { dry_run: false, count: 1, ids: ['wrong'], request_id: 'req-2' }),
    ]) {
      let last;
      state.onEdit = (body, send, res) => {
        if (body.changes.length > 1) return false;
        last = body.changes[0].id;
        return unknown(send, res);
      };
      await assert.rejects(cli(...edit(added, '--site', site)), (e) => {
        assert.match(e.stderr, /送り直さず[\s\S]*export demo_app --table expense/);
        assert.ok(e.stderr.includes(`export demo_app --table expense --env staging --site ${site}`));
        assert.match(e.stderr, /51〜51件目は反映されたか分かりません[\s\S]*1〜50件目は反映済み/);
        assert.ok(e.stderr.includes(`create ${last}`));
        assert.doesNotMatch(e.stderr, /件目から送ってください|やり直してください/);
        return true;
      });
    }
    delete env.APPBASE_SITE;
    state.onEdit = null;
    const sentBefore = state.edits.length;
    await fails(edit({ dry_run: true, changes: three }), /--dry-run を付けます/);
    assert.equal(state.edits.length, sentBefore);

    state.tokenScope = 'deploy_data';
    await fails(edit(three), /login .* --staging-data/);
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the usual login returns to this computer, and the secret alone is not sent', async () => {
  const { srv, state, site } = await server();
  const home = mkdtempSync(join(tmpdir(), 'appbase-plugin-'));
  const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), APPBASE_ALLOW_HTTP: '1' };
  const cli = (...args) => run(process.execPath, [script, ...args], { env, cwd: home });
  const pendingPath = join(home, 'config', 'pending-login.json');
  try {
    const started = await cli('login-start', site);
    const pending = JSON.parse(readFileSync(pendingPath, 'utf8'));
    assert.ok(pending.port >= 1024 && !pending.remote);
    assert.ok(started.stdout.includes(`${site}/deploy-login?code=${sha(pending.secret)}&port=${pending.port}`));
    assert.match(started.stdout, /このパソコンのブラウザ/);
    // Approved elsewhere, nothing arrives here: the terminal asks the cloud for nothing.
    state.approved = true;
    await assert.rejects(cli('login-wait', '--timeout', '1'), (e) => { assert.match(e.stderr, /承認を待つ時間が過ぎました/); return true; });
    assert.equal(state.redeemed, undefined);
    // The listener takes only what looks like the console's answer, from this computer's address.
    const local = `http://127.0.0.1:${pending.port}`;
    assert.equal((await fetch(`${local}/?proof=short`)).status, 404);
    assert.equal((await fetch(`${local}/other?proof=${'a'.repeat(64)}`)).status, 404);
    // A page elsewhere can only bring a wrong one, which the cloud refuses; the right one follows.
    state.proof = 'b'.repeat(64);
    assert.equal((await fetch(`${local}/?proof=${'a'.repeat(64)}`, { redirect: 'manual' })).status, 302);
    const waiting = cli('login-wait');
    await new Promise((r) => setTimeout(r, 1200));
    const back = await fetch(`${local}/?proof=${state.proof}`);
    assert.ok(back.url.endsWith('/done') && (await back.text()).includes('端末に戻ってください'), 'the proof leaves the address');
    assert.match((await waiting).stdout, /ログインしました: ann（acme）/);
    assert.equal(state.redeemed, 2, 'once with the wrong one, once with the right one');
    assert.ok(!existsSync(pendingPath));
    assert.match((await cli('whoami')).stdout, /本番の操作: 許可、本番データ操作: オフ/);
    // The listener ends with the login.
    await new Promise((r) => setTimeout(r, 1500));
    await assert.rejects(fetch(`${local}/done`));
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('login, create, check, stage, production confirmation and an unknown result', async () => {
  const { srv, state, site } = await server();
  const home = mkdtempSync(join(tmpdir(), 'appbase-plugin-'));
  const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), APPBASE_ALLOW_HTTP: '1' };
  const cli = (...args) => run(process.execPath, [script, ...args], { env, cwd: home });
  const fails = async (args, pattern) => {
    await assert.rejects(cli(...args), (e) => { assert.match(e.stderr, pattern); return true; });
  };
  try {
    await fails(['whoami'], /ログインしていません/);
    await fails(['login-start', 'http://example.com'], /https:\/\//);

    // Login: the address carries sha256(secret); the secret and the token never appear.
    const started = await cli('login-start', site, '--remote');
    const pending = JSON.parse(readFileSync(join(home, 'config', 'pending-login.json'), 'utf8'));
    const code = sha(pending.secret);
    assert.ok(started.stdout.includes(`${site}/deploy-login?code=${code}`));
    assert.ok(started.stdout.includes(`${code.slice(0, 4).toUpperCase()}-${code.slice(4, 8).toUpperCase()}`));
    assert.ok(!started.stdout.includes(pending.secret));
    assert.equal(statSync(join(home, 'config', 'pending-login.json')).mode & 0o777, 0o600);
    await fails(['login-wait', '--timeout', '1'], /承認を待つ時間が過ぎました/);
    assert.equal(state.code, code, 'the terminal redeems with the secret whose hash was shown');
    state.approved = true;
    const waited = await cli('login-wait');
    assert.match(waited.stdout, /ログインしました: ann（acme）/);
    const creds = join(home, 'config', 'credentials.json');
    assert.equal(statSync(creds).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(creds, 'utf8')).sites[site].token, TOKEN);
    assert.ok(!existsSync(join(home, 'config', 'pending-login.json')));
    const who = await cli('whoami');
    // A login the cloud no longer accepts (revoked or signed out elsewhere) says so and how to fix it.
    const credsPath = join(home, 'config', 'credentials.json');
    const goodCreds = readFileSync(credsPath, 'utf8');
    const revoked = JSON.parse(goodCreds); revoked.sites[site].token = 'tok_revoked'; writeFileSync(credsPath, JSON.stringify(revoked));
    await fails(['whoami'], new RegExp(`ログインが切れているか、取り消されています。appbase\\.mjs login ${site.replace(/[.]/g, '\\.')} をやり直してください`));
    writeFileSync(credsPath, goodCreds);
    assert.match(who.stdout, /Ann（ann）/);
    assert.ok(!(started.stdout + waited.stdout + who.stdout).includes(TOKEN), 'the token is never printed');
    assert.match((await cli('apps')).stdout, /demo_app: 未使用/);
    state.appPages = {
      '': { apps: [{ app: 'app_first', owner: 'you' }], next_cursor: 'page2', catalog_id: 'a'.repeat(64) },
      page2: { apps: [{ app: 'app_last', owner: null }], next_cursor: null, catalog_id: 'a'.repeat(64) },
    };
    const firstPage = (await cli('apps')).stdout;
    assert.match(firstPage, /app_first/);
    assert.doesNotMatch(firstPage, /app_last/);
    assert.match(firstPage, /--after page2/);
    assert.match((await cli('apps', '--after', 'page2')).stdout, /app_last/);
    assert.match((await cli('apps', '--all')).stdout, /app_first[\s\S]*app_last/);
    state.appPages.page2.catalog_id = 'b'.repeat(64);
    await fails(['apps', '--all'], /登録の版が変わりました/);
    state.appPages.page2.catalog_id = 'a'.repeat(64);
    state.appPages.page2.apps[0].app = 'app_first';
    await fails(['apps', '--all'], /順序・検索範囲・重複/);
    state.appPages = null;
    await fails(['apps', '--prefix', 'a%'], /--prefix/);

    // A new app from the template, with the SDK inside the app and no local engine.
    await fails(['new', join(home, 'bad'), '--id', 'Bad-Id', '--name', 'x'], /アプリ ID は/);
    await cli('new', join(home, 'demo'), '--id', 'demo_app', '--name', 'デモ', '--no-install');
    const app = join(home, 'demo');
    assert.deepEqual(JSON.parse(readFileSync(join(app, 'appbase.json'), 'utf8')), { toolchain: 'v1', tests_format: 1 });
    assert.equal(settings(app).id,'demo_app');
    assert.equal(settings(app).name,'デモ');
    assert.ok(existsSync(join(app,'server/index.ts')));
    assert.ok(existsSync(join(app,'ui/vendor/appbase-sdk/src/server.ts')));
    const pkg = JSON.parse(readFileSync(join(app, 'ui/package.json'), 'utf8'));
    assert.equal(pkg.dependencies['@appbase/sdk'], 'file:vendor/appbase-sdk');
    assert.equal(pkg.scripts.check, 'npm run typecheck && npm run build');
    // The template brings no screen library: the app chooses its own, or none.
    assert.deepEqual(Object.keys(pkg.dependencies), ['@appbase/sdk']);
    assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['esbuild', 'typescript']);
    assert.ok(existsSync(join(app, 'ui/vendor/appbase-sdk/src/index.ts')));
    const agents = readFileSync(join(app, 'AGENTS.md'), 'utf8');
    assert.ok(!/__[A-Z_]+__/.test(agents + readFileSync(join(app, 'ui/public/index.html'), 'utf8')), 'every placeholder is filled');
    assert.match(agents, /appbase\.mjs check \./);
    assert.match(agents, /# AppBase の業務アプリを書く/);
    assert.match(agents, /部品と道具は自由に選べます/);
    for (const name of ['server', 'connections', 'webhooks', 'sdk']) assert.ok(existsSync(join(app, `reference/${name}.md`)), `reference/${name}.md is beside AGENTS.md`);
    await fails(['new', app, '--id', 'demo_app', '--name', 'x', '--no-install'], /すでにあります/);

    // Every app has an icon (#221): checking and publishing stop without one and point to the guide.
    await fails(['check', app], /アイコンがありません[\s\S]*references\/icon\.md/);
    update(app,{icon:'../icon.svg'});
    await fails(['check', app], /ui\/public に置いた \.svg か \.png/);
    update(app,{icon:'icon.svg'});
    const path=join(app,'ui/package.json');
    const own=JSON.parse(readFileSync(path,'utf8'));
    own.scripts={};
    writeFileSync(path,JSON.stringify(own));
    await fails(['check',app],/scripts に build がありません/);
    own.scripts.build=COPY;
    writeFileSync(path,JSON.stringify(own));
    await fails(['check', app], /ui\/dist\/icon\.svg がありません/);
    writeFileSync(join(app, 'ui/public/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14"/></svg>');
    await fails(['check',app],/esbuild がありません/);
    prepare(app);
    const checked = (await cli('check', app)).stdout;
    assert.match(checked, /アイコン: icon\.svg/);
    assert.match(checked, /app\.json の検査に合格しました（demo_app）/);
    assert.equal(JSON.parse(state.lastCheck.app).id,'demo_app');
    assert.ok(state.lastCheck.server.includes('--global-name=appbaseServer'));
    // Stage: the declared size and digest match what reaches storage, and the build is the app's.
    const dist = join(app, 'ui/dist');
    rmSync(dist, { recursive: true });
    await fails(['stage', app, '--no-build'], /ui\/dist\/index\.html がありません/);
    mkdirSync(dist);
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>デモ</title>');
    writeFileSync(join(dist, 'app.js'), 'console.log(1)');
    await fails(['stage', app, '--no-build'], /ui\/dist\/icon\.svg がありません/);
    writeFileSync(join(dist, 'icon.svg'), readFileSync(join(app, 'ui/public/icon.svg')));
    // The packages are read from ui/package-lock.json, so an app with packages must send it.
    rmSync(join(app, 'ui/package-lock.json'));
    await fails(['stage', app, '--no-build'], /ui\/package-lock\.json がありません/);
    writeFileSync(join(app, 'ui/package-lock.json'), LOCK);
    assert.equal(state.staged.length, 0);
    // Without appbase.json the plugin's own toolchain is used.
    rmSync(join(app, 'appbase.json'));
    const staged = await cli('stage', app, '--no-build', '--notes', '最初の版');
    assert.match(staged.stdout, /公開しました: demo_app ステージング 版 1/);
    assert.equal(state.staged[0].notes, '最初の版');
    const sent = state.staged[0].candidate.source;
    assert.deepEqual(Object.keys(sent).sort(), ['app', 'docs', 'format', 'server', 'tests', 'toolchain', 'ui', 'ui_dist']);
    assert.equal(sent.format, 4);
    assert.equal(sent.toolchain, 'v1');
    assert.equal(text(sent.ui_dist['index.html']), '<!doctype html><title>デモ</title>');
    assert.equal(JSON.parse(sent.app).id,'demo_app');

    // Production needs the explicit flag, refused before any request.
    const before = state.seen.length;
    await fails(['promote', 'demo_app'], /--confirm-production/);
    await fails(['rollback', 'demo_app', '--env', 'prod'], /--confirm-production/);
    assert.equal(state.seen.length, before);
    assert.match((await cli('promote', 'demo_app', '--confirm-production')).stdout, /本番 版 1/);
    assert.equal(state.promoted, 1);

    // The answer was lost: the state is shown, and nothing is sent again.
    state.stageStatus = 504;
    await fails(['stage', app, '--no-build'], /resume <操作ID> か cancel <操作ID>/);
    assert.equal(state.staged.length, 2, 'the stage was sent once');
    assert.equal(state.seen.filter((s) => s === 'POST /_deploy/v1/apps/demo_app/stage').length, 2);
    assert.ok(state.seen.at(-1) === 'GET /_deploy/v1/apps/demo_app');

    // A gateway timeout on production: the state is read and shown, and nothing is sent again.
    state.promoteStatus = 504;
    await fails(['promote', 'demo_app', '--confirm-production'], /resume <操作ID> か cancel <操作ID>/);
    assert.equal(state.seen.at(-1), 'GET /_deploy/v1/apps/demo_app');
    assert.equal(state.seen.filter((s) => s === 'POST /_deploy/v1/apps/demo_app/promote').length, 2);
    // Nothing left unfinished: compare the versions, and never be told to stage instead.
    state.unfinished = false;
    await assert.rejects(cli('promote', 'demo_app', '--confirm-production'), (e) => {
      assert.match(e.stderr, /promote が終わったかどうかは、上の各環境の版と見比べて/);
      assert.doesNotMatch(e.stderr, /stage/);
      return true;
    });
    state.unfinished = true;
    state.resumeStatus = 504;
    await fails(['resume', 'op-1'], /結果がわかりませんでした.*status <アプリID>/);
    await fails(['resume', 'op-1', '--app', 'demo_app'], /resume <操作ID> か cancel <操作ID>/);
    assert.equal(state.seen.at(-1), 'GET /_deploy/v1/apps/demo_app');


    // JSON and HTML each escape the app's display name.
    state.stageStatus = 200;
    assert.match((await cli('stage', app, '--no-build')).stdout, /公開しました: demo_app/);
    await cli('new', join(home, 'named'), '--id', 'named_app', '--name', '経費: <申請> & "x"', '--no-install');
    assert.equal(settings(join(home,'named')).name,'経費: <申請> & "x"');
    assert.match(readFileSync(join(home, 'named/ui/public/index.html'), 'utf8'), /<title>経費: &lt;申請&gt; &amp; &quot;x&quot;<\/title>/);
    // A display name is inserted as is: no replacement patterns, no second substitution.
    for(const [dir,name] of [['dollar','$& と $1'],['marker','__SERVER_REFERENCE__']]){
      await cli('new', join(home, dir), '--id', `${dir}_app`, '--name', name, '--no-install');
      assert.equal(settings(join(home,dir)).name,name);
      assert.match(readFileSync(join(home, dir, 'ui/public/index.html'), 'utf8'), new RegExp(`<title>${name.replace(/[$&]/g, (c) => (c === '&' ? '&amp;' : '\\$'))}</title>`));
      assert.ok(readFileSync(join(home, dir, 'AGENTS.md'), 'utf8').startsWith(`# ${name}\n`));
    }
    await fails(['new', join(home, 'bad2'), '--id', 'bad_two', '--name', 'a\nb', '--no-install'], /改行や制御文字/);


    const named=join(home,'named');
    prepare(named);
    update(named,{icon:'icon.svg',name:'名'.repeat(24000)});
    writeFileSync(join(named,'ui/public/icon.svg'),'<svg/>');
    const checks = state.seen.filter((s) => s === 'POST /_deploy/v1/check').length;
    await assert.rejects(run(process.execPath, [script, 'check', named], {
      env: { ...env, APPBASE_ENGINE: join(home, 'missing-engine') }, cwd: home,
    }), (e) => {
      assert.match(e.stderr, /説明.*APPBASE_ENGINE/);
      return true;
    });
    assert.equal(state.seen.filter((s) => s === 'POST /_deploy/v1/check').length, checks);

    // Nothing outside the app is read or sent: links at the start, in between and below.
    const outside = mkdtempSync(join(tmpdir(), 'appbase-outside-'));
    writeFileSync(join(outside, 'index.html'), 'secret');
    writeFileSync(join(outside, 'x.ts'), 'id: x');
    rmSync(dist, { recursive: true });
    symlinkSync(outside, dist);
    const uploaded = state.staged.length;
    await fails(['stage', app, '--no-build'], /ui\/dist は実際のフォルダ/);
    rmSync(dist);
    mkdirSync(dist);
    writeFileSync(join(dist, 'index.html'), 'ok');
    writeFileSync(join(dist, 'icon.svg'), readFileSync(join(app, 'ui/public/icon.svg')));
    symlinkSync(join(outside, 'index.html'), join(dist, 'leak.html'));
    await fails(['stage', app, '--no-build'], /リンクや特殊なファイル/);
    rmSync(join(dist, 'leak.html'));
    symlinkSync(join(outside,'x.ts'),join(app,'server/linked.ts'));
    await fails(['check',app],/リンクや特殊なファイル/);
    rmSync(join(app,'server/linked.ts'));
    assert.equal(state.staged.length, uploaded, 'nothing was uploaded');

    // Outside access: a refused stage names the connections and points at request; request sends
    // the settings as check reads it and prints each connection's state.
    state.stageStatus = 409;
    state.stageBody = { error: { code: 'external_access_required', message: '外部アクセスの申請が必要です（weather）。appbase.mjs request で申請してください', details: [{ connection: 'weather', reason: 'needs_request' }] } };
    await assert.rejects(cli('stage', app, '--no-build'), (e) => {
      assert.match(e.stderr, /外部アクセスの申請が必要です/);
      assert.match(e.stderr, /weather: 申請が必要です/);
      assert.match(e.stderr, /appbase\.mjs request <アプリのフォルダ> で申請し/);
      return true;
    });
    // Where the policy cannot be checked yet: no request helps, and it says so.
    state.stageBody = { error: { code: 'external_access_required', message: 'この環境ではまだ外部アクセスの方針を確かめられません（weather）', details: [{ connection: 'weather', reason: 'unavailable' }] } };
    await assert.rejects(cli('stage', app, '--no-build'), (e) => {
      assert.match(e.stderr, /weather: この環境ではまだ外部アクセスの方針を確かめられません/);
      assert.match(e.stderr, /申請しても通りません/);
      assert.doesNotMatch(e.stderr, /で申請し、/);
      return true;
    });
    state.stageStatus = 200;
    delete state.stageBody;

    // Known vulnerable packages: the refusal names each one; other findings are told.
    state.stageStatus = 409;
    state.stageBody = { error: { code: 'vulnerable_packages', message: '既知の脆弱性がある依存パッケージを含むため、公開しませんでした。\n- lodash@4.17.20: GHSA-35jh-r3h4-6jhm（High、4.17.21 以上へ更新）', details: [{ id: 'GHSA-35jh-r3h4-6jhm', package: 'lodash', version: '4.17.20', fixed: '4.17.21' }] } };
    await fails(['stage', app, '--no-build'], /lodash@4\.17\.20: GHSA-35jh-r3h4-6jhm/);
    state.stageStatus = 200;
    delete state.stageBody;
    // The database out of reach: a decided refusal, not an unknown result to look into.
    state.stageStatus = 503;
    state.stageBody = { error: { code: 'advisories_unavailable', message: '依存パッケージの脆弱性を照合できなかったため、公開しませんでした。時間をおいてやり直してください' } };
    const seenBefore = state.seen.length;
    await assert.rejects(cli('stage', app, '--no-build'), (e) => {
      assert.match(e.stderr, /照合できなかったため、公開しませんでした/);
      assert.doesNotMatch(e.stderr, /resume|cancel|結果がわかりません/);
      return true;
    });
    assert.ok(!state.seen.slice(seenBefore).includes('GET /_deploy/v1/apps/demo_app'), 'no state lookup after a decided refusal');
    state.stageStatus = 200;
    delete state.stageBody;
    state.stageAdvisories = ['scheduler@0.25.0: GHSA-test（Moderate、修正版なし）'];
    assert.match((await cli('stage', app, '--no-build')).stdout, /脆弱性の注意: scheduler@0\.25\.0: GHSA-test/);
    delete state.stageAdvisories;
    // Creating apps by the company's rule (#465): asked for, looked up, and said by apps and check.
    assert.match((await cli('request-app', 'meeting_notes', '--purpose', '議事録を残す')).stdout, /申請しました（申請 ac-1）.*「アプリの作成」で承認/);
    assert.deepEqual(state.creationAsked, { purpose: '議事録を残す' });
    assert.match((await cli('request-app', 'meeting_notes', '--status')).stdout, /申請はありません[\s\S]*テナント管理者の承認が必要です/);
    state.creationRequest = { id: 'ac-1', state: 'rejected', requested_at: '2026-12-25', reason: '別の案で' };
    assert.match((await cli('request-app', 'meeting_notes', '--status')).stdout, /却下（申請 ac-1[\s\S]*管理者のメモ: 別の案で/);
    await fails(['request-app', 'meeting_notes'], /使い方: appbase\.mjs request-app/);
    await fails(['request-app', 'Meeting', '--status'], /使い方: appbase\.mjs request-app/);
    for (const [creation, said] of [['allowed', /まだ自分のアプリはありません[\s\S]*申請は要りません/], ['request', /request-app <アプリID>/], ['denied', /テナント管理者が禁止しています/]]) {
      state.appPages = { '': { apps: [], next_cursor: null, catalog_id: 'b'.repeat(64), creation } };
      assert.match((await cli('apps')).stdout, said);
    }
    state.appPages = { '': { apps: [], next_cursor: null, catalog_id: 'b'.repeat(64) } };
    assert.match((await cli('apps')).stdout, /運用者にアプリ ID の登録を依頼/);
    delete state.appPages;
    state.checkOverride = () => ({ ok: true, app: 'demo_app', errors: [], warnings: [], publish_refusal: '新しいアプリ demo_app を作るには、テナント管理者の承認が必要です' });
    assert.match((await cli('check', app)).stdout, /注意: このままでは公開できません。新しいアプリ demo_app/);
    delete state.checkOverride;
    const requested = await cli('request', app);
    assert.match(requested.stdout, /chat: 許可されています/);
    assert.match(requested.stdout, /weather: 申請中（申請 req-1）/);
    assert.match(requested.stdout, /「管理」→「外部への接続」で承認/);
    assert.deepEqual(Object.keys(state.requested), ['app']);
    assert.equal(JSON.parse(state.requested.app).id,'demo_app');
    const beforeInvalid=state.staged.length;
    renameSync(join(app,'server/index.ts'),join(app,'server/other.ts'));
    await fails(['stage',app,'--no-build'], /server\/index\.ts がありません/);
    renameSync(join(app,'server/other.ts'),join(app,'server/index.ts'));
    const checksBefore=state.seen.length;
    const checkWith = (extra) => run(process.execPath, [script, 'check', app], { env: { ...env, ...extra }, cwd: home });
    await assert.rejects(checkWith({ SERVER_SIZE: String(1024 * 1024 + 1) }), (e) => {
      assert.match(e.stderr,/1 MiB/);
      return true;
    });

    // What esbuild read must be in the app, or in the AppBase SDK it is linked to outside it (a
    // package named @appbase/sdk); anything else refuses the bundle and nothing is sent.
    mkdirSync(join(outside, 'sdk/src'), { recursive: true });
    writeFileSync(join(outside, 'sdk/src/server.ts'), 'export const x = 1');
    writeFileSync(join(outside, 'sdk/package.json'), '{"name":"@appbase/sdk"}');
    // Another package linked from outside the app is not the SDK: not allowed.
    mkdirSync(join(outside, 'elsewhere'), { recursive: true });
    writeFileSync(join(outside, 'elsewhere/package.json'), '{"name":"elsewhere"}');
    writeFileSync(join(outside, 'elsewhere/index.js'), 'export const s = 1');
    mkdirSync(join(app, 'ui/node_modules/@appbase'), { recursive: true });
    symlinkSync(join(outside, 'sdk'), join(app, 'ui/node_modules/@appbase/sdk'));
    // A package linked to the directory above the app would allow everything: it allows nothing.
    writeFileSync(join(app, '../beside.txt'), 'secret');
    symlinkSync(join(app, '..'), join(app, 'ui/node_modules/everything'));
    symlinkSync(join(outside, 'elsewhere'), join(app, 'ui/node_modules/elsewhere'));
    writeFileSync(join(app, 'server/lib.ts'), 'export const h = 2');
    const sdkReal = join(realpathSync(outside), 'sdk/src/server.ts');
    const inputs = (...paths) => ({ SERVER_INPUTS: paths.map((p) => `,${JSON.stringify(p)}:{}`).join('') });
    const rel = (p) => relative(realpathSync(app), p);
    await checkWith(inputs('server/lib.ts', rel(sdkReal), 'ui/node_modules/@appbase/sdk/src/server.ts', '<data:text/javascript,export default 3>'));
    for (const leak of [rel(join(realpathSync(outside), 'index.html')), '../../../../../../../etc/hosts', '/etc/hosts', 'ui/node_modules/everything/beside.txt', 'ui/node_modules/elsewhere/index.js', '<stdin>', 'server/missing.ts']) {
      await assert.rejects(checkWith(inputs('server/lib.ts', leak)), (e) => {
        assert.ok(e.stderr.includes(`サーバーコードが読み込む ${leak} はアプリの外のファイルです`), `${leak}: ${e.stderr}`);
        return true;
      });
    }
    assert.equal(state.staged.length,beforeInvalid);
    assert.equal(state.seen.length,checksBefore+1,'oversize or untrusted inputs are never sent');
    // Outside reads: a request from a JSON file (the env from the file or --env), refusals with
    // their reasons, and the app's requests with the entries a changed definition closed.
    const reqFile = join(home, 'exposure.json');
    writeFileSync(reqFile, JSON.stringify({ description: '経費の一覧', reads: [{ function: 'expense', description: '申請を取得' }] }));
    assert.match((await cli('expose', 'demo_app', '--status')).stdout, /demo_app: 申請はありません/);
    const sentBefore = state.seen.length;
    await fails(['expose', 'demo_app', '--file', reqFile], /env（または --env）は staging か prod/);
    await fails(['expose', 'demo_app'], /--file <申請の JSON> か --status/);
    writeFileSync(join(home, 'bad.json'), JSON.stringify({ env: 'staging', api: {} }));
    await fails(['expose', 'demo_app', '--file', join(home, 'bad.json')], /書けるのは env・description・reads だけです: api/);
    writeFileSync(join(home, 'other.json'), JSON.stringify({ env: 'prod', reads: [] }));
    await fails(['expose', 'demo_app', '--env', 'staging', '--file', join(home, 'other.json')], /--env staging と申請の env prod が違います/);
    assert.equal(state.seen.length, sentBefore, 'nothing is sent for a malformed request');
    const exposed = (await cli('expose', 'demo_app', '--env', 'staging', '--file', reqFile)).stdout;
    assert.match(exposed, /申請しました（申請 exp-1）/);
    assert.match(exposed, /「管理」→「外部からの読み取り」/);
    assert.match(exposed, /申請を取得/);
    assert.deepEqual(state.exposed, { description: '経費の一覧', reads: [{ function: 'expense', description: '申請を取得' }], env: 'staging' });
    await fails(['expose', 'demo_app', '--env', 'prod', '--file', reqFile], /いま動いている版がありません/);
    writeFileSync(reqFile,JSON.stringify({env:'staging',reads:[{function:'bad-name',description:'無効'}]}));
    await fails(['expose','demo_app','--file',reqFile], /関数名が使えません/);
    state.exposures = [{ id: 'exp-1', app: 'demo_app', env: 'staging', state: 'approved', requested_at: '2026-11-25T00:00:00Z', description: { heading: 'デモ（ステージング）の…', entries: [{ key: 'expense', text: '申請を取得', open: false }] }, closed: ['expense'] }];
    const listed = (await cli('expose', 'demo_app', '--status')).stdout;
    assert.match(listed, /ステージング: 許可済み（申請 exp-1/);
    assert.match(listed, /申請を取得（閉じています）/);
    assert.match(listed, /閉じています（定義が変わったため。申請し直して許可を受けてください）: expense/);

    await cli('logout');
    await fails(['whoami'], /ログインしていません/);
  } finally {
    srv.close();
  }
});

test('the update check tells of a newer plugin once a day and never fails a command', async () => {
  const installed = JSON.parse(readFileSync(join(plugin, 'plugin.json'), 'utf8')).version;
  const [major] = installed.split('.');
  let published = `${Number(major) + 1}.0.0`;
  let hits = 0;
  const srv = createServer((req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ name: 'appbase', version: published })); });
  await new Promise((done) => srv.listen(0, '127.0.0.1', done));
  const home = mkdtempSync(join(tmpdir(), 'appbase-update-'));
  const config = join(home, 'config');
  const url = `http://127.0.0.1:${srv.address().port}/plugin.json`;
  const env = (extra) => ({ ...process.env, APPBASE_NO_UPDATE_CHECK: '', APPBASE_CONFIG_DIR: config, APPBASE_UPDATE_URL: url, ...extra });
  const cli = (extra, ...args) => run(process.execPath, [script, ...args], { env: env(extra), cwd: home });
  try {
    const first = await cli({}, 'help');
    assert.match(first.stderr, new RegExp(`新しいバージョン ${published} があります（今は ${installed}）`));
    assert.match(first.stderr, /claude plugin update appbase@appbase/);
    assert.match(first.stderr, /codex plugin add appbase@appbase/);
    assert.match(first.stderr, /agy plugin install https:\/\/github\.com\/ymasaki\/appbase-plugin/);
    assert.doesNotMatch(first.stdout, /新しいバージョン/, 'the notice stays off stdout');
    assert.equal(hits, 1);
    assert.equal(statSync(join(config, 'update-check.json')).mode & 0o777, 0o600);

    // Within a day: no request, the cached notice still shows.
    const second = await cli({}, 'help');
    assert.equal(hits, 1);
    assert.match(second.stderr, /新しいバージョン/);

    // A day later, the published version equals the installed one: no notice.
    published = installed;
    const cache = join(config, 'update-check.json');
    const stale = JSON.parse(readFileSync(cache, 'utf8'));
    writeFileSync(cache, JSON.stringify({ ...stale, checked_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }));
    const third = await cli({}, 'help');
    assert.equal(hits, 2);
    assert.doesNotMatch(third.stderr, /新しいバージョン/);

    // Unreachable source, nothing cached: the command still succeeds, silently.
    rmSync(config, { recursive: true, force: true });
    const offline = await cli({ APPBASE_UPDATE_URL: 'http://127.0.0.1:9/plugin.json' }, 'help');
    assert.equal(offline.stderr, '');
    assert.match(offline.stdout, /appbase\.mjs login/);

    // Turned off: no request at all.
    rmSync(config, { recursive: true, force: true });
    published = '999.0.0';
    const off = await cli({ APPBASE_NO_UPDATE_CHECK: '1' }, 'help');
    assert.equal(hits, 2);
    assert.equal(off.stderr, '');
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('source publishing: stage sends the screens and their source, and pull', async () => {
  const { srv, state, site } = await server();
  const home = mkdtempSync(join(tmpdir(), 'appbase-sources-'));
  const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), APPBASE_ALLOW_HTTP: '1' };
  const cli = (...args) => run(process.execPath, [script, ...args], { env, cwd: home });
  const fails = async (args, pattern) => {
    await assert.rejects(cli(...args), (e) => { assert.match(e.stderr, pattern); return true; });
  };
  try {
    state.approved = true;
    await cli('login-start', site, '--remote');
    await cli('login-wait');

    // /uploads -> /builds -> /stage {candidate_id}: the source in ui/ and what its build wrote.
    const app = join(home, 'demo');
    await cli('new', app, '--id', 'demo_app', '--name', 'ソースデモ', '--no-install');
    prepare(app);
    update(app,{icon:'icon.svg'});
    writeFileSync(join(app, 'ui/public/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"/>');
    mkdirSync(join(app, 'server/lib'), { recursive: true });
    writeFileSync(join(app, 'server/lib/sync.ts'), 'export default async function() { return {}; }\n');
    // Any framework's files and settings come along; what is installed, built or hidden does not.
    const photo = Buffer.from([0x89, 0x50, 0, 0xff, 0xfe]);
    const theirs = { 'src/App.vue': '<template/>', 'src/List.svelte': '<p/>', 'src/main.jsx': 'x', 'vite.config.ts': 'export default {}', 'src/assets/photo.png': photo };
    for (const [rel, body] of Object.entries(theirs)) {
      mkdirSync(join(app, 'ui', rel, '..'), { recursive: true });
      writeFileSync(join(app, 'ui', rel), body);
    }
    writeFileSync(join(app, 'ui/.env.local'), 'TOKEN=hidden-value');
    mkdirSync(join(app, 'ui/public/sub'));
    writeFileSync(join(app, 'ui/public/sub/index.html'), '<p>二つ目</p>');

    const staged = await cli('stage', app, '--no-typecheck', '--notes', '画面と元ソース');
    assert.match(staged.stdout, /公開しました: demo_app ステージング 版 1/);
    assert.match(staged.stdout, /送りません.*ui\/\.env\.local/);
    const cand = state.staged[0].candidate;
    assert.equal(cand.source.format, 4);
    assert.ok('example.js' in cand.source.tests);
    assert.equal(cand.source.toolchain, 'v1');
    for (const [rel, body] of Object.entries(theirs)) assert.deepEqual(Buffer.from(cand.source.ui[rel], 'base64'), Buffer.from(body), rel);
    for (const rel of ['package.json', 'package-lock.json', 'src/main.ts', 'build.mjs', 'public/index.html']) assert.ok(rel in cand.source.ui, rel);
    assert.ok(!Object.keys(cand.source.ui).some((rel) => /^(node_modules|dist|vendor\/appbase-sdk)\/|(^|\/)\./.test(rel)));
    assert.ok(!JSON.stringify(cand.source).includes(Buffer.from('hidden-value').toString('base64').slice(0, 12)));
    assert.deepEqual(Object.keys(cand.source.ui_dist).sort(), ['icon.svg', 'index.html', 'styles.css', 'sub/index.html']);
    // A build that fails publishes nothing.
    const ownPkg = readFileSync(join(app, 'ui/package.json'), 'utf8');
    writeFileSync(join(app, 'ui/package.json'), JSON.stringify({ scripts: { build: 'node -e "process.exit(3)"' } }));
    const seenBeforeFail = state.seen.length;
    await assert.rejects(cli('stage', app));
    assert.equal(state.seen.length, seenBeforeFail);
    // The screens are what the sent source builds, not what this machine has: a file that is not
    // sent, a package put in by hand or an old ui/dist never reaches them.
    mkdirSync(join(app, 'ui/node_modules/by-hand'), { recursive: true });
    writeFileSync(join(app, 'ui/node_modules/by-hand/index.js'), '');
    writeFileSync(join(home, 'beside.txt'), '');
    for (const missing of ['.env.local', 'node_modules/by-hand/index.js', '../../beside.txt']) {
      const build = `node -e "require('fs').readFileSync('${missing}')" && ${COPY}`;
      writeFileSync(join(app, 'ui/package.json'), JSON.stringify({ scripts: { build } }));
      await run('npm', ['run', 'build'], { cwd: join(app, 'ui') });
      await fails(['stage', app], /送る内容だけでは画面をビルドできなかった/);
    }
    // npm exec and npx also search the global prefix, independently of PATH.
    const ui = join(app, 'ui');
    const prefix = join(home, 'global');
    const bin = join(prefix, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'their-tool'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(ui, 'node_modules/.bin/manual-tool'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const author = {
      ...env, PATH: `${bin}:${process.env.PATH}`, NPM_CONFIG_PREFIX: prefix,
      NPM_CONFIG_CACHE: join(home, 'cache'), NPM_CONFIG_REGISTRY: site, NPM_CONFIG_UPDATE_NOTIFIER: 'false',
      NPM_CONFIG_OFFLINE: 'false', NPM_CONFIG_YES: 'true',
    };
    const stage = (tmp = home) => run(process.execPath, [script, 'stage', app], { env: { ...author, TMPDIR: tmp }, cwd: home });
    const clean = (tmp = home) => assert.deepEqual(readdirSync(tmp).filter(name => name.startsWith('appbase-build-')), []);
    for (const cmd of ['their-tool', 'npx their-tool', 'npm exec -- their-tool', 'npx manual-tool']) {
      writeFileSync(join(ui, 'package.json'), JSON.stringify({ scripts: { build: `${cmd} && ${COPY}` } }));
      await run('npm', ['run', 'build'], { cwd: ui, env: author });
      await assert.rejects(stage(), /送る内容だけでは画面をビルドできなかった/, cmd);
      clean();
    }
    // A TMPDIR under ui/ would put the original node_modules/.bin back on npm's PATH.
    const nested = join(ui, '.tmp');
    mkdirSync(nested);
    for (const cmd of ['manual-tool', 'npx manual-tool', 'npm exec -- manual-tool']) {
      writeFileSync(join(ui, 'package.json'), JSON.stringify({ scripts: { build: `${cmd} && ${COPY}` } }));
      await assert.rejects(stage(nested), /node_modules.*TMPDIR/, cmd);
      clean(nested);
    }
    assert.deepEqual(state.seen.slice(seenBeforeFail), [], 'neither registry lookup nor upload');
    // The same command is available through both launchers when installed from the lock.
    const tool = join(ui, 'tool');
    mkdirSync(tool);
    writeFileSync(join(tool, 'package.json'), JSON.stringify({ name: 'their-tool', version: '1.0.0', bin: 'cli.js' }));
    writeFileSync(join(tool, 'cli.js'), '#!/usr/bin/env node\nconsole.log("from lock")\n', { mode: 0o755 });
    writeFileSync(join(ui, 'package.json'), JSON.stringify({
      devDependencies: { 'their-tool': 'file:tool' },
      scripts: { build: `npx their-tool && npm exec -- their-tool && ${COPY}` },
    }));
    await run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: ui, env: author });
    assert.equal((await stage()).stdout.match(/from lock/g)?.length, 2);
    clean();
    writeFileSync(join(ui, 'package-lock.json'), LOCK);
    writeFileSync(join(app, 'ui/package.json'), ownPkg);
    writeFileSync(join(app, 'ui/dist/old.html'), 'old');
    await cli('stage', app, '--no-typecheck');
    assert.ok(!('old.html' in state.staged.at(-1).candidate.source.ui_dist));
    assert.equal(cand.source.server['lib/sync.ts'], 'export default async function() { return {}; }\n');
    assert.match(cand.source.docs['app.md'], /<!-- appbase-doc-template -->/);
    assert.match(cand.source.docs['app.md'], /# ソースデモ/);

    // Build diagnostics (422) and build timeout (504) are handled distinctly from stage unknown.
    state.buildStatus = 422;
    state.buildBody = { error: { code: 'build_error', message: 'クラウドビルドでエラーが発生しました', details: [{ file: 'server/index.ts', line: 3, column: 2, reason: 'syntax_error' }] } };
    await fails(['stage', app, '--no-typecheck'], /server\/index\.ts:3:2: syntax_error/);
    state.buildStatus = 504;
    state.buildBody = undefined;
    await assert.rejects(cli('stage', app, '--no-typecheck'), (e) => {
      assert.match(e.stderr, /公開中の環境は変わっていないため/);
      assert.doesNotMatch(e.stderr, /resume|cancel/);
      return true;
    });
    // 503 sources_not_available is a decided refusal (does not trigger GET /apps/demo_app).
    const seenBefore = state.seen.length;
    state.buildStatus = 503;
    state.buildBody = { error: { code: 'sources_not_available', message: 'このセルではオンラインソースビルドがまだ有効になっていません' } };
    await fails(['stage', app, '--no-typecheck'], /まだ有効になっていません/);
    assert.ok(!state.seen.slice(seenBefore).includes('GET /_deploy/v1/apps/demo_app'));
    state.buildStatus = 200;
    delete state.buildBody;

    // pull restores the workspace cleanly with SHA-256 verification and toolchain assets.
    const pulled = join(home, 'restored');
    const pullOut = (await cli('pull', 'demo_app', pulled, '--env', 'staging', '--no-install')).stdout;
    assert.match(pullOut, /取得しました: .*demo_app ステージング バージョン 1）/);
    assert.match(pullOut, /trust-build/);
    assert.deepEqual(JSON.parse(readFileSync(join(pulled, 'appbase.json'), 'utf8')), { toolchain: 'v1', tests_format: 1, ui_build: 'unreviewed' });
    for (const [rel, body] of Object.entries(theirs)) assert.deepEqual(readFileSync(join(pulled, 'ui', rel)), Buffer.from(body), rel);
    // The pulled build is someone else's program: nothing runs it until it is said to be read.
    const ran = join(home, 'ran');
    const pulledPkg = JSON.parse(readFileSync(join(pulled, 'ui/package.json'), 'utf8'));
    pulledPkg.scripts.check = pulledPkg.scripts.build = `node -e "require('fs').writeFileSync(process.env.RAN,'')" && ${COPY}`;
    writeFileSync(join(pulled, 'ui/package.json'), JSON.stringify(pulledPkg));
    const ranCli = (...args) => run(process.execPath, [script, ...args], { env: { ...env, RAN: ran }, cwd: home });
    for (const args of [['check', pulled], ['stage', pulled], ['stage', pulled, '--no-typecheck'], ['test', pulled], ['dev', pulled]]) {
      await assert.rejects(ranCli(...args), (e) => { assert.match(e.stderr, /誰も確かめていません[\s\S]*trust-build/, args.join(' ')); return true; });
    }
    assert.ok(!existsSync(ran));
    assert.match((await ranCli('trust-build', pulled)).stdout, /確認済み/);
    assert.deepEqual(JSON.parse(readFileSync(join(pulled, 'appbase.json'), 'utf8')), { toolchain: 'v1', tests_format: 1 });
    await ranCli('stage', pulled);
    assert.ok(existsSync(ran));
    assert.deepEqual(state.staged.at(-1).candidate.source.server, cand.source.server);
    assert.ok(existsSync(join(pulled, 'tests/example.js')));
    assert.equal(readFileSync(join(pulled, 'server/lib/sync.ts'), 'utf8'), 'export default async function() { return {}; }\n');
    assert.ok(existsSync(join(pulled, 'ui/package.json')));
    assert.ok(existsSync(join(pulled, 'ui/build.mjs')));
    assert.equal(readFileSync(join(pulled, 'server/tsconfig.json'), 'utf8'), readFileSync(join(app, 'server/tsconfig.json'), 'utf8'));
    assert.ok(existsSync(join(pulled, 'ui/vendor/appbase-sdk/src/index.ts')));
    assert.ok(existsSync(join(pulled, 'AGENTS.md')));
    assert.ok(existsSync(join(pulled, 'reference/sdk.md')));
    assert.ok(existsSync(join(pulled, '.git')));
    await fails(['pull', 'demo_app', pulled, '--no-install'], /すでにあります/);

    // pull fails closed on SHA-256 mismatch and unsupported toolchain.
    state.sourceOverride = {
      app: 'demo_app', env: 'prod', version: 1, generation: 'g', build_id: 'b'.repeat(64),
      source_id: '0'.repeat(64), toolchain: 'v1',
      url: `http://127.0.0.1:${srv.address().port}/s3-get/${cand.sourceId}`, expires_at: '2099',
    };
    await fails(['pull', 'demo_app', join(home, 'bad-sha'), '--no-install'], /SHA-256 が一致しません/);
    assert.ok(!existsSync(join(home, 'bad-sha')));
    state.sourceOverride.toolchain = 'v99';
    await fails(['pull', 'demo_app', join(home, 'bad-tc'), '--no-install'], /ツールチェーン v99 に対応していません/);
    delete state.sourceOverride;

    // Source-mode stage must refuse a symlinked ui/ directory before collecting or uploading anything.
    const linked = join(home, 'linked-ui');
    await cli('new', linked, '--id', 'demo_app', '--name', 'リンク検証', '--no-install');
    const outsideUi = join(home, 'outside-ui');
    renameSync(join(linked, 'ui'), outsideUi);
    symlinkSync(outsideUi, join(linked, 'ui'));
    const seenBeforeLink = state.seen.length;
    await fails(['stage', linked, '--no-typecheck'], /ui は実際のフォルダである必要があります/);
    assert.equal(state.seen.length, seenBeforeLink, 'symlinked ui/ must fail before any API call');

    // Data export and staging reset (#263): scope=deploy_data, local guards, paginated CSV/JSON, and async wait.
    await fails(['export', 'demo_app', '--table', 'expense'], /scope=deploy_data[\s\S]*login .* --data/);
    await fails(['logs', 'demo_app'], /scope=deploy_data[\s\S]*login .* --data/);
    await fails(['reset-staging', 'demo_app'], /--confirm demo_app/);
    const seenBeforeWrongConfirm = state.seen.length;
    await fails(['reset-staging', 'demo_app', '--confirm', 'wrong'], /--confirm demo_app/);
    await fails(['reset-staging', 'demo_app', '--env', 'prod', '--confirm', 'demo_app'], /本番環境（prod）のデータは初期化できません/);
    assert.equal(state.seen.length, seenBeforeWrongConfirm, 'wrong confirm or prod must fail before any HTTP call');
    await fails(['reset-staging', 'demo_app', '--confirm', 'demo_app'], /scope=deploy_data[\s\S]*login .* --data/);

    const dataStart = await cli('login-start', site, '--remote', '--data');
    assert.ok(dataStart.stdout.includes(`${site}/deploy-login?code=`) && dataStart.stdout.includes('&scope=deploy_data'));
    assert.match(dataStart.stdout, /データの一括エクスポートとステージング初期化/);
    state.tokenScope = 'deploy_data';
    state.approved = true;
    const dataWait = await cli('login-wait');
    assert.match(dataWait.stdout, /範囲: 公開＋データ操作/);
    assert.match((await cli('whoami')).stdout, /範囲: 公開＋データ操作/);

    // Logs (#438): every page is followed, an empty one too, and the latest comes last.
    state.logQueries = [];
    const shown = await cli('logs', 'demo_app', '--since', '2h', '--level', 'warn', '--grep', '交通費');
    assert.match(shown.stdout, /^2026\/11\/1 9:01:00 actions\.approve 12ms（e1）\n  info  first\n2026\/11\/1 9:03:00 actions\.approve 12ms 失敗 internal: 失敗しました（e3）\n  warn  one\n        two \ufffd\[31m\n  （上限を超えた 2 行は残していません）\n$/);
    assert.equal(shown.stderr, '今日のログ: demo_app（staging）約 0.0 / 0.0 MB、会社全体 0.0 / 0.0 MB\n');
    assert.deepEqual(state.logQueries.map((q) => [q.env, q.after, q.level, q.q]), [['staging', undefined, 'warn', '交通費'], ['staging', 'p2', 'warn', '交通費'], ['staging', 'p3', 'warn', '交通費']]);
    assert.equal(new Set(state.logQueries.map((q) => `${q.since} ${q.until}`)).size, 1, 'every page reads the same range');
    state.logsMissing = true;
    const unmeasured = await cli('logs', 'demo_app', '--limit', '1');
    assert.match(unmeasured.stderr, /会社全体 未測定 \/ 0.0 MB/);
    assert.doesNotMatch(unmeasured.stderr, /上限に達しています/);
    state.logsMissing = false;
    state.logsFull = true;
    const one = await cli('logs', 'demo_app', '--env', 'prod', '--limit', '1', '--json');
    assert.deepEqual(JSON.parse(one.stdout).map((e) => e.id), ['e3']);
    assert.match(one.stderr, /新しいほうから 1 件[\s\S]*今日のログの上限に達しています/);
    state.logsFull = false;
    state.logsAppFull = true;
    assert.match((await cli('logs', 'demo_app', '--env', 'prod', '--limit', '1')).stderr, /demo_app（prod）の今日のログの上限に達しています/);
    state.logsAppFull = false;
    const none = await cli('logs', 'demo_app', '--grep', 'nothing', '--out', join(home, 'logs.txt'));
    assert.match(none.stdout, /0 件/);
    assert.match(none.stderr, /この範囲のログはありません/);
    await fails(['logs', 'demo_app', '--since', 'yesterday'], /--since は 30m/);
    await fails(['logs', 'demo_app', '--limit', '0'], /--limit は 1/);

    const exportedJsonPath = join(home, 'out.json');
    const jsonOut = (await cli('export', 'demo_app', '--table', 'expense', '--env', 'staging', '--format', 'json', '--out', exportedJsonPath)).stdout;
    assert.match(jsonOut, /2 件/);
    const parsedJson = JSON.parse(readFileSync(exportedJsonPath, 'utf8'));
    assert.equal(parsedJson.length, 2);
    assert.deepEqual(parsedJson.map((r) => r.id), ['r1', 'r2']);

    const exportedCsvPath = join(home, 'out.csv');
    await cli('export', 'demo_app', '--table', 'expense', '--env', 'prod', '--format', 'csv', '--out', exportedCsvPath);
    const rawCsv = readFileSync(exportedCsvPath, 'utf8');
    assert.ok(rawCsv.startsWith('\uFEFFid,data\r\n'),rawCsv);
    assert.ok(rawCsv.includes('""title"":""=SUM(A1)""') && rawCsv.includes('""amount"":-10'),rawCsv);
    assert.ok(rawCsv.includes('交通費,'),rawCsv);

    const resetDone = await run(process.execPath, [script, 'reset-staging', 'demo_app', '--confirm', 'demo_app', '--wait'], {
      env: { ...env, APPBASE_POLL_MS: '20' },
      cwd: home,
    });
    assert.match(resetDone.stdout, /初期化を受け付けました/);
    assert.match(resetDone.stdout, /初期化が完了しました: demo_app/);
    assert.match(resetDone.stdout, /レコード 2 件、履歴 3 件、ファイル 1 件/);
    assert.equal(state.resetRequests.length, 1);
    assert.equal(state.resetRequests[0].confirm, 'demo_app');
    assert.equal(state.resetRequests[0].expected_seq, 0);

    // Waiting fails explicitly if a newer reset_id overtakes the polling target (F10).
    state.onResetGet = (s) => {
      s.resetPolls = false;
      s.resetStatus = { available: true, mode: 'async', state: 'done', seq: 9, reset_id: 'rst-other', finished_at: '2026-11-28T00:05:00Z', failed_reason: null, deleted: { records: 0, history: 0, files: 0 } };
    };
    await fails(
      ['reset-staging', 'demo_app', '--confirm', 'demo_app', '--wait'],
      /別のステージング初期化が開始されたため/,
    );
    state.onResetGet = null;

    // R883 F1: invalid JSON body on /export fails explicitly without writing an incomplete file.
    const badJsonOut = join(home, 'bad-json.json');
    state.onExport = ({ res }) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{broken'); };
    await fails(['export', 'demo_app', '--table', 'expense', '--out', badJsonOut], /エクスポート応答の形式が正しくありません/);
    assert.equal(existsSync(badJsonOut), false);

    // R883 F3: raw JSON with unsafe integer aborts, while string containing the same digits succeeds.
    const unsafeIntOut = join(home, 'unsafe-int.json');
    state.onExport = ({ res }) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"entity":"expense","has_states":true,"fields":[{"id":"title","type":"text"},{"id":"amount","type":"number"}],"records":[{"id":"r1","title":"ok","amount":9007199254740993}],"next_after":null,"has_more":false}');
    };
    await fails(['export', 'demo_app', '--table', 'expense', '--out', unsafeIntOut], /JavaScript で正確に扱えない大きな整数（9007199254740993）/);
    assert.equal(existsSync(unsafeIntOut), false);

    const safeStrOut = join(home, 'safe-str.json');
    state.onExport = ({ res }) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"entity":"expense","has_states":true,"fields":[{"id":"title","type":"text"},{"id":"amount","type":"number"}],"records":[{"id":"r1","title":"9007199254740993","amount":100}],"next_after":null,"has_more":false}');
    };
    await cli('export', 'demo_app', '--table', 'expense', '--out', safeStrOut);
    assert.equal(JSON.parse(readFileSync(safeStrOut, 'utf8'))[0].title, '9007199254740993');

    // R900 F2 + F3: float/scientific notation beyond safe int (`9007199254740993.0`, `9007199254740993e0`),
    // non-finite (`1e400`), and malformed record entries (`[null]`) abort explicitly without writing files.
    for (const [tag, body, pattern] of [
      ['unsafe-float', '{"entity":"expense","has_states":true,"fields":[{"id":"amount","type":"number"}],"records":[{"id":"r1","amount":9007199254740993.0}],"next_after":null,"has_more":false}', /JavaScript で正確に扱えない大きな整数（9007199254740993\.0）/],
      ['unsafe-sci', '{"entity":"expense","has_states":true,"fields":[{"id":"amount","type":"number"}],"records":[{"id":"r1","amount":9007199254740993e0}],"next_after":null,"has_more":false}', /JavaScript で正確に扱えない大きな整数（9007199254740993e0）/],
      ['nonfinite', '{"entity":"expense","has_states":true,"fields":[{"id":"amount","type":"number"}],"records":[{"id":"r1","amount":1e400}],"next_after":null,"has_more":false}', /JavaScript で扱えない数値（1e400）/],
      ['null-record', '{"entity":"expense","has_states":true,"fields":[{"id":"amount","type":"number"}],"records":[null],"next_after":null,"has_more":false}', /エクスポート応答の形式が正しくありません/],
    ]) {
      const outPath = join(home, `bad-${tag}.json`);
      state.onExport = ({ res }) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); };
      await fails(['export', 'demo_app', '--table', 'expense', '--out', outPath], pattern);
      assert.equal(existsSync(outPath), false);
    }
    state.onExport = null;

    // R883 F5: 64-char entity ID is accepted while 65-char entity ID is refused locally.
    const maxEntity = 'e'.repeat(64);
    const maxOut = join(home, 'max-entity.json');
    await cli('export', 'demo_app', '--table', maxEntity, '--out', maxOut);
    assert.equal(JSON.parse(readFileSync(maxOut, 'utf8')).length, 2);
    await fails(['export', 'demo_app', '--table', 'e'.repeat(65)], /テーブル ID/);

    // R883 F6: timeout during --wait prints target reset_id and read-only status path instead of prompting retry.
    state.onResetGet = (s) => {
      s.resetPolls = false;
      s.resetStatus = { available: true, mode: 'async', state: 'restoring', stage: 'files_reclaim', seq: 10, reset_id: 'rst-timeout', finished_at: null, failed_reason: null, deleted: null };
    };
    const seenBeforeTimeout = state.seen.length;
    await fails(
      ['reset-staging', 'demo_app', '--confirm', 'demo_app', '--wait', '--timeout', '0.05'],
      /reset_id: rst-timeout[\s\S]*restoring \/ files_reclaim[\s\S]*GET \/_deploy\/v1\/apps\/demo_app\/staging\/reset/,
    );
    assert.ok(state.seen.slice(seenBeforeTimeout).every((line) => !line.startsWith('POST /_deploy/v1/apps/demo_app/staging/reset')));
    state.onResetGet = null;
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('app docs: template, check, stage, status, promote gate, pull', async () => {
  const { srv, state, site } = await server();
  const home = mkdtempSync(join(tmpdir(), 'appbase-docs-'));
  const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), APPBASE_ALLOW_HTTP: '1' };
  const cli = (...args) => run(process.execPath, [script, ...args], { env, cwd: home });
  const fails = async (args, pattern) => {
    await assert.rejects(cli(...args), (e) => { assert.match(e.stderr, pattern); return true; });
  };
  try {
    state.approved = true;
    await cli('login-start', site, '--remote');
    await cli('login-wait');

    // 1. new creates docs/app.md with template marker & expanded name (including $&, $1, __SERVER_REFERENCE__).
    const app = join(home, 'docapp');
    await cli('new', app, '--id', 'demo_app', '--name', '$& $1 __SERVER_REFERENCE__', '--no-install');
    // Formats 1 and 2 are about docs only: the template's example test is taken out here.
    rmSync(join(app, 'tests'), { recursive: true });
    const initDoc = readFileSync(join(app, 'docs/app.md'), 'utf8');
    assert.match(initDoc, /^<!-- appbase-doc-template -->\n# \$& \$1 __SERVER_REFERENCE__\n/);
    assert.match(readFileSync(join(app,'AGENTS.md'),'utf8'),/docs\/app\.md/);
    prepare(app);
    update(app,{icon:'icon.svg'});
    writeFileSync(join(app, 'ui/public/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"/>');

    // 2. check extracts the server code's static literal property keys, sends docs, prints doc_check floor/warnings,
    //    and rejects symlinks, dotfiles, uppercase .MD, non-.md, and oversized files in docs/.
    writeFileSync(join(app, 'server/rates.ts'), [
      'export const rates = async (properties: any) => {',
      'const a = await properties.get("tax_rate");',
      "const b = await properties.get('approval_limit');",
      'const k = "dynamic_ignored";',
      'const c = await properties.get(k);',
      'return [a, b, c];',
      '};',
    ].join('\n'));
    state.checkOverride = (b) => ({
      ok: true,
      app: 'demo_app',
      errors: [],
      warnings: [{ rule: 'SERVER', file: 'server/index.ts', message: '設定を確認' }],
      doc_check: {
        doc_count: Object.keys(b.docs || {}).length,
        floor: {
          has_app_md: Boolean(b.docs?.['app.md']),
          has_template_marker: Boolean(b.docs?.['app.md']?.includes('<!-- appbase-doc-template -->')),
          has_overview_content: !b.docs?.['app.md']?.includes('<!-- appbase-doc-template -->'),
          passes_prod_floor: !b.docs?.['app.md']?.includes('<!-- appbase-doc-template -->'),
        },
        warnings: [{ code: 'DOC_MISSING_PROPERTY', target: 'approval_limit', message: '設定値 `approval_limit` が未記載です' }],
      },
      rights: { roles: [], findings: [] },
      rights_text: '',
    });
    const chkTpl = (await cli('check', app)).stdout;
    assert.deepEqual(state.lastCheck.property_keys, ['approval_limit', 'tax_rate']);
    assert.ok('app.md' in state.lastCheck.docs);
    assert.match(chkTpl, /注意: 設定を確認 \(server\/index\.ts\) \[SERVER\]/);
    assert.match(chkTpl, /ドキュメント（docs\/app\.md）: 本番公開の基準を満たしていません（初期テンプレートマーカー/);
    assert.match(chkTpl, /ドキュメントの注意: 設定値 `approval_limit` が未記載です \(approval_limit\) \[DOC_MISSING_PROPERTY\]/);

    // Invalid docs/ inputs are refused before calling /check.
    const seenBeforeBad = state.seen.length;
    writeFileSync(join(app, 'docs/UPPER.MD'), '# bad');
    await fails(['check', app], /小文字 \.md のみ/);
    rmSync(join(app, 'docs/UPPER.MD'));
    writeFileSync(join(app, 'docs/notes.txt'), 'bad');
    await fails(['check', app], /小文字 \.md のみ/);
    rmSync(join(app, 'docs/notes.txt'));
    writeFileSync(join(app, 'docs/.hidden.md'), '# hidden');
    await fails(['check', app], /隠しファイルや node_modules/);
    rmSync(join(app, 'docs/.hidden.md'));
    writeFileSync(join(app, 'docs/big.md'), 'x'.repeat(32 * 1024 + 1));
    await fails(['check', app], /32 KiB まで/);
    rmSync(join(app, 'docs/big.md'));
    const outsideDoc = join(home, 'outside-doc.md');
    writeFileSync(outsideDoc, '# outside');
    symlinkSync(outsideDoc, join(app, 'docs/link.md'));
    await fails(['check', app], /リンクや特殊なファイル/);
    rmSync(join(app, 'docs/link.md'));
    assert.equal(state.seen.length, seenBeforeBad, 'invalid docs/ must fail locally before API call');

    // Leave out large docs, keeping the server for the required description check.
    for (const i of [1, 2, 3]) writeFileSync(join(app, `docs/part${i}.md`), 'あ'.repeat(8000));
    const largeChk = (await cli('check', app)).stdout;
    assert.match(largeChk, /docs\/ が大きいため、ドキュメントの事前検査は省きます/);
    assert.equal(state.lastCheck.docs, undefined);
    assert.ok(state.lastCheck.server);
    for (const i of [1, 2, 3]) rmSync(join(app, `docs/part${i}.md`));
    delete state.checkOverride;

    // 3. stage sends nested docs/, handles doc_check & formatted warnings,
    //    leaves docs out when docs/ is removed, and treats 503 source_docs_not_available as decided refusal.
    mkdirSync(join(app, 'docs/rules'), { recursive: true });
    writeFileSync(join(app, 'docs/app.md'), '# 文書デモ\n\n## 概要と業務の流れ\n- 目的: 経費の申請と承認の流れを管理するための社内アプリです。\n');
    writeFileSync(join(app, 'docs/rules/billing.md'), '# 請求ルール\n\n締め日メモ。\n');
    state.stageWarnings = [{ rule: 'DOC_POSSIBLY_STALE', file: 'docs/app.md', message: '仕様が変わっています' }];
    const stDoc = (await cli('stage', app, '--no-typecheck', '--notes', '文書あり')).stdout;
    assert.match(stDoc, /ドキュメント（docs\/app\.md）: 本番公開の基準を満たしています/);
    assert.match(stDoc, /注意: 仕様が変わっています \(docs\/app\.md\) \[DOC_POSSIBLY_STALE\]/);
    const withDocs = state.staged.at(-1).candidate;
    assert.equal(state.staged.at(-1).candidate.source.docs['rules/billing.md'], '# 請求ルール\n\n締め日メモ。\n');
    delete state.stageWarnings;

    // 503 source_docs_not_available during stage does NOT trigger GET /apps/demo_app.
    const seenBefore503 = state.seen.length;
    state.stageStatus = 503;
    state.stageBody = { error: { code: 'source_docs_not_available', message: 'このセルではアプリ文書の保存準備がまだ完了していません。少し待ってからやり直してください' } };
    await assert.rejects(cli('stage', app, '--no-typecheck'), (e) => {
      assert.match(e.stderr, /アプリ文書の保存準備がまだ完了していません/);
      assert.doesNotMatch(e.stderr, /resume|cancel|状態を確かめます/);
      return true;
    });
    assert.ok(!state.seen.slice(seenBefore503).includes('GET /_deploy/v1/apps/demo_app'));
    state.stageStatus = 200;
    delete state.stageBody;

    // No docs when docs/ is absent.
    const appNoDoc = join(home, 'nodoc');
    await cli('new', appNoDoc, '--id', 'demo_app', '--name', '文書なし', '--no-install');
    rmSync(join(appNoDoc, 'tests'), { recursive: true });
    rmSync(join(appNoDoc, 'docs'), { recursive: true, force: true });
    prepare(appNoDoc);
    update(appNoDoc,{icon:'icon.svg'});
    writeFileSync(join(appNoDoc, 'ui/public/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"/>');
    await cli('stage', appNoDoc, '--no-typecheck');
    const withoutDocs = state.staged.at(-1).candidate;
    assert.equal('tests' in withoutDocs.source, false);
    assert.equal('docs' in state.staged.at(-1).candidate.source, false);

    // 4. status displays generation & doc_summary, retries once on mismatch, fails if mismatch persists.
    state.statusResponses = [
      {
        app: 'demo_app',
        environments: { staging: { state: 'active', version: 2, generation: 'gen-new' } },
        doc_summary: { staging_generation: 'gen-old', source_available: true, passes_prod_floor: false, warnings: [] },
        unfinished_operations: [],
        urls: {},
      },
      {
        app: 'demo_app',
        environments: { staging: { state: 'active', version: 2, generation: 'gen-new' } },
        doc_summary: {
          staging_generation: 'gen-new',
          source_available: true,
          passes_prod_floor: true,
          overview_excerpt: '目的: 経費精算を効率化するアプリ',
          warnings: [{ code: 'DOC_MISSING_JOB', target: 'close_month', message: '定期ジョブ `close_month` の運用メモが未記載です' }],
        },
        unfinished_operations: [],
        urls: { staging: 'https://staging.example/', prod: 'https://prod.example/' },
      },
    ];
    const stOut = (await cli('status', 'demo_app')).stdout;
    assert.match(stOut, /ステージング: 版 2（公開中、世代 gen-new）/);
    assert.match(stOut, /ドキュメント確認（ステージング世代 gen-new）: 合格/);
    assert.match(stOut, /概要抜粋: 目的: 経費精算を効率化するアプリ/);
    assert.match(stOut, /ドキュメントの注意: 定期ジョブ `close_month` の運用メモが未記載です \(close_month\) \[DOC_MISSING_JOB\]/);
    assert.match(stOut, /appbase\.mjs promote demo_app --confirm-production --expected-generation gen-new/);

    state.statusResponses = [
      { app: 'demo_app', environments: { staging: { state: 'active', version: 2, generation: 'gen-a' } }, doc_summary: { staging_generation: 'gen-b', source_available: true, passes_prod_floor: true, warnings: [] }, unfinished_operations: [], urls: {} },
      { app: 'demo_app', environments: { staging: { state: 'active', version: 2, generation: 'gen-a' } }, doc_summary: { staging_generation: 'gen-b', source_available: true, passes_prod_floor: true, warnings: [] }, unfinished_operations: [], urls: {} },
    ];
    await fails(['status', 'demo_app'], /ステージング世代とドキュメント確認対象の世代が一致しません/);

    state.statusOverride = {
      app: 'demo_app',
      environments: { staging: { state: 'active', version: 1, generation: 'gen-legacy' } },
      doc_summary: { staging_generation: 'gen-legacy', source_available: false, passes_prod_floor: null, overview_excerpt: null, warnings: [] },
      unfinished_operations: [],
      urls: {},
    };
    assert.match((await cli('status', 'demo_app')).stdout, /旧形式ビルド（本番昇格時のドキュメント検査は対象外）/);
    delete state.statusOverride;

    // 5. promote passes expected_staging_generation and handles doc_required / generation_required / staging_changed.
    await fails(['promote', 'demo_app', '--confirm-production', '--expected-generation', 'bad/gen'], /--expected-generation は英数字/);
    state.promoteStatus = 422;
    state.promoteBody = { error: { code: 'doc_required', message: '本番へ出す前に docs/app.md にアプリの目的と業務の流れを記入してください', details: { missing: ['初期テンプレートマーカー <!-- appbase-doc-template --> を外してください'] } } };
    await assert.rejects(cli('promote', 'demo_app', '--confirm-production', '--expected-generation', 'gen-new'), (e) => {
      assert.match(e.stderr, /初期テンプレートマーカー <!-- appbase-doc-template --> を外してください/);
      assert.match(e.stderr, /docs\/app\.md の下書き・補完を作成してもらい/);
      return true;
    });
    assert.equal(state.lastPromoteBody.expected_staging_generation, 'gen-new');

    state.promoteStatus = 422;
    state.promoteBody = { error: { code: 'generation_required', message: '本番公開の確認に使ったステージング世代（expected_staging_generation）が不足しています。' } };
    await fails(['promote', 'demo_app', '--confirm-production'], /--expected-generation <世代>/);

    state.promoteStatus = 409;
    state.promoteBody = { error: { code: 'staging_changed', message: '確認後にステージングのバージョンが変わりました。' } };
    await fails(['promote', 'demo_app', '--confirm-production', '--expected-generation', 'gen-old'], /確認後にステージングが更新されています/);
    state.promoteStatus = 200;
    delete state.promoteBody;
    await cli('promote', 'demo_app', '--confirm-production', '--expected-generation', 'gen-new');
    assert.equal(state.lastPromoteBody.expected_staging_generation, 'gen-new');

    // 6. pull restores docs/, succeeds without them, and rejects an unknown format and unsafe paths.
    state.publishedSource = withDocs;
    const pulled2 = join(home, 'pulled-f2');
    await cli('pull', 'demo_app', pulled2, '--env', 'staging', '--no-install');
    assert.match(readFileSync(join(pulled2, 'docs/app.md'), 'utf8'), /^# 文書デモ/);
    assert.equal(readFileSync(join(pulled2, 'docs/rules/billing.md'), 'utf8'), '# 請求ルール\n\n締め日メモ。\n');

    state.publishedSource = withoutDocs;
    const pulled1 = join(home, 'pulled-f1');
    await cli('pull', 'demo_app', pulled1, '--env', 'staging', '--no-install');
    assert.equal(existsSync(join(pulled1, 'docs')), false);

    // Build raw bytes directly for invalid pull archive cases:
    const badRawPull = async (obj, pattern) => {
      const raw = Buffer.from(JSON.stringify(obj));
      const sid = sha(raw);
      state.sources[sid] = gzipSync(raw);
      state.sourceOverride = {
        app: 'demo_app', env: 'prod', version: 1, generation: 'g', build_id: 'b'.repeat(64),
        source_id: sid, toolchain: 'v1', url: `http://127.0.0.1:${srv.address().port}/s3-get/${sid}`, expires_at: '2099',
      };
      await fails(['pull', 'demo_app', join(home, `bad-${Math.random().toString(36).slice(2)}`), '--no-install'], pattern);
      delete state.sourceOverride;
    };
    const archive = (more = {}) => ({ format: 4, toolchain: 'v1', app: '{"id":"demo_app"}', server: { 'index.ts': 'export const actions={}' }, ui: {}, ui_dist: {}, ...more });
    await badRawPull(archive({ format: 5 }), /形式またはツールチェーンがこのプラグインと一致しません/);
    for (const format of [1, 2, 3]) await badRawPull(archive({ format }), /古い形式[\s\S]*0\.26\.0/);
    for (const rel of ['../evil.js', '/evil.js', 'node_modules/esbuild/bin/esbuild', 'src/node_modules/x.js']) {
      await badRawPull(archive({ ui: { [rel]: 'eA==' } }), /不正なパス/);
    }
    await badRawPull(archive({ ui: { 'src/main.js': 1 } }), /不正なパス/);
    await badRawPull(archive({ tests: { '../a.js': 'x' } }), /不正なテスト/);
    await badRawPull(archive({ tests: { 'a..b.js': 'x' } }), /不正なテスト/);
    await badRawPull(archive({ docs: { 'notes.txt': 'x' } }), /不正なドキュメント/);
    await badRawPull(archive({ docs: { '../evil.md': 'x' } }), /不正なパス/);
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('app tests: tests/ in check, builds, status, promote, rerun and appbase.json', async () => {
  const { srv, state, site } = await server();
  const home = mkdtempSync(join(tmpdir(), 'appbase-tests-'));
  const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), APPBASE_ALLOW_HTTP: '1' };
  const cli = (...args) => run(process.execPath, [script, ...args], { env, cwd: home });
  const fails = async (args, pattern) => {
    await assert.rejects(cli(...args), (e) => { assert.match(e.stderr, pattern); return true; });
  };
  try {
    state.approved = true;
    await cli('login-start', site, '--remote');
    await cli('login-wait');
    const app = join(home, 'tested');
    await cli('new', app, '--id', 'demo_app', '--name', 'テストあり', '--no-install');
    prepare(app);
    update(app,{icon:'icon.svg'});
    writeFileSync(join(app, 'ui/public/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"/>');
    // Only tests/*.js directly in tests/, not _ or . files, nor other files.
    writeFileSync(join(app, 'tests/limit.js'), 'async function test() {}\n');
    writeFileSync(join(app, 'tests/_shared.js'), '// test\n');
    writeFileSync(join(app, 'tests/notes.md'), '# memo');

    // check sends the tests and shows the redacted results; a failed test fails the check.
    const report = {
      format: 1, today: '2026-12-03', ran_at: '2026-12-03T00:00:00Z',
      files: [{ file: 'example.js', result: 'passed', passed: 1, failed: 0, unknown: 0 }, { file: 'limit.js', result: 'failed', passed: 1, failed: 1, unknown: 1 }],
      failures: [{ file: 'limit.js', step: 2, check: 'status', expected_status: 422, actual_status: 201 }],
      unknown: [{ file: 'limit.js', step: 3, why: 'deadline' }],
    };
    state.checkOverride = (b) => ({ ok: true, app: 'demo_app', errors: [], warnings: [], rights: { findings: [] }, rights_text: '',
      ...(b.tests ? { tests: { state: 'done', engine_commit: 'c0ffee', passed: 1, failed: 1, unknown: 1, report } } : {}) });
    await assert.rejects(cli('check', app), (e) => {
      assert.match(e.stdout, /テスト（2 ファイル）: 通過 1 \/ 失敗 1 \/ 不明 1/);
      assert.match(e.stdout, /NG tests\/limit\.js 手順 2: status（期待 422 \/ 実際 201）/);
      assert.match(e.stdout, /不明 tests\/limit\.js 手順 3: 時間切れ/);
      assert.match(e.stderr, /テストが失敗しました/);
      return true;
    });
    assert.deepEqual(Object.keys(state.lastCheck.tests), ['example.js', 'limit.js']);

    // Tests that do not fit the request are left to the build, while server is still sent when it fits.
    writeFileSync(join(app, 'tests/big.js'), '// ' + 'x'.repeat(61 * 1024) + '\n');
    const big = (await cli('check', app)).stdout;
    assert.match(big, /check ではテストを流しません/);
    assert.equal(state.lastCheck.tests, undefined);
    assert.equal(typeof state.lastCheck.server, 'string');
    assert.ok(state.lastCheck.server.length > 0);
    rmSync(join(app, 'tests/big.js'));
    delete state.checkOverride;

    // Even without tests/, check sends bundled server when it fits within MAX_JSON.
    renameSync(join(app, 'tests'), join(app, 'tests.bak'));
    await cli('check', app);
    assert.equal(state.lastCheck.tests, undefined);
    assert.equal(typeof state.lastCheck.server, 'string');
    assert.ok(state.lastCheck.server.length > 0);

    // No tests: require the same descriptions at 60 KiB and one byte beyond it.
    const engine = join(home, 'engine.cjs');
    writeFileSync(engine, `#!/usr/bin/env node
const [command, dir] = process.argv.slice(2);
if (command !== 'test' || dir !== process.env.EXPECT_DIR) process.exit(2);
console.log('local test');
if (!require(dir + '/app.json').guide) { console.error('guide がありません'); process.exit(1); }
`, { mode: 0o755 });
    const checkSize = (extra, binary = engine) => {
      const minimal = JSON.stringify({ app: readFileSync(join(app, 'app.json'), 'utf8'), server: '' });
      const size = 60 * 1024 - Buffer.byteLength(minimal) + extra;
      return run(process.execPath, [script, 'check', app], { cwd: home,
        env: { ...env, SERVER_SIZE: String(size), APPBASE_ENGINE: binary, EXPECT_DIR: realpathSync(app) } });
    };
    state.checkOverride = (b) => b.server && !JSON.parse(b.app).guide
      ? { ok: false, errors: ['guide がありません'] } : { ok: true, app: 'demo_app' };
    const { guide } = settings(app);
    for (const extra of [0, 1]) {
      const { stdout } = await checkSize(extra);
      assert.equal(Boolean(state.lastCheck.server), extra === 0);
      assert.equal(stdout.includes('local test'), extra === 1);
      update(app, { guide: undefined });
      await assert.rejects(checkSize(extra), (e) => {
        assert.match(e.stdout + e.stderr, /guide がありません/);
        assert.doesNotMatch(e.stdout, /検査に合格/);
        return true;
      });
      update(app, { guide });
    }
    await assert.rejects(checkSize(1, join(home, 'missing-engine')), /説明.*APPBASE_ENGINE/);
    state.checkOverride = () => ({ ok: true, tests: { state: 'not_run', reason: 'timeout' } });
    await fails(['check', app], /説明.*確かめられません/);
    delete state.checkOverride;
    renameSync(join(app, 'tests.bak'), join(app, 'tests'));

    // Refused locally, before anything is sent.
    const seen = state.seen.length;
    writeFileSync(join(app, 'tests/bad name.js'), '// test\n');
    await fails(['check', app], /tests\/bad name\.js の名前に使えない文字/);
    rmSync(join(app, 'tests/bad name.js'));
    writeFileSync(join(app, 'tests/bad..name.js'), '// test\n');
    await fails(['check', app], /tests\/bad\.\.name\.js の名前に使えない文字/);
    rmSync(join(app, 'tests/bad..name.js'));
    // Icon size and path length limits match manifest/icon.rs (100 chars, 1B..=64KiB).
    writeFileSync(join(app, 'ui/public/icon.svg'), '');
    await fails(['check', app], /1 バイト以上 64 KiB 以下/);
    writeFileSync(join(app, 'ui/public/icon.svg'), 'x'.repeat(65537));
    await fails(['check', app], /1 バイト以上 64 KiB 以下/);
    writeFileSync(join(app, 'ui/public/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"/>');
    update(app, { icon: 'a'.repeat(97) + '.svg' });
    await fails(['check', app], /100 文字以内/);
    update(app, { icon: 'icon.svg' });
    writeFileSync(join(app, 'tests/huge.js'), 'x'.repeat(1024 * 1024 + 1));
    await fails(['stage', app, '--no-typecheck'], /tests\/ の合計が上限（1 MiB）を超えています（tests\/huge\.js/);
    rmSync(join(app, 'tests/huge.js'));
    for (let i = 0; i < 200; i++) writeFileSync(join(app, `tests/t${String(i).padStart(3, '0')}.js`), '// test\n');
    await fails(['check', app], /上限（200 ファイル）を超えています/);
    for (let i = 0; i < 200; i++) rmSync(join(app, `tests/t${String(i).padStart(3, '0')}.js`));
    assert.equal(state.seen.length, seen, 'invalid tests/ must fail before any API call');

    // stage sends the tests and says they run.
    const staged = (await cli('stage', app, '--no-typecheck')).stdout;
    assert.match(staged, /テストをクラウドで実行中です/);
    const source = state.staged.at(-1).candidate.source;
    assert.deepEqual(Object.keys(source.tests).sort(), ['example.js', 'limit.js']);

    // A folder with tests gets tests_format; an unknown value is refused.
    const cfgPath = join(app, 'appbase.json');
    writeFileSync(cfgPath, JSON.stringify({ toolchain: 'v1' }));
    await cli('check', app);
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')), { toolchain: 'v1', tests_format: 1 });
    writeFileSync(cfgPath, JSON.stringify({ toolchain: 'v1', tests_format: 2 }));
    await fails(['stage', app, '--no-typecheck'], /tests_format（2）にこのプラグインは対応していません/);
    writeFileSync(cfgPath, JSON.stringify({ toolchain: 'v1', tests_format: 1 }));

    // pull restores tests/.
    const pulled = join(home, 'pulled');
    await cli('pull', 'demo_app', pulled, '--env', 'staging', '--no-install');
    assert.equal(readFileSync(join(pulled, 'tests/limit.js'), 'utf8'), 'async function test() {}\n');
    assert.ok(!existsSync(join(pulled, 'tests/_shared.js')));

    // status shows the results and whether production may take staging.
    state.statusOverride = {
      app: 'demo_app', environments: { staging: { state: 'active', version: 1, generation: 'g1' } }, unfinished_operations: [], urls: {},
      tests: { engine_commit: 'c0ffee', prod_has_tests: true,
        staging: { source_id: 'a'.repeat(64), has_tests: true, state: 'done', result: 'failed', engine_commit: 'c0ffee', ran_at: '2026-12-03T00:00:00Z', passed: 1, failed: 1, unknown: 0, report },
        promote: { allowed: false, code: 'tests_failed', message: 'テストが失敗しています' } },
    };
    const st = (await cli('status', 'demo_app')).stdout;
    assert.match(st, /テスト（ステージング）: 失敗（通過 1 \/ 失敗 1 \/ 不明 0/);
    assert.match(st, /本番への公開（テストの条件）: 止まります（tests_failed）: テストが失敗しています/);
    state.statusOverride.tests.staging = { source_id: 'a'.repeat(64), has_tests: true, state: 'pending', result: null, passed: 0, failed: 0, unknown: 0, report: null };
    state.statusOverride.tests.promote = { allowed: false, code: 'tests_pending', message: null };
    const pending = (await cli('status', 'demo_app')).stdout;
    assert.match(pending, /結果待ち/);
    assert.match(pending, /appbase\.mjs rerun-tests demo_app/);
    delete state.statusOverride.tests;
    assert.doesNotMatch((await cli('status', 'demo_app')).stdout, /テスト/);
    delete state.statusOverride;

    // promote: each refusal is explained; removing tests needs the explicit flag.
    state.promoteStatus = 422;
    state.promoteBody = { error: { code: 'tests_failed', message: 'テストが失敗しています', details: report } };
    await assert.rejects(cli('promote', 'demo_app', '--confirm-production'), (e) => {
      assert.match(e.stdout, /NG tests\/limit\.js 手順 2/);
      assert.match(e.stderr, /サーバーの処理・app\.json・テストを直して/);
      return true;
    });
    for (const [code, pattern] of [['tests_pending', /rerun-tests/], ['tests_unknown', /結果が不明/], ['tests_removed', /--confirm-tests-removed/]]) {
      state.promoteStatus = 409;
      state.promoteBody = { error: { code, message: code } };
      await fails(['promote', 'demo_app', '--confirm-production'], pattern);
      assert.equal(state.lastPromoteBody.confirm_tests_removed, undefined);
    }
    state.promoteStatus = 200;
    delete state.promoteBody;
    await cli('promote', 'demo_app', '--confirm-production', '--confirm-tests-removed');
    assert.equal(state.lastPromoteBody.confirm_tests_removed, true);

    // rerun-tests: staging's source, or a given one.
    assert.match((await cli('rerun-tests', 'demo_app')).stdout, /テストを流し直しています/);
    assert.deepEqual(state.lastRerun, {});
    await cli('rerun-tests', 'demo_app', '--source', 'b'.repeat(64));
    assert.deepEqual(state.lastRerun, { source_id: 'b'.repeat(64) });
    await fails(['rerun-tests', 'demo_app', '--source', 'xyz'], /--source はソース ID/);
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('new installs the template\'s packages without their install scripts', { skip: process.platform === 'win32' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'appbase-new-install-'));
  try {
    // A stand-in for npm that records its arguments and folder: no registry is asked.
    const bin = join(home, 'bin');
    const log = join(home, 'npm.log');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nprintf '%s\\n' "$PWD" "$*" >> "${log}"\n`, { mode: 0o755 });
    const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), PATH: `${bin}:${process.env.PATH}` };
    await run(process.execPath, [script, 'new', join(home, 'demo'), '--id', 'demo_app', '--name', 'デモ'], { env, cwd: home });
    const [cwd, args, ...rest] = readFileSync(log, 'utf8').trimEnd().split('\n');
    assert.deepEqual(rest, [], 'npm runs once');
    assert.match(cwd, /\/ui$/);
    assert.deepEqual(args.split(' ').slice(0, 2), ['install', '--ignore-scripts']);
    assert.ok(existsSync(join(home, 'demo/ui/package.json')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('knowledge push preserves UTF-8 content, size and digest on both upload paths', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kb-push-')));
  const requests = [];
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'unchanged', doc_id: 'sample', rev: 1 }));
  });
  try {
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const site = 'http://127.0.0.1:' + srv.address().port;
    writeFileSync(join(dir, 'knowledge.json'), JSON.stringify({ default_site: site, sites: { [site]: { token: TOKEN } } }));
    const push = (data) => {
      const file = join(dir, 'local.md');
      writeFileSync(file, data);
      return run(process.execPath, [join(plugin, 'skills/appbase/scripts/appbase-kb.mjs'), 'push', file, 'team/remote.md'],
        { env: { ...process.env, APPBASE_CONFIG_DIR: dir, APPBASE_SITE: site } });
    };
    await push('\uFEFF文書');
    assert.equal(requests.pop().body.content, '文書');
    for (const data of [Buffer.alloc(48 * 1024, 34), Buffer.from('文書'.repeat(16_384))]) {
      await push(data);
      const { path, body } = requests.pop();
      assert.ok(path.endsWith('/uploads'));
      assert.equal(body.content_sha256, sha(data));
      assert.equal(body.size_bytes, data.length);
    }
    for (const [invalid, error] of [[0xff, /UTF-8/], [0, /NUL/]]) {
      const bytes = Buffer.alloc(50 * 1024, 97);
      bytes[bytes.length - 1] = invalid;
      await assert.rejects(push(bytes), error);
    }
    assert.deepEqual(requests, []);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('knowledge pull protects drafts modified or created during parallel fetch', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kb-pull-race-')));
  const out = join(dir, 'docs');
  mkdirSync(out, { recursive: true });
  const aBody = 'remote a\n';
  const bBody = 'remote b\n';
  const cOld = 'tracked c v1\n';
  const cBody = 'remote c v2\n';
  writeFileSync(join(out, 'c.md'), cOld);
  writeFileSync(join(out, '.appbase-kb.json'), JSON.stringify({
    version: 1,
    files: { 'team/c.md': { doc_id: 'doc-c', space: 'team', path: 'c.md', rev: 1, content_sha256: sha(Buffer.from(cOld)) } },
  }));
  const srv = createServer((req, res) => {
    const reply = (body) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.includes('/tree?')) {
      return reply({
        items: [
          { doc_id: 'doc-a', path: 'a.md', rev: 1, content_sha256: sha(Buffer.from(aBody)) },
          { doc_id: 'doc-b', path: 'b.md', rev: 1, content_sha256: sha(Buffer.from(bBody)) },
          { doc_id: 'doc-c', path: 'c.md', rev: 2, content_sha256: sha(Buffer.from(cBody)) },
        ],
      });
    }
    if (req.url.includes('/a.md')) {
      return reply({ doc: { doc_id: 'doc-a', path: 'a.md', rev: 1, content_sha256: sha(Buffer.from(aBody)) }, content: aBody });
    }
    if (req.url.includes('/b.md')) {
      // Simulate user creating b.md while fetch is in flight.
      writeFileSync(join(out, 'b.md'), 'user new draft b\n');
      return reply({ doc: { doc_id: 'doc-b', path: 'b.md', rev: 1, content_sha256: sha(Buffer.from(bBody)) }, content: bBody });
    }
    if (req.url.includes('/c.md')) {
      // Simulate user editing tracked c.md while fetch is in flight.
      writeFileSync(join(out, 'c.md'), 'user edited draft c\n');
      return reply({ doc: { doc_id: 'doc-c', path: 'c.md', rev: 2, content_sha256: sha(Buffer.from(cBody)) }, content: cBody });
    }
    res.writeHead(404); res.end();
  });
  try {
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const site = 'http://127.0.0.1:' + srv.address().port;
    writeFileSync(join(dir, 'knowledge.json'), JSON.stringify({ default_site: site, sites: { [site]: { token: TOKEN } } }));
    const res = await run(process.execPath, [join(plugin, 'skills/appbase/scripts/appbase-kb.mjs'), 'pull', 'team', out],
      { env: { ...process.env, APPBASE_CONFIG_DIR: dir, APPBASE_SITE: site } });
    assert.match(res.stdout, /pulled 1 file\(s\)/);
    assert.match(res.stdout, /b\.md \(未追跡の既存ファイルを保護\)/);
    assert.match(res.stdout, /c\.md \(手元で変更された未送信原稿を保護\)/);
    assert.equal(readFileSync(join(out, 'a.md'), 'utf8'), aBody);
    assert.equal(readFileSync(join(out, 'b.md'), 'utf8'), 'user new draft b\n');
    assert.equal(readFileSync(join(out, 'c.md'), 'utf8'), 'user edited draft c\n');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('export json preserves U+2028 and U+2029 inside string values', async () => {
  const { srv, state, site } = await server();
  const home = mkdtempSync(join(tmpdir(), 'appbase-export-ls-'));
  const env = { ...process.env, APPBASE_CONFIG_DIR: join(home, 'config'), APPBASE_ALLOW_HTTP: '1' };
  const cli = (...args) => run(process.execPath, [script, ...args], { env, cwd: home });
  try {
    await cli('login-start', site, '--remote', '--data');
    state.approved = true;
    state.tokenScope = 'deploy_data';
    await cli('login-wait');
    const special = 'a\u2028b\u2029c\nd';
    state.onExport = ({ send }) => send(200, {
      records: [{ id: 'r1', text: special }],
      has_more: false,
      next_after: null,
    });
    const outFile = join(home, 'out.json');
    await cli('export', 'demo_app', '--table', 'expense', '--env', 'staging', '--format', 'json', '--out', outFile);
    const parsed = JSON.parse(readFileSync(outFile, 'utf8'));
    assert.deepEqual(parsed, [{ id: 'r1', text: special }]);
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('an address that is not the console\'s any more says so, and a refusal of AppBase keeps its own words', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'moved-')));
  let answer;
  const srv = createServer((req, res) => {
    req.resume();
    res.writeHead(answer.status, { 'Content-Type': answer.type });
    res.end(answer.body);
  });
  try {
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const site = 'http://127.0.0.1:' + srv.address().port;
    const saved = JSON.stringify({ default: site, default_site: site, sites: { [site]: { token: TOKEN } } });
    for (const name of ['credentials.json', 'knowledge.json']) writeFileSync(join(dir, name), saved);
    const env = { ...process.env, APPBASE_CONFIG_DIR: dir, APPBASE_SITE: site, APPBASE_ALLOW_HTTP: '1' };
    const script = (name, ...args) => run(process.execPath, [join(plugin, 'skills/appbase/scripts', name), ...args], { env });
    writeFileSync(join(dir, 'pending-login.json'), JSON.stringify({ site, secret: 'a'.repeat(64), remote: true }));
    const commands = [['appbase.mjs', 'whoami'], ['appbase.mjs', 'login-wait'], ['appbase-kb.mjs', 'spaces'], ['appbase-kb.mjs', 'login', site]];
    for (const [status, body] of [[421, 'unknown host'], [421, ''], [400, '<html>400 Bad Request</html>']]) {
      answer = { status, type: 'text/html', body };
      for (const [name, ...args] of commands) {
        await assert.rejects(script(name, ...args), (e) => {
          assert.ok(e.stderr.includes(`${site} は、今の管理画面のアドレスではないようです（HTTP ${status}）`), e.stderr);
          assert.ok(e.stderr.includes(`${name} login <管理画面のURL>`), e.stderr);
          return true;
        });
      }
    }
    answer = { status: 400, type: 'application/json', body: JSON.stringify({ error: { code: 'invalid_request', message: '入力が違います' } }) };
    await assert.rejects(script('appbase.mjs', 'whoami'), (e) => /入力が違います/.test(e.stderr) && !/アドレス/.test(e.stderr));
    answer = { status: 500, type: 'text/plain', body: 'down' };
    await assert.rejects(script('appbase.mjs', 'whoami'), (e) => /HTTP 500/.test(e.stderr) && !/アドレス/.test(e.stderr));
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
