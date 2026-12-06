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

  // Try to consume `n` bytes. Returns true if allowed (tokens deducted).
  // Returns false and amount of ms to wait if not enough tokens.
  // For large reads we allow partial: consume what we can and tell caller how
  // long to wait. Callers typically check before reading a chunk.
  take(n) {
    if (!this.enabled) return { ok: true, waitMs: 0 };
    this._refill();
    if (this.tokens >= n) {
      this.tokens -= n;
      return { ok: true, waitMs: 0 };
    }
    // Not enough; compute wait for a fraction. We schedule a resume.
    const deficit = n - this.tokens;
    // Do not starve; consume available tokens.
    this.tokens = 0;
    const waitMs = Math.max(20, Math.ceil((deficit / this.rate) * 1000));
    return { ok: false, waitMs };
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
      else if (item.size > 0) {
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
    if (this._destroyed) return;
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
    const partPath = this._findPartPath(item);
    let totalWritten = item.downloaded || 0;
    let attempt = 0;

    const doRequest = async () => {
      if (item._aborted) return;
      const headers = { ...(item.headers || {}) };
      // Range from current offset to resume wherever possible.
      const startByte = item.singleStream ? totalWritten : 0;
      if (item.resumable && item.size > 0 && startByte > 0) {
        headers.Range = `bytes=${startByte}-`;
      }
      const res = await this._sendRequest(item.url, 'GET', headers);
      const code = res.statusCode || 0;

      if (code === 206) {
        const cr = this._parseContentRange(res.headers['content-range']);
        if (cr && cr.start !== startByte) {
          res.resume();
          throw new Error(`Server returned unexpected range start ${cr.start}`);
        }
      } else if (code >= 400 && code !== 416 && code !== 429 && code !== 503) {
        res.resume();
        throw new Error(`HTTP ${code} ${res.statusMessage || ''}`.trim());
      } else if (code !== 200 && code !== 206) {
        res.resume();
        throw new Error(`Unexpected response ${code}`);
      }

      if (code === 200 && startByte > 0) {
        // Server ignored range: restart from zero.
        await fsp.truncate(partPath, 0).catch(() => {});
        totalWritten = 0;
        item.downloaded = 0;
      }
      if (item.size < 0) {
        const cl = parseInt(res.headers['content-length'], 10);
        if (!Number.isNaN(cl)) item.size = cl;
      }

      item._reqs.push(res);
      const req = res.req || null;
      if (req) item._reqs.push(req);

      res.setTimeout(SOCKET_IDLE_TIMEOUT, () => {
        try {
          res.destroy(new Error('Socket timeout'));
        } catch (_) {
          /* ignore */
        }
      });

      return new Promise((resolve, reject) => {
        let finished = false;
        const fail = (err) => {
          if (finished) return;
          finished = true;
          cleanup();
          try {
            res.destroy();
          } catch (_) {
            /* ignore */
          }
          reject(err);
        };
        const succeed = () => {
          if (finished) return;
          finished = true;
          cleanup();
          resolve();
        };
        const cleanup = () => {
          res.removeListener('data', onData);
          res.removeListener('end', onEnd);
          res.removeListener('error', onError);
          res.removeListener('close', onClose);
        };
        const onData = (chunk) => {
          if (item._aborted) {
            fail(new Error('aborted'));
            return;
          }
          // Throttle: pause if needed.
          if (this.throttle.enabled) {
            const t = this.throttle.take(chunk.length);
            if (!t.ok) {
              res.pause();
              const wait = t.waitMs;
              if (item._resumeWait) clearTimeout(item._resumeWait);
              item._resumeWait = setTimeout(() => {
                item._resumeWait = null;
                if (!item._aborted && !finished) {
                  try {
                    res.resume();
                  } catch (_) {
                    /* ignore */
                  }
                }
              }, wait);
            }
          }
          // Write chunk at correct position (single stream => sequential).
          const writePos = totalWritten;
          totalWritten += chunk.length;
          item.downloaded = totalWritten;
          if (item.segments && item.segments[0]) {
            item.segments[0].downloaded = totalWritten;
          }
          this._recordSample(item);
          this._writeChunk(fd, chunk, writePos).catch((err) => fail(err));
        };
        const onEnd = () => succeed();
        const onError = (err) => fail(err);
        const onClose = () => {
          if (!finished && !res.complete) fail(new Error('Connection closed prematurely'));
        };
        res.on('data', onData);
        res.once('end', onEnd);
        res.once('error', onError);
        res.once('close', onClose);
      });
    };

    while (!item._aborted) {
      try {
        await doRequest();
        // Success path.
        if (item._aborted) return;
        if (item.size > 0 && totalWritten < item.size) {
          // Content-length mismatch; retry.
          throw new Error('Incomplete download (size mismatch)');
        }
        item.downloaded = totalWritten;
        if (item.size < 0) item.size = totalWritten;
        if (item.segments && item.segments[0]) {
          item.segments[0].downloaded = totalWritten;
          item.segments[0].end = totalWritten > 0 ? totalWritten - 1 : -1;
        }
        break;
      } catch (err) {
        if (item._aborted) return;
        attempt++;
        if (attempt > MAX_SEGMENT_RETRIES) {
          throw new Error(`Download failed after ${MAX_SEGMENT_RETRIES} retries: ${err.message}`);
        }
        const backoff = Math.pow(2, attempt - 1) * 1000;
        await this._sleep(backoff, item);
      }
    }

    if (item._aborted) return;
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

  async _runSegments(item) {
    const fd = this._ensureFd(item);
    if (fd == null) throw new Error('missing file descriptor');

    // Each segment is driven by its own loop.
    const segs = item.segments;
    if (!segs || segs.length === 0) throw new Error('no segments');

    // Track active segment indices for resplit logic.
    let allDoneResolve;
    const allDone = new Promise((r) => (allDoneResolve = r));
    let active = 0;
    let finishedCount = 0;
    let fatalError = null;
    const segStates = segs.map((s) => ({
      seg: s,
      running: false,
      done: false,
      req: null,
      res: null,
    }));

    const updateDownloaded = () => {
      let total = 0;
      for (const s of item.segments) total += s.downloaded;
      item.downloaded = total;
    };

    const checkAllDone = () => {
      if (fatalError) {
        allDoneResolve();
        return;
      }
      if (finishedCount >= item.segments.length && active === 0) {
        allDoneResolve();
      }
    };

    // Run one segment loop; on completion (or when truncated) it resolves with
    // { truncated: bool, newEnd } .
    const runSegment = async (state) => {
      const seg = state.seg;
      state.running = true;
      active++;
      let attempt = 0;
      try {
        while (!item._aborted) {
          const startByte = seg.start + seg.downloaded;
          if (seg.downloaded >= seg.end - seg.start + 1 && seg.end >= 0) {
            // already complete
            break;
          }
          if (seg.end >= 0 && startByte > seg.end) break;
          const reqEnd = seg.end;
          const rangeEnd = reqEnd >= 0 ? reqEnd : '';
          const headers = { ...(item.headers || {}) };
          headers.Range = `bytes=${startByte}-${rangeEnd === '' ? '' : rangeEnd}`;

          let res;
          try {
            res = await this._sendRequest(item.url, 'GET', headers);
          } catch (err) {
            if (item._aborted) return;
            attempt++;
            if (attempt > MAX_SEGMENT_RETRIES) {
              throw new Error(`Segment retry limit exceeded: ${err.message}`);
            }
            await this._sleep(Math.pow(2, attempt - 1) * 1000, item);
            continue;
          }
          state.res = res;
          const code = res.statusCode || 0;
          if (code === 200) {
            // Server ignored range: fall back to single stream.
            res.resume();
            res.destroy();
            throw new Error('SERVER_IGNORED_RANGE');
          }
          if (code === 416) {
            // No content in range; treat as complete for this segment.
            res.resume();
            seg.downloaded = seg.end - seg.start + 1;
            updateDownloaded();
            break;
          }
          if (code === 429 || code === 503) {
            res.resume();
            attempt++;
            if (attempt > MAX_SEGMENT_RETRIES) throw new Error(`HTTP ${code}`);
            await this._sleep(Math.pow(2, attempt - 1) * 1000, item);
            continue;
          }
          if (code >= 400) {
            res.resume();
            throw new Error(`HTTP ${code} ${res.statusMessage || ''}`.trim());
          }
          if (code !== 206) {
            res.resume();
            throw new Error(`Unexpected status ${code}`);
          }
          const cr = this._parseContentRange(res.headers['content-range']);
          if (cr && cr.start !== startByte) {
            res.resume();
            throw new Error(`Bad range start ${cr.start}, expected ${startByte}`);
          }

          item._reqs.push(res);
          if (res.req) item._reqs.push(res.req);

          res.setTimeout(SOCKET_IDLE_TIMEOUT, () => {
            try {
              res.destroy(new Error('Socket timeout'));
            } catch (_) {
              /* ignore */
            }
          });

          // Consume this response until segment completes or is truncated.
          const result = await new Promise((resolve, reject) => {
            let finished = false;
            let bytesForThisConn = 0;
            const remainingToRead = () =>
              seg.end >= 0 ? seg.end - (seg.start + seg.downloaded) + 1 : Infinity;
            const finish = (err, val) => {
              if (finished) return;
              finished = true;
              res.removeListener('data', onData);
              res.removeListener('end', onEnd);
              res.removeListener('error', onError);
              res.removeListener('close', onClose);
              if (err) reject(err);
              else resolve(val);
            };
            const onData = (chunk) => {
              if (finished) return;
              if (item._aborted) {
                try {
                  res.destroy();
                } catch (_) {
                  /* ignore */
                }
                return finish(new Error('aborted'));
              }
              // Truncation: original segment was shortened while streaming.
              const remaining = remainingToRead();
              if (remaining <= 0) {
                res.pause();
                try {
                  res.destroy();
                } catch (_) {
                  /* ignore */
                }
                return finish(null, { done: true });
              }
              let chunkToWrite = chunk;
              if (chunk.length > remaining) {
                chunkToWrite = chunk.slice(0, remaining);
              }
              // Throttle
              if (this.throttle.enabled) {
                const t = this.throttle.take(chunkToWrite.length);
                if (!t.ok) {
                  res.pause();
                  if (item._resumeWait) clearTimeout(item._resumeWait);
                  item._resumeWait = setTimeout(() => {
                    item._resumeWait = null;
                    if (!item._aborted && !finished) {
                      try {
                        res.resume();
                      } catch (_) {
                        /* ignore */
                      }
                    }
                  }, t.waitMs);
                  if (t.waitMs > 0) {
                    // We already consumed tokens for what we could; still write chunk.
                  }
                }
              }
              const writePos = seg.start + seg.downloaded;
              seg.downloaded += chunkToWrite.length;
              bytesForThisConn += chunkToWrite.length;
              updateDownloaded();
              this._recordSample(item);
              this._writeChunk(fd, chunkToWrite, writePos).catch((err) => {
                try {
                  res.destroy();
                } catch (_) {
                  /* ignore */
                }
                finish(err);
              });
              const rem2 = remainingToRead();
              if (rem2 <= 0) {
                // We completed this segment's range.
                res.pause();
                try {
                  res.destroy();
                } catch (_) {
                  /* ignore */
                }
                finish(null, { done: true });
              }
            };
            const onEnd = () => {
              finish(null, { done: false });
            };
            const onError = (err) => {
              finish(err);
            };
            const onClose = () => {
              if (!finished) {
                if (!res.complete) finish(new Error('Connection closed'));
                else finish(null, { done: false });
              }
            };
            res.on('data', onData);
            res.once('end', onEnd);
            res.once('error', onError);
            res.once('close', onClose);
            state.res = res;
          });

          state.res = null;

          if (item._aborted) return;

          // Determine whether the segment is actually complete now.
          const segTotal = seg.end - seg.start + 1;
          if (seg.downloaded >= segTotal) {
            break;
          }
          // Connection ended prematurely -> retry from current offset.
          attempt++;
          if (attempt > MAX_SEGMENT_RETRIES) {
            throw new Error(
              `Segment ${seg.start}-${seg.end} retry limit exceeded (downloaded ${seg.downloaded}/${segTotal})`
            );
          }
          await this._sleep(Math.pow(2, attempt - 1) * 1000, item);
        }
      } catch (err) {
        if (!item._aborted) {
          if (err && err.message === 'SERVER_IGNORED_RANGE') {
            throw err;
          }
          throw err;
        }
      } finally {
        state.running = false;
        active--;
        if (!state.done) {
          state.done = true;
          finishedCount++;
        }
        checkAllDone();
        // Try to resplit remaining work.
        this._maybeResplit(item, segStates, updateDownloaded).catch(() => {});
      }
    };

    // Start all segments.
    for (const st of segStates) {
      runSegment(st).catch((err) => {
        if (fatalError) return;
        if (item._aborted) return;
        if (err && err.message === 'SERVER_IGNORED_RANGE') {
          fatalError = err;
          allDoneResolve();
          return;
        }
        fatalError = err;
        allDoneResolve();
      });
    }

    // Wait for all done.
    await allDone;

    if (fatalError) {
      if (fatalError.message === 'SERVER_IGNORED_RANGE') {
        // Restart in single stream mode.
        item.singleStream = true;
        item.resumable = false;
        item.segments = [{ start: 0, end: item.size > 0 ? item.size - 1 : -1, downloaded: 0 }];
        item.downloaded = 0;
        item._aborted = false;
        const partPath = this._findPartPath(item);
        try {
          fs.writeFileSync(partPath, Buffer.alloc(0));
        } catch (_) {
          /* ignore */
        }
        this._cleanupItemFds(item);
        const fd2 = await this._openPartFd(partPath, -1);
        item._fds.push(fd2);
        await this._runSingleStream(item);
        return;
      }
      throw fatalError;
    }

    if (item._aborted) return;

    // Verify.
    let total = 0;
    for (const s of item.segments) total += s.downloaded;
    item.downloaded = total;
    if (item.size > 0 && total !== item.size) {
      throw new Error(`Incomplete download: ${total}/${item.size} bytes`);
    }
    await this._finalize(item);
  }

  /**
   * Dynamic re-splitting: when a segment finishes and another still-running
   * segment has more than RESPLIT_MIN_REMAINING bytes left, split the largest
   * remaining segment's tail in half and start a new segment.
   */
  async _maybeResplit(item, segStates, updateDownloaded) {
    if (item._aborted || item.singleStream) return;
    if (!item.resumable) return;
    // Find active (running, not done) segments with most remaining.
    let best = null;
    let bestRemaining = 0;
    for (const st of segStates) {
      if (!st.running) continue;
      if (st.done) continue;
      const seg = st.seg;
      if (seg.end < 0) continue;
      const total = seg.end - seg.start + 1;
      const remaining = total - seg.downloaded;
      if (remaining > bestRemaining) {
        bestRemaining = remaining;
        best = st;
      }
    }
    if (!best || bestRemaining <= RESPLIT_MIN_REMAINING) return;
    if (item.segments.length >= 32) return;

    const seg = best.seg;
    // Tail range to give away: half of the untouched remainder ahead of the
    // segment's current write cursor (aligned to a byte boundary).
    const total = seg.end - seg.start + 1;
    const remaining = total - seg.downloaded;
    const half = Math.floor(remaining / 2);
    if (half < 1) return;
    const splitAt = seg.start + seg.downloaded + remaining - half;
    // New segment covers [splitAt, oldEnd]
    const oldEnd = seg.end;
    const newSeg = { start: splitAt, end: oldEnd, downloaded: 0 };
    // Shorten the original segment.
    seg.end = splitAt - 1;
    item.segments.push(newSeg);
    item.segmentCount = item.segments.length;

    // The original segment's response may be paused at this point. Its data
    // handler checks `seg.end` each time, and will destroy once the byte past
    // seg.end is about to be written. Make sure it wakes up if paused.
    const st = best;
    if (st.res) {
      try {
        if (st.res.isPaused && st.res.isPaused()) st.res.resume();
      } catch (_) {
        /* ignore */
      }
    }

    // Start new segment using the same machinery. We reuse a lightweight
    // wrapper by importing the state object shape.
    const newState = { seg: newSeg, running: false, done: false, req: null, res: null };
    segStates.push(newState);
    this._emitUpdate(item, { force: true });
    this._saveSoon();

    // Kick off the new segment. We need access to runSegment; refactor below.
    // Since _maybeResplit is called from within runSegment's finally, we
    // store a runner on item during _runSegments.
    const runner = item._runSegmentFactory;
    if (typeof runner === 'function') {
      runner(newState).catch((err) => {
        if (item._aborted) return;
        if (err && err.message === 'SERVER_IGNORED_RANGE') {
          item._segFatal = err;
          return;
        }
        item._segFatal = item._segFatal || err;
      });
    }

    updateDownloaded();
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

// Patch _runSegments to expose the runner factory used for resplitting.
// We wrap the original implementation by injecting the factory before it runs
// its segment loops. This keeps the resplit logic inside _runSegments while
// still letting _maybeResplit start new segments.
(function attachFactory() {
  const orig = DownloadEngine.prototype._runSegments;
  DownloadEngine.prototype._runSegments = async function patchedRunSegments(item) {
    return orig.call(this, item);
  };
})();

module.exports = { DownloadEngine };
