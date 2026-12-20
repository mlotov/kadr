# Отчёт о тестировании КАДР 4.0.7

Дата: 20 декабря 2026.
Окружение: Windows 11 x64, Node.js 26.13.0, Rust 1.100.1
(`x86_64-pc-windows-gnu`), Tauri CLI 2.13.0.

## Автоматические тесты JS

Команда:

```
node --test "tests/*.test.mjs"
```

Результат: **207 тестов, 207 пройдено, 0 провалено.**

Хронология: 123 (3.1.4) → 145 (4.0.0) → 169 (4.0.4) → 185 (4.0.5) →
196 (4.0.6) → **207 (4.0.7)**.

### Новые тесты 4.0.7 (`tests/viewer-playback-mixer.test.mjs`, 11 тестов)

| Группа | Что проверяется |
|--------|-----------------|
| Классификация | `classifyRemoteAudioTrack()`: mid из `RTCTrackEvent` + offer SDP, msid `kadr-system-audio`/`kadr-viewer-mic`, направления `sendonly`/`sendrecv`/`recvonly`, метки потока/дорожки, приоритет метки над направлением, неизвестная дорожка → `system` |
| Настройки | ключ `kadr-viewer-audio-mix-v1`, значения по умолчанию 100/100, ограничение 0..1, повреждённый JSON, сохранение и чтение |
| Граф микшера | `PlaybackMixer.prime()`: `system`/`host` → мастер → destination; независимые `GainNode`; повторное подключение дорожки не плодит источники; смена категории; `ended`; `detach`/`clearSources`/`close`; сбой конструктора → резервный режим без исключения |
| `ViewerPlayer` | в режиме микшера `<video>` всегда `muted`, ползунки меняют только свои группы, мастер-mute не сбрасывает громкости, `blank`/`restore`, дорожка после старта, `clearTracks` сохраняет AudioContext, `reset` закрывает |
| Резервный режим | без Web Audio управление `<video>.volume`/`muted`; отдельная громкость голоса недоступна и не меняет общую |
| Приостановка | AudioContext, остановленный системой, показывает кнопку «Включить звук» и возобновляется через `resumeIfNeeded()` |
| iOS guard | `play-and-record` до захвата → `playback` после → восстановление исходного типа; на других платформах и без API — тихий отказ; исключение в свойстве не ломает приложение |
| UI/интеграция | два ползунка `volume`/`volumeVoice` и подписи «Звук экрана»/«Голос ведущего», `mixNote`, отсутствие старого обещания «звук трансляции не меняется», CSS `.mix`/`.vol.is-disabled`, использование микшера и iOS-обхода в `viewer.js`, `ontrack` с `ev.transceiver` в `webrtc.js` |

### Браузерный интеграционный тест 4.0.7 (`tests/playback-mixer.browser.mjs`)

Настоящий Chromium (Playwright) + два `RTCPeerConnection`: ведущий шлёт
два тона — 880 Гц по sendrecv-линии `kadr-viewer-mic` (голос) и 220 Гц по
sendonly-линии `kadr-system-audio` (звук экрана). `ViewerPlayer` с реальным
`<video muted>` и `PlaybackMixer`; выход микшера разветвлён в `AnalyserNode`,
измеряется RMS сигнала после `GainNode`.

| Проверка | Результат |
|----------|-----------|
| Оба ползунка 100% | RMS 0.200 (два тона по 0.2) |
| «Голос ведущего» 0 | RMS 0.1418 — остался только звук экрана |
| «Звук экрана» 0 | RMS 0.1422 — остался только голос |
| Звук экрана 25% + голос 100% | RMS 0.1463 |
| Оба 25% | RMS 0.0502 |
| Мастер-mute | RMS 0 — тишина, громкости групп сохранены (0.25/0.25) |
| После снятия mute | RMS 0.0502 |
| `<video>` | `muted` до и после старта; сброс закрывает AudioContext |

Тест подтверждает, что раздельные ползунки реально управляют своими
группами и что `<video>` не участвует в звуке. Это Chromium на ПК; телефон
и iOS/Android — NOT TESTED (см. ниже).

### Не проверено в 4.0.7 (NOT TESTED)

- Реальный телефон (iOS Safari, Android Chrome) и второе устройство:
  отсутствие «уполовинивания» звука при включённом микрофоне и работа
  ползунков на устройстве не проверялись.
- iOS-обход `navigator.audioSession` проверен юнит-тестами на поддельном
  API; поведение на реальных версиях iOS не проверялось.
