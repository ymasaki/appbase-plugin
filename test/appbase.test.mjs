// appbase.mjs against a local server that follows references/api.md (no AppBase cloud, no S3).
//   PLUGIN_DIR=<built plugin> node --test plugin/test/appbase.test.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const plugin = process.env.PLUGIN_DIR;
assert(plugin, 'PLUGIN_DIR (the output of scripts/build-plugin.sh) is required');
const script = join(plugin, 'skills/appbase/scripts/appbase.mjs');
const run = promisify(execFile);
const sha = (data) => createHash('sha256').update(data).digest('hex');
const TOKEN = 'tok_' + 'x'.repeat(40);

function server() {
  const state = { unfinished: true, approved: false, uploads: {}, objects: {}, staged: [], promoted: 0, stageStatus: 200, promoteStatus: 200, resumeStatus: 200, seen: [] };
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
    state.seen.push(`${req.method} ${url.pathname}`);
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
      return state.approved ? send(200, { token: TOKEN, expires_at: '2099-01-01T00:00:00.000Z', user: 'ann', tenant: 'acme' }) : send(428, { error: { code: 'pending', message: 'まだ承認されていません' } });
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: 'unauthorized', message: 'ログインが必要です' } });
    if (path === '/token' && req.method === 'DELETE') return send(204);
    if (path === '/me') return send(200, { user: 'ann', name: 'Ann', tenant: 'acme', service: 'https://www.example/', expires_at: '2099-01-01' });
    if (path === '/apps') return send(200, { apps: [{ app: 'demo_app', owner: null, environments: {}, urls: {} }] });
    if (path === '/check') return send(200, { ok: Boolean(body.spec['app.yaml']), app: 'demo_app', errors: [], warnings: [] });
    if (path === '/uploads') {
      const key = `acme/_uploads/u${Object.keys(state.uploads).length}.json`;
      state.uploads[key] = { ...body, id: `id-${key}` };
      return send(200, { upload_id: `id-${key}`, method: 'PUT', url: `http://127.0.0.1:${srv.address().port}/s3/${key}`, headers: { 'content-length': String(body.size), 'content-type': 'application/json', 'if-none-match': '*', 'x-amz-checksum-sha256': Buffer.from(body.sha256, 'hex').toString('base64') }, expires_at: '2099' });
    }
    if (path === '/apps/demo_app/stage') {
      const [key, upload] = Object.entries(state.uploads).find(([, u]) => u.id === body.upload_id);
      const source = JSON.parse(state.objects[key]);
      state.staged.push({ upload, source, notes: body.notes });
      if (state.stageStatus !== 200) return send(state.stageStatus, undefined);
      return send(200, { published: true, app: 'demo_app', env: 'staging', version: state.staged.length, operation: 'op', warnings: [], urls: { staging: 'https://staging.demo-app.example/', prod: 'https://demo-app.example/', console: 'https://www.example/login' } });
    }
    if (path === '/apps/demo_app') return send(200, { app: 'demo_app', environments: { staging: { state: 'maintenance', version: 1 } }, unfinished_operations: state.unfinished ? [{ operation: 'op-1', env: 'staging', action: 'stage', version: 2 }] : [], history: [], urls: {} });
    if (path === '/operations/op-1/resume') return send(state.resumeStatus, state.resumeStatus === 200 ? { published: true, app: 'demo_app', env: 'staging', version: 2, warnings: [] } : undefined);
    if (path === '/apps/demo_app/promote') {
      if (state.promoteStatus !== 200) return send(state.promoteStatus, undefined);
      if (body.confirm_production !== true) return send(428, { error: { code: 'confirmation_required', message: '確認が必要です' } });
      state.promoted++;
      return send(200, { published: true, app: 'demo_app', env: 'prod', version: 1, warnings: [], urls: {} });
    }
    return send(404, { error: { code: 'not_found', message: 'その API はありません' } });
  });
  return new Promise((done) => srv.listen(0, '127.0.0.1', () => done({ srv, state, site: `http://127.0.0.1:${srv.address().port}` })));
}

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
    const started = await cli('login-start', site);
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
    assert.match(who.stdout, /Ann（ann）/);
    assert.ok(!(started.stdout + waited.stdout + who.stdout).includes(TOKEN), 'the token is never printed');
    assert.match((await cli('apps')).stdout, /demo_app: 未使用/);

    // A new app from the template, with the SDK inside the app and no local engine.
    await fails(['new', join(home, 'bad'), '--id', 'Bad-Id', '--name', 'x'], /アプリ ID は/);
    await cli('new', join(home, 'demo'), '--id', 'demo_app', '--name', 'デモ', '--no-install');
    const app = join(home, 'demo');
    assert.match(readFileSync(join(app, 'spec/app.yaml'), 'utf8'), /^id: demo_app\nname: "デモ"\n/);
    const pkg = JSON.parse(readFileSync(join(app, 'ui/package.json'), 'utf8'));
    assert.equal(pkg.dependencies['@appbase/sdk'], 'file:vendor/appbase-sdk');
    assert.equal(pkg.scripts.check, 'tsc --noEmit && node build.mjs');
    assert.ok(existsSync(join(app, 'ui/vendor/appbase-sdk/src/index.ts')));
    const agents = readFileSync(join(app, 'AGENTS.md'), 'utf8');
    assert.ok(!/__[A-Z_]+__/.test(agents + readFileSync(join(app, 'ui/public/index.html'), 'utf8')), 'every placeholder is filled');
    assert.match(agents, /appbase\.mjs check \./);
    assert.match(agents, /## AppSpec reference\n\n# /);
    await fails(['new', app, '--id', 'demo_app', '--name', 'x', '--no-install'], /すでにあります/);

    assert.match((await cli('check', app, '--spec-only')).stdout, /spec の検査に合格しました（demo_app）/);

    // Stage: the declared size and digest match what reaches storage, and the build is the app's.
    mkdirSync(join(app, 'ui/dist'), { recursive: true });
    writeFileSync(join(app, 'ui/dist/index.html'), '<!doctype html><title>デモ</title>');
    writeFileSync(join(app, 'ui/dist/app.js'), 'console.log(1)');
    const staged = await cli('stage', app, '--no-build', '--notes', '最初の版');
    assert.match(staged.stdout, /公開しました: demo_app ステージング 版 1/);
    const sent = state.staged[0];
    assert.equal(sent.notes, '最初の版');
    assert.equal(Buffer.from(sent.source.files['index.html'], 'base64').toString(), '<!doctype html><title>デモ</title>');
    assert.ok(sent.source.spec['app.yaml'].startsWith('id: demo_app'));
    assert.deepEqual(Object.keys(sent.source).sort(), ['files', 'spec']);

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

    // An id with a comment and quotes is read; the display name is quoted for YAML and HTML.
    writeFileSync(join(app, 'spec/app.yaml'), readFileSync(join(app, 'spec/app.yaml'), 'utf8').replace('id: demo_app', "id: 'demo_app'  # コメント"));
    state.stageStatus = 200;
    assert.match((await cli('stage', app, '--no-build')).stdout, /公開しました: demo_app/);
    await cli('new', join(home, 'named'), '--id', 'named_app', '--name', '経費: <申請> & "x"', '--no-install');
    assert.match(readFileSync(join(home, 'named/spec/app.yaml'), 'utf8'), /^id: named_app\nname: "経費: <申請> & \\"x\\""\n/);
    assert.match(readFileSync(join(home, 'named/ui/public/index.html'), 'utf8'), /<title>経費: &lt;申請&gt; &amp; &quot;x&quot;<\/title>/);
    // A display name is inserted as is: no replacement patterns, no second substitution.
    for (const [dir, name, yaml] of [['dollar', '$& と $1', '"$& と $1"'], ['marker', '__SPEC_REFERENCE__', '"__SPEC_REFERENCE__"']]) {
      await cli('new', join(home, dir), '--id', `${dir}_app`, '--name', name, '--no-install');
      assert.equal(readFileSync(join(home, dir, 'spec/app.yaml'), 'utf8').split('\n')[1], `name: ${yaml}`);
      assert.match(readFileSync(join(home, dir, 'ui/public/index.html'), 'utf8'), new RegExp(`<title>${name.replace(/[$&]/g, (c) => (c === '&' ? '&amp;' : '\\$'))}</title>`));
      assert.ok(readFileSync(join(home, dir, 'AGENTS.md'), 'utf8').startsWith(`# ${name} (AppBase app)\n`));
    }
    await fails(['new', join(home, 'bad2'), '--id', 'bad_two', '--name', 'a\nb', '--no-install'], /改行や制御文字/);

    // Mostly Japanese spec under 60 Ki characters but over 64 KiB is not sent to /check.
    const big = join(home, 'named/spec/entities/big.yaml');
    writeFileSync(big, `# ${'あ'.repeat(30000)}\n`);
    const checks = state.seen.filter((s) => s === 'POST /_deploy/v1/check').length;
    assert.match((await cli('check', join(home, 'named'), '--spec-only')).stdout, /事前の検査は省きます/);
    assert.equal(state.seen.filter((s) => s === 'POST /_deploy/v1/check').length, checks);
    rmSync(big);

    // Nothing outside the app is read or sent: links at the start, in between and below.
    const outside = mkdtempSync(join(tmpdir(), 'appbase-outside-'));
    writeFileSync(join(outside, 'index.html'), 'secret');
    writeFileSync(join(outside, 'x.yaml'), 'id: x');
    const dist = join(app, 'ui/dist');
    rmSync(dist, { recursive: true });
    symlinkSync(outside, dist);
    const uploaded = state.staged.length;
    await fails(['stage', app, '--no-build'], /ui\/dist は実際のフォルダ/);
    rmSync(dist);
    mkdirSync(dist);
    writeFileSync(join(dist, 'index.html'), 'ok');
    symlinkSync(join(outside, 'index.html'), join(dist, 'leak.html'));
    await fails(['stage', app, '--no-build'], /リンクや特殊なファイル/);
    rmSync(join(dist, 'leak.html'));
    symlinkSync(join(outside, 'x.yaml'), join(app, 'spec/entities/linked.yaml'));
    await fails(['check', app, '--spec-only'], /リンクや特殊なファイル/);
    rmSync(join(app, 'spec/entities/linked.yaml'));
    assert.equal(state.staged.length, uploaded, 'nothing was uploaded');

    await cli('logout');
    await fails(['whoami'], /ログインしていません/);
  } finally {
    srv.close();
  }
});
