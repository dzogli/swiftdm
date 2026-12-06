'use strict';
// npx electron test/ui-pause.js : real mouse clicks on pause / resume buttons of a row.
const { app, BrowserWindow } = require('electron');
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-ud-'));
const dl = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-dl-'));
app.setPath('userData', ud);
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ downloadDir: dl }));
const data = Buffer.alloc(300 * 1024 * 1024, 7);
const server = http.createServer((req, res) => {
  const m = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
  const s = m ? +m[1] : 0, e = m && m[2] ? +m[2] : data.length - 1;
  const h = { 'Accept-Ranges': 'bytes', 'Content-Length': e - s + 1 };
  if (m) h['Content-Range'] = `bytes ${s}-${e}/${data.length}`;
  res.writeHead(m ? 206 : 200, h);
  if (req.method === 'HEAD') return res.end();
  let pos = s;
  const tick = () => { if (pos > e || res.destroyed) return res.end(); const n = Math.min(64 * 1024, e - pos + 1); res.write(data.subarray(pos, pos + n)); pos += n; setTimeout(tick, 6); };
  tick();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
server.listen(0, '127.0.0.1', async () => {
  require('../src/main/main.js');
  await app.whenReady(); await sleep(1500);
  const win = BrowserWindow.getAllWindows()[0]; win.webContents.setBackgroundThrottling(false); win.show(); win.focus();
  const js = (c) => win.webContents.executeJavaScript(c);
  const click = async (sel) => {
    const r = await js(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
    if (!r) return false;
    win.webContents.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
    await sleep(60);
    win.webContents.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    await sleep(30);
    win.webContents.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    return true;
  };
  const status = () => js(`document.querySelector('.row .status, .row .badge, .row .speed') ? document.querySelector('.row .speed').textContent : 'no-row'`);
  await js(`api.add(['http://127.0.0.1:${server.address().port}/big.bin'])`);
  await sleep(2000);
  // hover the row so action buttons are visible
  const row = await js(`(() => { const r = document.querySelector('.row').getBoundingClientRect(); return { x: Math.round(r.x + 200), y: Math.round(r.y + r.height / 2) }; })()`);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: row.x, y: row.y });
  await sleep(300);
  console.log('before:', await status());
  await js(`window.__clicks = []; document.addEventListener('click', (e) => window.__clicks.push((e.target.closest('.act')||e.target).outerHTML.slice(0,60)), true); document.addEventListener('mousedown', (e) => window.__clicks.push('down:' + e.target.tagName), true)`);
  console.log('click pause ->', await click('.row .act[data-action="pause"]'));
  await sleep(1200);
  console.log('events:', JSON.stringify(await js(`window.__clicks`)));
  console.log('engine says:', JSON.stringify((await js(`api.list()`)).map((i) => i.status)));
  console.log('after pause:', await status(), '| buttons:', await js(`[...document.querySelectorAll('.row .act')].map(b => b.dataset.action).join(',')`));
  console.log('click resume ->', await click('.row .act[data-action="resume"]'));
  await sleep(1500);
  console.log('after resume:', await status());
  win.webContents.capturePage().then((i) => fs.writeFileSync(path.join(__dirname, 'ui-pause.png'), i.toPNG()));
  await sleep(500);
  app.exit(0);
});