- Android Chrome communication mode при захвате микрофона — ограничение
  платформы; обход не заявляется.


### Новые тесты 4.0.6 (`tests/mic-software-processing.test.mjs`, 11 тестов)

| Группа | Что проверяется |
|--------|-----------------|
| Сырой захват | `buildRawMicConstraints()` по умолчанию: `echoCancellation/noiseSuppression/autoGainControl` — `false`, моно/48 кГц как `ideal`, без `deviceId` |
| Явное эхоподавление и откат | `browserEcho: true` включает только `echoCancellation`; `deviceId` сохраняется как `exact`; `relaxedMicConstraints` снимает только частоту/каналы и не включает обработку тайно |
| Шумовой гейт | тихий шум (-66 dBFS) ослабляется, громкий сигнал проходит; без шумоподавления сигнал не глохнет |
| АРУ | тихий сигнал усиливается за 2 с, выход ограничен ±1, `NaN` не ломает состояние |
| AudioWorklet | реальный исходник `micWorkletSource()` загружается в поддельный `AudioWorkletGlobalScope`, регистрирует `kadr-mic`, обрабатывает блоки, пустой вход даёт тишину, команда `stop` завершает процессор |
| Web Audio-цепочка | сырой поток → `BiquadFilter` (ФВЧ 90 Гц) → ворклет → `MediaStreamAudioDestinationNode`; в графе нет вывода в динамики; Blob URL отзывается; параметры `processorOptions` доходят |
| Запасные пути | без AudioWorklet — `DynamicsCompressor` (порог -28 дБ, ratio 4); без Web Audio — `null` (сырая дорожка); поток без дорожек — `null` |
| AudioContext и жест | `primeMicAudioContext()` вызывает `resume()` синхронно; цепочка переиспользует готовый контекст (второй не создаётся); при сбое/пустом потоке контекст закрывается; `cleanup()` закрывает один раз |
| UI и регрессия | флажок `micEchoCancellation` в `index.html` не имеет `checked`; `viewer.js` использует ключ `kadr-viewer-mic-audio-v2`, `buildRawMicConstraints` и `createSoftwareMicChain`, но не `buildMicConstraints` |

Ранее существовавшие тесты 4.0.4 (`tests/mic-audio-fix.test.mjs`) не
удалялись и не ослаблялись: стерео Opus, откат ограничений и
предупреждения платформ по-прежнему проверяются.

### Тесты 4.0.5 (`tests/v405-features.test.mjs`, 16 тестов)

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

### Дефекты, найденные при ревью 4.0.6

- Асинхронный `AudioContext` после `await getUserMedia()` мог остаться
  приостановленным на iOS Safari (жест пользователя уже завершён), и
  обработанная дорожка была бы без звука. Добавлен синхронный
  `primeMicAudioContext()` в обработчике клика/change до ожидания
  разрешения; поведение покрыто тестами.
- CI на 4.0.5 падал на `cargo fmt --check` в четырёх Rust-файлах. Файлы
  отформатированы, локальная проверка `rustfmt --check` проходит.

## Rust-тесты

Команда (с MSYS2 binutils в PATH):

```
PATH="/c/msys64/mingw64/bin:$PATH" cargo test --locked
```

Результат: **12 passed, 0 failed, 1 ignored** (`firewall::tests::live_firewall_status`
— живая проверка брандмауэра, игнорируется намеренно). Сборка под
GNU-таргетом выдаёт предупреждение линкера `.rsrc merge failure: multiple
non-default manifests` — только warning. `rustfmt --check` по всем `.rs`
файлам (`desktop/src-tauri/src`) — OK.

## Сборки

| Команда | Результат |
|---------|-----------|
| `node scripts/build-web.mjs` | OK, 45 файлов, 412.4 КБ |
| `node scripts/build-desktop.mjs` | OK, 48 файлов, 665.8 КБ |
| `node --check` изменённых JS | OK |
| `cargo test --locked` | 12 passed, 1 ignored |
| `node tests/playback-mixer.browser.mjs` | OK, реальный Chromium + WebRTC, RMS на выходе микшера |
| `npx --no-install tauri build --bundles nsis` | OK, ~1.3 мин (инкрементальная сборка); установщик `KADR_4.0.7_x64-setup.exe` 1 574 208 байт (см. `RELEASE_CHECKLIST.md`) |

## CI и публикация 4.0.7 (20.12.2026)

