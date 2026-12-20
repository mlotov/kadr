# Состояние реализации КАДР 4.0.7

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

## Версия 4.0.6 — микрофон зрителя без режима звонка

| Пункт | Статус | Примечание |
|-------|--------|------------|
| Сырой захват микрофона: все три системные обработки выключены по умолчанию | DONE | `buildRawMicConstraints`, `openMicStream`; тесты |
| Системное эхоподавление — отдельный явный флаг, по умолчанию выключен | DONE | `index.html`, ключ настроек `kadr-viewer-mic-audio-v2`; тест разметки |
| Своя обработка: ФВЧ 90 Гц + шумовой гейт/экспандер + АРУ | DONE (код, юнит-тесты); качество на реальных устройствах NOT TESTED | `software-mic-processing.js`, `mic-chain.js` |
| AudioWorklet `kadr-mic` через Blob URL; запасной путь `DynamicsCompressor`; сырая дорожка при отсутствии Web Audio | DONE | тесты реального ворклета и обоих запасных путей |
| `AudioContext` создаётся/запускается синхронно в жесте до `getUserMedia` | DONE | тест: один контекст, `resume()` до await, закрытие при сбое |
| Закрытие цепочки/контекста при выключении, смене настроек, ошибке и конце сессии | DONE | `releaseMicCapture`, `discardMicCapture`, `endSessionCleanup` |
| UI: пометки «в приложении» / «системное», пояснение про режим звонка, предупреждение для iOS | DONE | `viewer.js`, `mobile-ui.js`, `index.html` |
| Android: сырой захват не включает communication mode | DONE по коду Chromium и юнит-тестам; живой замер NOT TESTED | Chromium: communication mode только при `effects() != NO_EFFECTS` |
| iOS Safari: ухудшение воспроизведения при активном микрофоне | BLOCKED — ограничение WebKit 311451, средствами страницы не обходится | честное предупреждение в UI |
| Реальная проверка на телефонах Android/iOS и двух устройствах | NOT TESTED | нет второго устройства и телефона |
| Rust: `rustfmt --check` | DONE | отформатированы `audio_loopback.rs`, `firewall.rs`, `lib.rs`, `setup.rs` |

## Версия 4.0.7 — громкость и звук на телефоне (Web Audio-микшер)

| Пункт | Статус | Примечание |
|-------|--------|------------|
| Web Audio-микшер вывода: группы `system` и `host` → мастер-GainNode → destination | DONE | `web-viewer/src/playback-mixer.js`; юнит-тесты |
| `<video>` всегда `muted` в режиме микшера, но продолжает играть поток (нужно Chromium для удалённого звука в Web Audio) | DONE | `player.js`; подтверждено реальным браузерным тестом Chromium |
| Ползунок громкости реально влияет на звук (Web Audio GainNode, а не `<video>.volume`) | DONE | юнит-тесты + измерение RMS в Chromium |
| Отдельные ползунки «Звук экрана» (системный звук) и «Голос ведущего» (микрофон ведущего) | DONE | `index.html`, `mobile-ui.js`, `viewer.js`, CSS |
| Мастер-выключатель глушит, не сбрасывая громкости; до «Начать просмотр» звук не выводится | DONE | `playback-mixer.js`, `player.js`, тесты |
| Сохранение громкостей в браузере (`kadr-viewer-audio-mix-v1`, по умолчанию 100/100) | DONE | `loadPlaybackPrefs`/`savePlaybackPrefs`, тесты |
| Классификация удалённых аудиодорожек по mid/msid/направлению | DONE | `classifyRemoteAudioTrack`, `ViewerPeer.classifyAudioTrack`, `ontrack` с `{mid, streamId}`; тесты |
| Синхронный prime/resume AudioContext в жестах; сохранение при переподключении, закрытие при сбросе | DONE | `player.js` (`primeAudio`, `resumeAudio`, `clearTracks`, `reset`), тесты |
| Кнопка «Включить звук» при приостановленном системой AudioContext | DONE | `_onMixerState`, `resumeIfNeeded`, тест |
| Резервный режим без Web Audio: `<video>.volume`/`muted`, общая громкость, ползунок голоса отключён | DONE | `player.js`, `mobile-ui.js`, тест |
| iOS: обходной путь `navigator.audioSession` (`play-and-record` → `playback`, восстановление) | DONE (код, юнит-тесты); на устройстве NOT TESTED | `web-viewer/src/audio-session.js`, `viewer.js` |
| Честные тексты: убрано «звук не меняется», указаны ограничения Android Chrome / iOS | DONE | `device-policy.js`, `index.html`, `viewer.js`, тест разметки |
| Звук на реальном телефоне при включённом микрофоне (iOS Safari / Android Chrome) | NOT TESTED | нет устройств; ограничения платформ (Chromium communication mode, WebKit 311451) остаются |
| Android Chrome: полное устранение смены аудиорежима при микрофоне | PARTIAL / ограничение платформы | обхода уровня страницы нет; помогают раздельные ползунки и наушники |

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
| Cloudflare kadr2-signaling / kadr2-viewer | DONE через GitHub Actions (`deploy-signaling.yml`, `deploy-web.yml`): Worker `screen-share-signaling.daglydagly.workers.dev`, Pages `screen-share-bax.pages.dev`; имена проектов `screen-share*`, не `kadr2-*` |
| Интеграционные тесты WebRTC/аудио | NOT TESTED (нужны браузер и два устройства) |
| Проверка сети по сценариям A–F | NOT TESTED |
| Реальная проверка новых разрешений, 90/120 Гц, кодеков и голоса зрителей | NOT TESTED |
| Реальная проверка микрофона зрителя на Android/iOS | NOT TESTED; на iOS действует ограничение WebKit 311451 |

