"use strict";

const BRIDGE = "http://127.0.0.1:17891";
const HDR = { "X-SwiftDM": "1" };
const DEFAULTS = { enabled: true, minSizeMB: 0, notifyOnSend: true };

// Downloads already being handled (avoids double processing).
const handledIds = new Set();

async function getSettings() {
  try {
    const s = Object.assign({}, DEFAULTS, await chrome.storage.local.get(DEFAULTS));
    s.enabled = s.enabled !== false;
    s.notifyOnSend = s.notifyOnSend !== false;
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

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!info || info.menuItemId !== "swiftdm-download") return;
  const url = info.linkUrl || info.srcUrl;
  if (url) sendLink(url, info.pageUrl || (tab && tab.url)).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!msg || typeof msg !== "object") return sendResponse({ error: "bad-message" });
      if (msg.type === "status") {
        const s = await getSettings();
        const st = await pingApp();
        return sendResponse({ reachable: st.reachable, version: st.version, enabled: s.enabled, minSizeMB: s.minSizeMB, notifyOnSend: s.notifyOnSend });
      }
      if (msg.type === "set") {
        const s = await setSettings(msg.patch);
        if (!s) return sendResponse({ ok: false });
        const st = await pingApp();
        return sendResponse(Object.assign({ ok: true, reachable: st.reachable, version: st.version }, s));
      }
      sendResponse({ error: "unknown-type" });
    } catch (e) {
      try { sendResponse({ error: String(e) }); } catch (e2) { /* ignore */ }
    }
  })();
  return true; // async response
});
