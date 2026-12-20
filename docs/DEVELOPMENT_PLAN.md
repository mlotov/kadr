# КАДР 4.0.7 — план разработки

Исходная версия: 3.1.4 (`mlotov/kadr`, commit c3e9c72).
Новый репозиторий: `mlotov/kadr2`. Предыдущая версия: 4.0.6.

## Этапы

| Этап | Содержание | Состояние |
|------|------------|-----------|
| 1 | Перенос проекта в kadr2, исходные тесты и сборка | DONE |
| 2 | Исправление подтверждённых ошибок раздела 3 ТЗ | DONE |
| 3 | Архитектура: общие модули единиц и статистики | DONE |
| 4 | Video Engine 2.0 (профили, битрейт, FPS, кодеки) | PARTIAL |
| 5 | Smart Adaptive Quality (гистерезис, состояния, статика) | DONE |
| 6 | Audio Engine 2.0 (WASAPI, буфер, стерео, микшер) | PARTIAL |
| 7 | Стабильность соединения, фоновый режим, зрители | DONE |
| 8 | UI/UX Desktop и Web Viewer | PARTIAL |
| 9 | Новые функции: пауза, предпросмотр, голос зрителей, чат, аннотации | PARTIAL |
| 10 | Native Video Engine | NOT IMPLEMENTED |
| 11 | Инфраструктура Cloudflare (Worker и Pages) | DONE — развёрнута через GitHub Actions под именами `screen-share-signaling` / `screen-share`, не `kadr2-*` |
| 12 | Тесты и оптимизация | DONE (юнит-тесты; интеграция и живые устройства NOT TESTED) |
| 13 | Релиз 4.0.5: версия, документация, CHANGELOG | DONE |
| 14 | Сборка Windows 4.0.5, тег, GitHub Release | DONE |
| 15 | 4.0.6: микрофон зрителя без режима звонка на телефоне | DONE (код и юнит-тесты; живые устройства NOT TESTED) |
| 16 | Релиз 4.0.6: версия, документация, установщик, GitHub Release, публикация Web Viewer | DONE |
| 17 | 4.0.7: Web Audio-микшер воспроизведения и раздельные громкости «Звук экрана» / «Голос ведущего» | DONE (код, юнит-тесты, браузерный тест Chromium; живой телефон NOT TESTED) |
| 18 | Релиз 4.0.7: версия, документация, установщик, GitHub Release, публикация Web Viewer | DONE |

## Что сделано в 4.0.7

Жалобы: на телефоне включение микрофона зрителя «уполовинивает» и меняет
звук трансляции; ползунок громкости в Web Viewer не влияет на громкость;
нужны отдельные громкости системного звука и голоса ведущего.

