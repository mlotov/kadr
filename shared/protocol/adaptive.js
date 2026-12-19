/* Адаптивное качество с гистерезисом — общая логика для зрителя
   (Web Viewer) и отправителя (Desktop).

   Разрешение и частота кадров выбираются независимо. Контроллер держит
   пару { height, fps } и двигает её по «лестнице» вниз или вверх.

   Потолки качества разделены:
     sourceMaxHeight / sourceMaxFps — что отдаёт ведущий (его экран и fpsCap);
     deviceMaxHeight / deviceMaxFps — что тянет устройство зрителя.
   Фактический потолок — минимум из двух. Это не даёт алгоритму бесконечно
   просить 1440p у источника, который физически 1080p.

   Важное:
   - FPS сравнивается с выбранной целью (30 или 60), а не с жёстким
     потолком 30;
   - неизвестные показатели (нет статистики) НЕ считаются хорошими:
     соответствующая проверка просто пропускается;
   - причина снижения качества (qualityLimitationReason) учитывается:
     при перегрузке процессора сначала снижается частота кадров, а не
     разрешение. */

import { RESOLUTIONS, FPS_OPTIONS, bitrateFor, normalizeProfile, resolutionLabel } from '../constants/index.js';

export const ADAPTIVE_DEFAULTS = Object.freeze({
  downLossPct: 5,
  downRttMs: 500,
  downJitterMs: 100,
  downFpsRatio: 0.45,
  upLossPct: 1.5,
  upRttMs: 250,
  upJitterMs: 40,
  upFpsRatio: 0.85,
  downStreak: 3,
  upStreak: 8,
  minDownIntervalMs: 8000,
  minUpIntervalMs: 16000,
});

/* Лестницы от лучшего к худшему. */
export const RESOLUTION_LADDER = Object.freeze(RESOLUTIONS.slice().reverse().map((r) => r.height));
export const FPS_LADDER = Object.freeze(FPS_OPTIONS.slice().sort((a, b) => b - a));

function nextLower(list, value) {
  const i = list.indexOf(value);
  if (i < 0) return list[list.length - 1];
  return list[Math.min(list.length - 1, i + 1)];
}

function nextHigher(list, value) {
  const i = list.indexOf(value);
  if (i < 0) return list[0];
  return list[Math.max(0, i - 1)];
}

export class AdaptiveQualityController {
  constructor({ maxHeight = 1440, fps = 30, qualities = null, onRequest, now = () => Date.now() } = {}) {
    // qualities оставлен для совместимости со старыми вызовами.
    void qualities;
    this.onRequest = onRequest || (() => {});
    this.now = now;

    // Возможности устройства зрителя.
    this.deviceMaxHeight = maxHeight;
    this.deviceMaxFps = FPS_OPTIONS.includes(fps) ? fps : 30;
    // Возможности источника (ведущего). Пока не известны — не ограничиваем
    // сверх возможностей устройства.
    this.sourceMaxHeight = 0;
    this.sourceMaxFps = 0;

    this.height = this._clampHeight(maxHeight);
    this.fps = this.deviceMaxFps;
    this.manual = false;
    this.locked = false;
    this.badStreak = 0;
    this.goodStreak = 0;
    this.lastSwitchAt = 0;
    this.autoDowngrades = 0;
    this.lastReason = '';
  }

  _clampHeight(h) {
    const n = Number(h) || 0;
    for (let i = RESOLUTIONS.length - 1; i >= 0; i--) {
      if (RESOLUTIONS[i].height <= n) return RESOLUTIONS[i].height;
    }
    return RESOLUTIONS[0].height;
  }

  /* Фактический потолок: минимум из возможностей источника и устройства. */
  get maxHeight() {
    const src = this.sourceMaxHeight > 0 ? this.sourceMaxHeight : Infinity;
    return Math.min(this.deviceMaxHeight, src);
  }

  get maxFps() {
    const src = this.sourceMaxFps > 0 ? this.sourceMaxFps : Infinity;
    const dev = this.deviceMaxFps;
    // Ближайшее допустимое значение из лестницы, не выше потолка.
    const cap = Math.min(dev, src);
    const allowed = FPS_LADDER.filter((f) => f <= cap);
    return allowed.length ? allowed[0] : FPS_LADDER[FPS_LADDER.length - 1];
  }

  get current() {
    const height = this.height;
    const fps = this.fps;
    return { height, fps, bitrate: bitrateFor(height, fps), label: resolutionLabel(height) };
  }

