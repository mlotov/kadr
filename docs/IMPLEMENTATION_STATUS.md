# Состояние реализации КАДР 4.0.5

Обновляется после каждого этапа. Статусы: DONE, PARTIAL, BLOCKED,
NOT TESTED, NOT IMPLEMENTED.

## Этап 1 — репозиторий и исходное состояние

| Пункт | Статус | Примечание |
|-------|--------|------------|
| Новый репозиторий `mlotov/kadr2` | DONE | Создан, история 3.1.4 перенесена |
| Исходный `mlotov/kadr` не изменён | DONE | Только fetch (upstream, push отключён) |
| Исходные тесты | DONE | 123 теста проходили до изменений 4.0.0 |
| Исходная сборка web/desktop | DONE | `build-web.mjs`, `build-desktop.mjs` |
| Исходный `cargo check` | DONE | Нужен PATH с binutils MSYS2 (см. TEST_REPORT) |

## Этап 2 — исправления ошибок 4.0.0

| Ошибка | Файлы | Статус | Тесты |
|--------|-------|--------|-------|
| 3.1 Потери пакетов (`prev.lost` вместо `prev.packetsLost`) | `web-viewer/src/webrtc.js`, `shared/webrtc/stats.js` | DONE | `tests/v4-fixes.test.mjs` |
| 3.2 Общий минимум битрейта у всех зрителей | `shared/webrtc/outbound-budget.js`, `desktop/src/sender.js` | DONE | weighted max-min, 1/2/3/4/8 зрителей |
| 3.3 Стартовые 30 FPS блокировали 60 FPS | `shared/protocol/adaptive.js`, `viewer.js`, `watch.js` | DONE | `initialFps`/`deviceMaxFps` |
| 3.4 Деградация на статичном экране | `shared/protocol/adaptive.js` | DONE | состояние `SOURCE_STATIC` |
| 3.5 Свёрнутое окно останавливало статистику | `sender.js`, `watch.js`, `viewer.js`, `tauri.conf.json` | DONE | флаги WebView2 + снят `document.hidden` |
| 3.6 Профиль 30 FPS терял bitrate/contentHint | `shared/protocol/control.js` | DONE | `profileOf()` |
| 3.7 Единицы битрейта | `shared/units/bitrate.js`, `desktop/src/main.js`, `index.html` | DONE | `bpsToMbps`, `mbpsToBps` |
| 3.8 Привязка `onCaptureEnded` | `desktop/src/sender.js` | DONE | bind в конструкторе |
| 3.9 Счётчик попыток offer | `desktop/src/sender.js` | DONE | MAX_OFFER_ATTEMPTS + backoff |
| 3.10 Переключение источника | `desktop/src/sender.js` | DONE | проверка replaceTrack, откат, broadcastMode |
| 3.11 Настройки ведущего и свои профили зрителей | `desktop/src/sender.js` | DONE | потолок применяется, остальное сохраняется |
| 3.12 Очистка дорожек при переподключении | `web-viewer/src/viewer.js`, `player.js` | DONE | `clearRemoteTracks()` |
| 3.13 RTT не выдаётся за задержку | `shared/webrtc/stats.js`, `sender.js`, `web-viewer/src/mobile-ui.js` | PARTIAL | RTT подписан честно, e2eMs = null; измерение сквозной задержки не реализовано |

## Версии 4.0.1–4.0.4

| Пункт | Статус |
|-------|--------|
| Пауза трансляции, сообщения `stream-paused`/`stream-resumed` | DONE (4.0.1) |
| Локальный предпросмотр (тот же захват, без звука) | DONE (4.0.1) |
| Готовые профили качества (`shared/video/presets.js`) | DONE (4.0.1) |
| Адаптивный аудиобуфер (режимы, цель, коррекция часов ±0.5 %) | DONE (4.0.2, тесты) |
| Аудиомикшер: громкость и mute системного звука, индикатор уровня | DONE (4.0.2) |
| Аудиомикшер: громкость, mute и уровень микрофона | DONE (4.0.3) |
| Стерео Opus системного звука, тихий откат микрофона | DONE (4.0.4) |

