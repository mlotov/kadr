/* Адаптивное качество с гистерезисом — общая логика для зрителя
   (Web Viewer) и отправителя (Desktop).

   Зритель оценивает входящий поток и ограничения устройства, решает,
   какой профиль запросить, и шлёт его отправителю. Ручной выбор
   отключает автоматику до конца сессии (или до явного сброса).

   Пороги:
   - ухудшение: 3 плохих замера подряд, не чаще раза в 8 секунд;
   - улучшение: 8 хороших замеров подряд, не чаще раза в 16 секунд;
   - «плохо»: потери > 5%, RTT > 500 мс, джиттер > 100 мс или реальный
     FPS < 45% от целевого (при уже собранных кадрах);
   - «хорошо»: потери < 1.5%, RTT < 250 мс, джиттер < 40 мс и
     FPS >= 85% от целевого. */

import { QUALITIES, qualityByHeight, qualityForMaxHeight } from '../constants/index.js';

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

export class AdaptiveQualityController {
  constructor({ maxHeight = 1440, qualities = QUALITIES, onRequest, now = () => Date.now() } = {}) {
    this.qualities = qualities;
    this.onRequest = onRequest || (() => {});
    this.now = now;
    this.deviceMaxHeight = maxHeight;
    this.currentIndex = this.qualities.indexOf(qualityForMaxHeight(maxHeight));
    if (this.currentIndex < 0) this.currentIndex = this.qualities.length - 1;
    this.manual = false;
    this.badStreak = 0;
    this.goodStreak = 0;
    this.lastSwitchAt = 0;
    this.autoDowngrades = 0;
  }

  get current() {
    return this.qualities[this.currentIndex];
  }

  /* Потолок качества по экрану/устройству (например, телефон 720p). */
  setDeviceMaxHeight(maxHeight) {
    const limit = Number(maxHeight) || 0;
    if (limit <= 0) return;
    this.deviceMaxHeight = limit;
    const capIdx = this.qualities.indexOf(qualityForMaxHeight(limit));
    if (capIdx > this.currentIndex && !this.manual) {
      this.currentIndex = capIdx;
      this.lastSwitchAt = this.now();
      this.onRequest(this.current, 'device');
    }
  }

  /* Ручной выбор зрителя: отключает автоматику. */
  requestManual(height) {
    const q = qualityByHeight(height);
    if (!q) return false;
    this.manual = true;
    const idx = this.qualities.indexOf(q);
    if (idx !== this.currentIndex) {
      this.currentIndex = idx;
      this.lastSwitchAt = this.now();
      this.onRequest(q, 'manual');
    }
    return true;
  }

  /* Вернуть автоматику (например, после переподключения). */
  enableAuto() {
    this.manual = false;
    this.badStreak = 0;
    this.goodStreak = 0;
  }

  /* Применить подтверждённый отправителем профиль (quality-applied). */
  confirmApplied(height) {
    const q = qualityByHeight(height);
    if (!q) return;
    const idx = this.qualities.indexOf(q);
    if (idx >= 0) {
      if (idx !== this.currentIndex) {
        // Новый профиль: даём потоку время устояться, чтобы не
        // снижать качество сразу после переключения.
        this.lastSwitchAt = this.now();
      }
      this.currentIndex = idx;
      this.badStreak = 0;
      this.goodStreak = 0;
    }
  }

  /* Сообщить, что запрошенный профиль не применён. */
  requestFailed() {
    this.goodStreak = 0;
    this.badStreak = 0;
  }

  /* Один замер статистики (обычно раз в секунду).
     sample: { lossPct, rttMs, jitterMs, fps, framesDecoded? }.
     Возвращает запрошенный профиль или null. */
  noteSample(sample) {
    if (this.manual) return null;
    const s = sample || {};
    const q = this.current;
    const loss = Number(s.lossPct) || 0;
    const rtt = Number.isFinite(s.rttMs) ? s.rttMs : 0;
    const jitter = Number.isFinite(s.jitterMs) ? s.jitterMs : 0;
    // Телефон (iPhone/Safari) часто декодирует 25–30 к/с даже при цели 60.
    // Это не сбой связи, поэтому порог FPS считаем от 30 к/с, а не от 60.
    const fpsTarget = Math.min(q.fps, 30);
    const fpsKnown = Number.isFinite(s.fps) && s.fps > 0;
    const now = this.now();
    const since = now - this.lastSwitchAt;

    const bad = loss > ADAPTIVE_DEFAULTS.downLossPct ||
      rtt > ADAPTIVE_DEFAULTS.downRttMs ||
      jitter > ADAPTIVE_DEFAULTS.downJitterMs ||
      (fpsKnown && s.fps < fpsTarget * ADAPTIVE_DEFAULTS.downFpsRatio);
    const good = loss < ADAPTIVE_DEFAULTS.upLossPct &&
      rtt < ADAPTIVE_DEFAULTS.upRttMs &&
      jitter < ADAPTIVE_DEFAULTS.upJitterMs &&
      fpsKnown && s.fps >= fpsTarget * ADAPTIVE_DEFAULTS.upFpsRatio;

    if (bad) {
      this.badStreak++;
      this.goodStreak = 0;
      if (this.badStreak >= ADAPTIVE_DEFAULTS.downStreak && since >= ADAPTIVE_DEFAULTS.minDownIntervalMs) {
        const nextIdx = Math.min(this.qualities.length - 1, this.currentIndex + 1);
        this.badStreak = 0;
        if (nextIdx !== this.currentIndex) {
          this.currentIndex = nextIdx;
          this.lastSwitchAt = now;
          this.autoDowngrades++;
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
        const nextIdx = Math.max(0, this.currentIndex - 1);
        this.goodStreak = 0;
        if (nextIdx !== this.currentIndex && this.qualities[nextIdx].height <= this.deviceMaxHeight) {
          this.currentIndex = nextIdx;
          this.lastSwitchAt = now;
          this.autoDowngrades = Math.max(0, this.autoDowngrades - 1);
          this.onRequest(this.current, 'auto-up');
          return this.current;
        }
      }
    } else {
      this.goodStreak = 0;
    }
    return null;
  }
}