  get profile() {
    return normalizeProfile(this.current);
  }

  /* Потолок качества по экрану/устройству (например, телефон 720p). */
  setDeviceMaxHeight(maxHeight) {
    const limit = Number(maxHeight) || 0;
    if (limit <= 0) return;
    this.deviceMaxHeight = limit;
    this._applyCeilings('device');
  }

  setDeviceMaxFps(fps) {
    const f = Number(fps);
    if (!FPS_OPTIONS.includes(f)) return;
    this.deviceMaxFps = f;
    this._applyCeilings('device');
  }

  /* Возможности источника от ведущего (из сообщения mode). */
  setSourceLimits({ maxHeight, maxFps } = {}) {
    const h = Number(maxHeight);
    const f = Number(maxFps);
    if (Number.isFinite(h) && h > 0) this.sourceMaxHeight = h;
    if (FPS_OPTIONS.includes(f)) this.sourceMaxFps = f;
    this._applyCeilings('source');
  }

  /* Если текущий профиль выше потолка — опускаем его. */
  _applyCeilings(reason) {
    if (this.manual || this.locked) return;
    const capH = this._clampHeight(this.maxHeight);
    const capF = this.maxFps;
    let changed = false;
    if (this.height > capH) { this.height = capH; changed = true; }
    if (this.fps > capF) { this.fps = capF; changed = true; }
    if (changed) {
      this.lastSwitchAt = this.now();
      this.onRequest(this.current, reason);
    }
  }

  /* Ручной выбор зрителя: отключает автоматику. */
  requestManual(height, fps) {
    const h = Number(height);
    if (!RESOLUTIONS.some((r) => r.height === h)) return false;
    const f = FPS_OPTIONS.includes(Number(fps)) ? Number(fps) : this.fps;
    this.manual = true;
    if (h !== this.height || f !== this.fps) {
      this.height = h;
      this.fps = f;
      this.lastSwitchAt = this.now();
      this.onRequest(this.current, 'manual');
    }
    return true;
  }

  /* Ведущий зафиксировал профиль: автоматика молчит. */
  setLocked(locked) {
    this.locked = !!locked;
    if (this.locked) { this.badStreak = 0; this.goodStreak = 0; }
  }

  /* Применить подтверждённый отправителем профиль. */
  confirmApplied(height, fps) {
    const h = Number(height);
    if (!RESOLUTIONS.some((r) => r.height === h)) return;
    const f = FPS_OPTIONS.includes(Number(fps)) ? Number(fps) : this.fps;
    if (h !== this.height || f !== this.fps) {
      this.lastSwitchAt = this.now();
      this.height = h;
      this.fps = f;
    }
    this.badStreak = 0;
    this.goodStreak = 0;
  }

  /* Сообщить, что запрошенный профиль не применён. */
  requestFailed() {
    this.goodStreak = 0;
    this.badStreak = 0;
  }

  /* Вернуть автоматику (например, после переподключения или ручного выбора). */
  enableAuto() {
    this.manual = false;
    this.badStreak = 0;
    this.goodStreak = 0;
    this._applyCeilings('auto');
  }

