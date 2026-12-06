'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { categoryFor } = require('../src/main/categories');
const { inWindow, parseHM, Scheduler } = require('../src/main/scheduler');
const { compareVersions, checkForUpdate } = require('../src/main/updates');
const { DownloadEngine } = require('../src/main/engine');

(async () => {
  let n = 0;
  const t = async (name, fn) => { try { await fn(); console.log('  ok  ', name); n++; } catch (e) { console.log('  FAIL', name, '\n      ', e.stack || e); process.exitCode = 1; } };
  const at = (h, m) => new Date(2026, 0, 1, h, m);

  await t('categories by extension (case-insensitive, default Прочее)', () => {
    assert.strictEqual(categoryFor('Movie.MP4'), 'Видео');
    assert.strictEqual(categoryFor('a.tar.gz'), 'Архивы');
    assert.strictEqual(categoryFor('setup.exe'), 'Программы');
    assert.strictEqual(categoryFor('book.pdf'), 'Документы');
    assert.strictEqual(categoryFor('song.flac'), 'Музыка');
    assert.strictEqual(categoryFor('data.xyz'), 'Прочее');
    assert.strictEqual(categoryFor('noext'), 'Прочее');
  });
  await t('time window: same-day, over midnight, edges, invalid = always', () => {
    assert(inWindow(at(10, 0), '09:00', '18:00'));
    assert(!inWindow(at(18, 0), '09:00', '18:00')); // stop is exclusive
    assert(!inWindow(at(8, 59), '09:00', '18:00'));
    assert(inWindow(at(23, 30), '22:00', '06:00'));
    assert(inWindow(at(5, 59), '22:00', '06:00'));
    assert(!inWindow(at(12, 0), '22:00', '06:00'));
    assert(inWindow(at(12, 0), '', ''));
    assert(inWindow(at(12, 0), '10:00', '10:00'));
    assert.strictEqual(parseHM('25:00'), null);
    assert.strictEqual(parseHM('7:05'), 425);
  });
  await t('scheduler: pauses running, holds the queue, resumes only what it paused', () => {
    const calls = [];
    const items = [{ id: 'a', status: 'downloading' }, { id: 'b', status: 'paused' }, { id: 'c', status: 'queued' }];
    const engine = { list: () => items, pause: (id) => calls.push('pause:' + id), resume: (id) => calls.push('resume:' + id), setHold: (v) => calls.push('hold:' + v) };
    let clock = at(12, 0);
    const s = new Scheduler({ engine, getConfig: () => ({ enabled: true, start: '22:00', stop: '06:00' }), now: () => clock });
    s.tick();
    assert.deepStrictEqual(calls, ['hold:true', 'pause:a']);
    s.tick(); assert.strictEqual(calls.length, 2, 'no repeated pauses');
    clock = at(22, 1); s.tick();
    assert.deepStrictEqual(calls.slice(2), ['hold:false', 'resume:a']); // b was paused by the user: untouched
  });
  await t('scheduler: switching it off releases the hold', () => {
    const calls = [];
    const engine = { list: () => [], pause() {}, resume() {}, setHold: (v) => calls.push(v) };
    let cfg = { enabled: true, start: '22:00', stop: '06:00' };
    const s = new Scheduler({ engine, getConfig: () => cfg, now: () => at(12, 0) });
    s.tick(); cfg = { enabled: false }; s.tick();
    assert.deepStrictEqual(calls, [true, false]);
  });
  await t('versions compare numerically', () => {
    assert.strictEqual(compareVersions('0.10.0', '0.9.9'), 1);
    assert.strictEqual(compareVersions('v1.0.0', '1.0.0'), 0);
    assert.strictEqual(compareVersions('0.3.0', '0.3.1'), -1);
  });
  await t('update check: newer / same / prerelease / suspicious url', async () => {
    const mk = (rel) => checkForUpdate({ repo: 'o/r', currentVersion: '0.3.0', fetchRelease: async () => rel });
    assert.strictEqual((await mk({ tag_name: 'v0.4.0', html_url: 'https://github.com/o/r/releases/tag/v0.4.0' })).available, true);
    assert.strictEqual((await mk({ tag_name: 'v0.3.0', html_url: 'https://github.com/o/r/releases/tag/v0.3.0' })).available, false);
    assert.strictEqual((await mk({ tag_name: 'v0.9.0', prerelease: true, html_url: 'https://github.com/o/r/x' })).available, false);
    assert.strictEqual((await mk({ tag_name: 'v0.9.0', html_url: 'https://evil.example/x' })).url, 'https://github.com/o/r/releases/latest');
  });

  // ---- real engine: hold + moveCompleted ----
  const body = Buffer.alloc(300 * 1024, 5);
  const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Length': body.length }); res.end(req.method === 'HEAD' ? undefined : body); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swiftdm-ft-'));
  const mk = () => new DownloadEngine({ stateFile: path.join(dir, 's.json'), defaultDir: dir });
  const waitFor = (e, id, st) => new Promise((res, rej) => { const t0 = Date.now(); const iv = setInterval(() => { const it = e.get(id); if (it && it.status === st) { clearInterval(iv); res(it); } else if (Date.now() - t0 > 15000) { clearInterval(iv); rej(new Error('timeout ' + st + ' ' + (it && it.status))); } }, 30); });

  await t('engine hold: queued stays queued, starts after release', async () => {
    const e = mk(); e.setHold(true);
    const id = e.add({ url: base + '/a.zip', dir, filename: 'a.zip' });
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(e.get(id).status, 'queued');
    e.setHold(false);
    await waitFor(e, id, 'completed');
    e.destroy();
  });
  await t('moveCompleted: file moves into the type folder, item follows, name collisions handled', async () => {
    const e = mk();
    const id = e.add({ url: base + '/m.zip', dir, filename: 'm.zip' });
    await waitFor(e, id, 'completed');
    const sub = path.join(dir, categoryFor('m.zip'));
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'm.zip'), 'existing');
    const to = e.moveCompleted(id, sub);
    assert.strictEqual(path.basename(to), 'm (1).zip');
    assert(fs.existsSync(to) && !fs.existsSync(path.join(dir, 'm.zip')));
    assert.strictEqual(fs.readFileSync(path.join(sub, 'm.zip'), 'utf8'), 'existing');
    assert.strictEqual(e.get(id).dir, sub);
    assert.strictEqual(e.moveCompleted('nope', sub), null);
    e.destroy();
  });

  console.log(`\n${n} passed`);
  server.close(); fs.rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
})();
