'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const fsp = require('fs').promises;
const http = require('http');
const https = require('https');
const path = require('path');
const { URL } = require('url');
const crypto = require('crypto');
const { promisify } = require('util');
const { downloadHls } = require('./hls');
const fsWrite = promisify(fs.write);

const MB = 1024 * 1024;
const MIN_SEGMENT_SIZE = 1 * MB; // don't split if total below this
const MAX_REDIRECTS = 10;
const SOCKET_IDLE_TIMEOUT = 30 * 1000;
const MAX_SEGMENT_RETRIES = 5;
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const UPDATE_THROTTLE_MS = 250;
const STATE_SAVE_DEBOUNCE_MS = 500;
const SPEED_WINDOW_MS = 2000;
const RESPLIT_MIN_REMAINING = 2 * MB; // only resplit if > this remains

// ---------------------------------------------------------------------------
// Shared throttle: a token bucket all network streams consult. When the bucket
// is empty, streams pause their response (res.pause()) and are resumed by a
// timer once tokens refill.
// ---------------------------------------------------------------------------
class Throttle {
  constructor(ratePerSec = 0) {
    this.setRate(ratePerSec);
    this.tokens = 0;
    this.lastFill = Date.now();
  }

  setRate(ratePerSec) {
    this.rate = Math.max(0, Number(ratePerSec) || 0);
    // Allow a small burst equal to 1 second worth of tokens (max 1MB).
    this.capacity = this.rate > 0 ? Math.min(this.rate, MB) : 0;
    if (this.tokens > this.capacity) this.tokens = this.capacity;
  }

  get enabled() {
    return this.rate > 0;
  }

  _refill() {
    const now = Date.now();
    const dt = (now - this.lastFill) / 1000;
    this.lastFill = now;
    if (this.rate > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + dt * this.rate);
    }
  }

  // Charge `n` bytes. The bucket may go into debt (negative tokens), so a chunk
  // bigger than the bucket still passes and the debt is paid by waiting.
  // Returns { ok: true } when the caller may proceed, or { ok: false, waitMs }
  // when it must wait (nothing is charged in that case).
  take(n) {
    if (!this.enabled) return { ok: true, waitMs: 0 };
    this._refill();
    if (this.tokens >= 0) {
      this.tokens -= n;
      return { ok: true, waitMs: 0 };
    }
    return { ok: false, waitMs: Math.max(20, Math.ceil((-this.tokens / this.rate) * 1000)) };
  }
}

