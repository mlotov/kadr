/* Web Audio-микшер воспроизведения Web Viewer (4.0.7).

   Удалённый звук (системный звук трансляции и голос ведущего) выводится
   не через <video>.volume, который на телефонах для WebRTC-звука часто
   не работает (iOS — только чтение, Android — звук идёт мимо элемента),
   а через отдельные ветки Web Audio:

     дорожка → MediaStreamAudioSourceNode → групповой GainNode → мастер-GainNode
             → AudioContext.destination

   Группы:
     system — системный звук экрана («Звук экрана»);
     host   — голос ведущего, его микрофон («Голос ведущего»).

   AudioContext создаётся и запускается синхронно в обработчике жеста
   (prime), до ожидания getUserMedia и play(). Если Web Audio недоступен,
   плеер остаётся в резервном режиме и управляет <video>.volume (общая
   громкость). */

import {
  AUDIO_CATEGORY_HOST, AUDIO_CATEGORY_SYSTEM,
} from '../shared/webrtc/audio-routing.js';

export const PLAYBACK_PREFS_KEY = 'kadr-viewer-audio-mix-v1';

export function normalizeVolume(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

export function normalizeCategory(category) {
  return category === AUDIO_CATEGORY_HOST ? AUDIO_CATEGORY_HOST : AUDIO_CATEGORY_SYSTEM;
}

/* Загрузка сохранённых громкостей (localStorage). По умолчанию 100/100. */
export function loadPlaybackPrefs(storage = null) {
  const out = { system: 1, host: 1 };
  let st = storage;
  if (st === null) {
    try { st = globalThis.localStorage; } catch { st = null; }
  }
  if (!st || typeof st.getItem !== 'function') return out;
  try {
    const raw = JSON.parse(st.getItem(PLAYBACK_PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      if (raw.system != null) out.system = normalizeVolume(raw.system, 1);
      if (raw.host != null) out.host = normalizeVolume(raw.host, 1);
    }
  } catch { /* приватный режим или повреждённые данные */ }
  return out;
}

export function savePlaybackPrefs(prefs, storage = null) {
  let st = storage;
  if (st === null) {
    try { st = globalThis.localStorage; } catch { st = null; }
  }
  if (!st || typeof st.setItem !== 'function') return false;
  const data = {
    system: normalizeVolume(prefs && prefs.system, 1),
    host: normalizeVolume(prefs && prefs.host, 1),
  };
  try { st.setItem(PLAYBACK_PREFS_KEY, JSON.stringify(data)); return true; } catch { return false; }
}

export function playbackMixerSupported(env = globalThis) {
  const Ctor = env && (env.AudioContext || env.webkitAudioContext);
  return !!(Ctor && Ctor.prototype &&
    typeof Ctor.prototype.createMediaStreamSource === 'function' &&
    typeof Ctor.prototype.createGain === 'function');
}

export class PlaybackMixer {
  /* opts: { env, system, host, muted, onState(state) } */
  constructor({ env = globalThis, system = 1, host = 1, muted = false, onState = null } = {}) {
    this.env = env || globalThis;
    this.systemVolume = normalizeVolume(system, 1);
    this.hostVolume = normalizeVolume(host, 1);
    this.muted = !!muted;
    this.onState = typeof onState === 'function' ? onState : () => {};
    this.available = playbackMixerSupported(this.env);
    this.failed = false;
    this.ctx = null;
    this.master = null;
    this.groups = { system: null, host: null };
    this.entries = new Map();
    this.wasRunning = false;
    this._onCtxState = () => {
      if (!this.ctx) return;
      if (this.ctx.state === 'running') this.wasRunning = true;
      this._emit();
    };
  }

  _emit() {
    try { this.onState(this.state()); } catch { /* обработчик интерфейса */ }
  }

  get active() {
    return !!(this.ctx && this.master && this.groups.system && this.groups.host && !this.failed);
  }

  get running() {
    return !!(this.active && this.ctx.state === 'running');
  }

  sourceCount() {
    return this.entries.size;
  }

  sourceCounts() {
    let system = 0;
    let host = 0;
    for (const e of this.entries.values()) {
      if (e.category === AUDIO_CATEGORY_HOST) host++;
      else system++;
    }
    return { system, host };
  }

  /* Создаёт AudioContext и граф микшера. Вызывать синхронно в жесте. */
  prime() {
    if (this.failed) return false;
    if (this.ctx) { this.resume(); return this.active; }
    if (!this.available) return false;
    const Ctor = this.env.AudioContext || this.env.webkitAudioContext;
    let ctx = null;
    try {
      try { ctx = new Ctor({ latencyHint: 'playback' }); } catch { ctx = new Ctor(); }
      const master = ctx.createGain();
      const system = ctx.createGain();
      const host = ctx.createGain();
      master.gain.value = this.muted ? 0 : 1;
      system.gain.value = this.systemVolume;
      host.gain.value = this.hostVolume;
      system.connect(master);
      host.connect(master);
      master.connect(ctx.destination);
      this.ctx = ctx;
      this.master = master;
      this.groups = { system, host };
      if (typeof ctx.addEventListener === 'function') {
        ctx.addEventListener('statechange', this._onCtxState);
      }
      this.resume();
      this._emit();
      return true;
    } catch {
      if (ctx) {
        try { if (ctx.state !== 'closed' && typeof ctx.close === 'function') ctx.close(); } catch { /* уже */ }
      }
      this.ctx = null;
      this.master = null;
      this.groups = { system: null, host: null };
      this.failed = true;
      this._emit();
      return false;
    }
  }

  /* Возобновляет приостановленный контекст. Возвращает Promise<boolean>
     или null, если контекста нет. */
  resume() {
    if (!this.active) return null;
    const ctx = this.ctx;
    if (ctx.state === 'running') return Promise.resolve(true);
    if (typeof ctx.resume !== 'function') return null;
    try {
      const p = ctx.resume();
      if (p && typeof p.then === 'function') {
        return p.then(() => {
          if (this.ctx !== ctx) return false;
          if (ctx.state === 'running') this.wasRunning = true;
          this._emit();
          return ctx.state === 'running';
        }).catch(() => false);
      }
      const ok = ctx.state === 'running';
      if (ok) this.wasRunning = true;
      return Promise.resolve(ok);
    } catch {
      return null;
    }
  }

  _applyGains() {
    if (!this.active) return;
    this.master.gain.value = this.muted ? 0 : 1;
    this.groups.system.gain.value = this.systemVolume;
    this.groups.host.gain.value = this.hostVolume;
  }

  setMuted(muted) {
    const next = !!muted;
    const changed = next !== this.muted;
    this.muted = next;
    this._applyGains();
    if (changed) this._emit();
    return this.muted;
  }

  setSystemVolume(value) {
    const next = normalizeVolume(value, this.systemVolume);
    const changed = next !== this.systemVolume;
    this.systemVolume = next;
    if (this.groups.system) this.groups.system.gain.value = next;
    if (changed) this._emit();
    return next;
  }

  setHostVolume(value) {
    const next = normalizeVolume(value, this.hostVolume);
    const changed = next !== this.hostVolume;
    this.hostVolume = next;
    if (this.groups.host) this.groups.host.gain.value = next;
    if (changed) this._emit();
    return next;
  }

  /* Подключает удалённую аудиодорожку в нужную группу микшера. */
  attach(track, category = AUDIO_CATEGORY_SYSTEM, stream = null) {
    if (!this.active || !track) return false;
    if (track.kind && track.kind !== 'audio') return false;
    const id = String(track.id || '');
    const key = id || track;
    const cat = normalizeCategory(category);
    if (this.entries.has(key)) {
      const prev = this.entries.get(key);
      if (prev.track === track && prev.category === cat) return true;
      this.detach(key);
    }
    let input = null;
    const MS = this.env.MediaStream;
    if (typeof MS === 'function') {
      try { input = new MS([track]); } catch { input = null; }
    }
    if (!input) input = stream || null;
    if (!input) return false;
    let source = null;
    try {
      source = this.ctx.createMediaStreamSource(input);
      source.connect(this.groups[cat]);
    } catch {
      try { if (source && typeof source.disconnect === 'function') source.disconnect(); } catch { /* уже */ }
      return false;
    }
    const entry = { key, id, track, source, category: cat, input, onEnded: null };
    entry.onEnded = () => {
      if (this.entries.get(key) === entry) {
        this.entries.delete(key);
        this._dispose(entry);
        this._emit();
      }
    };
    try {
      if (typeof track.addEventListener === 'function') track.addEventListener('ended', entry.onEnded);
    } catch { /* необязательно */ }
    this.entries.set(key, entry);
    this.resume();
    this._emit();
    return true;
  }

  _dispose(entry) {
    try {
      if (typeof entry.track.removeEventListener === 'function') {
        entry.track.removeEventListener('ended', entry.onEnded);
      }
    } catch { /* уже */ }
    try {
      if (entry.source && typeof entry.source.disconnect === 'function') entry.source.disconnect();
    } catch { /* уже */ }
  }

  detach(target) {
    if (target == null) return false;
    if (typeof target === 'object') {
      const id = String(target.id || '');
      if (id && this.entries.has(id)) {
        const entry = this.entries.get(id);
        this.entries.delete(id);
        this._dispose(entry);
        this._emit();
        return true;
      }
      for (const [key, entry] of this.entries) {
        if (entry.track === target) {
          this.entries.delete(key);
          this._dispose(entry);
          this._emit();
          return true;
        }
      }
      return false;
    }
    const key = String(target);
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this._dispose(entry);
    this._emit();
    return true;
  }

  clearSources() {
    const list = [...this.entries.values()];
    this.entries.clear();
    for (const e of list) this._dispose(e);
    if (list.length) this._emit();
    return list.length;
  }

  close() {
    this.clearSources();
    const ctx = this.ctx;
    if (ctx && typeof ctx.removeEventListener === 'function') {
      try { ctx.removeEventListener('statechange', this._onCtxState); } catch { /* уже */ }
    }
    for (const n of [this.groups.system, this.groups.host, this.master]) {
      try { if (n && typeof n.disconnect === 'function') n.disconnect(); } catch { /* уже */ }
    }
    this.ctx = null;
    this.master = null;
    this.groups = { system: null, host: null };
    this.wasRunning = false;
    // После явного сброса даём Web Audio шанс на новую попытку.
    this.failed = false;
    if (ctx) {
      try { if (ctx.state !== 'closed' && typeof ctx.close === 'function') ctx.close(); } catch { /* уже */ }
    }
    this._emit();
  }

  state() {
    const counts = this.sourceCounts();
    return {
      available: this.available,
      active: this.active,
      running: this.running,
      contextState: this.ctx ? String(this.ctx.state || '') : 'none',
      systemVolume: this.systemVolume,
      hostVolume: this.hostVolume,
      muted: this.muted,
      sources: this.entries.size,
      systemSources: counts.system,
      hostSources: counts.host,
    };
  }
}