| Пункт | Статус | Где |
|-------|--------|-----|
| Web Audio-микшер вывода: `system` и `host` → мастер-GainNode → destination | DONE | `web-viewer/src/playback-mixer.js` (`PlaybackMixer`) |
| `<video>` только для картинки и всегда `muted`; продолжает играть поток (нужно Chromium для подачи удалённого звука в Web Audio) | DONE (браузерный тест Chromium) | `web-viewer/src/player.js`, `tests/playback-mixer.browser.mjs` |
| Мастер-mute не сбрасывает громкости; до «Начать просмотр» звук не выводится | DONE | `player.js`, `playback-mixer.js`, юнит-тесты |
| Синхронный prime/resume AudioContext в жестах; сохранение контекста при переподключении (`clearTracks`), закрытие в `reset` | DONE | `player.js`, `viewer.js` (`startWatch`, ползунки, кнопки звука), юнит-тесты |
| Кнопка «Включить звук» при приостановленном системой AudioContext | DONE | `_onMixerState`, `resumeIfNeeded`, юнит-тест |
| Классификация удалённых аудиодорожек: mid из `RTCTrackEvent` + offer SDP; msid/направление; метки потока; по умолчанию system | DONE | `shared/webrtc/audio-routing.js` (`classifyRemoteAudioTrack`), `web-viewer/src/webrtc.js` (`remoteSdp`, `ontrack {mid, streamId}`, `classifyAudioTrack`) |
| Два ползунка «Звук экрана» и «Голос ведущего» с процентами, сохранение в `kadr-viewer-audio-mix-v1` (100/100) | DONE | `web-viewer/index.html`, `mobile-ui.js`, `viewer.js`, `playback-mixer.js`, CSS |
| Резервный режим без Web Audio: `<video>.volume`/`muted`, только общая громкость | DONE | `player.js`, `mobile-ui.js`, юнит-тест |
| iOS: обходной путь `navigator.audioSession` (`play-and-record` до захвата → `playback` после, восстановление) | DONE (код и юнит-тесты); на устройстве NOT TESTED | `web-viewer/src/audio-session.js`, `viewer.js` |
| Честные тексты про ограничения Android Chrome / iOS; убрано «звук не меняется» | DONE | `shared/audio/device-policy.js`, `viewer.js`, `index.html`, тест разметки |
| Живая проверка на телефоне (микрофон + звук трансляции, ползунки) | NOT TESTED — нет устройств | — |
| Android Chrome: communication mode при микрофоне | PARTIAL — ограничение платформы, обхода уровня страницы нет; помогают ползунки/наушники | документировано в README/CHANGELOG |

## Что сделано в 4.0.6

Исправление жалобы: при включении микрофона зрителя на телефоне звук
трансляции, который он смотрит, менялся и становился хуже.

| Пункт | Статус | Где |
|-------|--------|-----|
| Сырой захват: `echoCancellation/noiseSuppression/autoGainControl: false` по умолчанию | DONE | `shared/audio/software-mic-processing.js` (`buildRawMicConstraints`), `web-viewer/src/viewer.js` |
| Системное эхоподавление — только явный выбор пользователя, по умолчанию выключено | DONE | `web-viewer/index.html`, `web-viewer/src/viewer.js` (ключ `kadr-viewer-mic-audio-v2`) |
| Программная обработка: ФВЧ 90 Гц, шумовой гейт/экспандер, медленная АРУ | DONE (юнит-тесты; качество на устройствах NOT TESTED) | `shared/audio/software-mic-processing.js`, `web-viewer/src/mic-chain.js` |
| AudioWorklet `kadr-mic` через Blob URL; запасной путь `DynamicsCompressor`; при отсутствии Web Audio — сырая дорожка | DONE | `web-viewer/src/mic-chain.js` |
| `AudioContext` создаётся и запускается синхронно в жесте до ожидания `getUserMedia` | DONE (тест на переиспользование и закрытие) | `primeMicAudioContext`, `viewer.js` |
| Жизненный цикл: закрытие цепочки/контекста при выключении, смене настроек, ошибке, конце сессии | DONE | `viewer.js` (`releaseMicCapture`, `applyMicAudioSettings`, `endSessionCleanup`) |
| UI: пометки «в приложении» / «системное», честное пояснение и предупреждение для iOS | DONE | `web-viewer/index.html`, `web-viewer/src/viewer.js` |
| Android: сырой захват не включает communication mode | DONE по коду Chromium и тестам; замер на телефоне NOT TESTED | Chromium AudioManager: `effects() != NO_EFFECTS`; AAudio `VOICE_COMMUNICATION` только при эффектах |
| iOS Safari: деградация вывода при активном микрофоне | BLOCKED — ограничение WebKit 311451, не обходится страницей; показывается предупреждение | `shared/audio/device-policy.js` |
| Rust-файлы приведены к `rustfmt` (CI снова зелёный по форматированию) | DONE | `desktop/src-tauri/src/*.rs` |

## Что сделано в 4.0.5

