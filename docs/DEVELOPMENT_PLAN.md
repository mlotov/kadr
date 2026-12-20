# КАДР 4.0.6 — план разработки

Исходная версия: 3.1.4 (`mlotov/kadr`, commit c3e9c72).
Новый репозиторий: `mlotov/kadr2`. Предыдущая версия: 4.0.5.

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
помещается в одну сессию. В 4.0.6 сделан только согласованный объём:
исправление влияния микрофона зрителя на звук трансляции, тесты,
форматирование Rust и релиз. Остальные пункты честно отмечены как
NOT IMPLEMENTED / PARTIAL / NOT TESTED в `IMPLEMENTATION_STATUS.md`.

## Проверки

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