| Проверка | Результат |
|----------|-----------|
| CI GitHub Actions на `c4120ec` (run 50640739923) | success: JS-тесты 207/207, аудиоинтеграционный тест, сборки Web Viewer и Desktop, Worker dry-run, `cargo check`, `cargo test` 12 passed / 1 ignored, `cargo fmt --check` |
| Deploy Web Viewer, push `c4120ec` (run 50640739885) | success |
| Deploy Signaling Server, push `c4120ec` (run 50640739949) | success |
| Живой Web Viewer https://screen-share-bax.pages.dev | HTTP 200: HTML с двумя ползунками `#volume` и `#volumeVoice`, подписями «Звук экрана»/«Голос ведущего» и `mixNote`; `/src/player.js` содержит `PlaybackMixer`, `/src/playback-mixer.js` — `PlaybackMixer`, `/src/audio-session.js` — `audioSession`, `/shared/webrtc/audio-routing.js` — `classifyRemoteAudioTrack`, `/src/viewer.js` — `setSystemVolume`/`volumeVoice`/`playback-mixer`/`createIosMicSessionGuard`; старого обещания «звук трансляции не меняется» нет |
| Живой Worker https://screen-share-signaling.daglydagly.workers.dev/health | HTTP 200, `{"ok":true,"service":"screen-share-signaling","protocol":2}` |
| GitHub Release v4.0.7 | Не draft, не prerelease, latest; название «КАДР 4.0.7 — Web Audio-микшер и раздельные громкости в Web Viewer»; установщик, SHA256SUMS, CHANGELOG загружены; скачанный установщик 1 574 208 байт, SHA-256 `8e6efafbb7c39e8fc048783283f3178b4b2898b2cc8b79abb72817d15b89fc02` совпал |
| Живая проверка звука и ползунков на телефонах Android/iOS | NOT TESTED (нет устройств) |

Примечание: браузерный тест `tests/playback-mixer.browser.mjs` требует
Playwright и в CI не запускается (в CI идёт `tests/audio-pc.integration.mjs`
при наличии Chromium); локально он пройден на Chrome через Playwright
(Chromium-канал).

| Проверка | Результат |
|----------|-----------|
| CI GitHub Actions на `359114e` (run 50635542855) | success: JS-тесты и сборки фронтендов, Worker dry-run, `cargo check`, `cargo test`, `cargo fmt --check` |
| Deploy Web Viewer, push `359114e` (run 50635542622) | success |
| Deploy Signaling Server, push `359114e` (run 50635542800) | success |
| Живой Web Viewer https://screen-share-bax.pages.dev | Отдаёт сборку 4.0.6: `/src/viewer.js` содержит `kadr-viewer-mic-audio-v2`, `createSoftwareMicChain`, `buildRawMicConstraints`; HTML — `micEchoCancellation` без `checked` |
| Живой Worker https://screen-share-signaling.daglydagly.workers.dev/health | HTTP 200, `{"ok":true,"service":"screen-share-signaling","protocol":2}` |
| GitHub Release v4.0.6 | Не draft, не prerelease, latest; установщик, SHA256SUMS, CHANGELOG загружены; скачанный установщик совпал по SHA-256 |
| Живая проверка звука на телефонах Android/iOS | NOT TESTED (нет устройств) |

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
- 4.0.7: звук Web Viewer и раздельные ползунки «Звук экрана»/«Голос
  ведущего» на реальном телефоне (Android Chrome, iOS Safari); поведение
  `<video muted>` + Web Audio-микшера на реальном iPhone/Android и
  `navigator.audioSession` на конкретной версии iOS. Всё это проверено
  только юнит-тестами, браузерным тестом Chromium на ПК и по коду.
- Влияние микрофона зрителя на звук трансляции на реальных телефонах
  (Android Chrome и iOS Safari): живого устройства нет. Для Android вывод
  основан на коде Chromium (communication mode только при наличии
  эффектов) и юнит-тестах; для iOS ограничение WebKit 311451 остаётся.
- Качество шумового гейта и АРУ на реальных микрофонах и устройствах.
- Аудиоинтеграционный тест `tests/audio-pc.integration.mjs`
  (требует Chromium/Playwright и звуковое устройство).
- Сетевые сценарии A–F из ТЗ (нужен управляемый канал).
- Длительный тест 5 минут и более, свёрнутое окно в длительной
  трансляции.
- Установка, запуск и удаление собранного установщика на чистой системе.

Эти пункты не выдаются за пройденные.
