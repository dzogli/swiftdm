"use strict";

const BRIDGE = "http://127.0.0.1:17891";
const HDR = { "X-SwiftDM": "1" };
const DEFAULTS = { enabled: true, minSizeMB: 0, notifyOnSend: true, showVideoButton: true };

// Downloads already being handled (avoids double processing).
const handledIds = new Set();

async function getSettings() {
  try {
    const s = Object.assign({}, DEFAULTS, await chrome.storage.local.get(DEFAULTS));
    s.enabled = s.enabled !== false;
    s.notifyOnSend = s.notifyOnSend !== false;
    s.showVideoButton = s.showVideoButton !== false;
    const n = Number(s.minSizeMB);
    s.minSizeMB = Number.isFinite(n) && n >= 0 ? n : 0;
    return s;
  } catch (e) {
    return Object.assign({}, DEFAULTS);
  }
}

async function setSettings(patch) {
  try {
    const next = Object.assign(await getSettings(), patch || {});
    const n = Number(next.minSizeMB);
    const toStore = {
      enabled: next.enabled !== false,
      minSizeMB: Number.isFinite(n) && n >= 0 ? n : 0,
      notifyOnSend: next.notifyOnSend !== false,
      showVideoButton: next.showVideoButton !== false,
    };
    await chrome.storage.local.set(toStore);
    return toStore;
  } catch (e) {
    return null;
  }
}

async function bridgeFetch(path, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(BRIDGE + path, Object.assign({ cache: "no-store", signal: ctrl.signal }, init));
  } finally {
    clearTimeout(timer);
  }
}

async function pingApp() {
  try {
    const res = await bridgeFetch("/ping", { method: "GET", headers: HDR }, 1500);
    if (!res.ok) return { reachable: false };
    const data = await res.json().catch(() => null);
    if (!data || data.app !== "SwiftDM") return { reachable: false };
    return { reachable: true, version: data.version ? String(data.version) : undefined };
  } catch (e) {
    return { reachable: false };
  }
}

async function postAdd(payload) {
  try {
    const res = await bridgeFetch(
      "/add",
      { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, HDR), body: JSON.stringify(payload) },
      15000
    );
    if (!res.ok) return { ok: false };
    const data = await res.json().catch(() => null);
    return data && data.ok === true ? { ok: true, id: data.id } : { ok: false };
  } catch (e) {
    return { ok: false };
  }
}

function basename(path) {
  if (!path || typeof path !== "string") return undefined;
  const p = path.split("#")[0].split("?")[0];
  const name = p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);
  if (!name) return undefined;
  try {
    return decodeURIComponent(name);
  } catch (e) {
    return name;
  }
}

async function getCookieHeader(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url });
    const parts = (cookies || []).filter((c) => c && typeof c.name === "string").map((c) => c.name + "=" + (c.value == null ? "" : c.value));
    return parts.length ? parts.join("; ") : undefined;
  } catch (e) {
    return undefined;
  }
}

function notify(title, message) {
  try {
    chrome.notifications.create(
      "swiftdm-" + Date.now() + "-" + Math.random().toString(36).slice(2),
      { type: "basic", title, message: message || "", iconUrl: chrome.runtime.getURL("icon128.png") },
      () => void chrome.runtime.lastError
    );
  } catch (e) {
    /* ignore */
  }
}

function isHttpUrl(u) {
  return typeof u === "string" && (u.startsWith("http://") || u.startsWith("https://"));
}

async function buildPayload(url, filename, referer) {
  const payload = { url };
  if (filename) payload.filename = filename;
  if (isHttpUrl(referer)) payload.referer = referer;
  const cookie = await getCookieHeader(url);
  if (cookie) payload.cookie = cookie;
  try {
    payload.userAgent = navigator.userAgent;
  } catch (e) {
    /* ignore */
  }
  return payload;
}

