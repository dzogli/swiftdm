'use strict';
// Download schedule: downloads may run only inside a daily time window (e.g. night traffic).
function parseHM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const h = +m[1], min = +m[2];
  return h < 24 && min < 60 ? h * 60 + min : null;
}

// Is `date` inside [start, stop)? Handles windows over midnight (22:00-06:00).
// Missing/invalid times or start == stop mean "always allowed".
function inWindow(date, start, stop) {
  const s = parseHM(start), e = parseHM(stop);
  if (s === null || e === null || s === e) return true;
  const now = date.getHours() * 60 + date.getMinutes();
  return s < e ? now >= s && now < e : now >= s || now < e;
}

class Scheduler {
  constructor({ engine, getConfig, now = () => new Date() }) {
    this.engine = engine;
    this.getConfig = getConfig;
    this.now = now;
    this.held = false;
    this.pausedByUs = [];
  }

  // Call about once a minute (and whenever the settings change).
  tick() {
    const cfg = this.getConfig() || {};
    const allowed = !cfg.enabled || inWindow(this.now(), cfg.start, cfg.stop);
    if (!allowed && !this.held) {
      this.held = true;
      this.engine.setHold(true); // nothing new starts
      this.pausedByUs = this.engine.list().filter((i) => i.status === 'downloading').map((i) => i.id);
      for (const id of this.pausedByUs) this.engine.pause(id);
    } else if (allowed && this.held) {
      this.held = false;
      this.engine.setHold(false);
      for (const id of this.pausedByUs) this.engine.resume(id);
      this.pausedByUs = [];
    }
  }
}

module.exports = { Scheduler, inWindow, parseHM };
