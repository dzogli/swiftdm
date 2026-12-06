'use strict';
// Run with: npx electron test/smoke.js  -> writes test/smoke-*.png
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-ud-'));
const dl = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-dl-'));
app.setPath('userData', ud);
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ downloadDir: dl }));
const data = Buffer.alloc(200 * 1024 * 1024, 7);
const server = http.createServer((req, res) => {
  const m = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
  const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : data.length - 1;
  const h = { 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1 };
  if (m) { h['Content-Range'] = `bytes ${s}-${e}/${data.length}`; }
  res.writeHead(m ? 206 : 200, h);
  if (req.method === 'HEAD') return res.end();
  let pos = s;
  const tick = () => {
    if (pos > e || res.destroyed) return res.end();
    const n = Math.min(64 * 1024, e - pos + 1);
    res.write(data.subarray(pos, pos + n)); pos += n;
    setTimeout(tick, 4);
  };
  tick();
});

server.listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  require('../src/main/main.js');
  await app.whenReady();
  await new Promise((r) => setTimeout(r, 1500));
  const win = BrowserWindow.getAllWindows()[0];
  const js = (c) => win.webContents.executeJavaScript(c);
  const errs = [];
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 2) errs.push(msg); });
  await js(`api.add(['${base}/video.mp4','${base}/archive.zip','${base}/setup.exe'])`);
  await new Promise((r) => setTimeout(r, 3500));
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(__dirname, 'smoke-main.png'), img.toPNG());
  await js(`document.getElementById('btn-add').click()`);
  await new Promise((r) => setTimeout(r, 500));
  fs.writeFileSync(path.join(__dirname, 'smoke-add.png'), (await win.webContents.capturePage()).toPNG());
  const ping = await new Promise((res) => http.get({ host: '127.0.0.1', port: 17891, path: '/ping', headers: { Origin: 'chrome-extension://' + 'a'.repeat(32), 'X-SwiftDM': '1' } }, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(r.statusCode + ' ' + d)); }).on('error', (e) => res('ERR ' + e.message)));
  console.log('bridge ping:', ping);
  console.log('console errors:', JSON.stringify(errs));
  console.log('rows:', await js(`document.querySelectorAll('.row, .download-row, [data-id]').length`));
  app.exit(0);
  process.on('exit', () => { try { fs.rmSync(dl, { recursive: true, force: true }); } catch (_) {} });
});
