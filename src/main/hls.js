'use strict';
// HLS (.m3u8) support: parse playlists and join the segments into one .ts / .mp4 file.
// No ffmpeg needed: MPEG-TS segments and fMP4 (init + fragments) are valid when concatenated.
// Not supported on purpose: live streams, DRM (SAMPLE-AES, FairPlay, Widevine...), BYTERANGE.
const crypto = require('crypto');
const fs = require('fs');

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

// Attribute list: KEY=value,KEY="quoted, with commas",...
function parseAttrs(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(str || ''))) out[m[1]] = m[3] !== undefined ? m[3] : m[2].trim();
  return out;
}

function parseIv(s) {
  if (!s) return null;
  let hex = String(s).trim().replace(/^0x/i, '');
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length > 32) return null;
  return Buffer.from(hex.padStart(32, '0'), 'hex');
}

function abs(uri, base) {
  try { return new URL(uri, base).href; } catch (_) { return ''; }
}

function parsePlaylist(text, baseUrl) {
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    let pending = null;
    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const a = parseAttrs(line.slice(18));
        pending = { bandwidth: parseInt(a.BANDWIDTH || a['AVERAGE-BANDWIDTH'] || '0', 10) || 0, resolution: a.RESOLUTION || '' };
      } else if (!line.startsWith('#') && pending) {
        const url = abs(line, baseUrl);
        if (url) variants.push({ url, ...pending });
        pending = null;
      }
    }
    return { type: 'master', variants };
  }

  let endList = false, seq0 = 0, key = null, map = null, dur = 0, byterange = false;
  const segments = [];
  for (const line of lines) {
    if (line.startsWith('#')) {
      if (line.startsWith('#EXT-X-ENDLIST')) endList = true;
      else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq0 = parseInt(line.slice(22), 10) || 0;
      else if (line.startsWith('#EXT-X-KEY:')) {
        const a = parseAttrs(line.slice(11));
        const method = (a.METHOD || 'NONE').toUpperCase();
        key = method === 'NONE' ? null : { method, uri: a.URI ? abs(a.URI, baseUrl) : '', iv: parseIv(a.IV) };
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const a = parseAttrs(line.slice(11));
        map = a.URI ? abs(a.URI, baseUrl) : null;
        if (a.BYTERANGE) byterange = true;
      } else if (line.startsWith('#EXTINF:')) dur = parseFloat(line.slice(8)) || 0;
      else if (line.startsWith('#EXT-X-BYTERANGE:')) byterange = true;
    } else {
      const url = abs(line, baseUrl);
      if (url) segments.push({ url, duration: dur, seq: seq0 + segments.length, key, map });
      dur = 0;
    }
  }
  return { type: 'media', endList, segments, byterange };
}

// ---------------------------------------------------------------------------
// Downloading
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(fn, shouldStop) {
  const delays = [500, 1000, 2000, 4000];
  for (let attempt = 0; ; attempt++) {
    if (shouldStop()) throw new Error('ABORTED');
    try {
      return await fn();
    } catch (err) {
      if (attempt >= delays.length || (err && err.fatal)) throw err;
      await sleep(delays[attempt]);
    }
  }
}

function seqIv(seq) {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(Math.floor(seq / 2 ** 32) >>> 0, 8);
  iv.writeUInt32BE(seq >>> 0, 12);
  return iv;
}

function writeAll(fd, buf, pos) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off, pos + off);
    if (n <= 0) throw new Error('WRITE_FAILED');
    off += n;
  }
  return pos + buf.length;
}

/**
 * Download an HLS stream into outPath.
 *  fetchBuffer(url) -> Promise<Buffer>   (injected: does the HTTP request with headers/redirects)
 *  startSegment > 0 resumes: outPath must already hold exactly that many segments (plus init).
 *  onProgress({done, total, bytes}) after each segment is written (in order).
 *  shouldStop() -> true aborts with Error('ABORTED').
 * Resolves { segments, bytes, ext }.
 */
