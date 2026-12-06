'use strict';
// Repeats an unthrottled multi-segment download many times to catch races.
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { DownloadEngine } = require('../src/main/engine');
const SIZE = +(process.argv[3] || 24 * 1024 * 1024 + 123);
const data = crypto.randomBytes(SIZE);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const jitter = process.argv[4] === 'jitter';
const server = http.createServer((req, res) => {
  const m = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
  const s = m ? +m[1] : 0, e = m && m[2] ? Math.min(+m[2], SIZE - 1) : SIZE - 1;
  const h = { 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1 };
  if (m) h['Content-Range'] = `bytes ${s}-${e}/${SIZE}`;
  res.writeHead(m ? 206 : 200, h);
  if (req.method === 'HEAD') return res.end();
  let pos = s;
  const tick = () => {
    if (pos > e || res.destroyed) return res.end();
    const n = Math.min(jitter ? 1 + Math.floor(Math.random() * 300000) : 256 * 1024, e - pos + 1);
    res.write(data.subarray(pos, pos + n)); pos += n;
    jitter && Math.random() < 0.3 ? setTimeout(tick, Math.random() * 20) : setImmediate(tick);
  };
  tick();
});
server.listen(0, '127.0.0.1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-st-'));
  const runs = +process.argv[2] || 20;
  let bad = 0;
  for (let i = 0; i < runs; i++) {
    const e = new DownloadEngine({ stateFile: path.join(dir, 's' + i + '.json'), defaultDir: dir, segments: 1 + (i % 16) });
    const id = e.add({ url: `http://127.0.0.1:${server.address().port}/f`, dir, filename: 'f' + i + '.bin' });
    const t0 = Date.now();
    let it;
    while (Date.now() - t0 < 20000) { it = e.get(id); if (it.status !== 'downloading' && it.status !== 'queued') break; await new Promise((r) => setTimeout(r, 20)); }
    const ok = it.status === 'completed' && sha(fs.readFileSync(it.path)) === sha(data);
    if (!ok) { bad++; console.log('run', i, 'segments', 1 + (i % 16), 'status', it.status, it.error, it.downloaded + '/' + it.size, JSON.stringify(it.segments.map((s) => [s.start, s.end, s.downloaded]))); }
    e.destroy();
  }
  console.log(`${runs - bad}/${runs} ok`);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
});
