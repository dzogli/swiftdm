(function () {
  'use strict';

  const api = window.api || {};

  // ---------- State ----------
  const items = new Map();           // id -> item
  const rows = new Map();            // id -> { el, refs }
  let selectedId = null;
  let currentFilter = 'all';
  let searchQuery = '';
  let settings = {
    downloadDir: '',
    segments: 4,
    maxConcurrent: 3,
    speedLimitKB: 0,
    theme: 'system',
    notify: true
  };
  let pendingDeleteId = null;
  let countsDirty = true;
  let rafScheduled = false;

  // ---------- DOM refs ----------
  const $ = (sel) => document.querySelector(sel);
  const listEl = $('#list');
  const emptyEl = $('#empty');
  const searchEl = $('#search');
  const statusActive = $('#status-active b');
  const statusSpeed = $('#status-speed b');
  const statusTotal = $('#status-total b');
  const contextMenu = $('#context-menu');
  const toastEl = $('#toast');
  const dropOverlay = $('#drop-overlay');

  const dialogs = {
    add: { el: $('#dialog-add'), opener: null },
    settings: { el: $('#dialog-settings'), opener: null },
    confirm: { el: $('#dialog-confirm'), opener: null }
  };

  // ---------- Format helpers ----------
  function fmtBytes(n) {
    if (n == null || n < 0 || Number.isNaN(n)) return '—';
    if (n < 1024) return n + ' Б';
    const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
    let v = n / 1024, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ' + units[i];
  }
  function fmtSpeed(bps) {
    if (!bps || bps <= 0) return '0 Б/с';
    return fmtBytes(bps) + '/с';
  }
  function fmtEta(sec) {
    if (sec == null || sec < 0 || !isFinite(sec)) return '';
    if (sec < 1) return 'меньше секунды';
    if (sec < 60) return Math.round(sec) + ' с';
    const m = Math.floor(sec / 60), s = Math.round(sec % 60);
    if (m < 60) return m + ' мин ' + s + ' с';
    const h = Math.floor(m / 60), mm = m % 60;
    return h + ' ч ' + mm + ' мин';
  }

  // ---------- Category helpers ----------
  const CATS = {
    video: ['mp4','mkv','avi','mov','webm','m4v','flv','wmv','mpg','mpeg','ts','m2ts','3gp'],
    audio: ['mp3','wav','flac','aac','ogg','m4a','wma','opus','aiff'],
    archive: ['zip','rar','7z','tar','gz','bz2','xz','tgz','iso','zst'],
    doc: ['pdf','doc','docx','xls','xlsx','ppt','pptx','txt','rtf','csv','odt','ods','epub','md','json','xml'],
    app: ['exe','msi','dmg','pkg','deb','rpm','apk','appx','app','jar','bin']
  };
  const CAT_LABEL = { video:'Медиа', audio:'Аудио', archive:'Архив', doc:'Документ', app:'Программа', other:'Файл' };

  function fileExt(item) {
    let name = item.filename || '';
    if (!name) {
      try { const u = new URL(item.url); name = u.pathname.split('/').pop() || ''; } catch (e) { name = item.url || ''; }
    }
    const idx = name.lastIndexOf('.');
    if (idx === -1 || idx === name.length - 1) return '';
    return name.slice(idx + 1).toLowerCase().slice(0, 5);
  }
  function catOf(item) {
    const ext = fileExt(item);
    for (const k in CATS) if (CATS[k].includes(ext)) return k;
    return 'other';
  }
  function matchFilter(item, f) {
    if (f === 'all') return true;
    if (f === 'downloading' || f === 'queued' || f === 'paused' || f === 'completed' || f === 'error') {
      return item.status === f;
    }
    if (f.startsWith('cat-')) return catOf(item) === f.slice(4);
    return true;
  }
  function matchSearch(item, q) {
    if (!q) return true;
    q = q.toLowerCase();
    return (item.filename || '').toLowerCase().includes(q) || (item.url || '').toLowerCase().includes(q);
  }

  // ---------- Sort ----------
  const STATUS_ORDER = { downloading: 0, queued: 1, paused: 2, error: 3, completed: 4 };
  function compareItems(a, b) {
    const sa = STATUS_ORDER[a.status] ?? 5, sb = STATUS_ORDER[b.status] ?? 5;
    if (sa !== sb) return sa - sb;
    if (a.status === 'completed' && b.status === 'completed') {
      return (b.completedAt || 0) - (a.completedAt || 0);
    }
    return (a.addedAt || 0) - (b.addedAt || 0);
  }

  // ---------- Status text ----------
  const STATUS_TEXT = {
    queued: 'в очереди',
    downloading: 'загружается',
    paused: 'приостановлено',
    completed: 'завершено',
    error: 'ошибка'
  };

  // ---------- SVG icon helpers ----------
  function icon(name) {
    const s = 'stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"';
    switch (name) {
      case 'pause': return `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="4" y="3" width="3" height="10" fill="currentColor"/><rect x="9" y="3" width="3" height="10" fill="currentColor"/></svg>`;
      case 'play': return `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 3l8 5-8 5V3z" fill="currentColor"/></svg>`;
      case 'retry': return `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.5M13 3v3h-3" ${s}/></svg>`;
      case 'open': return `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 8V4a1 1 0 0 1 1-1h4M9 12h3a1 1 0 0 0 1-1V8M9 3l4 4M4 12l4-4" ${s}/></svg>`;
      case 'folder': return `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2 5a1 1 0 0 1 1-1h3l1.5 2H13a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5z" ${s}/></svg>`;
      case 'copy': return `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.5" ${s}/><path d="M3 10V3.5A1.5 1.5 0 0 1 4.5 2H11" ${s}/></svg>`;
      case 'trash': return `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 4h10M6 4V3h4v1M5 7v6M8 7v6M11 7v6M4 4l1 9h6l1-9" ${s}/></svg>`;
      default: return '';
    }
  }

  // ---------- El creation ----------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function makeActionBtn(iconName, label, hover, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'act' + (hover || '');
    b.setAttribute('aria-label', label);
    b.title = label;
    b.dataset.action = onClick;
    // safe: iconName is literal from our code
    b.insertAdjacentHTML('afterbegin', icon(iconName));
    return b;
  }

  // ---------- Row creation ----------
  function createRow(item) {
    const rowEl = el('div', 'row');
    rowEl.dataset.id = item.id;
    rowEl.setAttribute('role', 'option');
    rowEl.tabIndex = 0;

    const iconWrap = el('div', 'row-icon');
    const badge = el('span', 'badge');
    iconWrap.appendChild(badge);

    const main = el('div', 'row-main');
    const line1 = el('div', 'row-line1');
    const name = el('div', 'row-name');
    const statusPill = el('span', 'status-pill');
    line1.appendChild(name);
    line1.appendChild(statusPill);

    const line2 = el('div', 'row-line2');
    const sizeEl = el('span', 'size');
    const sep1 = el('span', 'sep', '·');
    const pctEl = el('span', 'pct');
    const sep2 = el('span', 'sep', '·');
    const speedEl = el('span', 'speed');
    const sep3 = el('span', 'sep', '·');
    const etaEl = el('span', 'eta');
    line2.append(sizeEl, sep1, pctEl, sep2, speedEl, sep3, etaEl);

    const progress = el('div', 'progress');
    const fill = el('div', 'progress-fill');
    const segStrip = el('div', 'seg-strip');
    progress.append(fill, segStrip);

    main.append(line1, line2, progress);

    const actions = el('div', 'row-actions');
    rowEl.append(iconWrap, main, actions);

    const refs = {
      el: rowEl, badge, name, statusPill, sizeEl, sep1, pctEl, sep2, speedEl, sep3, etaEl,
      progress, fill, segStrip, actions, line2
    };

    rowEl.addEventListener('click', (e) => {
      if (e.target.closest('.act')) return;
      selectRow(item.id);
    });
    rowEl.addEventListener('dblclick', (e) => {
      if (e.target.closest('.act')) return;
      if (item.status === 'completed' && api.open) api.open(item.id);
    });
    rowEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      selectRow(item.id);
      showContextMenu(e.clientX, e.clientY, item.id);
    });
    rowEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && item.status === 'completed' && api.open) { api.open(item.id); }
      if (e.key === 'Delete') { e.preventDefault(); requestDelete(item.id); }
    });

    actions.addEventListener('click', (e) => {
      const btn = e.target.closest('.act');
      if (!btn) return;
      e.stopPropagation();
      runAction(btn.dataset.action, item.id);
    });

    return refs;
  }

  function setBadge(badge, item) {
    const cat = catOf(item);
    const ext = (fileExt(item) || '?').toUpperCase().slice(0, 4);
    badge.className = 'badge badge-' + cat;
    badge.textContent = ext;
  }

  // ---------- Update row ----------
  function fmtWhen(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    const day = new Date(); day.setHours(0, 0, 0, 0);
    const diff = Math.round((day - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
    if (diff === 0) return 'сегодня ' + hm;
    if (diff === 1) return 'вчера ' + hm;
    return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + hm;
  }

  function updateRow(id) {
    const item = items.get(id);
    const refs = rows.get(id);
    if (!item || !refs) return;
    const name = item.filename || decodeNameFromUrl(item.url) || 'Файл';
    if (refs.name.textContent !== name) refs.name.textContent = name;
    setBadge(refs.badge, item);

    refs.statusPill.textContent = STATUS_TEXT[item.status] || item.status;
    refs.statusPill.className = 'status-pill sp-' + item.status;

    const pct = computePct(item);
    const sizeStr = item.size > 0
      ? `${fmtBytes(item.downloaded)} из ${fmtBytes(item.size)}`
      : fmtBytes(item.downloaded) + ' из ?';

    if (refs.sizeEl.textContent !== sizeStr) refs.sizeEl.textContent = sizeStr;
    refs.pctEl.textContent = (pct >= 0 ? pct + '%' : '');

    // speed & eta
    if (item.status === 'downloading' && item.speed > 0) {
      refs.speedEl.textContent = fmtSpeed(item.speed);
      refs.speedEl.style.display = '';
      refs.sep2.style.display = '';
      const eta = item.eta;
      if (eta > 0) {
        refs.etaEl.textContent = 'осталось ' + fmtEta(eta);
        refs.etaEl.style.color = '';
        refs.sep3.style.display = '';
      } else {
        refs.etaEl.textContent = '';
        refs.sep3.style.display = 'none';
      }
    } else if (item.status === 'error') {
      refs.speedEl.textContent = item.error || 'Ошибка';
      refs.speedEl.className = 'speed row-err';
      refs.speedEl.style.color = 'var(--danger)';
      refs.sep2.style.display = 'none';
      refs.pctEl.textContent = '';
      refs.sep3.style.display = 'none';
      refs.etaEl.textContent = '';
    } else if (item.status === 'completed') {
      const when = fmtWhen(item.completedAt);
      const folder = (item.dir || '').split(/[\\/]/).filter(Boolean).pop() || '';
      refs.speedEl.textContent = 'Готово' + (when ? ' · ' + when : '') + (folder ? ' · папка «' + folder + '»' : '');
      refs.speedEl.className = 'speed';
      refs.speedEl.style.color = 'var(--success)';
      refs.sep2.style.display = 'none';
      refs.pctEl.textContent = '';
      refs.sep3.style.display = 'none';
      refs.etaEl.textContent = '';
    } else if (item.status === 'paused') {
      refs.speedEl.textContent = 'на паузе';
      refs.speedEl.className = 'speed';
      refs.speedEl.style.color = 'var(--text-dim)';
      refs.sep2.style.display = 'none';
      refs.sep3.style.display = 'none';
      refs.etaEl.textContent = '';
    } else {
      refs.speedEl.textContent = 'в очереди';
      refs.speedEl.className = 'speed';
      refs.speedEl.style.color = 'var(--text-dim)';
      refs.sep2.style.display = 'none';
      refs.sep3.style.display = 'none';
      refs.etaEl.textContent = '';
    }

    refs.el.title = item.status === 'completed' && item.dir ? item.dir + (item.filename ? '\\' + item.filename : '') : '';

    // progress
    refs.progress.className = 'progress ' + item.status;
    if (item.size <= 0 && item.status === 'downloading') {
      refs.progress.classList.add('indeterminate');
    }
    refs.fill.style.width = (pct >= 0 ? pct : 0) + '%';

    // segmented visual
    renderSegments(refs, item);

    // actions
    // Rebuild the buttons only when the status changes. Rebuilding on every progress tick
    // replaces the button between mousedown and mouseup, and the click is lost.
    if (refs.actionsKey !== item.status) {
      refs.actions.textContent = '';
      buildActions(refs.actions, item);
      refs.actionsKey = item.status;
    }

    // selected state
    refs.el.classList.toggle('selected', id === selectedId);
  }

  function renderSegments(refs, item) {
    const strip = refs.segStrip;
    strip.textContent = '';
    const segs = item.segments;
    if (!segs || !segs.length || item.size <= 0) return;
    // hide generic fill and use segments
    refs.fill.style.opacity = '0';
    const total = item.size;
    for (const s of segs) {
      const start = Math.max(0, s.start || 0);
      const end = Math.min(total, (s.end || 0));
      if (end <= start) continue;
      const leftPct = (start / total) * 100;
      const widthPct = ((end - start) / total) * 100;
      const segEl = document.createElement('div');
      segEl.className = 'seg';
      segEl.style.left = leftPct + '%';
      segEl.style.width = widthPct + '%';
      const f = document.createElement('div');
      f.className = 'seg-fill';
      const len = end - start;
      const done = Math.min(len, Math.max(0, s.downloaded || 0));
      f.style.width = len > 0 ? ((done / len) * 100) + '%' : '0%';
      segEl.appendChild(f);
      strip.appendChild(segEl);
    }
  }

  function computePct(item) {
    if (item.status === 'completed') return 100;
    if (item.size <= 0) return item.downloaded > 0 ? -1 : 0;
    return Math.min(100, Math.floor((item.downloaded / item.size) * 100));
  }

  function decodeNameFromUrl(url) {
    try {
      const u = new URL(url);
      let n = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
      try { n = decodeURIComponent(n); } catch (e) {}
      return n;
    } catch (e) { return ''; }
  }

  function buildActions(container, item) {
    const add = (svgName, label, action, danger) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'act' + (danger ? ' danger' : '');
      b.setAttribute('aria-label', label);
      b.title = label;
      b.dataset.action = action;
      b.insertAdjacentHTML('afterbegin', icon(svgName));
      container.appendChild(b);
    };
    if (item.status === 'downloading' || item.status === 'queued') add('pause', 'Приостановить', 'pause');
    if (item.status === 'paused') add('play', 'Возобновить', 'resume');
    if (item.status === 'error') add('retry', 'Повторить', 'retry');
    if (item.status === 'completed') add('open', 'Открыть файл', 'open');
    if (item.status !== 'queued') add('folder', 'Показать в папке', 'show');
    add('copy', 'Скопировать ссылку', 'copy');
    add('trash', 'Удалить', 'delete', true);
  }

  // ---------- Full render ----------
  function visibleItems() {
    const arr = [];
    for (const it of items.values()) {
      if (!matchFilter(it, currentFilter)) continue;
      if (!matchSearch(it, searchQuery)) continue;
      arr.push(it);
    }
    arr.sort(compareItems);
    return arr;
  }

  function renderList() {
    const visible = visibleItems();
    const visibleIds = new Set(visible.map(i => i.id));

    // remove rows no longer visible
    for (const [id, refs] of rows) {
      if (!visibleIds.has(id)) {
        refs.el.remove();
        rows.delete(id);
      }
    }
    // ensure order & presence
    let index = 0;
    for (const item of visible) {
      let refs = rows.get(item.id);
      if (!refs) {
        refs = createRow(item);
        rows.set(item.id, refs);
      }
      updateRow(item.id); // existing rows too: their status/buttons may have changed
      const want = listEl.children[index];
      if (want !== refs.el) {
        listEl.insertBefore(refs.el, want || null);
      }
      index++;
    }
    // hide empty placeholder
    emptyEl.hidden = visible.length > 0;
    listEl.hidden = visible.length === 0;
    if (selectedId && !rows.has(selectedId)) selectedId = null;
    updateCounts();
  }

  // ---------- Counts & footer ----------
  function scheduleCounts() {
    countsDirty = true;
    if (rafScheduled) return;
    rafScheduled = true;
    const tick = () => {
      rafScheduled = false;
      if (countsDirty) { countsDirty = false; updateCounts(); }
      setTimeout(() => { if (countsDirty) scheduleCounts(); }, 250);
    };
    requestAnimationFrame(tick);
  }

  function updateCounts() {
    const counts = {
      all: 0, downloading: 0, queued: 0, paused: 0, error: 0, completed: 0,
      'cat-video': 0, 'cat-audio': 0, 'cat-archive': 0, 'cat-doc': 0, 'cat-app': 0, 'cat-other': 0
    };
    let active = 0, speedSum = 0, downloadedSum = 0;
    for (const it of items.values()) {
      counts.all++;
      if (it.status in counts) counts[it.status]++;
      const cat = 'cat-' + catOf(it);
      if (cat in counts) counts[cat]++;
      if (it.status === 'downloading') { active++; speedSum += it.speed || 0; }
      if (it.downloaded > 0) downloadedSum += it.downloaded;
    }
    document.querySelectorAll('.side-count').forEach(n => {
      const k = n.dataset.count;
      const v = String(counts[k] || 0);
      if (n.textContent !== v) n.textContent = v;
    });
    if (statusActive.textContent !== String(active)) statusActive.textContent = String(active);
    const sp = fmtSpeed(speedSum);
    if (statusSpeed.textContent !== sp) statusSpeed.textContent = sp;
    const tot = fmtBytes(downloadedSum);
    if (statusTotal.textContent !== tot) statusTotal.textContent = tot;
  }

  // ---------- Select ----------
  function selectRow(id) {
    selectedId = id;
    for (const [rid, refs] of rows) refs.el.classList.toggle('selected', rid === id);
  }

  // ---------- Actions ----------
  function runAction(action, id) {
    const item = items.get(id);
    if (!item) return;
    switch (action) {
      case 'pause': if (api.pause) api.pause(id); break;
      case 'resume': if (api.resume) api.resume(id); break;
      case 'retry': if (api.retry) api.retry(id); break;
      case 'open': if (api.open) api.open(id); break;
      case 'show': if (api.show) api.show(id); break;
      case 'copy': if (api.copyUrl) api.copyUrl(id).then(() => toast('Ссылка скопирована')); break;
      case 'delete': requestDelete(id); break;
    }
  }

  function requestDelete(id) {
    const item = items.get(id);
    if (!item) return;
    pendingDeleteId = id;
    const text = $('#confirm-text');
    text.textContent = (item.filename || decodeNameFromUrl(item.url) || 'этот файл');
    $('#confirm-delete-file').checked = false;
    openDialog('confirm');
  }

  function confirmDelete() {
    if (!pendingDeleteId) return;
    const del = $('#confirm-delete-file').checked;
    if (api.cancel) api.cancel(pendingDeleteId, del);
    pendingDeleteId = null;
    closeDialog('confirm');
  }

  // ---------- Dialogs ----------
  function openDialog(name, prefill) {
    const d = dialogs[name];
    if (!d) return;
    d.opener = document.activeElement;
    d.el.hidden = false;
    if (name === 'add') initAddDialog(prefill);
    if (name === 'settings') initSettingsDialog();
    const first = d.el.querySelector('textarea, input:not([readonly]), select, button.btn-primary');
    if (first) setTimeout(() => first.focus(), 20);
  }
  function closeDialog(name) {
    const d = dialogs[name];
    if (!d) return;
    d.el.hidden = true;
    if (d.opener && d.opener.focus) try { d.opener.focus(); } catch (e) {}
    if (name === 'confirm') pendingDeleteId = null;
  }
  function closeAllDialogs() {
    for (const k in dialogs) if (!dialogs[k].el.hidden) closeDialog(k);
  }
  function anyDialogOpen() {
    return Object.values(dialogs).some(d => !d.el.hidden);
  }

  // ---------- Add dialog ----------
  let addDirValue = '';
  async function initAddDialog(prefill) {
    $('#add-error').hidden = true;
    $('#add-dir').value = addDirValue || settings.downloadDir || '';
    $('#add-segments').value = String(settings.segments || 4);
    const ta = $('#add-urls');
    if (prefill != null) {
      ta.value = prefill;
    } else if (!ta.value.trim() && api.readClipboard) {
      try {
        const text = await api.readClipboard();
        const found = extractUrls(text || '');
        if (found.length) ta.value = found.join('\n');
      } catch (e) {}
    }
    ta.focus();
    ta.select && ta.select();
  }

  function extractUrls(text) {
    const re = /https?:\/\/[^\s"'<>]+/gi;
    return (text.match(re) || []).map(s => s.replace(/[),.;]+$/, ''));
  }

  function validUrl(u) {
    try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:'; }
    catch (e) { return false; }
  }

  async function submitAdd() {
    const raw = $('#add-urls').value;
    const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!lines.length) return showAddError('Введите хотя бы одну ссылку.');
    const bad = lines.filter(l => !validUrl(l));
    if (bad.length) return showAddError('Некорректные ссылки (нужен http/https): ' + bad.slice(0, 2).join(', '));
    const dir = $('#add-dir').value || settings.downloadDir || '';
    const segs = parseInt($('#add-segments').value, 10) || 4;
    try {
      if (api.add) await api.add(lines, dir, segs);
      closeDialog('add');
      $('#add-urls').value = '';
    } catch (err) {
      showAddError('Не удалось добавить: ' + (err && err.message ? err.message : err));
    }
  }
  function showAddError(msg) {
    const e = $('#add-error');
    e.textContent = msg;
    e.hidden = false;
  }

  // ---------- Settings dialog ----------
  function initSettingsDialog() {
    $('#set-dir').value = settings.downloadDir || '';
    $('#set-segments').value = String(settings.segments || 4);
    $('#set-concurrent').value = String(settings.maxConcurrent || 3);
    $('#set-speedlimit').value = String(settings.speedLimitKB ?? 0);
    $('#set-theme').value = settings.theme || 'system';
    $('#set-notify').checked = !!settings.notify;
    const sc = settings.schedule || {};
    $('#set-sort').checked = settings.sortByType !== false;
    $('#set-autostart').checked = !!settings.autoStart;
    $('#set-tray').checked = settings.closeToTray !== false;
    $('#set-updates').checked = settings.checkUpdates !== false;
    $('#set-sched').checked = !!sc.enabled;
    $('#set-sched-start').value = sc.start || '01:00';
    $('#set-sched-stop').value = sc.stop || '07:00';
    $('#set-afterall').value = settings.afterAll || 'none';
  }
  async function saveSettings() {
    const patch = {
      downloadDir: $('#set-dir').value || settings.downloadDir,
      segments: clampInt(parseInt($('#set-segments').value, 10), 1, 32, 4),
      maxConcurrent: clampInt(parseInt($('#set-concurrent').value, 10), 1, 10, 3),
      speedLimitKB: Math.max(0, parseInt($('#set-speedlimit').value, 10) || 0),
      theme: $('#set-theme').value || 'system',
      notify: $('#set-notify').checked,
      sortByType: $('#set-sort').checked,
      autoStart: $('#set-autostart').checked,
      closeToTray: $('#set-tray').checked,
      checkUpdates: $('#set-updates').checked,
      schedule: {
        enabled: $('#set-sched').checked,
        start: $('#set-sched-start').value || '01:00',
        stop: $('#set-sched-stop').value || '07:00'
      },
      afterAll: $('#set-afterall').value || 'none'
    };
    try {
      const res = api.setSettings ? await api.setSettings(patch) : patch;
      settings = Object.assign(settings, res || patch);
      applyTheme(settings.theme);
      closeDialog('settings');
      toast('Настройки сохранены');
    } catch (e) {
      toast('Не удалось сохранить настройки');
    }
  }
  function clampInt(v, min, max, dflt) {
    if (!Number.isFinite(v)) return dflt;
    return Math.min(max, Math.max(min, v));
  }

  function applyTheme(theme) {
    const html = document.documentElement;
    if (!theme || theme === 'system') html.removeAttribute('data-theme');
    else html.setAttribute('data-theme', theme);
  }

  // ---------- Context menu ----------
  function showContextMenu(x, y, id) {
    const item = items.get(id);
    if (!item) return;
    contextMenu.textContent = '';
    const addItem = (svgName, label, action, danger) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-item' + (danger ? ' danger' : '');
      b.setAttribute('role', 'menuitem');
      b.dataset.action = action;
      b.dataset.id = id;
      if (svgName) b.insertAdjacentHTML('afterbegin', icon(svgName));
      const s = document.createElement('span');
      s.textContent = label;
      b.appendChild(s);
      contextMenu.appendChild(b);
    };
    const sep = () => contextMenu.appendChild(el('div', 'ctx-sep'));

    if (item.status === 'downloading' || item.status === 'queued') addItem('pause', 'Приостановить', 'pause');
    if (item.status === 'paused') addItem('play', 'Возобновить', 'resume');
    if (item.status === 'error') addItem('retry', 'Повторить', 'retry');
    if (item.status === 'completed') addItem('open', 'Открыть файл', 'open');
    addItem('folder', 'Показать в папке', 'show');
    addItem('copy', 'Скопировать ссылку', 'copy');
    sep();
    addItem('trash', 'Удалить…', 'delete', true);

    contextMenu.hidden = false;
    // position within viewport
    const r = contextMenu.getBoundingClientRect();
    let px = x, py = y;
    if (px + r.width > window.innerWidth - 8) px = window.innerWidth - r.width - 8;
    if (py + r.height > window.innerHeight - 8) py = window.innerHeight - r.height - 8;
    contextMenu.style.left = px + 'px';
    contextMenu.style.top = py + 'px';
    const first = contextMenu.querySelector('button');
    if (first) first.focus();
  }
  function hideContextMenu() { contextMenu.hidden = true; }

  contextMenu.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-action]');
    if (!b) return;
    hideContextMenu();
    runAction(b.dataset.action, b.dataset.id);
  });

  // ---------- Toast ----------
  let toastTimer = null;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2200);
  }

  // ---------- Drag & drop ----------
  let dragDepth = 0;
  function onDragEnter(e) {
    if (!hasFilesOrLinks(e)) return;
    e.preventDefault();
    dragDepth++;
    dropOverlay.hidden = false;
  }
  function onDragOver(e) {
    if (!hasFilesOrLinks(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  }
  function onDragLeave(e) {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.hidden = true;
  }
  function onDrop(e) {
    dragDepth = 0;
    dropOverlay.hidden = true;
    const dt = e.dataTransfer;
    if (!dt) return;
    e.preventDefault();
    let text = dt.getData('text/uri-list') || dt.getData('text/plain') || '';
    const urls = extractUrls(text);
    if (urls.length) {
      openDialog('add', urls.join('\n'));
    } else if (text && /https?:/.test(text)) {
      openDialog('add', text);
    }
  }
  function hasFilesOrLinks(e) {
    if (!e.dataTransfer) return false;
    const types = Array.from(e.dataTransfer.types || []);
    return types.includes('text/uri-list') || types.includes('text/plain') || types.includes('Files');
  }

  // ---------- Keyboard ----------
  function onKeyDown(e) {
    const tag = (e.target && e.target.tagName) || '';
    const typing = /INPUT|TEXTAREA|SELECT/.test(tag) || (e.target && e.target.isContentEditable);

    if (e.key === 'Escape') {
      if (!contextMenu.hidden) { hideContextMenu(); e.preventDefault(); return; }
      if (anyDialogOpen()) { closeAllDialogs(); e.preventDefault(); return; }
    }
    if (typing) return;

    if ((e.ctrlKey || e.metaKey) && (e.key === 'n' || e.key === 'N')) {
      e.preventDefault();
      openDialog('add');
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) {
      e.preventDefault();
      (async () => {
        try {
          const text = api.readClipboard ? await api.readClipboard() : '';
          const urls = extractUrls(text || '');
          openDialog('add', urls.join('\n'));
        } catch (err) { openDialog('add'); }
      })();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selectedId) {
        e.preventDefault();
        requestDelete(selectedId);
      }
    }
  }

  // ---------- Events wiring ----------
  function wireUI() {
    $('#btn-add').addEventListener('click', () => openDialog('add'));
    $('#btn-settings').addEventListener('click', () => openDialog('settings'));
    $('#btn-resume-all').addEventListener('click', () => api.resumeAll && api.resumeAll());
    $('#btn-pause-all').addEventListener('click', () => api.pauseAll && api.pauseAll());
    $('#btn-clear-completed').addEventListener('click', () => {
      if (api.clearCompleted) api.clearCompleted().then(() => toast('Завершённые очищены')).catch(() => {});
    });

    searchEl.addEventListener('input', () => {
      searchQuery = searchEl.value.trim();
      renderList();
    });

    document.querySelectorAll('.side-item').forEach(btn => {
      btn.addEventListener('click', () => {
        currentFilter = btn.dataset.filter;
        document.querySelectorAll('.side-item').forEach(b => b.classList.toggle('active', b === btn));
        renderList();
      });
    });
    // default active
    const allBtn = document.querySelector('.side-item[data-filter="all"]');
    if (allBtn) allBtn.classList.add('active');

    // dialogs close buttons
    document.querySelectorAll('[data-close]').forEach(b => {
      b.addEventListener('click', () => closeDialog(b.dataset.close));
    });
    // backdrop close
    document.querySelectorAll('.modal-backdrop').forEach(bd => {
      bd.addEventListener('mousedown', (e) => {
        if (e.target === bd) {
          const name = Object.keys(dialogs).find(k => dialogs[k].el === bd);
          if (name) closeDialog(name);
        }
      });
    });

    // add dialog
    $('#add-browse').addEventListener('click', async () => {
      if (!api.chooseDir) return;
      const p = await api.chooseDir();
      if (p) $('#add-dir').value = p;
    });
    $('#add-submit').addEventListener('click', submitAdd);
    $('#add-urls').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submitAdd(); }
    });

    // settings
    $('#set-browse').addEventListener('click', async () => {
      if (!api.chooseDir) return;
      const p = await api.chooseDir();
      if (p) $('#set-dir').value = p;
    });
    $('#settings-save').addEventListener('click', saveSettings);

    // confirm
    $('#confirm-ok').addEventListener('click', confirmDelete);

    // global
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('click', (e) => {
      if (!contextMenu.hidden && !e.target.closest('#context-menu')) hideContextMenu();
    });
    window.addEventListener('blur', hideContextMenu);
    window.addEventListener('resize', hideContextMenu);

    // drag & drop
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    document.addEventListener('dragover', (e) => { if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
  }

  // ---------- API events ----------
  let fullRefreshScheduled = false;
  function throttleFullRefresh() {
    // Own flag: it must not be swallowed by a pending counts refresh.
    if (fullRefreshScheduled) return;
    fullRefreshScheduled = true;
    requestAnimationFrame(() => {
      fullRefreshScheduled = false;
      renderList();
    });
  }

  function handleUpdate(item) {
    if (!item || !item.id) return;
    const prev = items.get(item.id);
    items.set(item.id, normalizeItem(item));
    // If filter/visibility potentially changed -> schedule full
    if (!prev || prev.status !== item.status || prev.filename !== item.filename || prev.url !== item.url) {
      scheduleCounts();
      throttleFullRefresh();
    } else {
      // patch row
      updateRow(item.id);
      scheduleCounts();
    }
    // when order changes (status changed), full refresh handles it
  }

  function handleAdded(item) {
    if (!item || !item.id) return;
    item = normalizeItem(item);
    items.set(item.id, item);
    scheduleCounts();
    if (matchFilter(item, currentFilter) && matchSearch(item, searchQuery)) {
      renderList();
    }
  }

  function handleRemoved(id) {
    if (items.has(id)) {
      items.delete(id);
      if (rows.has(id)) { rows.get(id).el.remove(); rows.delete(id); }
      if (selectedId === id) selectedId = null;
      emptyEl.hidden = items.size > 0;
      scheduleCounts();
      renderList();
    }
  }

  function normalizeItem(it) {
    return {
      id: it.id,
      url: it.url || '',
      dir: it.dir || '',
      filename: it.filename || '',
      path: it.path || '',
      size: typeof it.size === 'number' ? it.size : -1,
      downloaded: typeof it.downloaded === 'number' ? it.downloaded : 0,
      speed: typeof it.speed === 'number' ? it.speed : 0,
      eta: typeof it.eta === 'number' ? it.eta : -1,
      status: it.status || 'queued',
      error: it.error || '',
      resumable: !!it.resumable,
      segments: Array.isArray(it.segments) ? it.segments : [],
      addedAt: it.addedAt || 0,
      completedAt: it.completedAt || 0,
      segmentCount: it.segmentCount || (it.segments ? it.segments.length : 0)
    };
  }

  async function loadInitial() {
    try {
      if (api.getSettings) {
        const s = await api.getSettings();
        if (s) settings = Object.assign(settings, s);
      }
      applyTheme(settings.theme);
      if (api.list) {
        const arr = await api.list();
        if (Array.isArray(arr)) for (const it of arr) items.set(it.id, normalizeItem(it));
      }
    } catch (e) {
      console.warn('load failed', e);
    }
    renderList();
  }

  function subscribe() {
    if (api.onUpdate) api.onUpdate(handleUpdate);
    if (api.onAdded) api.onAdded(handleAdded);
    if (api.onRemoved) api.onRemoved(handleRemoved);
    if (api.onPrefill) api.onPrefill((urls) => {
      if (Array.isArray(urls) && urls.length) openDialog('add', urls.join('\n'));
    });
    if (api.onUpdateAvailable) api.onUpdateAvailable((u) => {
      if (!u || !u.url) return;
      $('#update-text').textContent = 'Доступна новая версия SwiftDM ' + u.version;
      $('#update-banner').hidden = false;
      $('#update-open').onclick = () => api.openRelease(u.url);
      $('#update-close').onclick = () => { $('#update-banner').hidden = true; };
    });
  }

  // ---------- Init ----------
  function init() {
    wireUI();
    subscribe();
    loadInitial();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // expose for debugging (harmless)
  window.__swiftdm = { items, renderList, toast };
})();