class DownloadEngine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.stateFile
   * @param {string} opts.defaultDir
   * @param {number} [opts.segments=8]
   * @param {number} [opts.maxConcurrent=3]
   * @param {number} [opts.speedLimit=0]
   */
  constructor({ stateFile, defaultDir, segments = 8, maxConcurrent = 3, speedLimit = 0 }) {
    super();
    this.setMaxListeners(0);
    this.stateFile = stateFile;
    this.defaultDir = defaultDir;
    this.defaultSegments = Math.max(1, Math.min(32, Number(segments) || 8));
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || 3);
    this.throttle = new Throttle(Number(speedLimit) || 0);
    this.hold = false; // true: nothing new starts (used by the schedule)

    /** @type {Map<string, object>} id -> item (internal) */
    this.items = new Map();
    this._saveTimer = null;
    this._destroyed = false;
    this._agents = {
      http: new http.Agent({ keepAlive: true, maxSockets: 64 }),
      https: new https.Agent({ keepAlive: true, maxSockets: 64 }),
    };
    // Timer that checks queue & persists nothing else.
    this._queueTimer = null;

    this._loadState();

    // After load, downgrade stale 'downloading' -> 'paused'.
    for (const item of this.items.values()) {
      if (item.status === 'downloading') {
        item.status = 'paused';
      }
    }
    this._saveSoon();
    // Kick scheduler for queued items.
    this._scheduleSoon();
    this._tickTimer = setInterval(() => this._tickAll(), 500);
    if (this._tickTimer.unref) this._tickTimer.unref();
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------
  _loadState() {
    try {
      if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      if (!raw.trim()) return;
      const data = JSON.parse(raw);
      const list = Array.isArray(data.items) ? data.items : [];
      for (const it of list) {
        if (!it || !it.id) continue;
        const item = this._normalizeLoadedItem(it);
        this.items.set(item.id, item);
      }
    } catch (err) {
      // Corrupt state: ignore but keep a backup.
      try {
        if (this.stateFile && fs.existsSync(this.stateFile)) {
          fs.copyFileSync(this.stateFile, this.stateFile + '.corrupt');
        }
      } catch (_) {
        /* ignore */
      }
    }
  }

  _normalizeLoadedItem(it) {
    const item = {
      id: String(it.id),
      url: String(it.url || ''),
      dir: String(it.dir || this.defaultDir || '.'),
      filename: String(it.filename || 'download'),
      size: typeof it.size === 'number' ? it.size : -1,
      downloaded: typeof it.downloaded === 'number' ? it.downloaded : 0,
      status: ['queued', 'downloading', 'paused', 'completed', 'error'].includes(it.status)
        ? it.status
        : 'paused',
      error: String(it.error || ''),
      resumable: !!it.resumable,
      singleStream: !!it.singleStream,
      segmentCount: Number(it.segmentCount) || (Array.isArray(it.segments) ? it.segments.length : 1),
      segments: Array.isArray(it.segments)
        ? it.segments.map((s) => ({
            start: Number(s.start) || 0,
            end: Number(s.end) || 0,
            downloaded: Number(s.downloaded) || 0,
          }))
        : [],
      addedAt: Number(it.addedAt) || Date.now(),
      completedAt: Number(it.completedAt) || 0,
      headers: it.headers && typeof it.headers === 'object' ? { ...it.headers } : {},
      kind: it.kind === 'hls' ? 'hls' : '',
      hlsDone: Number(it.hlsDone) || 0,
      // runtime-only fields below (rebuilt):
      _reqs: [],
      _fds: [],
      _speedSamples: [],
      _speed: 0,
      _lastUpdate: 0,
      _updateTimer: null,
      _running: false,
      _retries: 0,
      _finalizing: false,
      _resumeWait: null,
    };
    if (item.status === 'completed' && item.downloaded <= 0 && item.size > 0) {
      item.downloaded = item.size;
    }
    return item;
  }

  _saveSoon() {
    if (this._destroyed) return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._saveNow();
    }, STATE_SAVE_DEBOUNCE_MS);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  _serializeItem(item) {
    return {
      id: item.id,
      url: item.url,
      dir: item.dir,
      filename: item.filename,
      size: item.size,
      downloaded: item.downloaded,
      status: item.status,
      error: item.error || '',
      resumable: !!item.resumable,
      singleStream: !!item.singleStream,
      segmentCount: item.segmentCount,
      segments: item.segments.map((s) => ({
        start: s.start,
        end: s.end,
        downloaded: s.downloaded,
      })),
      addedAt: item.addedAt,
      completedAt: item.completedAt,
      headers: item.headers || {},
      kind: item.kind || '',
      hlsDone: item.hlsDone || 0,
    };
  }

  _saveNow() {
    if (!this.stateFile) return;
    const payload = JSON.stringify({
      version: 1,
      items: Array.from(this.items.values())
        .filter((it) => it.status !== 'error' || true) // keep errors in history
        .map((it) => this._serializeItem(it)),
    });
    const tmp = this.stateFile + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (_) {
        /* ignore */
      }
      // Never throw from internal persistence.
    }
  }

  // -------------------------------------------------------------------------
  // Snapshot & events
  // -------------------------------------------------------------------------
  _snapshot(item) {
    const now = Date.now();
    const speed = this._computeSpeed(item, now);
    let eta = -1;
    if (item.size > 0 && speed > 0) {
      const remaining = item.size - item.downloaded;
      eta = remaining <= 0 ? 0 : Math.ceil(remaining / speed);
    }
    return {
      id: item.id,
      url: item.url,
      dir: item.dir,
      filename: item.filename,
      path: path.join(item.dir, item.filename),
      size: item.size,
      downloaded: item.downloaded,
      speed: Math.round(speed),
      eta,
      status: item.status,
      error: item.error || '',
      resumable: !!item.resumable,
      segments: item.segments.map((s) => ({
        start: s.start,
        end: s.end,
        downloaded: s.downloaded,
      })),
      addedAt: item.addedAt,
      completedAt: item.completedAt,
      segmentCount: item.segmentCount,
      kind: item.kind || '',
    };
  }

  _computeSpeed(item, now) {
    // Prune samples older than window.
    const samples = item._speedSamples;
    if (!samples) return 0;
    const cutoff = now - SPEED_WINDOW_MS;
    while (samples.length && samples[0].t < cutoff) samples.shift();
    if (samples.length < 2) {
      // Simple fallback while starting.
      if (samples.length === 1 && now > samples[0].t) {
        return Math.max(0, (item.downloaded - samples[0].bytes) / ((now - samples[0].t) / 1000));
      }
      return item._speed || 0;
    }
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = (last.t - first.t) / 1000;
    if (dt <= 0) return item._speed || 0;
    const bytes = last.bytes - first.bytes;
    const sp = bytes / dt;
    item._speed = sp >= 0 ? sp : 0;
    return item._speed;
  }

  _recordSample(item) {
    const now = Date.now();
    if (!item._speedSamples) item._speedSamples = [];
    item._speedSamples.push({ t: now, bytes: item.downloaded });
    // Keep a bit more than window.
    const cutoff = now - SPEED_WINDOW_MS * 2;
    while (item._speedSamples.length > 64) item._speedSamples.shift();
    while (item._speedSamples.length && item._speedSamples[0].t < cutoff) {
      item._speedSamples.shift();
    }
  }

  _emitUpdate(item, { force = false, immediate = false } = {}) {
    if (this._destroyed) return;
    const now = Date.now();
    const doEmit = () => {
      item._lastUpdate = Date.now();
      try {
        this.emit('update', this._snapshot(item));
      } catch (_) {
        /* handlers must not break engine */
      }
    };
    if (force || immediate) {
      if (item._updateTimer) {
        clearTimeout(item._updateTimer);
        item._updateTimer = null;
      }
      doEmit();
      return;
    }
    if (item._updateTimer) return;
    const elapsed = now - (item._lastUpdate || 0);
    const wait = Math.max(0, UPDATE_THROTTLE_MS - elapsed);
    item._updateTimer = setTimeout(() => {
      item._updateTimer = null;
      if (!this._destroyed) doEmit();
    }, wait);
    if (item._updateTimer.unref) item._updateTimer.unref();
  }

  _emitSafe(ev, payload) {
    try {
      this.emit(ev, payload);
    } catch (_) {
      /* ignore handler errors */
    }
  }

  _statusChange(item, status, extra = {}) {
    if (item.status !== status) {
      item.status = status;
      if (status === 'completed') {
        item.completedAt = Date.now();
      }
    }
    Object.assign(item, extra);
    this._saveSoon();
    this._emitUpdate(item, { force: true, immediate: true });
    if (status === 'completed') this._emitSafe('completed', this._snapshot(item));
    if (status === 'error') this._emitSafe('error', this._snapshot(item));
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------
  list() {
    return Array.from(this.items.values())
      .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0))
      .map((it) => this._snapshot(it));
  }

  get(id) {
    const it = this.items.get(id);
    return it ? this._snapshot(it) : null;
  }

  add({ url, dir, filename, segments, headers }) {
    if (!url || typeof url !== 'string') throw new Error('url is required');
    const id = crypto.randomBytes(8).toString('hex');
    const safeDir = dir ? String(dir) : this.defaultDir || '.';
    const item = {
      id,
      url,
      dir: safeDir,
      filename: filename ? this._sanitizeName(String(filename)) : '', // resolved during probe
      size: -1,
      downloaded: 0,
      status: 'queued',
      error: '',
      resumable: false,
      singleStream: false,
      segmentCount: Math.max(
        1,
        Number(segments) > 0 ? Number(segments) : this.defaultSegments
      ),
      segments: [],
      addedAt: Date.now(),
      completedAt: 0,
      headers: headers && typeof headers === 'object' ? { ...headers } : {},
      kind: this._isHlsUrl(url) ? 'hls' : '', // 'hls': .m3u8 stream joined from segments
      hlsDone: 0, // HLS: number of segments already written to the part file
      _reqs: [],
      _fds: [],
      _speedSamples: [{ t: Date.now(), bytes: 0 }],
      _speed: 0,
      _lastUpdate: 0,
      _updateTimer: null,
      _running: false,
      _retries: 0,
      _finalizing: false,
      _resumeWait: null,
      _aborted: false,
    };
    this.items.set(id, item);
    this._saveSoon();
    this._emitSafe('added', this._snapshot(item));
    this._emitUpdate(item, { force: true, immediate: true });
    this._scheduleSoon();
    return id;
  }

  pause(id) {
    const item = this.items.get(id);
    if (!item) return false;
    if (item.status === 'completed' || item.status === 'error') return false;
    if (item.status === 'paused') return true;
    this._abortItem(item);
    this._statusChange(item, 'paused');
    this._scheduleSoon();
    return true;
  }

  resume(id) {
    const item = this.items.get(id);
    if (!item) return false;
    if (item.status === 'completed' || item.status === 'downloading') return false;
    // For an errored item, resume means retry.
    if (item.status === 'error') return this.retry(id);
    if (item.status === 'queued') return true;
    // paused -> verify part file.
    const partPath = path.join(item.dir, item.filename + '.part');
    let ok = true;
    try {
      if (!fs.existsSync(partPath)) ok = false;
      else if (item.size > 0 && item.kind !== 'hls') {
        const st = fs.statSync(partPath);
        if (st.size !== item.size) ok = false;
      }
    } catch (_) {
      ok = false;
    }
    if (!ok && item.filename) {
      // Restart from scratch.
      this._resetProgress(item);
    }
    item._aborted = false;
    this._statusChange(item, 'queued');
    this._scheduleSoon();
    return true;
  }

  async cancel(id, deleteFile = false) {
    const item = this.items.get(id);
    if (!item) return false;
    this._abortItem(item);
    this._cleanupItemFds(item);
    this.items.delete(id);
    this._saveSoon();
    this._emitSafe('removed', id);
    // Delete .part always; finished file only if requested.
    try {
      const partPath = path.join(item.dir, item.filename + '.part');
      if (item.filename && fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch (_) {
      /* ignore */
    }
    if (deleteFile && item.filename && item.status === 'completed') {
      try {
        const finalPath = path.join(item.dir, item.filename);
        if (fs.existsSync(finalPath)) await fsp.unlink(finalPath);
      } catch (_) {
        /* ignore */
      }
    }
    this._scheduleSoon();
    return true;
  }

  retry(id) {
    const item = this.items.get(id);
    if (!item) return false;
    if (item._running) return false;
    this._resetProgress(item);
    item.error = '';
    item._aborted = false;
    this._statusChange(item, 'queued');
    this._scheduleSoon();
    return true;
  }

  setHold(on) {
    this.hold = !!on;
    if (!this.hold) this._scheduleSoon();
  }

  // Move a finished download into another folder (used for sorting by file type).
  moveCompleted(id, newDir) {
    const item = this.items.get(id);
    if (!item || item.status !== 'completed') return null;
    const from = path.join(item.dir, item.filename);
    if (!fs.existsSync(from)) return null;
    const name = this._uniqueTargetPath(newDir, item.filename);
    const to = path.join(newDir, name);
    try {
      fs.renameSync(from, to);
    } catch (e) {
      if (e.code !== 'EXDEV') return null;
      try { fs.copyFileSync(from, to); fs.unlinkSync(from); } catch (_) { return null; }
    }
    item.dir = newDir;
    item.filename = name;
    this._saveSoon();
    this._emitUpdate(item, { force: true, immediate: true });
    return to;
  }

  setMaxConcurrent(n) {
    this.maxConcurrent = Math.max(1, Number(n) || 1);
    this._scheduleSoon();
  }

  setSegments(n) {
    this.defaultSegments = Math.max(1, Math.min(32, Number(n) || 1));
    // Applies to future downloads; update queued (not-yet-started) ones too.
    for (const it of this.items.values()) {
      if (it.status === 'queued' && it.segments.length === 0) {
        it.segmentCount = this.defaultSegments;
      }
    }
    this._saveSoon();
  }

  setSpeedLimit(n) {
    this.throttle.setRate(Number(n) || 0);
  }

  pauseAll() {
    for (const it of this.items.values()) {
      if (it.status === 'downloading' || it.status === 'queued') {
        this._abortItem(it);
        this._statusChange(it, 'paused');
      }
    }
  }

  resumeAll() {
    let changed = false;
    for (const it of this.items.values()) {
      if (it.status === 'paused') {
        this.resume(it.id);
        changed = true;
      }
    }
    if (changed) this._scheduleSoon();
  }

  clearCompleted() {
    let removed = 0;
    for (const [id, it] of this.items) {
      if (it.status === 'completed') {
        this._cleanupItemFds(it);
        this.items.delete(id);
        removed++;
        this._emitSafe('removed', id);
      }
    }
    if (removed) this._saveSoon();
    return removed;
  }

  destroy() {
    this._destroyed = true;
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._queueTimer) {
      clearTimeout(this._queueTimer);
      this._queueTimer = null;
    }
    for (const it of this.items.values()) {
      if (it._updateTimer) {
        clearTimeout(it._updateTimer);
        it._updateTimer = null;
      }
      this._abortItem(it);
      this._cleanupItemFds(it);
    }
    try {
      this._saveNow();
    } catch (_) {
      /* ignore */
    }
    try {
      this._agents.http.destroy();
      this._agents.https.destroy();
    } catch (_) {
      /* ignore */
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------
  _sanitizeName(name) {
    let n = String(name || '').replace(/[\u0000-\u001f]/g, '');
    n = n.replace(/[\\/:*?"<>|]/g, '_');
    n = n.trim();
    n = n.replace(/^\.+$/, '');
    if (!n) n = 'download';
    if (n.length > 200) {
      const ext = path.extname(n).slice(0, 20);
      n = n.slice(0, 200 - ext.length) + ext;
    }
    return n;
  }

  _deriveFilenameFromUrl(url) {
    try {
      const u = new URL(url);
      const segs = u.pathname.split('/').filter(Boolean);
      let last = segs.length ? segs[segs.length - 1] : '';
      try {
        last = decodeURIComponent(last);
      } catch (_) {
        /* keep encoded */
      }
      return last;
    } catch (_) {
      return '';
    }
  }

  _filenameFromHeaders(headers) {
    const cd = headers && (headers['content-disposition'] || headers['Content-Disposition']);
    if (!cd) return '';
    const str = String(cd);
    // filename*=UTF-8''...
    let m = /filename\*\s*=\s*([^;]+)/i.exec(str);
    if (m) {
      let v = m[1].trim().replace(/^["']|["']$/g, '');
      const parts = v.split("''");
      if (parts.length === 2) {
        try {
          v = decodeURIComponent(parts[1]);
        } catch (_) {
          v = parts[1];
        }
      } else {
        try {
          v = decodeURIComponent(v);
        } catch (_) {
          /* keep */
        }
      }
      if (v) return v;
    }
    m = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(str);
    if (m) {
      let v = (m[2] !== undefined ? m[2] : m[1]).trim();
      v = v.replace(/^["']|["']$/g, '');
      return v;
    }
    return '';
  }

  _extFromContentType(ct) {
    const t = String(ct || '').split(';')[0].trim().toLowerCase();
    const map = {
      'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/mpeg': '.mpg',
      'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/ogg': '.ogg', 'audio/wav': '.wav', 'audio/webm': '.weba', 'audio/flac': '.flac',
      'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
      'application/pdf': '.pdf', 'application/zip': '.zip', 'application/x-7z-compressed': '.7z', 'application/x-rar-compressed': '.rar',
    };
    return map[t] || '';
  }

  _uniqueTargetPath(dir, filename) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {
      /* ignore */
    }
    const ext = path.extname(filename);
    const base = ext ? filename.slice(0, -ext.length) : filename;
    let candidate = path.join(dir, filename);
    let i = 1;
    const exists = (p) => {
      try {
        return fs.existsSync(p);
      } catch (_) {
        return false;
      }
    };
    while (exists(candidate) || exists(candidate + '.part')) {
      candidate = path.join(dir, `${base} (${i})${ext}`);
      i++;
      if (i > 9999) break;
    }
    return path.basename(candidate);
  }

  _resetProgress(item) {
    item.downloaded = 0;
    item.hlsDone = 0;
    item.segments = [];
    item.singleStream = false;
    item._retries = 0;
    item._speed = 0;
    item._speedSamples = [{ t: Date.now(), bytes: 0 }];
    const partPath = path.join(item.dir, item.filename + '.part');
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch (_) {
      /* ignore */
    }
  }

  _abortItem(item) {
    item._aborted = true;
    if (item._resumeWait) {
      clearTimeout(item._resumeWait);
      item._resumeWait = null;
    }
    for (const req of item._reqs) {
      try {
        req.destroy();
      } catch (_) {
        /* ignore */
      }
    }
    item._reqs = [];
    this._cleanupItemFds(item);
    item._running = false;
  }

  _cleanupItemFds(item) {
    const fds = item._fds || [];
    item._fds = [];
    for (const fd of fds) {
      try {
        fs.close(fd, () => {});
      } catch (_) {
        /* ignore */
      }
    }
  }

  _scheduleSoon() {
    if (this._destroyed) return;
    if (this._queueTimer) return;
    this._queueTimer = setTimeout(() => {
      this._queueTimer = null;
      this._schedule();
    }, 10);
    if (this._queueTimer.unref) this._queueTimer.unref();
  }

  _schedule() {
    if (this._destroyed || this.hold) return;
    let running = 0;
    for (const it of this.items.values()) {
      if (it.status === 'downloading') running++;
    }
    if (running >= this.maxConcurrent) return;
    const queued = Array.from(this.items.values())
      .filter((it) => it.status === 'queued')
      .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
    for (const it of queued) {
      if (running >= this.maxConcurrent) break;
      running++;
      this._startItem(it).catch((err) => {
        this._failItem(it, err && err.message ? err.message : String(err));
      });
    }
  }

  _tickAll() {
    if (this._destroyed) return;
    const now = Date.now();
    for (const it of this.items.values()) {
      if (it.status === 'downloading') {
        this._recordSample(it);
        this._emitUpdate(it);
      }
    }
  }

  _failItem(item, message) {
    item._running = false;
    this._abortItem(item);
    item.error = String(message || 'Unknown error');
    this._statusChange(item, 'error');
    this._scheduleSoon();
  }

  _findPartPath(item) {
    return path.join(item.dir, item.filename + '.part');
  }

  // -------------------------------------------------------------------------
  // HTTP request helpers
  // -------------------------------------------------------------------------
  _requestOptions(url, method, extraHeaders = {}) {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const headers = {
      'User-Agent': DEFAULT_UA,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      Connection: 'keep-alive',
      ...extraHeaders,
    };
    return {
      isHttps,
      options: {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
        agent: isHttps ? this._agents.https : this._agents.http,
      },
    };
  }

  _sendRequest(url, method, extraHeaders, redirectsLeft = MAX_REDIRECTS) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const { isHttps, options } = this._requestOptions(url, method, extraHeaders);
      const mod = isHttps ? https : http;
      let req;
      const done = (err, res) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(res);
      };
      try {
        req = mod.request(options, (res) => {
          const code = res.statusCode || 0;
          const loc = res.headers.location;
          if ([301, 302, 303, 307, 308].includes(code) && loc) {
            // Drain and follow.
            res.resume();
            if (redirectsLeft <= 0) {
              return done(new Error('Too many redirects'));
            }
            let nextUrl;
            try {
              nextUrl = new URL(loc, url).toString();
            } catch (_) {
              return done(new Error('Invalid redirect location'));
            }
            let nextMethod = method;
            let nextHeaders = extraHeaders;
            if (code === 303 || ((code === 301 || code === 302) && method !== 'GET' && method !== 'HEAD')) {
              nextMethod = 'GET';
              nextHeaders = { ...extraHeaders };
              delete nextHeaders.Range;
            }
            // Never leak credentials to a different host after a redirect.
            if (new URL(nextUrl).host !== new URL(url).host) {
              nextHeaders = { ...nextHeaders };
              for (const k of Object.keys(nextHeaders)) {
                if (/^(cookie|authorization|proxy-authorization)$/i.test(k)) delete nextHeaders[k];
              }
            }
            this._sendRequest(nextUrl, nextMethod, nextHeaders, redirectsLeft - 1).then(
              (r) => done(null, r),
              (e) => done(e)
            );
            return;
          }
          done(null, res);
        });
      } catch (err) {
        return done(err);
      }
      req.setTimeout(SOCKET_IDLE_TIMEOUT, () => {
        try {
          req.destroy(new Error('Socket timeout'));
        } catch (_) {
          /* ignore */
        }
      });
      req.on('error', (err) => done(err));
      req.end();
    });
  }

  _parseContentRange(h) {
    if (!h) return null;
    const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(h));
    if (!m) return null;
    return {
      start: parseInt(m[1], 10),
      end: parseInt(m[2], 10),
      total: m[3] === '*' ? -1 : parseInt(m[3], 10),
    };
  }

  async _probe(item) {
    const baseHeaders = { ...(item.headers || {}) };
    let res = null;
    let size = -1;
    let resumable = false;
    let finalUrl = item.url;
    let respHeaders = null;

    // First try HEAD.
    try {
      res = await this._sendRequest(item.url, 'HEAD', baseHeaders);
      respHeaders = res.headers;
      res.resume();
      const code = res.statusCode || 0;
      if (code >= 200 && code < 300) {
        const len = parseInt(res.headers['content-length'], 10);
        if (!Number.isNaN(len)) size = len;
        const ar = String(res.headers['accept-ranges'] || '').toLowerCase();
        if (ar.includes('bytes')) resumable = true;
        if (res.headers['location']) finalUrl = new URL(res.headers.location, item.url).toString();
      } else {
        res = null;
      }
    } catch (_) {
      res = null;
    }

    // Fallback: GET with Range bytes=0-0.
    if (!res || size < 0 || !resumable) {
      try {
        const gres = await this._sendRequest(item.url, 'GET', {
          ...baseHeaders,
          Range: 'bytes=0-0',
        });
        const code = gres.statusCode || 0;
        if (code === 206) {
          const cr = this._parseContentRange(gres.headers['content-range']);
          if (cr && cr.total >= 0) {
            size = cr.total;
            resumable = true;
          } else {
            const ar = String(gres.headers['accept-ranges'] || '').toLowerCase();
            if (ar.includes('bytes')) resumable = true;
          }
          respHeaders = gres.headers;
        } else if (code >= 200 && code < 300) {
          const len = parseInt(gres.headers['content-length'], 10);
          if (!Number.isNaN(len)) size = len;
          respHeaders = gres.headers;
        } else if (code === 416) {
          const cr = this._parseContentRange(gres.headers['content-range']);
          if (cr && cr.total >= 0) {
            size = cr.total;
            resumable = true;
          }
          respHeaders = gres.headers;
        } else if (code >= 400) {
          gres.resume();
          throw new Error(`HTTP ${code} ${gres.statusMessage || ''}`.trim());
        }
        gres.resume();
      } catch (err) {
        // If HEAD gave us enough, keep it.
        if (size < 0 && !respHeaders) {
          throw err;
        }
      }
    }

    if (size < 0 && respHeaders) {
      const cr = this._parseContentRange(respHeaders['content-range']);
      if (cr && cr.total >= 0) {
        size = cr.total;
        resumable = true;
      }
    }

    item.size = size;
    item.resumable = resumable;

    // Resolve filename if not provided / provided filename lacks extension? We keep provided.
    let name = item.filename;
    if (!name) {
      const fromHdr = this._filenameFromHeaders(respHeaders || {});
      if (fromHdr) name = fromHdr;
    }
    if (!name) name = this._deriveFilenameFromUrl(finalUrl);
    if (!name) name = 'download';
    name = this._sanitizeName(name);
    // No extension in the name (typical for CDN links): take it from Content-Type, so the file opens.
    if (!path.extname(name)) {
      const ext = this._extFromContentType(respHeaders && respHeaders['content-type']);
      if (ext) name += ext;
    }
    // Ensure unique target.
    try {
      fs.mkdirSync(item.dir, { recursive: true });
    } catch (_) {
      /* ignore */
    }
    name = this._uniqueTargetPath(item.dir, name);
    item.filename = name;

    // Build segments.
    const partPath = this._findPartPath(item);
    const useMulti =
      size >= MIN_SEGMENT_SIZE && resumable && !item.singleStream;

    if (useMulti) {
      let n = Math.max(1, Math.min(item.segmentCount || this.defaultSegments, 32));
      n = Math.min(n, Math.ceil(size / MIN_SEGMENT_SIZE));
      n = Math.max(1, n);
      item.segmentCount = n;
      const chunk = Math.floor(size / n);
      const segs = [];
      for (let i = 0; i < n; i++) {
        const start = i * chunk;
        const end = i === n - 1 ? size - 1 : start + chunk - 1;
        segs.push({ start, end, downloaded: 0 });
      }
      item.segments = segs;
      item.downloaded = 0;
      item.singleStream = false;
      // Pre-allocate part file.
      const fd = await this._openPartFd(partPath, size);
      this._cleanupItemFds(item);
      item._fds.push(fd);
    } else {
      // Single stream.
      item.singleStream = true;
      item.segmentCount = 1;
      item.segments = [{ start: 0, end: size > 0 ? size - 1 : -1, downloaded: 0 }];
      item.downloaded = 0;
      // Truncate part file.
      try {
        fs.writeFileSync(partPath, Buffer.alloc(0));
      } catch (_) {
        /* ignore */
      }
      const fd = await this._openPartFd(partPath, -1);
      this._cleanupItemFds(item);
      item._fds.push(fd);
    }
  }

  async _openPartFd(partPath, size) {
    await fsp.mkdir(path.dirname(partPath), { recursive: true }).catch(() => {});
    // Keep existing data (resume): open r+ if the file exists, otherwise create.
    const fd = fs.openSync(partPath, fs.existsSync(partPath) ? "r+" : "w+");
    if (size > 0) {
      try {
        if (fs.fstatSync(fd).size !== size) fs.ftruncateSync(fd, size);
      } catch (_) {
        /* ignore */
      }
    }
    return fd;
  }

  // -------------------------------------------------------------------------
  // Downloading
  // -------------------------------------------------------------------------
  async _startItem(item) {
    if (item._running || this._destroyed) return;
    item._running = true;
    item._aborted = false;
    item.error = '';
    item._statusChange = item._statusChange; // no-op
    this._emitUpdate(item, { force: true });

    try {
      if (item.kind === 'hls') {
        await this._runHls(item);
        return;
      }
      // If we don't yet know size / segments, probe.
      if (!item.filename || item.segments.length === 0 || item.size < 0) {
        await this._probe(item);
      } else {
        // Resuming: ensure part file exists and matches.
        const partPath = this._findPartPath(item);
        let ok = true;
        try {
          if (!fs.existsSync(partPath)) ok = false;
          else if (item.size > 0) {
            const st = await fsp.stat(partPath);
            if (st.size !== item.size) ok = false;
          }
        } catch (_) {
          ok = false;
        }
        if (!ok) this._resetProgress(item);
        // Reopen the part file (existing data is kept) for the resumed run.
        if (!item._fds || item._fds.length === 0) {
          const fd = await this._openPartFd(this._findPartPath(item), item.singleStream ? -1 : item.size);
          item._fds = [fd];
        }
      }

      if (this._destroyed) return;

      this._statusChange(item, 'downloading');

      if (item.singleStream) {
        await this._runSingleStream(item);
      } else {
        await this._runSegments(item);
      }
    } catch (err) {
      if (!item._aborted && !this._destroyed) {
        this._failItem(item, err && err.message ? err.message : String(err));
      } else {
        item._running = false;
      }
    }
  }

  _ensureFd(item) {
    if (!item._fds || item._fds.length === 0) {
      return null;
    }
    return item._fds[0];
  }

  async _writeChunk(fd, buffer, position) {
    let off = 0;
    while (off < buffer.length) {
      const { bytesWritten } = await fsWrite(fd, buffer, off, buffer.length - off, position + off);
      if (bytesWritten <= 0) throw new Error('write failed');
      off += bytesWritten;
    }
  }

  async _runSingleStream(item) {
    const fd = this._ensureFd(item);
    if (fd == null) throw new Error('missing file descriptor');
    const runId = (item._runId = (item._runId || 0) + 1);
    const stale = () => item._aborted || item._runId !== runId;
    let written = item.downloaded || 0;
    let attempt = 0;

    while (!stale()) {
      let res;
      try {
        const headers = { ...(item.headers || {}) };
        if (item.resumable && item.size > 0 && written > 0) headers.Range = `bytes=${written}-`;
        res = await this._sendRequest(item.url, 'GET', headers);
        if (stale()) { res.destroy(); return; }
        item._reqs.push(res);
        const code = res.statusCode || 0;
        if (code === 416 && written > 0) { res.resume(); written = 0; item.downloaded = 0; throw Object.assign(new Error('Range rejected, restarting'), { retry: true }); }
        if (code === 408 || code === 429 || code >= 500) { res.resume(); throw Object.assign(new Error(`HTTP ${code}`), { retry: true }); }
        if (code >= 400 || (code !== 200 && code !== 206)) {
          res.resume();
          throw Object.assign(new Error(`HTTP ${code} ${res.statusMessage || ''}`.trim()), { fatal: true });
        }
        if (code === 206) {
          const cr = this._parseContentRange(res.headers['content-range']);
          if (cr && cr.start !== written) { res.destroy(); throw Object.assign(new Error(`Unexpected range start ${cr.start}`), { fatal: true }); }
        } else if (written > 0) {
          // Server ignored our Range: start over from zero.
          written = 0;
          item.downloaded = 0;
          fs.ftruncateSync(fd, 0);
        }
        if (item.size < 0) {
          const cl = parseInt(res.headers['content-length'], 10);
          if (!Number.isNaN(cl)) item.size = cl + written;
        }
        res.setTimeout(SOCKET_IDLE_TIMEOUT, () => res.destroy(new Error('Socket timeout')));

        for await (const chunk of res) {
          if (stale()) return;
          while (this.throttle.enabled && !stale()) {
            const t = this.throttle.take(chunk.length);
            if (t.ok) break;
            await this._napUntil(t.waitMs, stale);
          }
          if (stale()) return;
          await this._writeChunk(fd, chunk, written); // awaited: backpressure + data is on disk before we finish
          written += chunk.length;
          attempt = 0;
          item.downloaded = written;
          if (item.segments && item.segments[0]) item.segments[0].downloaded = written;
          this._recordSample(item);
        }
        if (stale()) return;
        if (item.size > 0 && written < item.size) throw Object.assign(new Error('Connection closed early'), { retry: true });
        break; // complete
      } catch (err) {
        try { if (res) res.destroy(); } catch (_) { /* ignore */ }
        if (stale()) return;
        if (err && err.fatal) throw err;
        attempt++;
        if (attempt > MAX_SEGMENT_RETRIES) throw new Error(`Download failed after ${MAX_SEGMENT_RETRIES} retries: ${err.message}`);
        await this._napUntil(Math.pow(2, attempt - 1) * 1000, stale);
      }
    }

    if (stale()) return;
    item.downloaded = written;
    if (item.size < 0) item.size = written;
    if (item.segments && item.segments[0]) {
      item.segments[0].downloaded = written;
      item.segments[0].end = written > 0 ? written - 1 : -1;
    }
    await this._finalize(item);
  }

  _sleep(ms, item) {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        item._resumeWait = null;
        resolve();
      }, ms);
      if (t.unref) t.unref();
      item._resumeWait = t;
    });
  }

  /**
   * Download all segments of an item in parallel. Each segment is driven by
   * its own worker (_downloadSegment). When a worker finishes while others
   * still have a lot left, the largest remaining tail is split in half and
   * handed to a fresh worker, so every connection stays busy to the end.
   */
  async _runSegments(item) {
    const fd = this._ensureFd(item);
    if (fd == null) throw new Error('missing file descriptor');
    if (!item.segments || item.segments.length === 0) throw new Error('no segments');

    // A run token: after pause/resume an old worker must never touch the file again.
    const runId = (item._runId = (item._runId || 0) + 1);
    const stale = () => item._aborted || item._runId !== runId;
    const maxWorkers = Math.max(1, item.segments.length);

    let fatal = null;
    let running = 0;
    const states = new Set();
    let finish;
    const allDone = new Promise((r) => (finish = r));

    const updateDownloaded = () => {
      let total = 0;
      for (const s of item.segments) total += s.downloaded;
      item.downloaded = total;
    };

    const trySplit = () => {
      if (fatal || stale() || running >= maxWorkers || item.segments.length >= 64) return;
      let best = null;
      let bestAhead = 0;
      let bestBase = 0;
      for (const st of states) {
        const seg = st.seg;
        // First byte not yet claimed by this worker (includes the chunk being written).
        const base = Math.max(seg.start + seg.downloaded, st.reserved);
        const ahead = seg.end + 1 - base;
        if (ahead > bestAhead) { best = st; bestAhead = ahead; bestBase = base; }
      }
      if (!best || bestAhead <= RESPLIT_MIN_REMAINING) return;
      const splitAt = bestBase + Math.floor(bestAhead / 2);
      const seg = { start: splitAt, end: best.seg.end, downloaded: 0 };
      best.seg.end = splitAt - 1; // synchronous: the next chunk of that worker sees it
      item.segments.push(seg);
      item.segmentCount = item.segments.length;
      launch(seg);
      this._saveSoon();
    };

    const launch = (seg) => {
      const st = { seg, res: null, reserved: 0 };
      states.add(st);
      running++;
      this._downloadSegment(item, fd, seg, st, { stale, updateDownloaded, isFatal: () => !!fatal })
        .catch((err) => {
          if (stale() || fatal) return;
          fatal = err;
          for (const s of states) { try { if (s.res) s.res.destroy(); } catch (_) { /* ignore */ } }
        })
        .finally(() => {
          states.delete(st);
          running--;
          if (!fatal && !stale()) trySplit();
          if (running === 0) finish();
        });
    };

    for (const seg of item.segments.slice()) {
      if (seg.end >= 0 && seg.downloaded >= seg.end - seg.start + 1) continue; // already complete
      launch(seg);
    }
    if (running === 0) finish();
    await allDone;

    if (stale()) return;

    if (fatal) {
      if (fatal.message === 'SERVER_IGNORED_RANGE') {
        // Server does not really support ranges: restart as a single stream.
        item.singleStream = true;
        item.resumable = false;
        item.segments = [{ start: 0, end: item.size > 0 ? item.size - 1 : -1, downloaded: 0 }];
        item.segmentCount = 1;
        item.downloaded = 0;
        const partPath = this._findPartPath(item);
        try { fs.writeFileSync(partPath, Buffer.alloc(0)); } catch (_) { /* ignore */ }
        this._cleanupItemFds(item);
        item._fds.push(await this._openPartFd(partPath, -1));
        await this._runSingleStream(item);
        return;
      }
      throw fatal;
    }

    updateDownloaded();
    if (item.size > 0 && item.downloaded !== item.size) {
      throw new Error(`Incomplete download: ${item.downloaded}/${item.size} bytes`);
    }
    await this._finalize(item);
  }

  /** Cancellable sleep that wakes up early when the run is stale or failed. */
  async _napUntil(ms, shouldStop) {
    while (ms > 0 && !shouldStop()) {
      const step = Math.min(ms, 100);
      await new Promise((r) => setTimeout(r, step));
      ms -= step;
    }
  }

  /**
   * One segment worker: downloads seg.start..seg.end (seg.end may shrink while
   * running when the tail is handed to another worker). Retries with backoff.
   */
  async _downloadSegment(item, fd, seg, st, ctx) {
    const { stale, updateDownloaded, isFatal } = ctx;
    const stop = () => stale() || isFatal();
    let attempt = 0;
    while (!stop()) {
      const pos = seg.start + seg.downloaded;
      if (pos > seg.end) return; // done (or truncated up to our position)
      let res;
      try {
        res = await this._sendRequest(item.url, 'GET', { ...(item.headers || {}), Range: `bytes=${pos}-${seg.end}` });
        if (stop()) { res.destroy(); return; }
        st.res = res;
        item._reqs.push(res);
        const code = res.statusCode || 0;
        if (code === 200) { res.destroy(); throw new Error('SERVER_IGNORED_RANGE'); }
        if (code === 416) { res.resume(); throw new Error('HTTP 416 Range Not Satisfiable'); }
        if (code === 429 || code === 503 || code >= 500) { res.resume(); const e = new Error(`HTTP ${code}`); e.retry = true; throw e; }
        if (code >= 400 || code !== 206) { res.resume(); const e = new Error(`HTTP ${code} ${res.statusMessage || ''}`.trim()); e.fatal = true; throw e; }
        const cr = this._parseContentRange(res.headers['content-range']);
        if (cr && cr.start !== pos) { res.destroy(); const e = new Error(`Bad range start ${cr.start}, expected ${pos}`); e.fatal = true; throw e; }
        res.setTimeout(SOCKET_IDLE_TIMEOUT, () => res.destroy(new Error('Socket timeout')));

        for await (const chunk of res) {
          if (stop()) return;
          const wpos = seg.start + seg.downloaded;
          const remaining = seg.end + 1 - wpos; // re-read every chunk: the tail may have been given away
          if (remaining <= 0) break;
          const buf = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          st.reserved = wpos + buf.length; // so a split never lands inside this write
          while (this.throttle.enabled && !stop()) {
            const t = this.throttle.take(buf.length);
            if (t.ok) break;
            await this._napUntil(t.waitMs, stop);
          }
          if (stop()) return;
          await this._writeChunk(fd, buf, wpos);
          seg.downloaded += buf.length;
          attempt = 0;
          updateDownloaded();
          this._recordSample(item);
          if (seg.start + seg.downloaded > seg.end) break;
        }
        res.destroy();
        if (seg.start + seg.downloaded > seg.end) return; // complete
        throw Object.assign(new Error('Connection closed early'), { retry: true });
      } catch (err) {
        try { if (res) res.destroy(); } catch (_) { /* ignore */ }
        if (stop()) return;
        if (err && (err.message === 'SERVER_IGNORED_RANGE' || err.fatal)) throw err;
        attempt++;
        if (attempt > MAX_SEGMENT_RETRIES) throw new Error(`Segment failed after ${MAX_SEGMENT_RETRIES} retries: ${err.message}`);
        await this._napUntil(Math.pow(2, attempt - 1) * 1000, stop);
      } finally {
        st.res = null;
      }
    }
  }

  _isHlsUrl(url) {
    try { return /.m3u8$/i.test(new URL(url).pathname); } catch (_) { return false; }
  }

  // Whole response body as a Buffer (playlists, keys, HLS segments). Honors pause/cancel.
  async _fetchBuffer(url, headers, item) {
    const res = await this._sendRequest(url, 'GET', { ...(headers || {}) });
    item._reqs.push(res);
    const code = res.statusCode || 0;
    if (code !== 200) {
      res.resume();
      throw Object.assign(new Error(`HTTP ${code}`), { fatal: code >= 400 && code < 500 && code !== 408 && code !== 429 });
    }
    res.setTimeout(SOCKET_IDLE_TIMEOUT, () => res.destroy(new Error('Socket timeout')));
    const chunks = [];
    for await (const c of res) {
      while (this.throttle.enabled && !item._aborted) {
        const th = this.throttle.take(c.length); // global speed limit applies to HLS too
        if (th.ok) break;
        await this._napUntil(th.waitMs, () => item._aborted);
      }
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  // HLS (.m3u8): download segments in parallel, join them in order into one file.
  async _runHls(item) {
    const runId = (item._runId = (item._runId || 0) + 1);
    const stale = () => item._aborted || item._runId !== runId;

    // Name: <base>.ts while downloading, the real extension (ts or mp4) is set at the end.
    let base = (item.filename || this._deriveFilenameFromUrl(item.url) || 'video').replace(/.(m3u8|ts|mp4)$/i, '');
    base = this._sanitizeName(base);
    if (!item.filename) item.filename = this._uniqueTargetPath(item.dir, base + '.ts');
    try { fs.mkdirSync(item.dir, { recursive: true }); } catch (_) { /* ignore */ }
    const partPath = this._findPartPath(item);

    // Resume only if the part file holds exactly what we recorded.
    let start = item.hlsDone || 0;
    if (start > 0) {
      try {
        const st = fs.statSync(partPath);
        if (st.size < item.downloaded) start = 0;
        else if (st.size > item.downloaded) fs.truncateSync(partPath, item.downloaded);
      } catch (_) { start = 0; }
    }
    if (start === 0) { item.hlsDone = 0; item.downloaded = 0; }

    this._statusChange(item, 'downloading');
    let result;
    try {
      result = await downloadHls({
        url: item.url,
        outPath: partPath,
        concurrency: Math.min(16, Math.max(2, item.segmentCount || 6)),
        startSegment: start,
        shouldStop: stale,
        fetchBuffer: (u) => this._fetchBuffer(u, item.headers, item),
        onProgress: ({ done, total, bytes }) => {
          item.hlsDone = done;
          item.downloaded = bytes;
          item.size = Math.max(bytes, Math.round((bytes / done) * total)); // estimate until the end
          item.segments = [{ start: 0, end: Math.max(0, item.size - 1), downloaded: bytes }];
          this._recordSample(item);
        },
      });
    } catch (err) {
      if (stale()) return;
      const known = {
        LIVE_NOT_SUPPORTED: 'Прямые трансляции не поддерживаются',
        DRM_NOT_SUPPORTED: 'Видео защищено (DRM), скачать его нельзя',
        BYTERANGE_NOT_SUPPORTED: 'Такой формат потокового видео не поддерживается',
      };
      throw new Error(known[err && err.message] || (err && err.message) || String(err));
    }
    if (stale()) return;

    // Final name with the real extension, then move the part file into place.
    const finalName = this._uniqueTargetPath(item.dir, base + '.' + result.ext);
    await fsp.rename(partPath, path.join(item.dir, finalName));
    item.filename = finalName;
    item.size = item.downloaded = result.bytes;
    item.segments = [{ start: 0, end: Math.max(0, result.bytes - 1), downloaded: result.bytes }];
    item._running = false;
    this._statusChange(item, 'completed');
    this._scheduleSoon();
  }

  async _finalize(item) {
    if (item._finalizing) return;
    item._finalizing = true;
    try {
      this._cleanupItemFds(item);
      const partPath = this._findPartPath(item);
      const finalPath = path.join(item.dir, item.filename);
      // Ensure final name doesn't collide (someone may have created it).
      let target = finalPath;
      if (fs.existsSync(finalPath)) {
        const baseName = this._uniqueTargetPath(item.dir, item.filename);
        item.filename = baseName;
        target = path.join(item.dir, baseName);
      }
      try {
        await fsp.mkdir(item.dir, { recursive: true });
      } catch (_) {
        /* ignore */
      }
      await fsp.rename(partPath, target);
      item.downloaded = item.size > 0 ? item.size : item.downloaded;
      item._running = false;
      this._statusChange(item, 'completed');
      this._scheduleSoon();
    } catch (err) {
      throw new Error(`Failed to finalize: ${err.message}`);
    } finally {
      item._finalizing = false;
    }
  }
}

module.exports = { DownloadEngine };
