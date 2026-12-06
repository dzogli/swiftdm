'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { parsePlaylist, downloadHls } = require('../src/main/hls');
const { DownloadEngine } = require('../src/main/engine');

const N = 24;
const segs = Array.from({ length: N }, (_, i) => crypto.randomBytes(40000 + i * 137));
const plain = Buffer.concat(segs);
const key = crypto.randomBytes(16);
const encSeq = segs.map((s, i) => { // IV = segment sequence number (media sequence 5)
  const iv = Buffer.alloc(16); iv.writeUInt32BE(5 + i, 12);
  const c = crypto.createCipheriv('aes-128-cbc', key, iv); return Buffer.concat([c.update(s), c.final()]);
});
const ivHex = '0x' + crypto.randomBytes(16).toString('hex');
const ivBuf = Buffer.from(ivHex.slice(2), 'hex');
const encIv = segs.map((s) => { const c = crypto.createCipheriv('aes-128-cbc', key, ivBuf); return Buffer.concat([c.update(s), c.final()]); });
const init = Buffer.from('FAKE-MP4-INIT');
let failSeg = -1, seen = 0;

const media = (name, extra = '', end = true, count = N) =>
  `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${name === 'encseq' ? 5 : 0}\n${extra}` +
  Array.from({ length: count }, (_, i) => `#EXTINF:4.0,\n${name}/s${i}.bin\n`).join('') + (end ? '#EXT-X-ENDLIST\n' : '');

