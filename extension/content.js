"use strict";
// Shows a "Download with SwiftDM" button over a <video> when the mouse is over it (like IDM).
(() => {
  if (window.__swiftdmContent) return;
  window.__swiftdmContent = true;

  // YouTube is deliberately not supported: no button there.
  if (/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i.test(location.hostname)) return;

  const MIN_W = 200;
  const MIN_H = 110;
  const videos = new Set();
  let enabled = true;
  let host = null;
  let shadow = null;
  let btn = null;
  let toastEl = null;
  let current = null; // video the button is attached to
  let overBtn = false;
  let hideTimer = 0;
  let toastTimer = 0;
  let lastMove = 0;

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; resolve(r || null); });
      } catch (e) {
        resolve(null); // extension was reloaded: this old script can no longer talk to it
      }
    });
  }

  // ---------- UI (closed off from page styles via shadow DOM) ----------
  function ensureUi() {
    if (host) return;
    host = document.createElement("div");
    host.style.cssText = "all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;";
    shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML =
      "<style>" +
      "button{all:initial;position:fixed;display:none;align-items:center;gap:6px;box-sizing:border-box;" +
      "padding:6px 11px 6px 8px;border-radius:999px;background:rgba(20,22,26,.92);color:#fff;" +
      "font:600 12.5px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;" +
      "cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.18);white-space:nowrap}" +
      "button.on{display:inline-flex}button:hover{background:#2563eb}" +
      "svg{width:16px;height:16px;flex:none}" +
      "#t{all:initial;position:fixed;display:none;max-width:320px;padding:9px 12px;border-radius:10px;background:rgba(20,22,26,.95);" +
      "color:#fff;font:500 12.5px/1.35 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;" +
      "box-shadow:0 2px 10px rgba(0,0,0,.45)}#t.on{display:block}" +
      "</style>" +
      '<button id="b" type="button" aria-label="Скачать с помощью SwiftDM">' +
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v8M4.5 7 8 10.5 11.5 7M3 13.5h10" fill="none" stroke="#60a5fa" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      "<span>Скачать с SwiftDM</span></button>" +
      '<div id="t" role="status"></div>';
    btn = shadow.getElementById("b");
    toastEl = shadow.getElementById("t");

    btn.addEventListener("mouseenter", () => { overBtn = true; clearTimeout(hideTimer); });
    btn.addEventListener("mouseleave", () => { overBtn = false; scheduleHide(1200); });
    for (const ev of ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "contextmenu"]) {
      btn.addEventListener(ev, (e) => e.stopPropagation());
    }
    btn.addEventListener("click", onButtonClick);
    (document.documentElement || document.body).appendChild(host);
  }

  function visibleRect(v) {
    const r = v.getBoundingClientRect();
    const left = Math.max(r.left, 0);
    const top = Math.max(r.top, 0);
    const right = Math.min(r.right, window.innerWidth);
    const bottom = Math.min(r.bottom, window.innerHeight);
    if (right - left < MIN_W || bottom - top < MIN_H) return null;
    return { left, top, right, bottom };
  }

  function usable(v) {
    if (!v.isConnected) return false;
    const cs = getComputedStyle(v);
    return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
  }

  function videoAt(x, y) {
    for (const v of videos) {
      if (!v.isConnected) { videos.delete(v); continue; }
      if (!usable(v)) continue;
      const r = visibleRect(v);
      if (r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return { v, r };
    }
    return null;
  }

  function place(r) {
    ensureUi();
    btn.classList.add("on");
    const w = btn.offsetWidth || 160;
    btn.style.left = Math.max(4, Math.min(r.right - w - 10, window.innerWidth - w - 4)) + "px";
    btn.style.top = Math.max(4, r.top + 10) + "px";
  }

  function hide() {
    if (btn) btn.classList.remove("on");
    current = null;
  }

  function scheduleHide(ms) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (!overBtn) hide(); }, ms);
  }

  function toast(text) {
    ensureUi();
    toastEl.textContent = text;
    toastEl.classList.add("on");
    const b = btn.getBoundingClientRect();
    const w = toastEl.offsetWidth || 240;
    toastEl.style.left = Math.max(4, Math.min(b.right - w, window.innerWidth - w - 4)) + "px";
    toastEl.style.top = Math.max(4, b.bottom + 8) + "px";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("on"), 4500);
  }

  // Direct file URL of the element, or null (blob:, MediaSource, HLS ...: the background decides).
  function directUrl(v) {
    const src = v.currentSrc || v.src || "";
    if (!/^https?:\/\//i.test(src)) return null;
    if (/\.mpd(\?|#|$)/i.test(src)) return null; // DASH is not supported
    return src;
  }

  async function onButtonClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (!current) return;
    const r = await send({ type: "downloadVideo", url: directUrl(current), pageUrl: location.href, title: document.title });
    if (r && r.ok) toast("Отправлено в SwiftDM");
    else if (r && r.error === "no-app") toast("SwiftDM не запущен. Запустите приложение и попробуйте снова.");
    else if (r && r.error === "no-direct") toast("Это видео в формате DASH (кусочками). Такой формат пока не поддерживается.");
    else if (r && r.error === "no-media") toast("Видео для скачивания не найдено. Запустите воспроизведение и попробуйте ещё раз.");
    else toast("Не удалось отправить в SwiftDM.");
  }

  // ---------- Discovering videos and following the mouse ----------
  function scan(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll("video").forEach((v) => videos.add(v));
  }

  function onMove(e) {
    if (!enabled) return;
    const now = Date.now();
    if (now - lastMove < 80) return;
    lastMove = now;
    const hit = videoAt(e.clientX, e.clientY);
    if (hit) {
      current = hit.v;
      place(hit.r);
      scheduleHide(2500);
    } else if (!overBtn && current) {
      scheduleHide(400);
    }
  }

  function reposition() {
    if (!current || !btn || !btn.classList.contains("on")) return;
    const r = visibleRect(current);
    if (r) place(r); else hide();
  }

  document.addEventListener("mousemove", onMove, { capture: true, passive: true });
  window.addEventListener("scroll", reposition, { capture: true, passive: true });
  window.addEventListener("resize", reposition, { passive: true });
  document.addEventListener("play", (e) => { if (e.target && e.target.tagName === "VIDEO") videos.add(e.target); }, true);

  scan(document);
  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === "VIDEO") videos.add(n);
        else scan(n);
      }
    }
  }).observe(document, { childList: true, subtree: true });

  // ---------- Setting: can be switched off in the extension popup ----------
  try {
    chrome.storage.local.get({ showVideoButton: true }, (s) => {
      void chrome.runtime.lastError;
      enabled = !s || s.showVideoButton !== false;
    });
    chrome.storage.onChanged.addListener((changes) => {
      if (changes.showVideoButton) {
        enabled = changes.showVideoButton.newValue !== false;
        if (!enabled) hide();
      }
    });
  } catch (e) { /* ignore */ }
})();