## Версия 4.0.5 — новые пункты

| Пункт | Статус | Примечание |
|-------|--------|------------|
| Разрешения 540p и 900p | DONE | `shared/constants/index.js`, битрейты 2.2 и 5 Мбит/с при 30 к/с, тесты |
| Масштабирование с сохранением пропорций источника | DONE (код; реальный прогон NOT TESTED) | `scaleResolutionDownBy` по высоте, подписи «до Ш×В» |
| FPS 25 и 50 к/с | DONE | UI ведущего и зрителя, настройки, лестница адаптации |
| Экспериментальные 90/120 к/с | DONE (код, юнит-тесты); реальный экран 90/120 Гц NOT TESTED | `shared/video/fps-capability.js`, измерение rAF, откат на 60 при неподтверждении |
| Codec Manager: Авто / H.264 / VP8 / VP9 / AV1 / HEVC | DONE | `shared/video/codec-manager.js`, выбор в настройках Desktop |
| Fallback-сообщение при недоступном кодеке | DONE | `codecFallbackMessage`, тесты |
| Порядок кодеков зрителя из offer ведущего | DONE | `codecOrderForOffer`, `web-viewer/src/webrtc.js`, тест применения |
| Смена кодека в активной трансляции | PARTIAL | к новым подключениям; SDP-реинегосиация не реализована, есть уведомление |
| Разложение задержки: RTT, jitter, encode, decode, jitter buffer | DONE | `latencyBreakdown`, `formatMs`, тесты |
| Измерение сквозной задержки (e2e) | NOT IMPLEMENTED | `e2eMs` всегда `null`, в UI «Нет данных» |
| Диагностика: выбранный/фактический кодек, время кодирования кадра | DONE | Desktop `diagCodecRequested`, `diagEncode`; Web Viewer `statDecode`, `statJitterBuffer`, `statLatency` |
| Персональная громкость и mute голоса зрителя | DONE (код, юнит-тесты); живое воспроизведение NOT TESTED | `setViewerVoiceVolume`, `setViewerVoiceMuted`; UI в списке зрителей |
| Глобальный выключатель микрофонов зрителей сохраняет персональный mute | DONE | тесты |
| Автоматическая адаптация зрителя выше 60 к/с | NOT IMPLEMENTED | `deviceMaxFps: 60`; 90/120 — только ручной выбор ведущего |

## Что остаётся не реализованным

| Пункт | Статус |
|-------|--------|
| Разделение `sender.js` / `viewer.js` на модули | NOT IMPLEMENTED (вынесены только общие чистые модули) |
| UI/UX Desktop 4.0: новый дизайн, навигация | PARTIAL |
| Чат, аннотации, горячие клавиши, трей | NOT IMPLEMENTED |
| Ducking (автоприглушение) | NOT IMPLEMENTED |
| Захват звука отдельного процесса | NOT IMPLEMENTED |
| Native Video Engine (WGC + D3D11 + Media Foundation) | NOT IMPLEMENTED |
| Аппаратное ускорение кодеков (NVENC/QuickSync/AMF) | NOT IMPLEMENTED (не гарантируется) |
| Cloudflare kadr2-signaling / kadr2-viewer | BLOCKED — нет авторизации Cloudflare |
| Интеграционные тесты WebRTC/аудио | NOT TESTED (нужны браузер и два устройства) |
| Проверка сети по сценариям A–F | NOT TESTED |
| Реальная проверка новых разрешений, 90/120 Гц, кодеков и голоса зрителей | NOT TESTED |

## Сборка и релиз 4.0.5

| Пункт | Статус |
|-------|--------|
| Версия 4.0.5 во всех файлах | DONE |
| Документация | DONE |
| `node --test "tests/*.test.mjs"` | DONE — 185/185 |
| `cargo test --locked` | DONE — 12 passed, 1 ignored |
| Windows installer NSIS | DONE — см. `RELEASE_CHECKLIST.md` |
| GitHub Release v4.0.5 | см. `RELEASE_CHECKLIST.md` |
