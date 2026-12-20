# Отчёт о тестировании КАДР 4.0.5

Дата: 20 декабря 2026.
Окружение: Windows 11 x64, Node.js 26.13.0, Rust 1.100.1
(`x86_64-pc-windows-gnu`), Tauri CLI 2.13.0.

## Автоматические тесты JS

Команда:

```
node --test "tests/*.test.mjs"
```

Результат: **185 тестов, 185 пройдено, 0 провалено.**

Хронология: 123 (3.1.4) → 145 (4.0.0) → 169 (4.0.4) → **185 (4.0.5)**.

### Новые тесты 4.0.5 (`tests/v405-features.test.mjs`, 16 тестов)

| Группа | Что проверяется |
|--------|-----------------|
| Разрешения | 8 ступеней 360…2160, 540p и 900p, битрейты между соседними ступенями, `normalizeProfile` |
| FPS | 25/50 основные, 90/120 экспериментальные, `FPS_OPTIONS`/`EXPERIMENTAL_FPS_OPTIONS`/`ALL_FPS_OPTIONS`, `fpsBitrateFactor` |
| Доступность FPS | `isExperimentalFps`, `isSupportedFps`, `fpsAvailable` (60 Гц экран не подтверждает 120; источник 60 не подтверждает 120; неизвестные данные — false), `fpsModesFor` |
| Refresh rate | `measureRefreshHz` на фейковом rAF (~120 Гц), `fpsResult` с честным `shortfall` |
| Codec Manager | список кодеков, нормализация, порядок для auto/vp9/av1/hevc, служебные в конце, `supportsCodec`, fallback-сообщения, разбор `a=rtpmap` из offer, `negotiatedCodecLabel`, `availableVideoCodecs` |
| Применение кодеков | реальный вызов `preferVideoCodec` из `desktop/src/rtc-utils.js` (AV1 первым, auto → H.264 Baseline) и `preferViewerVideoCodecs` из `web-viewer/src/webrtc.js` (VP9 первым по offer; без offer — H.264) с фейковыми transceiver и `getCapabilities` |
| Задержка | `latencyBreakdown`: измеренные компоненты сохраняются, `e2eMs` всегда `null`, отрицательные/нечисловые → `null`, `formatMs` |
| Настройки | `videoCodec` по умолчанию `auto`, сохранение 540/50/vp9, 900/120/hevc, замена мусора значениями по умолчанию, сериализация |
| Голос зрителя | персональные `setViewerVoiceVolume`/`setViewerVoiceMuted` не влияют на других, ограничение 0…1, глобальный `setViewerMicEnabled` сохраняет персональный mute, `getViewers` отдаёт `voiceVolume`, `voiceMuted`, `codec` |
| Профиль хоста | экспериментальные 90/120 доходят до `hostProfile()` и `sourceLimits()`, `setVideoCodec` нормализует значение |

### Обновлённые тесты

Тесты, фиксировавшие прежние ступени адаптации, обновлены под
намеренно расширенные лестницы:

| Файл | Было | Стало |
|------|------|-------|
| `tests/protocol.test.mjs` | `QUALITIES.length === 6`, `FPS_OPTIONS` [15,24,30,60], 900p невалиден, шаг вниз 60→30, 1080→720 | 8 разрешений, [15,24,25,30,50,60], 900p валиден, 60→50→30, 1080→900 |
| `tests/quality.test.mjs` | после хороших замеров 30→60 одним шагом | 30→50, затем после подтверждения 50→60 |
| `tests/v4-fixes.test.mjs` | шаги 30→24, 1080→720 | 30→25, 1080→900 |

Ни один тест не удалён и не ослаблен без причины: проверяется новое
корректное поведение.

### Дефект, найденный при ревью

В `web-viewer/src/webrtc.js` после перехода на `codecOrderForOffer`
потерялся импорт `applyVideoCodecPreferences`; ошибка проглатывалась
`try/catch`, и порядок кодеков у зрителя молча не применялся. Импорт
восстановлен, добавлен тест реального применения (а не только чистой
функции порядка). Пересобраны `web-viewer/dist` и `desktop/dist`.

## Rust-тесты

Команда (с MSYS2 binutils в PATH):

```
PATH="/c/msys64/mingw64/bin:$PATH" cargo test --locked
```

Результат: **12 passed, 0 failed, 1 ignored** (`firewall::tests::live_firewall_status`
— живая проверка брандмауэра, игнорируется намеренно). Сборка под
GNU-таргетом выдаёт предупреждение линкера `.rsrc merge failure: multiple
non-default manifests` — только warning.

## Сборки

| Команда | Результат |
|---------|-----------|
| `node scripts/build-web.mjs` | OK, 41 файл, 360.4 КБ |
| `node scripts/build-desktop.mjs` | OK, 47 файлов, 655.9 КБ |
| `node --check` изменённых JS | OK |
| `cargo test --locked` | 12 passed, 1 ignored |
| `npx --no-install tauri build --bundles nsis` | OK, 4 мин 14 с; установщик `KADR_4.0.5_x64-setup.exe` 1 570 854 байт (см. `RELEASE_CHECKLIST.md`) |

### Важно: окружение Rust

Установленный Rust использует GNU-таргет, а `dlltool.exe` не входит в
PATH. Для сборки нужен binutils из MSYS2:

```
PATH="/c/msys64/mingw64/bin:$PATH" cargo test --locked
```

Это особенность машины, а не проекта.

## Что НЕ проверялось (NOT TESTED)

- Реальная передача видео и звука между двумя устройствами
  (нужны второй компьютер или телефон).
- Работа новых разрешений 540p/900p и масштабирования на реальном
  втором устройстве.
- Экспериментальные 90/120 к/с на экране 90/120 Гц и фактический захват
  браузером выше 60 к/с.
- Согласование VP9/AV1/HEVC между ведущим и зрителем в реальных
  браузерах; поведение при смене кодека во время трансляции.
- Воспроизведение голоса зрителя с персональной громкостью и mute.
- Аудиоинтеграционный тест `tests/audio-pc.integration.mjs`
  (требует Chromium/Playwright и звуковое устройство).
- Сетевые сценарии A–F из ТЗ (нужен управляемый канал).
- Длительный тест 5 минут и более, свёрнутое окно в длительной
  трансляции.
- Установка, запуск и удаление собранного установщика на чистой системе.

Эти пункты не выдаются за пройденные.
