/* Готовые профили трансляции.

   Профиль — это набор реальных параметров потока: разрешение, FPS, тип
   контента, потолок битрейта и режим качества. Он не только меняет
   подписи в интерфейсе: значения уходят в захват, кодировщик и потолки
   зрителей.

   «Пользовательский» ничего не меняет: пользователь сам задаёт поля. */

export const PRESETS = Object.freeze([
  Object.freeze({ id: 'auto', label: 'Авто', hint: 'Баланс чёткости и плавности по возможностям сети' }),
  Object.freeze({ id: 'games', label: 'Игры', hint: '60 к/с, приоритет плавности и малой задержки' }),
  Object.freeze({ id: 'cinema', label: 'Кино', hint: 'Качество картинки и стабильный звук' }),
  Object.freeze({ id: 'desktop', label: 'Рабочий стол', hint: 'Читаемость текста, без деградации на статике' }),
  Object.freeze({ id: 'economy', label: 'Экономный', hint: 'Мало трафика для мобильного интернета' }),
  Object.freeze({ id: 'lan', label: 'Локальная сеть', hint: 'Высокий битрейт и разрешение в своей сети' }),
  Object.freeze({ id: 'custom', label: 'Пользовательский', hint: 'Ручные параметры ниже' }),
]);

const BY_ID = new Map(PRESETS.map((p) => [p.id, p]));

export function presetById(id) {
  return BY_ID.get(id) || null;
}

export function isPresetId(id) {
  return BY_ID.has(id);
}

/* Параметры профиля. Возвращает объект настроек или null для неизвестного
   и для «Пользовательского» (там ничего не меняем). */
export function presetSettings(id) {
  switch (id) {
    case 'auto':
      return { qualityHeight: 1080, fpsCap: 30, contentHint: 'detail', maxBitrate: 0, qualityMode: 'auto' };
    case 'games':
      return { qualityHeight: 1080, fpsCap: 60, contentHint: 'motion', maxBitrate: 12_000_000, qualityMode: 'auto' };
    case 'cinema':
      return { qualityHeight: 1080, fpsCap: 30, contentHint: 'detail', maxBitrate: 10_000_000, qualityMode: 'auto' };
    case 'desktop':
      return { qualityHeight: 1080, fpsCap: 30, contentHint: 'detail', maxBitrate: 8_000_000, qualityMode: 'auto' };
    case 'economy':
      return { qualityHeight: 720, fpsCap: 30, contentHint: 'detail', maxBitrate: 2_500_000, qualityMode: 'auto' };
    case 'lan':
      return { qualityHeight: 1440, fpsCap: 60, contentHint: 'motion', maxBitrate: 50_000_000, qualityMode: 'auto' };
    default:
      return null;
  }
}

/* Профиль, который соответствует текущим настройкам, либо 'custom'. */
export function matchPreset(settings = {}) {
  for (const p of PRESETS) {
    if (p.id === 'custom') continue;
    const want = presetSettings(p.id);
    if (!want) continue;
    if (want.qualityHeight === settings.qualityHeight &&
        want.fpsCap === settings.fpsCap &&
        want.contentHint === settings.contentHint &&
        want.maxBitrate === settings.maxBitrate &&
        want.qualityMode === settings.qualityMode) return p.id;
  }
  return 'custom';
}