  /* Один замер статистики (обычно раз в секунду).
     sample: {
       lossPct, rttMs, jitterMs,            // null/undefined = неизвестно
       fps,                                  // фактический FPS декодирования
       framesDecoded, framesDropped,
       qualityLimitationReason,              // 'none'|'cpu'|'bandwidth'|'other'
       availableOutgoingBitrate
     }
     Возвращает запрошенный профиль или null. */
  noteSample(sample) {
    if (this.manual || this.locked) return null;
    const s = sample || {};
    const now = this.now();
    const since = now - this.lastSwitchAt;

    const lossKnown = Number.isFinite(s.lossPct);
    const rttKnown = Number.isFinite(s.rttMs);
    const jitterKnown = Number.isFinite(s.jitterMs);
    const fpsKnown = Number.isFinite(s.fps) && s.fps > 0;
    const limitation = typeof s.qualityLimitationReason === 'string' ? s.qualityLimitationReason : '';

    const loss = lossKnown ? s.lossPct : 0;
    const rtt = rttKnown ? s.rttMs : 0;
    const jitter = jitterKnown ? s.jitterMs : 0;

    // Цель по FPS — выбранная, а не «не выше 30».
    const fpsTarget = this.fps;

    const netBad = (lossKnown && loss > ADAPTIVE_DEFAULTS.downLossPct) ||
      (rttKnown && rtt > ADAPTIVE_DEFAULTS.downRttMs) ||
      (jitterKnown && jitter > ADAPTIVE_DEFAULTS.downJitterMs);
    const fpsBad = fpsKnown && s.fps < fpsTarget * ADAPTIVE_DEFAULTS.downFpsRatio;
    const cpuBad = limitation === 'cpu' || limitation === 'other';

    const netGood = (!lossKnown || loss < ADAPTIVE_DEFAULTS.upLossPct) &&
      (!rttKnown || rtt < ADAPTIVE_DEFAULTS.upRttMs) &&
      (!jitterKnown || jitter < ADAPTIVE_DEFAULTS.upJitterMs);
    const fpsGood = fpsKnown && s.fps >= fpsTarget * ADAPTIVE_DEFAULTS.upFpsRatio;
    const limGood = !limitation || limitation === 'none';

    const anyKnown = lossKnown || rttKnown || jitterKnown || fpsKnown || !!limitation;
    if (!anyKnown) return null;

    const bad = netBad || fpsBad || cpuBad;
    const good = netGood && fpsGood && limGood;

    if (bad) {
      this.badStreak++;
      this.goodStreak = 0;
      if (this.badStreak >= ADAPTIVE_DEFAULTS.downStreak && since >= ADAPTIVE_DEFAULTS.minDownIntervalMs) {
        this.badStreak = 0;
        const next = this._stepDown({ netBad, fpsBad, cpuBad, limitation });
        if (next) {
          this.height = next.height;
          this.fps = next.fps;
          this.lastSwitchAt = now;
          this.autoDowngrades++;
          this.lastReason = next.reason;
          this.onRequest(this.current, 'auto-down');
          return this.current;
        }
      }
      return null;
    }

    this.badStreak = 0;
    if (good) {
      this.goodStreak++;
      if (this.goodStreak >= ADAPTIVE_DEFAULTS.upStreak && since >= ADAPTIVE_DEFAULTS.minUpIntervalMs) {
        this.goodStreak = 0;
        const next = this._stepUp();
        if (next) {
          this.height = next.height;
          this.fps = next.fps;
          this.lastSwitchAt = now;
          this.autoDowngrades = Math.max(0, this.autoDowngrades - 1);
          this.lastReason = next.reason;
          this.onRequest(this.current, 'auto-up');
          return this.current;
        }
      }
    } else {
      this.goodStreak = 0;
    }
    return null;
  }

  /* Шаг вниз. При перегрузке процессора сначала снижаем FPS — разрешение
     при этом не трогаем, пока есть куда снижать частоту. */
  _stepDown({ netBad, fpsBad, cpuBad, limitation }) {
    const preferFps = (cpuBad || fpsBad) && !netBad;
    if (preferFps) {
      const lowerFps = nextLower(FPS_LADDER, this.fps);
      if (lowerFps !== this.fps) {
        return { height: this.height, fps: lowerFps, reason: 'cpu' };
      }
      const lowerH = nextLower(RESOLUTION_LADDER, this.height);
      if (lowerH !== this.height) return { height: lowerH, fps: this.fps, reason: 'cpu' };
      return null;
    }
    // Сеть: снижаем разрешение, а если оно уже минимальное — FPS.
    const lowerH = nextLower(RESOLUTION_LADDER, this.height);
    if (lowerH !== this.height) return { height: lowerH, fps: this.fps, reason: limitation || 'bandwidth' };
    const lowerFps = nextLower(FPS_LADDER, this.fps);
    if (lowerFps !== this.fps) return { height: this.height, fps: lowerFps, reason: 'bandwidth' };
    return null;
  }

  /* Шаг вверх: сначала разрешение до потолка источника, затем FPS.
     Потолок — минимум возможностей источника и устройства. */
  _stepUp() {
    const capH = this._clampHeight(this.maxHeight);
    const capF = this.maxFps;
    if (this.height < capH) {
      const higherH = nextHigher(RESOLUTION_LADDER, this.height);
      if (higherH !== this.height && higherH <= capH) {
        return { height: higherH, fps: this.fps, reason: 'auto-up' };
      }
    }
    if (this.fps < capF) {
      const higherFps = nextHigher(FPS_LADDER, this.fps);
      if (higherFps !== this.fps && higherFps <= capF) {
        return { height: this.height, fps: higherFps, reason: 'auto-up' };
      }
    }
    return null;
  }
}
