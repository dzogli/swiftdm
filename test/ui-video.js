'use strict';
// npx electron test/ui-video.js : loads extension/content.js into a page with a <video>, moves a real
// mouse over it, expects the button, clicks it and checks the message sent to the background.
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const html = `<html><body style="margin:0;background:#222;font:14px sans-serif;color:#ccc">
<div style="padding:12px">Тестовая страница</div>
<div id="player" style="position:relative;width:640px;height:360px;margin:20px">
  <video id="v" width="640" height="360" src="https://cdn.example/clip.mp4" style="background:#000"></video>
  <div id="cover" style="position:absolute;inset:0"></div><!-- a player overlay: video is NOT the top element -->
</div>
<video id="tiny" width="80" height="50" src="https://cdn.example/tiny.mp4" style="margin:20px"></video>
</body></html>`;
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 900, height: 600, show: true, webPreferences: { backgroundThrottling: false } });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  const js = (c) => win.webContents.executeJavaScript(c);
  await js(`window.__sent = []; window.chrome = {
    runtime: { sendMessage: (m, cb) => { window.__sent.push(m); cb && cb({ ok: true }); }, lastError: null },
    storage: { local: { get: (d, cb) => cb({ showVideoButton: window.__enabled !== false }) }, onChanged: { addListener: (f) => { window.__onChanged = f; } } } }; true`);
  await js(fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8'));
  await sleep(200);
  const btnState = () => js(`(() => { const h = [...document.documentElement.children].find(e => e.shadowRoot); if (!h) return null;
     const b = h.shadowRoot.getElementById('b'); const r = b.getBoundingClientRect(); const on = b.classList.contains('on');
     return { on, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: b.textContent.trim(), toast: h.shadowRoot.getElementById('t').textContent }; })()`);
  const move = async (x, y) => { win.webContents.sendInputEvent({ type: 'mouseMove', x, y }); await sleep(150); };
  let failed = 0;
  const check = (name, ok, extra) => { console.log(ok ? '  ok  ' : '  FAIL', name, extra || ''); if (!ok) failed++; };

  check('no button before the mouse is over a video', (await btnState()) === null);
  await move(450, 20); // outside any video
  check('no button when the mouse is outside the video', (await btnState()) === null);
  await move(300, 250); // over the video (covered by a player overlay)
  let s = await btnState();
  check('button appears over the video (even under a player overlay)', s && s.on, s && s.text);
  fs.writeFileSync(path.join(__dirname, 'ui-video.png'), (await win.webContents.capturePage()).toPNG());
  win.webContents.sendInputEvent({ type: 'mouseMove', x: s.x, y: s.y }); await sleep(100);
  win.webContents.sendInputEvent({ type: 'mouseDown', x: s.x, y: s.y, button: 'left', clickCount: 1 }); await sleep(30);
  win.webContents.sendInputEvent({ type: 'mouseUp', x: s.x, y: s.y, button: 'left', clickCount: 1 }); await sleep(300);
  const sent = await js('window.__sent');
  check('click sends downloadVideo with the video src', sent.length === 1 && sent[0].type === 'downloadVideo' && sent[0].url === 'https://cdn.example/clip.mp4', JSON.stringify(sent[0]));
  s = await btnState();
  check('success toast shown', /Отправлено/.test(s.toast), s.toast);
  await js(`document.getElementById('cover').addEventListener('click', () => { window.__playerClicked = true; })`);
  check('click on the button did not reach the player', !(await js('window.__playerClicked === true')));
  await js(`window.__onChanged({ showVideoButton: { newValue: false } })`);
  await move(300, 250); await move(310, 255);
  check('button hidden after switching it off in the popup', !(await btnState()).on);
  await js(`window.__onChanged({ showVideoButton: { newValue: true } })`);
  await move(30, 480); await move(40, 485); // tiny 80x50 video
  check('tiny videos (< 200x110) get no button', !(await btnState()).on);
  console.log(failed ? `\n${failed} FAILED` : '\nall ok');
  app.exit(failed ? 1 : 0);
});