async function handleDownloadCreated(item) {
  if (!item || typeof item.id !== "number" || handledIds.has(item.id)) return;
  if (item.byExtensionId) return; // started by an extension (possibly this one): never loop
  if (item.state && item.state !== "in_progress") return;

  const settings = await getSettings();
  if (!settings.enabled) return;

  const sourceUrl = item.finalUrl || item.url;
  if (!isHttpUrl(sourceUrl)) return; // blob:, data:, file: ... stay with the browser

  const size = typeof item.fileSize === "number" ? item.fileSize : -1;
  if (settings.minSizeMB > 0 && size > 0 && size < settings.minSizeMB * 1024 * 1024) return;

  handledIds.add(item.id);
  try {
    // App not running -> let Chrome download it normally.
    if (!(await pingApp()).reachable) return;

    const filename = basename(item.filename);
    const result = await postAdd(await buildPayload(sourceUrl, filename, item.referrer));
    if (!result.ok) return; // leave the browser download untouched

    try { await chrome.downloads.cancel(item.id); } catch (e) { /* ignore */ }
    try { await chrome.downloads.erase({ id: item.id }); } catch (e) { /* ignore */ }
    if (settings.notifyOnSend) notify("Отправлено в SwiftDM", filename || sourceUrl);
  } finally {
    // Keep the id only while the item may still fire events; small set, trim it.
    if (handledIds.size > 500) handledIds.clear();
  }
}

async function sendLink(url, referer) {
  if (!isHttpUrl(url)) {
    notify("SwiftDM", "Неподдерживаемая ссылка");
    return;
  }
  const settings = await getSettings();
  const filename = basename(url);
  const result = await postAdd(await buildPayload(url, filename, referer));
  if (result.ok) {
    if (settings.notifyOnSend) notify("Отправлено в SwiftDM", filename || url);
  } else {
    notify("SwiftDM не запущен", "Запустите приложение и попробуйте снова");
  }
}

function setupContextMenu() {
  try {
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      chrome.contextMenus.create(
        { id: "swiftdm-download", title: "Скачать через SwiftDM", contexts: ["link", "video", "audio", "image"] },
        () => void chrome.runtime.lastError
      );
      chrome.contextMenus.create(
        { id: "swiftdm-page-links", title: "Скачать все файлы со страницы (SwiftDM)", contexts: ["page"] },
        () => void chrome.runtime.lastError
      );
    });
  } catch (e) {
    /* ignore */
  }
}

chrome.runtime.onInstalled.addListener(setupContextMenu);
chrome.runtime.onStartup.addListener(setupContextMenu);

chrome.downloads.onCreated.addListener((item) => {
  handleDownloadCreated(item).catch(() => {});
});

const FILE_LINK = /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|iso|dmg|pkg|exe|msi|apk|deb|rpm|pdf|docx?|xlsx?|pptx?|epub|mp3|m4a|flac|wav|ogg|mp4|mkv|webm|avi|mov|jpe?g|png|gif|webp|svg)$/i;

// Runs inside the page: collects links that point to files.
function collectFileLinks(patternSource) {
  const re = new RegExp(patternSource, "i");
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll("a[href]")) {
    let u;
    try { u = new URL(a.href); } catch (e) { continue; }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (!re.test(u.pathname)) continue;
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    out.push(u.href);
    if (out.length >= 500) break;
  }
  return out;
}

async function sendPageLinks(tab) {
  if (!tab || !tab.id || !chrome.scripting) return;
  let urls = [];
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: collectFileLinks,
      args: [FILE_LINK.source]
    });
    urls = (res && res[0] && res[0].result) || [];
  } catch (e) {
    notify("SwiftDM", "Не удалось прочитать ссылки на этой странице");
    return;
  }
  if (!urls.length) {
    notify("SwiftDM", "На странице не нашлось ссылок на файлы");
    return;
  }
  try {
    const res = await bridgeFetch(
      "/links",
      { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, HDR), body: JSON.stringify({ urls, referer: tab.url }) },
      15000
    );
    if (!res.ok) throw new Error("bad");
  } catch (e) {
    notify("SwiftDM не запущен", "Запустите приложение и попробуйте снова");
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info && info.menuItemId === "swiftdm-page-links") { sendPageLinks(tab).catch(() => {}); return; }
  if (!info || info.menuItemId !== "swiftdm-download") return;
  const url = info.linkUrl || info.srcUrl;
  if (url) sendLink(url, info.pageUrl || (tab && tab.url)).catch(() => {});
});

