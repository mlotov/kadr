# Состояние реализации КАДР 4.0.0

Обновляется после каждого этапа. Статусы: DONE, PARTIAL, BLOCKED,
NOT TESTED, NOT IMPLEMENTED.

## Этап 1 — репозиторий и исходное состояние

| Пункт | Статус | Примечание |
|-------|--------|------------|
| Новый репозиторий `mlotov/kadr2` | DONE | Создан, история 3.1.4 перенесена |
| Исходный `mlotov/kadr` не изменён | DONE | Только fetch (upstream, push отключён) |
| Исходные тесты | DONE | 123 теста проходили до изменений |
| Исходная сборка web/desktop | DONE | `build-web.mjs`, `build-desktop.mjs` |
| Исходный `cargo check` | DONE | Нужен PATH с binutils MSYS2 (см. TEST_REPORT) |

## Этап 2 — исправления ошибок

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
| 3.13 RTT не выдаётся за задержку | — | NOT IMPLEMENTED | В UI по-прежнему только RTT |

## Этапы 3–6

| Пункт | Статус |
|-------|--------|
| Общие модули единиц и статистики | DONE |
| Разделение `sender.js` / `viewer.js` на модули | NOT IMPLEMENTED |
| Ручной битрейт до 100 Мбит/с | DONE |
| Профили «Игры/Кино/Работа/Экономный/LAN» как пресеты | DONE (4.0.1) |
| Разрешения 540p/900p/ultrawide | NOT IMPLEMENTED |
| Codec Manager с выбором AV1/VP9/HEVC | NOT IMPLEMENTED (есть H.264/VP8/VP9 порядок) |
| Адаптивный аудиобуфер, clock drift | NOT IMPLEMENTED |
| Аудиомикшер, ducking | NOT IMPLEMENTED |
| Захват звука отдельного процесса | NOT IMPLEMENTED |

## Этапы 7–11

| Пункт | Статус |
|-------|--------|
| Переподключение, ICE restart | DONE (уже было, усилено счётчиком попыток) |
| Работа в свёрнутом окне | PARTIAL (статистика и адаптация работают; длительный тест не проводился) |
| UI Desktop 4.0, навигация, настройки | NOT IMPLEMENTED |
| Пауза трансляции | DONE (4.0.1, тесты сообщений) |
| Локальный предпросмотр | DONE (4.0.1, тот же захват, без звука) |
| Готовые профили качества | DONE (4.0.1, `shared/video/presets.js`) |
| Адаптивный аудиобуфер (режимы, цель, коррекция часов) | DONE (4.0.2, тесты) |
| Аудиомикшер: громкость и mute системного звука, индикатор | DONE (4.0.2) |
| Аудиомикшер: громкость, mute и уровень микрофона | DONE (4.0.3) |
| Аудиомикшер: громкость голосов зрителей | NOT IMPLEMENTED |
| Чат, аннотации, трей, горячие клавиши | NOT IMPLEMENTED |
| Native Video Engine | NOT IMPLEMENTED |
| Cloudflare kadr2-signaling / kadr2-viewer | BLOCKED — нет авторизации Cloudflare |

## Этапы 12–14

| Пункт | Статус |
|-------|--------|
| Юнит-тесты исправлений | DONE (145 тестов) |
| Интеграционные тесты WebRTC/аудио | NOT TESTED (нужны браузер и два устройства) |
| Проверка сети по сценариям A–F | NOT TESTED |
| Версия 4.0.0 во всех файлах | DONE |
| Документация | PARTIAL |
| Windows installer | см. `RELEASE_CHECKLIST.md` |
| GitHub Release v4.0.0 | см. `RELEASE_CHECKLIST.md` |
