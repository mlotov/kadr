/* Адаптивное качество с гистерезисом — общая логика для зрителя
   (Web Viewer, Desktop Viewer) и отправителя (Desktop).

   Разрешение и частота кадров выбираются независимо. Контроллер держит
   пару { height, fps } и двигает её по «лестнице» вниз или вверх.

   Потолки качества разделены:
     initialFps         — стартовая частота (обычно 30), НЕ потолок;
     deviceMaxFps       — что тянет устройство зрителя;
     sourceMaxFps       — что реально отдаёт ведущий (из сообщения mode);
     effectiveFps       — что запрошено сейчас;
     actualFps          — что показала статистика.
   Стартовые 30 к/с больше не запрещают переход на 60 к/с.

   Статичный рабочий стол: WebRTC законно передаёт мало кадров, когда
   картинка не меняется. Если источник помечен как статичный
   (contentStatic) и сеть в порядке — низкий FPS НЕ считается признаком
   слабого компьютера или плохой сети, качество не снижается.

   Неизвестные показатели не считаются хорошими: соответствующая
   проверка пропускается. Состояния адаптации отдаются в диагностику. */

import { RESOLUTIONS, FPS_OPTIONS, ALL_FPS_OPTIONS, bitrateFor, normalizeProfile, resolutionLabel } from '../constants/index.js';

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
  // Доля пропущенных кадров, после которой виноват декодер, а не сеть.
  decoderDropRatio: 0.1,
});

export const ADAPTIVE_STATES = Object.freeze({
  STARTING: 'STARTING',
  STABLE: 'STABLE',
  PROBING: 'PROBING',
  NETWORK_LIMITED: 'NETWORK_LIMITED',
  ENCODER_LIMITED: 'ENCODER_LIMITED',
  DECODER_LIMITED: 'DECODER_LIMITED',
  RECOVERING: 'RECOVERING',
  SOURCE_STATIC: 'SOURCE_STATIC',
  MANUAL: 'MANUAL',
});

/* Лестницы от лучшего к худшему. Экспериментальные 90/120 входят в лестницу,
   но потолок по умолчанию (deviceMaxFps=60) их не выбирает: частота выше 60
   запрашивается только при явном подтверждённом потолке устройства/источника. */
