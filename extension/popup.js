"use strict";

const $ = (id) => document.getElementById(id);
const els = { dot: $("statusDot"), statusText: $("statusText"), hint: $("hint"), enabled: $("enabled"), minSize: $("minSize"), notify: $("notify"), videoBtn: $("videoBtn"), error: $("error") };

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => resolve(chrome.runtime.lastError ? null : resp || null));
    } catch (e) {
      resolve(null);
    }
  });
}

function renderConnection(resp) {
  if (!resp) {
    els.dot.className = "dot dot-unknown";
    els.statusText.textContent = "Нет связи с расширением";
    els.hint.hidden = true;
  } else if (resp.reachable) {
    els.dot.className = "dot dot-on";
    els.statusText.textContent = "SwiftDM запущен" + (resp.version ? " · v" + resp.version : "");
    els.hint.hidden = true;
  } else {
    els.dot.className = "dot dot-off";
    els.statusText.textContent = "SwiftDM не запущен";
    els.hint.hidden = false;
  }
}

async function refresh() {
  const resp = await send({ type: "status" });
  renderConnection(resp);
  if (!resp) return;
  els.enabled.checked = !!resp.enabled;
  els.minSize.value = String(resp.minSizeMB || 0);
  els.notify.checked = !!resp.notifyOnSend;
  els.videoBtn.checked = resp.showVideoButton !== false;
}

async function save(patch) {
  els.error.hidden = true;
  const resp = await send({ type: "set", patch });
  if (!resp || resp.ok !== true) {
    els.error.textContent = "Не удалось сохранить настройки";
    els.error.hidden = false;
    return;
  }
  renderConnection(resp);
}

function minSizeValue() {
  const n = Math.floor(Number(els.minSize.value));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

els.enabled.addEventListener("change", () => save({ enabled: els.enabled.checked }));
els.videoBtn.addEventListener("change", () => save({ showVideoButton: els.videoBtn.checked }));
els.notify.addEventListener("change", () => save({ notifyOnSend: els.notify.checked }));
els.minSize.addEventListener("input", () => save({ minSizeMB: minSizeValue() }));
els.minSize.addEventListener("change", () => {
  els.minSize.value = String(minSizeValue());
  save({ minSizeMB: minSizeValue() });
});

refresh();