const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  const send = (b, ct = 'application/octet-stream') => { res.writeHead(200, { 'Content-Type': ct, 'Content-Length': b.length }); res.end(b); };
  let m;
  if (u === '/master.m3u8') return send(Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nplain.m3u8\n'));
  if (u === '/low.m3u8') return send(Buffer.from(media('low', '', true, 3)));
  if (u === '/plain.m3u8') return send(Buffer.from(media('plain')));
  if (u === '/encseq.m3u8') return send(Buffer.from(media('encseq', '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n')));
  if (u === '/enciv.m3u8') return send(Buffer.from(media('enciv', `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=${ivHex}\n`)));
  if (u === '/fmp4.m3u8') return send(Buffer.from(media('plain', '#EXT-X-MAP:URI="init.mp4"\n')));
  if (u === '/live.m3u8') return send(Buffer.from(media('plain', '', false)));
  if (u === '/drm.m3u8') return send(Buffer.from(media('plain', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n')));
  if (u === '/range.m3u8') return send(Buffer.from(media('plain', '#EXT-X-BYTERANGE:100@0\n')));
  if (u === '/flaky.m3u8') return send(Buffer.from(media('flaky')));
  if (u === '/key.bin') return send(key);
  if (u === '/init.mp4') return send(init);
  if ((m = /^\/(plain|encseq|enciv|flaky|low)\/s(\d+)\.bin$/.exec(u))) {
    const i = +m[2];
    if (m[1] === 'flaky' && i === 7 && seen++ < 2) { res.writeHead(503); return res.end(); } // transient failures
    if (m[1] === 'plain' || m[1] === 'flaky') return setTimeout(() => send(segs[i]), 5);
    if (m[1] === 'low') return send(segs[i]);
    return send(m[1] === 'encseq' ? encSeq[i] : encIv[i]);
  }
  res.writeHead(404); res.end();
});

const fetchBuffer = (url) => new Promise((resolve, reject) => {
  http.get(url, (r) => {
    if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
    const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => resolve(Buffer.concat(c)));
  }).on('error', reject);
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-hls-'));
  const out = (n) => path.join(dir, n);
  let n = 0;
  const t = async (name, fn) => { try { await fn(); console.log('  ok  ', name); n++; } catch (e) { console.log('  FAIL', name, '\n      ', e.stack || e); process.exitCode = 1; } };
  const run = (file, extra = {}) => downloadHls({ url: `${base}/${file}`, fetchBuffer, outPath: out(file + '.out'), ...extra });
  const rejects = async (file, msg) => { try { await run(file); } catch (e) { return assert.strictEqual(e.message, msg); } assert.fail('should reject with ' + msg); };

  await t('parser: attrs with quoted commas, relative urls, master variants', async () => {
    const p = parsePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="avc1,mp4a",RESOLUTION=1x1\nv/a.m3u8\n', 'http://h/x/y.m3u8');
    assert.deepStrictEqual(p.variants.map((v) => [v.url, v.bandwidth]), [['http://h/x/v/a.m3u8', 1000]]);
  });
  await t('plain playlist: byte-exact', async () => {
    const r = await run('plain.m3u8');
    assert.strictEqual(r.ext, 'ts');
    assert(fs.readFileSync(out('plain.m3u8.out')).equals(plain));
  });
  await t('master: picks the highest bandwidth variant', async () => {
    const r = await run('master.m3u8');
    assert.strictEqual(r.segments, N);
    assert(fs.readFileSync(out('master.m3u8.out')).equals(plain));
  });
  await t('AES-128, IV from segment sequence number', async () => {
    await run('encseq.m3u8');
    assert(fs.readFileSync(out('encseq.m3u8.out')).equals(plain));
  });
  await t('AES-128, explicit IV', async () => {
    await run('enciv.m3u8');
    assert(fs.readFileSync(out('enciv.m3u8.out')).equals(plain));
  });
  await t('fMP4: init segment first, ext mp4', async () => {
    const r = await run('fmp4.m3u8');
    assert.strictEqual(r.ext, 'mp4');
    assert(fs.readFileSync(out('fmp4.m3u8.out')).equals(Buffer.concat([init, plain])));
  });
  await t('transient 503 on a segment is retried', async () => { await run('flaky.m3u8'); assert(fs.readFileSync(out('flaky.m3u8.out')).equals(plain)); });
  await t('live stream rejected', () => rejects('live.m3u8', 'LIVE_NOT_SUPPORTED'));
  await t('DRM (SAMPLE-AES) rejected', () => rejects('drm.m3u8', 'DRM_NOT_SUPPORTED'));
  await t('BYTERANGE rejected (not silently corrupted)', () => rejects('range.m3u8', 'BYTERANGE_NOT_SUPPORTED'));
  await t('progress is reported in order and ends at total', async () => {
    const seen2 = [];
    await run('plain.m3u8', { onProgress: (p) => seen2.push(p.done) });
    assert.deepStrictEqual(seen2, Array.from({ length: N }, (_, i) => i + 1));
  });
  await t('abort stops quickly with ABORTED', async () => {
    let stop = false;
    const p = run('plain.m3u8', { shouldStop: () => stop, onProgress: (x) => { if (x.done === 3) stop = true; } });
    await assert.rejects(p, /ABORTED/);
  });
  await t('resume from segment K gives a byte-exact file', async () => {
    const K = 9, f = out('resume.out');
    fs.writeFileSync(f, Buffer.concat(segs.slice(0, K)));
    await downloadHls({ url: `${base}/plain.m3u8`, fetchBuffer, outPath: f, startSegment: K });
    assert(fs.readFileSync(f).equals(plain));
  });

  // ---- through the download engine (what the app really uses) ----
  const waitStatus = (e, id, st, ms = 30000) => new Promise((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const it = e.get(id);
      if (it && it.status === st) { clearInterval(iv); res(it); }
      else if (it && it.status === 'error' && st !== 'error') { clearInterval(iv); rej(new Error('item error: ' + it.error)); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout waiting ' + st + ' got ' + (it && it.status))); }
    }, 40);
  });
  const mkEngine = (extra = {}) => new DownloadEngine({ stateFile: path.join(dir, 'state.json'), defaultDir: dir, ...extra });

  await t('engine: m3u8 url -> single .ts file with the right bytes and name', async () => {
    const e = mkEngine();
    const id = e.add({ url: base + '/plain.m3u8', dir, filename: 'Мой ролик' });
    const it = await waitStatus(e, id, 'completed');
    assert.strictEqual(it.filename, 'Мой ролик.ts');
    assert.strictEqual(it.kind, 'hls');
    assert(fs.readFileSync(it.path).equals(plain));
    assert(!fs.existsSync(it.path + '.part'));
    e.destroy();
  });
  await t('engine: fMP4 stream gets the .mp4 extension', async () => {
    const e = mkEngine();
    const id = e.add({ url: base + '/fmp4.m3u8', dir, filename: 'fm' });
    assert.strictEqual((await waitStatus(e, id, 'completed')).filename, 'fm.mp4');
    e.destroy();
  });
  await t('engine: pause, restart the engine, resume -> byte-exact', async () => {
    const e1 = mkEngine({ speedLimit: 200 * 1024 });
    const id = e1.add({ url: base + '/plain.m3u8', dir, filename: 'resumed' });
    await new Promise((r) => setTimeout(r, 2500));
    e1.pause(id);
    const p = await waitStatus(e1, id, 'paused');
    assert(p.downloaded > 0 && p.downloaded < plain.length, 'downloaded=' + p.downloaded);
    e1.destroy();
    const e2 = mkEngine();
    assert.strictEqual(e2.get(id).status, 'paused');
    e2.resume(id);
    const it = await waitStatus(e2, id, 'completed');
    assert(fs.readFileSync(it.path).equals(plain));
    e2.destroy();
  });
  await t('engine: live stream and DRM give clear messages', async () => {
    const e = mkEngine();
    const a = e.add({ url: base + '/live.m3u8', dir, filename: 'live' });
    const b = e.add({ url: base + '/drm.m3u8', dir, filename: 'drm' });
    assert(/трансляции/.test((await waitStatus(e, a, 'error')).error));
    assert(/DRM/.test((await waitStatus(e, b, 'error')).error));
    e.destroy();
  });


  console.log(`\n${n} passed`);
  server.close(); fs.rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
})();