// ---------------------------------------------------------------------------
// Video detection: remember direct media files that a tab loads, so the
// button shown over a <video> knows what to download.
// ---------------------------------------------------------------------------
const MEDIA_EXT = /\.(mp4|webm|mkv|mov|m4v|mp3|m4a|ogg|opus|aac|flac|wav)$/;
const MIN_MEDIA_BYTES = 300 * 1024; // ignore tiny clips / sound effects
const MAX_PER_TAB = 20;
const mediaByTab = new Map(); // tabId -> [{url, kind, type, size, ts}]
let mediaSaveTimer = null;

const mediaReady = (async () => {
  try {
    const stored = await chrome.storage.session.get("media");
    for (const [tab, list] of Object.entries(stored.media || {})) mediaByTab.set(Number(tab), list);
  } catch (e) { /* session storage unavailable: memory only */ }
})();

function saveMediaSoon() {
  if (mediaSaveTimer) return;
  mediaSaveTimer = setTimeout(() => {
    mediaSaveTimer = null;
    try {
      const obj = {};
      for (const [tab, list] of mediaByTab) obj[tab] = list;
      chrome.storage.session.set({ media: obj });
    } catch (e) { /* ignore */ }
  }, 500);
}

// Returns {kind:'file'|'hls'|'dash', type, size} or null when the response is not media.
function classifyMedia(url, headers, status) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  const path = u.pathname.toLowerCase();
  // Segmented / partial-range URLs cannot be saved as a whole file.
  if (host.endsWith("googlevideo.com")) return null;
  if (u.searchParams.has("range") || u.searchParams.has("bytestart") || u.searchParams.has("byteend")) return null;

  const ct = String(headers["content-type"] || "").toLowerCase().split(";")[0].trim();
  if (ct.includes("mpegurl") || path.endsWith(".m3u8")) return { kind: "hls", type: ct, size: -1 };
  if (ct === "application/dash+xml" || path.endsWith(".mpd")) return { kind: "dash", type: ct, size: -1 };
  if (ct === "video/mp2t") return { kind: "segment", type: ct, size: -1 }; // HLS chunk

  const mediaType = ct.startsWith("video/") || ct.startsWith("audio/");
  const looksLikeFile = MEDIA_EXT.test(path) && (mediaType || ct === "application/octet-stream" || ct === "");
  if (!mediaType && !looksLikeFile) return null;

  let size = -1;
  const cr = /\/(\d+)\s*$/.exec(String(headers["content-range"] || ""));
  if (status === 206 && cr) size = Number(cr[1]);
  else if (headers["content-length"] && status === 200) size = Number(headers["content-length"]);
  if (size >= 0 && size < MIN_MEDIA_BYTES) return null;
  return { kind: "file", type: ct, size };
}

function rememberMedia(tabId, entry) {
  const list = (mediaByTab.get(tabId) || []).filter((m) => m.url !== entry.url);
  list.unshift(entry);
  mediaByTab.set(tabId, list.slice(0, MAX_PER_TAB));
  saveMediaSoon();
}

