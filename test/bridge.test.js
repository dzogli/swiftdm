'use strict';
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { startBridge } = require('../src/main/bridge');
let PORT = 0; // chosen at runtime, so the test never collides with an installed SwiftDM
const { DownloadEngine } = require('../src/main/engine');

const EXT = 'chrome-extension://' + 'a'.repeat(32);

function call(method, urlPath, { origin, host, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (origin) h.Origin = origin;
    if (host) h.Host = host;
    if (body) h['Content-Type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port: PORT, path: urlPath, method, headers: h }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-br-'));
  // Origin server A: records request headers, redirects /r to server B.
  const seenA = [], seenB = [];
  let portB;
  const B = http.createServer((req, res) => { seenB.push(req.headers); res.writeHead(200, { 'Content-Length': 5 }); res.end('hello'); });
  await new Promise((r) => B.listen(0, '127.0.0.1', r));
  portB = B.address().port;
  const A = http.createServer((req, res) => {
    seenA.push(req.headers);
    if (req.url === '/r') { res.writeHead(302, { Location: `http://127.0.0.1:${portB}/f` }); return res.end(); }
    res.writeHead(200, { 'Content-Length': 5 }); res.end(req.method === 'HEAD' ? undefined : 'hello');
  });
  await new Promise((r) => A.listen(0, '127.0.0.1', r));
  const portA = A.address().port;

  const engine = new DownloadEngine({ stateFile: path.join(dir, 's.json'), defaultDir: dir });
  const added = [];
  const links = [];
  const bridge = startBridge({ port: 0, version: '9.9.9', onLinks: (u) => links.push(u), onAdd: (m) => { added.push(m); return engine.add({ ...m, dir }); } });
  await new Promise((r) => bridge.once('listening', r));
  PORT = bridge.address().port;

  let n = 0;
  const t = async (name, fn) => { try { await fn(); console.log('  ok  ', name); n++; } catch (e) { console.log('  FAIL', name, '\n      ', e.message); process.exitCode = 1; } };
  const X = { 'X-SwiftDM': '1' };

  await t('/links: dedupes, keeps only http(s), rejects web pages and junk', async () => {
    const body = { urls: ['https://a.example/1.zip', 'https://a.example/1.zip', 'javascript:alert(1)', 'ftp://x/y', 'http://b.example/2.pdf'] };
    const r = await call('POST', '/links', { origin: EXT, headers: X, body });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(links[0], ['https://a.example/1.zip', 'http://b.example/2.pdf']);
    assert.strictEqual((await call('POST', '/links', { origin: EXT, headers: X, body: { urls: ['javascript:1'] } })).status, 400);
    assert.strictEqual((await call('POST', '/links', { origin: EXT, headers: X, body: { urls: 'x' } })).status, 400);
    assert.strictEqual((await call('POST', '/links', { origin: 'https://evil.example', headers: X, body })).status, 403);
    assert.strictEqual((await call('POST', '/links', { origin: EXT, body })).status, 403);
    assert.strictEqual(links.length, 1);
  });

  await t('ping works for extension origin', async () => {
    const r = await call('GET', '/ping', { origin: EXT, headers: X });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(JSON.parse(r.body).version, '9.9.9');
    assert.strictEqual(r.headers['access-control-allow-origin'], EXT);
  });
  await t('web page origin is rejected', async () => {
    const r = await call('GET', '/ping', { origin: 'https://evil.example', headers: X });
    assert.strictEqual(r.status, 403);
    assert(!r.headers['access-control-allow-origin']);
  });
  await t('REAL Chrome extension request: no Origin, Sec-Fetch-Site none -> accepted', async () => {
    const r = await call('GET', '/ping', { headers: { ...X, 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'cors' } });
    assert.strictEqual(r.status, 200);
  });
  await t('no Origin and no custom header -> rejected', async () => {
    assert.strictEqual((await call('GET', '/ping', {})).status, 403);
  });
  await t('web page (Sec-Fetch-Site cross-site, no Origin) -> rejected', async () => {
    assert.strictEqual((await call('GET', '/ping', { headers: { ...X, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  });
  await t('web page POST /add with web Origin -> rejected, nothing added', async () => {
    const before = added.length;
    const r = await call('POST', '/add', { origin: 'https://evil.example', headers: { ...X, 'Sec-Fetch-Site': 'cross-site' }, body: { url: 'http://127.0.0.1:1/x' } });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(added.length, before);
  });
  await t('web page preflight is refused', async () => {
    const r = await call('OPTIONS', '/add', { origin: 'https://evil.example' });
    assert.strictEqual(r.status, 403);
    assert(!r.headers['access-control-allow-origin']);
  });
  await t('DNS-rebinding Host is rejected', async () => {
    assert.strictEqual((await call('GET', '/ping', { origin: EXT, host: 'evil.example:17891', headers: X })).status, 403);
  });
  await t('missing X-SwiftDM header is rejected', async () => {
    assert.strictEqual((await call('GET', '/ping', { origin: EXT })).status, 403);
  });
  await t('preflight OPTIONS answers 204 for extension', async () => {
    const r = await call('OPTIONS', '/add', { origin: EXT });
    assert.strictEqual(r.status, 204);
  });
  await t('non-http URL rejected', async () => {
    const r = await call('POST', '/add', { origin: EXT, headers: X, body: { url: 'file:///etc/passwd' } });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(added.length, 0);
  });
  await t('add passes Cookie/Referer/UA to origin server', async () => {
    const r = await call('POST', '/add', { origin: EXT, headers: X, body: { url: `http://127.0.0.1:${portA}/file.bin`, cookie: 'sid=abc', referer: 'https://site.example/page', userAgent: 'TestUA/1' } });
    assert.strictEqual(r.status, 200);
    await new Promise((r2) => setTimeout(r2, 800));
    const h = seenA.find((x) => x.cookie);
    assert(h, 'origin saw no cookie');
    assert.strictEqual(h.cookie, 'sid=abc');
    assert.strictEqual(h.referer, 'https://site.example/page');
    assert.strictEqual(h['user-agent'], 'TestUA/1');
  });
  await t('Cookie is NOT forwarded to another host on redirect', async () => {
    seenA.length = 0; seenB.length = 0;
    await call('POST', '/add', { origin: EXT, headers: X, body: { url: `http://127.0.0.1:${portA}/r`, cookie: 'sid=secret', filename: 'r.bin' } });
    await new Promise((r) => setTimeout(r, 800));
    assert(seenA.some((x) => x.cookie === 'sid=secret'), 'A should get cookie');
    assert(seenB.length > 0, 'B was never contacted');
    assert(seenB.every((x) => !x.cookie), 'cookie leaked to B');
  });

  console.log(`\n${n} passed`);
  bridge.close(); engine.destroy(); A.close(); B.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
})();