export const RESOLUTION_LADDER = Object.freeze(RESOLUTIONS.slice().reverse().map((r) => r.height));
export const FPS_LADDER = Object.freeze(ALL_FPS_OPTIONS.slice().sort((a, b) => b - a));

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
  /* opts: { maxHeight, fps, initialFps, deviceMaxFps, deviceMaxHeight,
             sourceMaxHeight, sourceMaxFps, onRequest, now }
     fps — совместимость: потолок устройства и стартовое значение сразу. */
  constructor({ maxHeight = 1440, fps = 30, initialFps = null, deviceMaxFps = null, qualities = null, onRequest, now = () => Date.now() } = {}) {
    void qualities;
    this.onRequest = onRequest || (() => {});
    this.now = now;

    const startFps = ALL_FPS_OPTIONS.includes(Number(initialFps)) ? Number(initialFps) : null;
    const deviceFps = ALL_FPS_OPTIONS.includes(Number(deviceMaxFps)) ? Number(deviceMaxFps) : null;
    const legacyFps = ALL_FPS_OPTIONS.includes(Number(fps)) ? Number(fps) : 30;

    // Потолок устройства. Если явно задан initialFps, то fps — это
    // возможность устройства, а не стартовая частота.
    this.deviceMaxFps = deviceFps || legacyFps;
    if (startFps != null) this.initialFps = startFps;
    else if (deviceFps != null) this.initialFps = Math.min(30, deviceFps);
    else this.initialFps = legacyFps;

    // Возможности устройства зрителя.
    this.deviceMaxHeight = maxHeight;
    this.sourceMaxHeight = 0;
    this.sourceMaxFps = 0;

    this.height = this._clampHeight(maxHeight);
    this.fps = Math.min(this.initialFps, this.maxFps);
    this.requestedHeight = this.height;
    this.requestedFps = this.fps;
    this.actualFps = null;
    this.manual = false;
    this.locked = false;
    this.badStreak = 0;
    this.goodStreak = 0;
    this.lastSwitchAt = 0;
    this.autoDowngrades = 0;
    this.lastReason = '';
    this.state = ADAPTIVE_STATES.STARTING;
    this.prevSample = null;
    this.log = [];
    this.maxLog = 50;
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
    const cap = Math.min(this.deviceMaxFps, src);
    const allowed = FPS_LADDER.filter((f) => f <= cap);
    return allowed.length ? allowed[0] : FPS_LADDER[FPS_LADDER.length - 1];
  }

  get effectiveFps() {
    return this.fps;
  }

  get current() {
    const height = this.height;
    const fps = this.fps;
    return { height, fps, bitrate: bitrateFor(height, fps), label: resolutionLabel(height) };
  }

  get profile() {
    return normalizeProfile(this.current);
  }

  _note(text) {
    if (!text) return;
    this.log.push({ at: this.now(), text });
    if (this.log.length > this.maxLog) this.log.splice(0, this.log.length - this.maxLog);
  }

  _setState(state, reason = '') {
    if (this.state === state) return;
    this.state = state;
    if (reason) this._note(reason);
  }

  /* Потолок качества по экрану/устройству (например, телефон 720p). */
  setDeviceMaxHeight(maxHeight) {
    const limit = Number(maxHeight) || 0;
    if (limit <= 0) return;
    this.deviceMaxHeight = limit;
    this._applyCeilings('device');
  }

  /* Потолок устройства по FPS: стартовая частота при этом не меняется. */
  setDeviceMaxFps(fps) {
    const f = Number(fps);
    if (!ALL_FPS_OPTIONS.includes(f)) return;
    this.deviceMaxFps = f;
    this._applyCeilings('device');
  }

  /* Возможности источника от ведущего (из сообщения mode). */
  setSourceLimits({ maxHeight, maxFps } = {}) {
    const h = Number(maxHeight);
    const f = Number(maxFps);
    if (Number.isFinite(h) && h > 0) this.sourceMaxHeight = h;
    if (ALL_FPS_OPTIONS.includes(f)) this.sourceMaxFps = f;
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
      this._note(`потолок ${reason}: ${resolutionLabel(this.height)} ${this.fps} к/с`);
      this.onRequest(this.current, reason);
    }
  }

  /* Ручной выбор зрителя: отключает автоматику. */
  requestManual(height, fps) {
    const h = Number(height);
    if (!RESOLUTIONS.some((r) => r.height === h)) return false;
    const f = ALL_FPS_OPTIONS.includes(Number(fps)) ? Number(fps) : this.fps;
    this.manual = true;
    this.state = ADAPTIVE_STATES.MANUAL;
    if (h !== this.height || f !== this.fps) {
      this.height = h;
      this.fps = f;
      this.lastSwitchAt = this.now();
      this._note(`ручной выбор: ${resolutionLabel(h)} ${f} к/с`);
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
    const f = ALL_FPS_OPTIONS.includes(Number(fps)) ? Number(fps) : this.fps;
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
    this.state = ADAPTIVE_STATES.PROBING;
  }

  /* Один замер статистики (обычно раз в секунду).
     sample: {
       lossPct, rttMs, jitterMs,          // null/undefined = неизвестно
       fps,                                // фактический FPS декодирования
       framesDecoded, framesDropped,       // прирост с прошлого замера
       qualityLimitationReason,            // 'none'|'cpu'|'bandwidth'|'other'
       availableOutgoingBitrate,
       contentStatic                       // источник статичен (рабочий стол)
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
    const fpsTarget = this.fps;
    if (fpsKnown) this.actualFps = s.fps;

    const netBad = (lossKnown && loss > ADAPTIVE_DEFAULTS.downLossPct) ||
      (rttKnown && rtt > ADAPTIVE_DEFAULTS.downRttMs) ||
      (jitterKnown && jitter > ADAPTIVE_DEFAULTS.downJitterMs);
    const bwLimited = limitation === 'bandwidth';
    const cpuBad = limitation === 'cpu' || limitation === 'other';
    const fpsBad = fpsKnown && s.fps < fpsTarget * ADAPTIVE_DEFAULTS.downFpsRatio;

    // Декодер: кадры теряются, но сеть в порядке.
    const dropped = Number(s.framesDroppedDelta);
    const decoded = Number(s.framesDecodedDelta);
    const decoderBad = Number.isFinite(dropped) && dropped > 0 && Number.isFinite(decoded) &&
      decoded + dropped > 0 && dropped / (decoded + dropped) > ADAPTIVE_DEFAULTS.decoderDropRatio && !netBad;

    // Статичный источник: низкий FPS — норма, а не проблема.
    const sourceStatic = s.contentStatic === true || s.sourceStatic === true;
    const staticOk = sourceStatic && !netBad && !cpuBad && !bwLimited && !decoderBad;

    const netGood = (!lossKnown || loss < ADAPTIVE_DEFAULTS.upLossPct) &&
      (!rttKnown || rtt < ADAPTIVE_DEFAULTS.upRttMs) &&
      (!jitterKnown || jitter < ADAPTIVE_DEFAULTS.upJitterMs);
    // Для статичного источника FPS не является условием роста.
    const fpsGood = fpsKnown && s.fps >= fpsTarget * ADAPTIVE_DEFAULTS.upFpsRatio;
    const limGood = !limitation || limitation === 'none';

    const anyKnown = lossKnown || rttKnown || jitterKnown || fpsKnown || !!limitation || sourceStatic;
    if (!anyKnown) return null;

    if (staticOk) {
      this.badStreak = 0;
      // Качество сохраняем. Рост проверяем только по сети — статика не мешает.
      if (netGood && limGood) this._maybeUp(now, since, true);
      // Состояние статики остаётся видимым, пока нет решения о повышении.
      if (this.state !== ADAPTIVE_STATES.PROBING) {
        this._setState(ADAPTIVE_STATES.SOURCE_STATIC, `статичный источник: ${resolutionLabel(this.height)} ${this.fps} к/с`);
      }
      return null;
    }

    const bad = netBad || bwLimited || cpuBad || fpsBad || decoderBad;
    const good = netGood && (fpsGood || sourceStatic) && limGood;

    if (bad) {
      this.badStreak++;
      this.goodStreak = 0;
      const cause = netBad || bwLimited ? ADAPTIVE_STATES.NETWORK_LIMITED
        : decoderBad ? ADAPTIVE_STATES.DECODER_LIMITED
          : ADAPTIVE_STATES.ENCODER_LIMITED;
      this._setState(cause);
      if (this.badStreak >= ADAPTIVE_DEFAULTS.downStreak && since >= ADAPTIVE_DEFAULTS.minDownIntervalMs) {
        this.badStreak = 0;
        const next = this._stepDown({ netBad: netBad || bwLimited, fpsBad, cpuBad, decoderBad, limitation });
        if (next) {
          this.height = next.height;
          this.fps = next.fps;
          this.lastSwitchAt = now;
          this.autoDowngrades++;
          this.lastReason = next.reason;
          this.requestedHeight = next.height;
          this.requestedFps = next.fps;
          this._note(`снижение: ${resolutionLabel(next.height)} ${next.fps} к/с (${next.reason})`);
          this.onRequest(this.current, 'auto-down');
          return this.current;
        }
      }
      return null;
    }

    this.badStreak = 0;
    if (good) {
      this._maybeUp(now, since, false);
    } else {
      this.goodStreak = 0;
      this._setState(ADAPTIVE_STATES.STABLE);
    }
    return null;
  }

  _maybeUp(now, since, staticSource) {
    this.goodStreak++;
    if (this.goodStreak < ADAPTIVE_DEFAULTS.upStreak || since < ADAPTIVE_DEFAULTS.minUpIntervalMs) {
      if (this.goodStreak >= ADAPTIVE_DEFAULTS.upStreak) this._setState(ADAPTIVE_STATES.RECOVERING);
      return null;
    }
    this.goodStreak = 0;
    const next = this._stepUp();
    if (!next) { this._setState(ADAPTIVE_STATES.STABLE); return null; }
    this.height = next.height;
    this.fps = next.fps;
    this.lastSwitchAt = now;
    this.autoDowngrades = Math.max(0, this.autoDowngrades - 1);
    this.lastReason = next.reason;
    this.requestedHeight = next.height;
    this.requestedFps = next.fps;
    this._setState(ADAPTIVE_STATES.PROBING, `повышение: ${resolutionLabel(next.height)} ${next.fps} к/с${staticSource ? ' (статика)' : ''}`);
    this.onRequest(this.current, 'auto-up');
    return this.current;
  }

  /* Шаг вниз. При перегрузке процессора или декодера сначала снижаем FPS —
     разрешение при этом не трогаем, пока есть куда снижать частоту. */
  _stepDown({ netBad, fpsBad, cpuBad, decoderBad, limitation }) {
    const preferFps = (cpuBad || decoderBad || fpsBad) && !netBad;
    if (preferFps) {
      const lowerFps = nextLower(FPS_LADDER, this.fps);
      if (lowerFps !== this.fps) {
        return { height: this.height, fps: lowerFps, reason: decoderBad ? 'decoder' : 'cpu' };
      }
      const lowerH = nextLower(RESOLUTION_LADDER, this.height);
      if (lowerH !== this.height) return { height: lowerH, fps: this.fps, reason: 'cpu' };
      return null;
    }
    const lowerH = nextLower(RESOLUTION_LADDER, this.height);
    if (lowerH !== this.height) return { height: lowerH, fps: this.fps, reason: limitation || 'bandwidth' };
    const lowerFps = nextLower(FPS_LADDER, this.fps);
    if (lowerFps !== this.fps) return { height: this.height, fps: lowerFps, reason: 'bandwidth' };
    return null;
  }

  /* Шаг вверх: сначала FPS, если разрешение уже на потолке; иначе сначала
     разрешение. Потолок — минимум возможностей источника и устройства.
     Стартовые 30 к/с не ограничивают рост: потолок берётся из maxFps. */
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

  /* Компактный журнал решений для раздела диагностики. */
  diagnostics() {
    return {
      state: this.state,
      height: this.height,
      fps: this.fps,
      initialFps: this.initialFps,
      deviceMaxFps: this.deviceMaxFps,
      sourceMaxFps: this.sourceMaxFps,
      deviceMaxHeight: this.deviceMaxHeight,
      sourceMaxHeight: this.sourceMaxHeight,
      manual: this.manual,
      locked: this.locked,
      log: this.log.slice(-20),
    };
  }
}