try {
  chrome.webRequest.onResponseStarted.addListener(
    (d) => {
      try {
        if (!d || d.tabId < 0 || (d.statusCode !== 200 && d.statusCode !== 206)) return;
        if (d.method && d.method !== "GET") return;
        const headers = {};
        for (const h of d.responseHeaders || []) headers[String(h.name).toLowerCase()] = h.value || "";
        const c = classifyMedia(d.url, headers, d.statusCode);
        if (!c) return;
        rememberMedia(d.tabId, { url: d.url, kind: c.kind, type: c.type, size: c.size, ts: Date.now() });
      } catch (e) { /* ignore */ }
    },
    { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
    ["responseHeaders"]
  );
  // A new page in the tab: forget what the previous page loaded.
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status === "loading" && info.url) { mediaByTab.delete(tabId); saveMediaSoon(); }
  });
  chrome.tabs.onRemoved.addListener((tabId) => { mediaByTab.delete(tabId); saveMediaSoon(); });
} catch (e) { /* webRequest unavailable */ }

// Best direct file for a tab: the biggest known one, newest on ties.
function pickMedia(list) {
  const files = (list || []).filter((m) => m.kind === "file");
  files.sort((a, b) => (b.size - a.size) || (b.ts - a.ts));
  if (files[0]) return files[0];
  // No plain file: an HLS stream (.m3u8) can be joined from its segments by SwiftDM.
  const hls = (list || []).filter((m) => m.kind === "hls").sort((a, b) => b.ts - a.ts);
  return hls[0] || null;
}

const TYPE_EXT = { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/webm": "weba", "audio/aac": "aac", "audio/wav": "wav" };
function extensionFor(url, type) {
  try {
    const m = MEDIA_EXT.exec(new URL(url).pathname.toLowerCase());
    if (m) return m[1];
  } catch (e) { /* ignore */ }
  return TYPE_EXT[type] || "";
}

function cleanTitle(title) {
  return String(title || "").replace(/[\/:*?"<>|\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

// Called from the button over a video.
async function downloadVideo(msg, sender) {
  const tabId = sender && sender.tab ? sender.tab.id : -1;
  await mediaReady;
  let url = typeof msg.url === "string" && isHttpUrl(msg.url) ? msg.url : null;
  let type = "";
  if (!url) {
    const list = mediaByTab.get(tabId) || [];
    const best = pickMedia(list);
    if (!best) return { ok: false, error: list.some((m) => m.kind === "dash") ? "no-direct" : "no-media" };
    url = best.url;
    type = best.type;
  }
  if (!(await pingApp()).reachable) return { ok: false, error: "no-app" };
  const ext = extensionFor(url, type);
  const title = cleanTitle(msg.title);
  // Plain files get title.ext; for streams (.m3u8) SwiftDM adds the right extension itself.
  const filename = title ? (ext ? title + "." + ext : title) : undefined;
  const referer = isHttpUrl(msg.pageUrl) ? msg.pageUrl : sender && sender.tab && sender.tab.url;
  const result = await postAdd(await buildPayload(url, filename, referer));
  if (result.ok && (await getSettings()).notifyOnSend) notify("Отправлено в SwiftDM", filename || url);
  return { ok: result.ok, error: result.ok ? undefined : "failed" };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!msg || typeof msg !== "object") return sendResponse({ error: "bad-message" });
      if (msg.type === "status") {
        const s = await getSettings();
        const st = await pingApp();
        return sendResponse({ reachable: st.reachable, version: st.version, enabled: s.enabled, minSizeMB: s.minSizeMB, notifyOnSend: s.notifyOnSend, showVideoButton: s.showVideoButton });
      }
      if (msg.type === "set") {
        const s = await setSettings(msg.patch);
        if (!s) return sendResponse({ ok: false });
        const st = await pingApp();
        return sendResponse(Object.assign({ ok: true, reachable: st.reachable, version: st.version }, s));
      }
      if (msg.type === "downloadVideo") return sendResponse(await downloadVideo(msg, sender));
      sendResponse({ error: "unknown-type" });
    } catch (e) {
      try { sendResponse({ error: String(e) }); } catch (e2) { /* ignore */ }
    }
  })();
  return true; // async response
});
