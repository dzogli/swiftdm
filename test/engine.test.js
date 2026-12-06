'use strict';
// Integration tests for DownloadEngine against a local HTTP server.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { DownloadEngine } = require('../src/main/engine');

const SIZE = 24 * 1024 * 1024 + 123; // odd size on purpose
const data = crypto.randomBytes(SIZE);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const EXPECT = sha(data);
const small = crypto.randomBytes(300 * 1024);

let hits = { range: 0, full: 0 };

const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/redir') { res.writeHead(302, { Location: '/file.bin' }); return res.end(); }
  if (u === '/cdn/AbCdEf123/') { // CDN-style link: no extension in the name, only Content-Type
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': small.length });
    return req.method === 'HEAD' ? res.end() : res.end(small);
  }
  if (u === '/small.bin') {
    res.writeHead(200, { 'Content-Length': small.length });
    return req.method === 'HEAD' ? res.end() : res.end(small);
  }
  const noRange = u === '/norange.bin';
  if (u !== '/file.bin' && !noRange) { res.writeHead(404); return res.end('nf'); }
  const base = { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="srv name.bin"' };
  if (!noRange) base['Accept-Ranges'] = 'bytes';
  const range = !noRange && req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
  if (range) {
    hits.range++;
    const s = +range[1], e = range[2] ? Math.min(+range[2], SIZE - 1) : SIZE - 1;
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${s}-${e}/${SIZE}`, 'Content-Length': e - s + 1 });
    if (req.method === 'HEAD') return res.end();
    // slow-ish chunks so pause tests have time to act
    let pos = s;
    const tick = () => {
      if (pos > e || res.destroyed) return res.end();
      const n = Math.min(256 * 1024, e - pos + 1);
      res.write(data.subarray(pos, pos + n)); pos += n;
      setImmediate(tick);
    };
    return tick();
  }
  hits.full++;
  res.writeHead(200, { ...base, 'Content-Length': SIZE });
  if (req.method === 'HEAD') return res.end();
  res.end(data);
});

function waitFor(engine, id, status, ms = 60000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const it = engine.get(id);
      if (it && it.status === status) { clearInterval(iv); resolve(it); }
      else if (it && it.status === 'error' && status !== 'error') { clearInterval(iv); reject(new Error('item error: ' + it.error)); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error('timeout waiting ' + status + ' got ' + (it && it.status))); }
    }, 50);
  });
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-'));
  const mk = (extra = {}) => new DownloadEngine({ stateFile: path.join(dir, 'state.json'), defaultDir: dir, ...extra });
  let passed = 0;
  const t = async (name, fn) => { try { await fn(); console.log('  ok  ', name); passed++; } catch (e) { console.log('  FAIL', name, '\n      ', e.stack || e); process.exitCode = 1; } };

  await t('multi-segment download is byte-exact', async () => {
    const e = mk();
    const id = e.add({ url: base + '/file.bin', dir, filename: 'a.bin' });
    const it = await waitFor(e, id, 'completed');
    assert.strictEqual(it.size, SIZE);
    assert.strictEqual(sha(fs.readFileSync(it.path)), EXPECT);
    assert(hits.range >= 8, 'expected many range requests, got ' + hits.range);
    assert(!fs.existsSync(it.path + '.part'));
    e.destroy();
  });

  await t('redirect + filename from Content-Disposition', async () => {
    const e = mk();
    const id = e.add({ url: base + '/redir', dir });
    const it = await waitFor(e, id, 'completed');
    assert.strictEqual(it.filename, 'srv name.bin');
    assert.strictEqual(sha(fs.readFileSync(it.path)), EXPECT);
    e.destroy();
  });

  await t('name without extension gets one from Content-Type', async () => {
    const e = mk();
    const id = e.add({ url: base + '/cdn/AbCdEf123/?sig=1', dir });
    const it = await waitFor(e, id, 'completed');
    assert.strictEqual(it.filename, 'AbCdEf123.mp4');
    e.destroy();
  });

  await t('existing file gets a (1) suffix', async () => {
    const e = mk();
    const id = e.add({ url: base + '/file.bin', dir, filename: 'a.bin' });
    const it = await waitFor(e, id, 'completed');
    assert.strictEqual(it.filename, 'a (1).bin');
    e.destroy();
  });

  await t('server without Range falls back to single stream', async () => {
    const e = mk();
    const id = e.add({ url: base + '/norange.bin', dir, filename: 'nr.bin' });
    const it = await waitFor(e, id, 'completed');
    assert.strictEqual(it.resumable, false);
    assert.strictEqual(sha(fs.readFileSync(it.path)), EXPECT);
    e.destroy();
  });

  await t('small file (< 1MB) downloads', async () => {
    const e = mk();
    const id = e.add({ url: base + '/small.bin', dir, filename: 'small.bin' });
    const it = await waitFor(e, id, 'completed');
    assert.strictEqual(sha(fs.readFileSync(it.path)), sha(small));
    e.destroy();
  });

  await t('pause then resume gives byte-exact file', async () => {
    const e = mk({ speedLimit: 6 * 1024 * 1024 });
    const id = e.add({ url: base + '/file.bin', dir, filename: 'p.bin' });
    await new Promise((r) => setTimeout(r, 1200));
    e.pause(id);
    const paused = await waitFor(e, id, 'paused');
    assert(paused.downloaded > 0 && paused.downloaded < SIZE, 'downloaded=' + paused.downloaded);
    assert(fs.existsSync(paused.path + '.part'));
    e.setSpeedLimit(0);
    e.resume(id);
    const it = await waitFor(e, id, 'completed');
    assert.strictEqual(sha(fs.readFileSync(it.path)), EXPECT);
    e.destroy();
  });

  await t('state survives restart (paused item resumes to exact file)', async () => {
    const e1 = mk({ speedLimit: 6 * 1024 * 1024 });
    const id = e1.add({ url: base + '/file.bin', dir, filename: 'r.bin' });
    await new Promise((r) => setTimeout(r, 1200));
    e1.pause(id);
    await waitFor(e1, id, 'paused');
    e1.destroy();
    const e2 = mk();
    const it0 = e2.get(id);
    assert(it0, 'item restored');
    assert.strictEqual(it0.status, 'paused');
    e2.resume(id);
    const it = await waitFor(e2, id, 'completed');
    assert.strictEqual(sha(fs.readFileSync(it.path)), EXPECT);
    e2.destroy();
  });

  await t('speed limit is respected (~2MB/s)', async () => {
    const e = mk({ speedLimit: 2 * 1024 * 1024 });
    const id = e.add({ url: base + '/small.bin', dir, filename: 'lim.bin' });
    const t0 = Date.now();
    await waitFor(e, id, 'completed');
    e.destroy();
    // 300KB at 2MB/s is fast; just ensure it completed. Real throttle check below.
    const e2 = mk({ speedLimit: 1024 * 1024 });
    const id2 = e2.add({ url: base + '/file.bin', dir, filename: 'lim2.bin' });
    await new Promise((r) => setTimeout(r, 3000));
    const snap = e2.get(id2);
    assert(snap.downloaded < 8 * 1024 * 1024, 'throttle ineffective: ' + snap.downloaded);
    e2.cancel(id2, true);
    e2.destroy();
  });

  await t('HTTP 404 -> error status', async () => {
    const e = mk();
    const id = e.add({ url: base + '/missing', dir, filename: 'm.bin' });
    const it = await waitFor(e, id, 'error');
    assert(/404/.test(it.error), it.error);
    e.destroy();
  });

  await t('cancel removes item and part file', async () => {
    const e = mk({ speedLimit: 2 * 1024 * 1024 });
    const id = e.add({ url: base + '/file.bin', dir, filename: 'c.bin' });
    await new Promise((r) => setTimeout(r, 800));
    e.cancel(id, true);
    assert(!e.get(id));
    await new Promise((r) => setTimeout(r, 300));
    assert(!fs.existsSync(path.join(dir, 'c.bin.part')));
    e.destroy();
  });

  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} passed`);
  process.exit(process.exitCode || 0);
})();
