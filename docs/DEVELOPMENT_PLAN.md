# КАДР 4.0.5 — план разработки

Исходная версия: 3.1.4 (`mlotov/kadr`, commit c3e9c72).
Новый репозиторий: `mlotov/kadr2`. Предыдущий релиз: 4.0.4.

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
| 11 | Инфраструктура Cloudflare для kadr2 | BLOCKED (нет авторизации) |
| 12 | Тесты и оптимизация | DONE (юнит-тесты; интеграция NOT TESTED) |
| 13 | Релиз 4.0.5: версия, документация, CHANGELOG | DONE |
| 14 | Сборка Windows, тег, GitHub Release | DONE |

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
| Cloudflare kadr2-signaling / kadr2-viewer | BLOCKED — нет авторизации Cloudflare | — |

## Границы работы

Полный объём ТЗ (переработка UI, новые функции, нативный движок,
собственная инфраструктура Cloudflare) не помещается в одну сессию.
В 4.0.5 реализованы только отсутствовавшие пункты из согласованного
объёма: разрешения, FPS, Codec Manager, диагностика задержки и голос
зрителей. Остальные пункты честно отмечены как NOT IMPLEMENTED / BLOCKED
в `IMPLEMENTATION_STATUS.md`; они не выдаются за выполненные.

## Проверки

- `node --test "tests/*.test.mjs"` — 185/185 (см. `TEST_REPORT.md`).
- `node scripts/build-web.mjs`, `node scripts/build-desktop.mjs` — OK.
- `cargo test --locked` — 12 passed, 1 ignored.
- `npx tauri build --bundles nsis` — установщик собран (см. `RELEASE_CHECKLIST.md`).
- Реальный прогон между двумя устройствами не выполнялся (NOT TESTED).