| Пункт | Статус | Где |
|-------|--------|-----|
| Разрешения 540p и 900p | DONE | `shared/constants/index.js`, тесты |
| Масштабирование с сохранением пропорций | DONE (код и тесты лестницы; реальный прогон NOT TESTED) | `desktop/src/sender.js` (`scaleResolutionDownBy` по высоте) |
| FPS 25 и 50 к/с | DONE | `shared/constants/index.js`, `adaptive.js`, UI |
| Экспериментальные 90/120 к/с | DONE (код и юнит-тесты; реальный экран 90/120 Гц NOT TESTED) | `shared/video/fps-capability.js`, `desktop/src/main.js` |
| Codec Manager (Авто/H.264/VP8/VP9/AV1/HEVC) | DONE | `shared/video/codec-manager.js`, `desktop/src/sender.js`, `rtc-utils.js` |
| Порядок кодеков из offer у зрителя | DONE | `web-viewer/src/webrtc.js`, тест применения |
| Смена кодека в активной трансляции | PARTIAL — применяется к новым подключениям, SDP-реинегосиация не делается | `sender.js`, уведомление в UI |
| Разложение задержки (RTT, encode, decode, jitter buffer) | DONE | `shared/webrtc/stats.js`, `sender.js`, `web-viewer/src/webrtc.js`, `mobile-ui.js` |
| Измерение сквозной задержки e2e | NOT IMPLEMENTED — `e2eMs` честно `null` | `latencyBreakdown` |
| Персональные громкость и mute голоса зрителя | DONE (код и юнит-тесты; живое воспроизведение NOT TESTED) | `desktop/src/sender.js`, `desktop/src/main.js`, CSS |
| Чат, аннотации, трей, горячие клавиши | NOT IMPLEMENTED | — |
| Ducking, захват звука отдельного процесса | NOT IMPLEMENTED | — |
| Native Video Engine (WGC/D3D11/Media Foundation) | NOT IMPLEMENTED | — |

## Границы работы

Полный объём ТЗ (переработка UI, новые функции, нативный движок) не
помещается в одну сессию. В 4.0.7 сделан только согласованный объём:
Web Audio-микшер вывода, две раздельные громкости, классификация дорожек,
iOS-обход аудиосессии (NOT TESTED), честные тексты, тесты и релиз.
Остальные пункты честно отмечены как NOT IMPLEMENTED / PARTIAL /
NOT TESTED в `IMPLEMENTATION_STATUS.md`.

## Проверки

- `node --test --test-reporter=tap "tests/*.test.mjs"` — 207/207
  (196 тестов 4.0.6 + 11 новых в `tests/viewer-playback-mixer.test.mjs`).
- `node tests/playback-mixer.browser.mjs` — OK: реальный Chromium + WebRTC,
  два тона, RMS на выходе микшера (раздельные громкости и mute подтверждены).
- `node scripts/build-web.mjs`, `node scripts/build-desktop.mjs` — OK.
- `cargo test --locked` — 12 passed, 1 ignored; `rustfmt --check` — OK.
- `npx tauri build --bundles nsis` — установщик 4.0.7 собран (см.
  `RELEASE_CHECKLIST.md`).
- CI GitHub Actions и публикация Web Viewer/Worker — см. `TEST_REPORT.md`.
- Реальный прогон между двумя устройствами и на телефонах не выполнялся
  (NOT TESTED).

## Проверки 4.0.6

- `node --test --test-reporter=tap "tests/*.test.mjs"` — 196/196
  (см. `TEST_REPORT.md`).
- `node scripts/build-web.mjs`, `node scripts/build-desktop.mjs` — OK.
- `cargo test --locked` — 12 passed, 1 ignored; `rustfmt --check` — OK.
- `npx tauri build --bundles nsis` — установщик 4.0.6 собран
  (1 573 043 байта, SHA-256 `2ff57c18…021f4`), GitHub Release v4.0.6
  опубликован, скачанный установщик совпал по SHA-256 (см. `RELEASE_CHECKLIST.md`).
- CI GitHub Actions на коммите 4.0.6 — success; Deploy Web Viewer и
  Deploy Signaling Server — success; живой Web Viewer отдаёт код 4.0.6.
- Реальный прогон между двумя устройствами и на телефонах не выполнялся
  (NOT TESTED).
