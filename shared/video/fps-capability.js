/* Доступность частоты кадров.

   Основные режимы (15/24/25/30/50/60) доступны всегда. Экспериментальные
   90/120 включаются только при подтверждении, что весь путь (источник,
   захват, кодировщик, декодировщик и экран) реально их тянет. Если запрос
   120 дал 60 — интерфейс честно показывает 60, а не дублирует кадры. */

import { FPS_OPTIONS, EXPERIMENTAL_FPS_OPTIONS } from '../constants/index.js';

export function isExperimentalFps(fps) {
  return EXPERIMENTAL_FPS_OPTIONS.includes(Number(fps));
}

export function isSupportedFps(fps) {
  const f = Number(fps);
  return FPS_OPTIONS.includes(f) || EXPERIMENTAL_FPS_OPTIONS.includes(f);
}

/* Оценка частоты обновления экрана по requestAnimationFrame за ~0.5 с.
   Возвращает null, если окно скрыто или API недоступен: без данных не
   делаем выводов. */
export function measureRefreshHz(raf, now, ms = 500) {
  if (typeof raf !== 'function') return Promise.resolve(null);
  const t = typeof now === 'function' ? now : () => Date.now();
  return new Promise((resolve) => {
    let frames = 0;
    let start = 0;
    let done = false;
    const step = () => {
      const ts = t();
      if (!start) start = ts;
      frames += 1;
      const elapsed = ts - start;
      if (elapsed >= ms) {
        done = true;
        resolve(elapsed > 0 ? Math.round((frames * 1000) / elapsed) : null);
        return;
      }
      raf(step);
    };
    try {
      raf(step);
      setTimeout(() => { if (!done) resolve(null); }, ms + 1500);
    } catch { resolve(null); }
  });
}

/* Можно ли реально запросить эту частоту.
   env: { sourceFps, refreshHz, actualFps } — любые значения могут быть
   null (неизвестны). Для экспериментальных FPS требуется подтверждение
   от всех известных компонентов; основные режимы не блокируются. */
export function fpsAvailable(fps, env = {}) {
  const f = Number(fps);
  if (!isSupportedFps(f)) return false;
  if (!isExperimentalFps(f)) return true;
  const src = Number(env.sourceFps);
  const hz = Number(env.refreshHz);
  if (Number.isFinite(src) && src > 0 && src < f) return false;
  if (Number.isFinite(hz) && hz > 0 && hz < f) return false;
  return Number.isFinite(src) && src > 0 && Number.isFinite(hz) && hz > 0;
}

/* Список режимов для выпадающего списка: основные всегда, экспериментальные
   только доступные. */
export function fpsModesFor(env = {}) {
  return [...FPS_OPTIONS, ...EXPERIMENTAL_FPS_OPTIONS.filter((f) => fpsAvailable(f, env))];
}

/* Честный итог: что запросили и что реально получили. */
export function fpsResult(requested, actual) {
  const req = Number(requested);
  const act = Number(actual);
  const hasActual = Number.isFinite(act) && act > 0;
  const result = hasActual ? Math.round(act) : null;
  const shortfall = hasActual && Number.isFinite(req) && act < req - 1;
  return {
    requestedFps: Number.isFinite(req) ? req : null,
    actualFps: result,
    shortfall,
    note: shortfall ? `Запрошено ${req} к/с, фактически доступно ${result} к/с.` : '',
  };
}
