'use strict';
// Runs extension/background.js in a sandbox with a fake `chrome` + `fetch` and checks the
// video-detection and "download this video" logic.
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const posts = [];
const listeners = {};
const mk = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
const chrome = {
  runtime: { onInstalled: mk('onInstalled'), onStartup: mk('onStartup'), onMessage: mk('onMessage'), lastError: null, getURL: (p) => 'chrome-extension://x/' + p },
  storage: { local: { get: async (d) => ({ ...d }), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
  downloads: { onCreated: mk('dl'), cancel: async () => {}, erase: async () => {} },
  contextMenus: { removeAll: (cb) => cb && cb(), create: (o, cb) => cb && cb(), onClicked: mk('ctx') },
  cookies: { getAll: async () => [{ name: 'sid', value: 'abc' }] },
  notifications: { create: () => {} },
  webRequest: { onResponseStarted: mk('wr') },
  tabs: { onUpdated: mk('tabsUpd'), onRemoved: mk('tabsRm') },
};
const fetchStub = async (url, init) => {
  if (url.endsWith('/ping')) return { ok: true, json: async () => ({ app: 'SwiftDM', version: '9' }) };
  posts.push(JSON.parse(init.body));
  return { ok: true, json: async () => ({ ok: true, id: '1' }) };
};
const ctx = vm.createContext({ chrome, fetch: fetchStub, console, setTimeout, clearTimeout, URL, AbortController, navigator: { userAgent: 'UA' }, Promise });
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8'), ctx);

const resp = (url, status, headers) => ({ tabId: 7, url, statusCode: status, method: 'GET', responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })) });
const ask = (msg, sender) => new Promise((res) => listeners.onMessage(msg, sender, res));
const sender = { tab: { id: 7, url: 'https://site.example/watch' } };

(async () => {
  let n = 0;
  const t = async (name, fn) => { try { await fn(); console.log('  ok  ', name); n++; } catch (e) { console.log('  FAIL', name, '\n      ', e.message); process.exitCode = 1; } };
  const MB = 1024 * 1024;

  await t('no media yet -> no-media', async () => {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(await ask({ type: 'downloadVideo', url: null, title: 'T' }, sender))), { ok: false, error: 'no-media' });
  });
  await t('detects mp4 by content-type, picks the biggest file', async () => {
    listeners.wr(resp('https://cdn.example/small.mp4', 200, { 'content-type': 'video/mp4', 'content-length': String(2 * MB) }));
    listeners.wr(resp('https://cdn.example/main.mp4?token=1', 206, { 'content-type': 'video/mp4', 'content-range': `bytes 0-999/${50 * MB}` }));
    listeners.wr(resp('https://cdn.example/ad.mp4', 200, { 'content-type': 'video/mp4', 'content-length': String(1 * MB) }));
    posts.length = 0;
    const r = await ask({ type: 'downloadVideo', url: null, title: 'Мой: ролик?', pageUrl: 'https://site.example/watch' }, sender);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].url, 'https://cdn.example/main.mp4?token=1');
    assert.strictEqual(posts[0].filename, 'Мой ролик.mp4');
    assert.strictEqual(posts[0].referer, 'https://site.example/watch');
    assert.strictEqual(posts[0].cookie, 'sid=abc');
  });
  await t('tiny files, other tabs, POST, and non-media are ignored', async () => {
    listeners.wr(resp('https://cdn.example/click.mp3', 200, { 'content-type': 'audio/mpeg', 'content-length': '5000' }));
    listeners.wr({ ...resp('https://cdn.example/x.mp4', 200, { 'content-type': 'video/mp4', 'content-length': String(90 * MB) }), tabId: 99 });
    listeners.wr({ ...resp('https://cdn.example/y.mp4', 200, { 'content-type': 'video/mp4', 'content-length': String(90 * MB) }), method: 'POST' });
    listeners.wr(resp('https://cdn.example/page.html', 200, { 'content-type': 'text/html', 'content-length': String(90 * MB) }));
    posts.length = 0;
    await ask({ type: 'downloadVideo', url: null, title: 'T' }, sender);
    assert.strictEqual(posts[0].url, 'https://cdn.example/main.mp4?token=1');
  });
  await t('YouTube-style / ranged segment URLs are not offered', async () => {
    listeners.tabsUpd(7, { status: 'loading', url: 'https://other.example/' }); // new page clears the tab
    listeners.wr(resp('https://rr1.googlevideo.com/videoplayback?id=1', 200, { 'content-type': 'video/mp4', 'content-length': String(90 * MB) }));
    listeners.wr(resp('https://cdn.example/seg.mp4?bytestart=0&byteend=999', 206, { 'content-type': 'video/mp4', 'content-range': `bytes 0-999/${90 * MB}` }));
    const r = await ask({ type: 'downloadVideo', url: null, title: 'T' }, sender);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'no-media');
  });
  await t('HLS-only page -> the playlist url is sent, name without extension', async () => {
    posts.length = 0;
    listeners.wr(resp('https://cdn.example/live/index.m3u8', 200, { 'content-type': 'application/vnd.apple.mpegurl' }));
    const r = await ask({ type: 'downloadVideo', url: null, title: 'My stream' }, sender);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(posts[0].url, 'https://cdn.example/live/index.m3u8');
    assert.strictEqual(posts[0].filename, 'My stream');
  });
  await t('DASH-only page -> no-direct (honest message)', async () => {
    listeners.tabsUpd(7, { status: 'loading', url: 'https://dash.example/' });
    listeners.wr(resp('https://cdn.example/manifest.mpd', 200, { 'content-type': 'application/dash+xml' }));
    assert.strictEqual((await ask({ type: 'downloadVideo', url: null, title: 'T' }, sender)).error, 'no-direct');
  });
  await t('direct <video src> url is used as is', async () => {
    posts.length = 0;
    const r = await ask({ type: 'downloadVideo', url: 'https://cdn.example/direct.webm', title: 'Clip', pageUrl: 'https://site.example/' }, sender);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(posts[0].url, 'https://cdn.example/direct.webm');
    assert.strictEqual(posts[0].filename, 'Clip.webm');
  });
  await t('non-http url from the page is not trusted (falls back to detected media)', async () => {
    posts.length = 0;
    listeners.wr(resp('https://cdn.example/real.mp4', 200, { 'content-type': 'video/mp4', 'content-length': String(40 * MB) }));
    const r = await ask({ type: 'downloadVideo', url: 'javascript:alert(1)', title: 'T' }, sender);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(posts[0].url, 'https://cdn.example/real.mp4');
  });
  console.log(`\n${n} passed`);
  process.exit(process.exitCode || 0);
})();