## Сборка и релиз 4.0.5

| Пункт | Статус |
|-------|--------|
| Версия 4.0.5 во всех файлах | DONE |
| Документация | DONE |
| `node --test "tests/*.test.mjs"` | DONE — 185/185 |
| `cargo test --locked` | DONE — 12 passed, 1 ignored |
| Windows installer NSIS | DONE — см. `RELEASE_CHECKLIST.md` |
| GitHub Release v4.0.5 | см. `RELEASE_CHECKLIST.md` |

## Сборка и релиз 4.0.6

| Пункт | Статус |
|-------|--------|
| Версия 4.0.6 во всех файлах | DONE |
| Документация (README, CHANGELOG, план, статус, архитектура, тесты, производительность, чек-лист) | DONE |
| `node --test --test-reporter=tap "tests/*.test.mjs"` | DONE — 196/196 |
| `cargo test --locked` | DONE — 12 passed, 1 ignored |
| `rustfmt --check` | DONE |
| Windows installer NSIS | DONE — `KADR_4.0.6_x64-setup.exe`, 1 573 043 байта; см. `RELEASE_CHECKLIST.md` |
| GitHub Release v4.0.6 | DONE — https://github.com/mlotov/kadr2/releases/tag/v4.0.6 (установщик, SHA256SUMS, CHANGELOG; скачанный файл совпал по SHA-256) |
| CI на коммите 4.0.6 | DONE — success (JS-тесты, сборки, Worker dry-run, `cargo check`, `cargo test`, `cargo fmt --check`) |
| Публикация Web Viewer и Worker через CI | DONE — workflow success; живой `viewer.js` содержит код 4.0.6, `/health` Worker отвечает HTTP 200 |
| Живая проверка микрофона зрителя на Android/iOS | NOT TESTED — нет устройств; на iOS ограничение WebKit 311451 |

## Сборка и релиз 4.0.7

| Пункт | Статус |
|-------|--------|
| Версия 4.0.7 во всех файлах | DONE |
| Документация (README, CHANGELOG, план, статус, архитектура, аудиодвижок, тесты, производительность, чек-лист, устранение неполадок) | DONE |
| `node --test --test-reporter=tap "tests/*.test.mjs"` | DONE — 207/207 |
| `node tests/playback-mixer.browser.mjs` (Chromium + WebRTC, RMS) | DONE — OK |
| `cargo test --locked` | DONE — 12 passed, 1 ignored |
| `rustfmt --check` | DONE |
| Windows installer NSIS | DONE — `KADR_4.0.7_x64-setup.exe`, 1 574 208 байт, SHA-256 `8e6efafbb7c39e8fc048783283f3178b4b2898b2cc8b79abb72817d15b89fc02`; см. `RELEASE_CHECKLIST.md` |
| GitHub Release v4.0.7 | DONE — https://github.com/mlotov/kadr2/releases/tag/v4.0.7 (установщик, SHA256SUMS, CHANGELOG; скачанный файл 1 574 208 байт совпал по SHA-256) |
| CI на коммите 4.0.7 | DONE — run 50640739923 на `c4120ec`: success (JS-тесты 207/207, аудиоинтеграционный тест, сборки, Worker dry-run, `cargo check`, `cargo test` 12 passed / 1 ignored, `cargo fmt --check`) |
| Публикация Web Viewer и Worker через CI | DONE — `Deploy Web Viewer` (50640739885) и `Deploy Signaling Server` (50640739949) success; живой `viewer.js`/`player.js`/`playback-mixer.js` содержат код 4.0.7, `/health` Worker отвечает HTTP 200 |
| Живая проверка звука и ползунков на телефоне | NOT TESTED — нет устройств |
| Живая проверка микрофона зрителя на Android/iOS | NOT TESTED — нет устройств; на iOS ограничение WebKit 311451 |