async function downloadHls({ url, fetchBuffer, outPath, concurrency = 6, startSegment = 0, onProgress, shouldStop = () => false }) {
  const getText = async (u) => (await withRetry(() => fetchBuffer(u), shouldStop)).toString('utf8');

  let playlist = parsePlaylist(await getText(url), url);
  if (playlist.type === 'master') {
    if (!playlist.variants.length) throw new Error('NO_VARIANTS');
    const best = playlist.variants.reduce((a, b) => (b.bandwidth > a.bandwidth ? b : a));
    playlist = parsePlaylist(await getText(best.url), best.url);
    if (playlist.type !== 'media') throw new Error('INVALID_PLAYLIST');
  }
  if (!playlist.endList) throw new Error('LIVE_NOT_SUPPORTED');
  if (playlist.byterange) throw new Error('BYTERANGE_NOT_SUPPORTED');
  const segs = playlist.segments;
  if (!segs.length) throw new Error('EMPTY_PLAYLIST');
  if (segs.some((s) => s.key && s.key.method !== 'AES-128')) throw new Error('DRM_NOT_SUPPORTED');
  if (segs.some((s) => s.key && !s.key.uri)) throw new Error('MISSING_KEY_URI');

  const total = segs.length;
  const initUrl = (segs.find((s) => s.map) || {}).map || null;
  const ext = initUrl ? 'mp4' : 'ts';
  const keyCache = new Map();

  const getKey = async (uri) => {
    if (!keyCache.has(uri)) keyCache.set(uri, withRetry(() => fetchBuffer(uri), shouldStop));
    const k = await keyCache.get(uri);
    if (k.length !== 16) throw Object.assign(new Error('BAD_KEY_LENGTH'), { fatal: true });
    return k;
  };

  const fetchSegment = async (s) => {
    let data = await withRetry(() => fetchBuffer(s.url), shouldStop);
    if (s.key) {
      const key = await getKey(s.key.uri);
      try {
        const d = crypto.createDecipheriv('aes-128-cbc', key, s.key.iv || seqIv(s.seq));
        data = Buffer.concat([d.update(data), d.final()]);
      } catch (e) {
        throw new Error('DECRYPT_FAILED: ' + e.message);
      }
    }
    return data;
  };

  const fd = fs.openSync(outPath, startSegment > 0 ? 'r+' : 'w');
  try {
    let pos = startSegment > 0 ? fs.fstatSync(fd).size : 0;
    if (startSegment === 0 && initUrl) pos = writeAll(fd, await withRetry(() => fetchBuffer(initUrl), shouldStop), pos);

    const window = Math.max(2, concurrency * 2);
    const ready = new Map(); // index -> decrypted Buffer
    let nextFetch = startSegment;
    let nextWrite = startSegment;
    let error = null;
    let wakeWriter = null;
    let slotWaiters = [];
    const poke = () => { if (wakeWriter) { const w = wakeWriter; wakeWriter = null; w(); } };
    const freeSlots = () => { const w = slotWaiters; slotWaiters = []; w.forEach((r) => r()); };

    const worker = async () => {
      while (!error) {
        if (shouldStop()) { error = new Error('ABORTED'); break; }
        if (nextFetch >= total) return;
        if (nextFetch - nextWrite >= window) { await new Promise((r) => slotWaiters.push(r)); continue; }
        const i = nextFetch++;
        try {
          ready.set(i, await fetchSegment(segs[i]));
        } catch (e) {
          error = error || e;
        }
        poke();
      }
      poke();
    };
    const workers = Array.from({ length: Math.max(1, concurrency) }, worker);

    try {
      while (nextWrite < total) {
        if (error) throw error;
        if (ready.has(nextWrite)) {
          pos = writeAll(fd, ready.get(nextWrite), pos);
          ready.delete(nextWrite);
          nextWrite++;
          freeSlots();
          if (onProgress) onProgress({ done: nextWrite, total, bytes: pos });
        } else {
          await new Promise((r) => { wakeWriter = r; });
        }
      }
    } finally {
      error = error || new Error('DONE'); // stop idle workers
      freeSlots();
      await Promise.allSettled(workers);
    }
    return { segments: total - startSegment, bytes: pos, ext };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { parsePlaylist, downloadHls };
