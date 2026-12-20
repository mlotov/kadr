# Архитектура КАДР 4.0.7

## Общая схема

```
Desktop (Tauri 2 + Rust + WebView2)          Web Viewer (браузер)
  захват экрана (getDisplayMedia)              приём RTCPeerConnection
  WASAPI process loopback (Rust)               DataChannel управление
  AudioWorklet + ring buffer                   адаптация качества
  RTCPeerConnection на каждого зрителя         разбор getStats()
        │        │        │
        └────────┴────────┴── P2P (SRTP, DTLS) ──► зрители
                       │
             SDP / ICE / управление комнатой
                       │
          Cloudflare Worker + Durable Object
          (сигнализация, комнаты, приглашения)
```

Видео и звук не проходят через сервер. Сервер передаёт только SDP, ICE
и управляющие сообщения.

## Ключевые модули

| Модуль | Назначение |
|--------|------------|
| `desktop/src/sender.js` | HostSession: комната, сигнализация, PeerConnection, качество, голос зрителей |
| `desktop/src/watch.js` | режим «Смотреть» в Desktop |
| `desktop/src/main.js` | интерфейс Desktop |
| `desktop/src/rtc-utils.js` | предпочтения кодеков, параметры отправителя, диагностика |
| `desktop/src/system-audio.js` | нативный системный звук (WASAPI → AudioWorklet) |
| `desktop/src/mic-mixer.js` | микшер микрофона: громкость, mute, индикатор уровня (4.0.3) |
| `desktop/src-tauri/src/audio_loopback.rs` | захват системного звука в Rust |
| `web-viewer/src/viewer.js` | точка входа зрителя, захват и отправка микрофона |
| `web-viewer/src/mic-chain.js` | Web Audio-цепочка микрофона зрителя: ФВЧ, AudioWorklet/компрессор, предзапуск AudioContext (4.0.6) |
| `web-viewer/src/playback-mixer.js` | Web Audio-микшер воспроизведения: группы `system`/`host`, мастер-mute, настройки громкостей (4.0.7) |
| `web-viewer/src/player.js` | `ViewerPlayer`: `<video>` только для картинки, подключение дорожек к микшеру, резервный режим (4.0.7) |
| `web-viewer/src/audio-session.js` | iOS-обход `navigator.audioSession` вокруг захвата микрофона (4.0.7) |
| `shared/webrtc/audio-routing.js` | метки аудиотрансиверов, поиск mic/recv mid, `classifyRemoteAudioTrack` (4.0.7) |
| `web-viewer/src/webrtc.js` | ViewerPeer: приём, порядок кодеков из offer, статистика |
| `web-viewer/src/mobile-ui.js` | интерфейс и диагностика Web Viewer |
| `shared/audio/software-mic-processing.js` | сырые ограничения захвата и DSP (гейт + АРУ) для микрофона зрителя (4.0.6) |
| `shared/protocol/adaptive.js` | адаптация качества с гистерезисом |
| `shared/protocol/control.js` | сообщения DataChannel |
| `shared/webrtc/outbound-budget.js` | бюджет исходящего видео |
| `shared/webrtc/sender-params.js` | `setParameters` и проверка принятых значений |
| `shared/webrtc/stats.js` | расчёты по `getStats()`: потери, время на кадр, `latencyBreakdown` |
| `shared/webrtc/codecs.js` | применение порядка кодеков к transceiver |
| `shared/video/codec-manager.js` | Codec Manager: выбор, порядок, fallback, разбор offer (4.0.5) |
| `shared/video/fps-capability.js` | измерение refresh rate и доступность 90/120 к/с (4.0.5) |
| `shared/audio/*` | адаптивный буфер, уровни, коррекция часов (4.0.2) |
| `shared/units/bitrate.js` | единицы битрейта (4.0.0) |
| `shared/settings/desktop-settings.js` | схема и нормализация настроек Desktop |
| `shared/constants/index.js` | разрешения, FPS, битрейты, STUN, лимиты |

## Качество видео

1. У каждого зрителя своё RTCPeerConnection и свой профиль.
2. Потолок соединения считается по его собственному
   `availableOutgoingBitrate` (`peerIndependentCap`).
3. Общий лимит ведущего вводится только при достоверных данных:
   ручной лимит или наблюдение перегрузки у всех соединений.
4. При известном общем лимите бюджет делится weighted max-min fairness,
   с резервом на реально передаваемое аудио.
5. Адаптация: состояния STARTING, STABLE, PROBING, NETWORK_LIMITED,
   ENCODER_LIMITED, DECODER_LIMITED, RECOVERING, SOURCE_STATIC, MANUAL.
6. Статичный источник не считается проблемой: низкий FPS на статике
   не снижает качество.

### Разрешения и FPS (4.0.5)

- Ступени высоты: 2160, 1440, 1080, 900, 720, 540, 480, 360.
- Масштабирование задаётся через `scaleResolutionDownBy = baseHeight /
  effHeight`: ширина не навязывается, пропорции источника сохраняются
  (16:9, 21:9, вертикальные экраны). Подпись «до Ш×В» в списке —
  ориентир для типичного 16:9, а не требование.
- Частоты: 15, 24, 25, 30, 50, 60 к/с; лестница адаптации дополнительно
  знает 90 и 120 (сверху вниз). Автоматический контроллер зрителя
  ограничен `deviceMaxFps = 60`.
- `shared/video/fps-capability.js`:
  - `measureRefreshHz()` измеряет частоту обновления через
    `requestAnimationFrame` за ~0.5 с;
  - `fpsAvailable(f, { refreshHz, sourceFps })` требует для 90/120
    подтверждения и экрана, и источника; при отсутствии данных — false;
  - `fpsResult(requested, actual)` возвращает честное `shortfall`, если
    браузер ограничил захват.
- В Desktop 90/120 добавляются в список только после измерения
  refresh rate ≥ 90 Гц. Сохранённое экспериментальное значение, не
  подтверждённое экраном, откатывается на 60 к/с с сообщением.

### Codec Manager (4.0.5)

- `CODEC_CHOICES`: Авто, H.264, VP8, VP9, AV1, HEVC (H.265).
- Порядок строится по `RTCRtpSender.getCapabilities('video')` /
  `RTCRtpReceiver.getCapabilities('video')`, без User-Agent.
- Выбранный кодек идёт первым (если доступен), затем совместимый
  порядок: H.264 Baseline → прочие H.264 → VP8 → VP9 → AV1 → HEVC →
  RTX → RED → ULPFEC.
- `supportsCodec()` и `codecFallbackMessage()` дают честное сообщение
  при недоступном кодеке.
- Ведущий применяет порядок в `preferVideoCodec()` до создания offer.
  Зритель в `preferViewerVideoCodecs(pc, offerSdp)` разбирает
  `a=rtpmap` из offer и применяет порядок ведущего (отбрасывая
  недоступное), чтобы не перебивать выбор ведущего.
- Смена кодека в активной трансляции действует на новые подключения:
  уже открытые PeerConnection не пересоздают SDP.
- Наличие кодека в списке браузера не означает аппаратного ускорения.

### Задержка и диагностика (4.0.5)

- Ведущий: `encodeMs` = `1000 * ΔtotalEncodeTime / ΔframesEncoded`.
- Зритель: `decodeMs` = `perFrameMs(totalDecodeTime, framesDecoded)`,
  `jitterBufferMs` = `jitterBufferMs(jitterBufferDelay,
  jitterBufferEmittedCount)` по дельтам между замерами.
- `latencyBreakdown({ rtt, jitter, encodeMs, decodeMs, jitterBufferMs })`
  возвращает измеренные компоненты; `e2eMs` всегда `null`, пока нет
  реального измерения. RTT — время пакета туда и обратно, не сквозная
  задержка.
- Desktop показывает фактические и выбранные параметры, кодек
  (фактический и выбранный), время кодирования кадра. Web Viewer
  показывает RTT, потери, кодек, путь, jitter, декодирование, jitter-буфер
  и «Сквозная задержка (оценка): Нет данных».

## Звук

- **Системный звук:** WASAPI process loopback в Rust (исключает WebView2
  и его AudioService) → PCM 16 бит / 48 кГц / стерео → Tauri Channel →
  AudioWorklet → кольцевой буфер → MediaStreamTrack → Opus. С 4.0.2
  работают адаптивные режимы буфера (низкая задержка / баланс /
  устойчивость / авто) и плавная коррекция рассинхронизации часов
  (±0.5 %). В SDP для системного звука добавляется стерео Opus (4.0.4).
- **Микрофон ведущего:** отдельный поток; шумоподавление, эхоподавление
  и АРУ применяются только к микрофону. С 4.0.3 — граф Web Audio с
  громкостью, mute и индикатором уровня. Голос зрителя в трансляцию не
  возвращается.
- **Микрофон зрителя:** воспроизводится только на ПК ведущего. С 4.0.5 у
  каждого зрителя свои `voiceVolume` и `voiceMuted`; глобальный
  `setViewerMicEnabled` их не сбрасывает. Настройки не покидают ПК
  ведущего и на других зрителей не влияют.
- **Захват микрофона зрителя (4.0.6, подход Discord).** Системная
  обработка браузера по умолчанию не запрашивается:
  `echoCancellation/noiseSuppression/autoGainControl: false`. Причина:
  при включённых эффектах Chromium на Android переводит ввод в
  `AAUDIO_INPUT_PRESET_VOICE_COMMUNICATION`, а вывод — в
  `AAUDIO_USAGE_VOICE_COMMUNICATION` (communication mode), iOS Safari
  включает VoiceProcessingIO; из-за этого деградирует и воспроизведение
  трансляции. Без эффектов Android остаётся на медиа-пути.
  Своя обработка: `MediaStreamAudioSourceNode` → `BiquadFilter`
  (ФВЧ 90 Гц) → `AudioWorkletNode('kadr-mic')` (шумовой гейт/экспандер
  + медленная АРУ, ограничение ±1) → `MediaStreamAudioDestinationNode`;
  обработанная дорожка уходит в тот же transceiver через `replaceTrack`.
  Запасные пути: при недоступном AudioWorklet — `DynamicsCompressor` +
  ФВЧ; при недоступном Web Audio — сырая дорожка. `AudioContext`
  создаётся и запускается синхронно в жесте пользователя до ожидания
  `getUserMedia`, чтобы Safari не оставил его приостановленным.
  Системное эхоподавление остаётся явным выбором пользователя (для
  громкой связи без наушников) и может вернуть режим звонка на телефоне.
  На iOS ограничение WebKit 311451 (ухудшение вывода при любом активном
  захвате) остаётся; в UI показывается предупреждение.
- **Воспроизведение звука в Web Viewer (4.0.7).** `<video>` служит только
  для картинки (и воспроизводит поток, чтобы Chromium подавал удалённый звук
  в Web Audio) и всегда беззвучен. Звук идёт через `PlaybackMixer`:
  удалённая аудиодорожка → `MediaStreamAudioSourceNode` → групповой
  `GainNode` (`system` для системного звука, `host` для микрофона
  ведущего) → мастер-`GainNode` → `AudioContext.destination`. Мастер-mute
  обнуляет мастер, не сбрасывая громкости групп. `AudioContext` создаётся
  и возобновляется синхронно в жестах, переживает переподключение
  (`clearTracks`) и закрывается в `reset`. Настройки — `localStorage`
  `kadr-viewer-audio-mix-v1`. Группа дорожки определяется
  `classifyRemoteAudioTrack()`: mid трансивера из `RTCTrackEvent` +
  `remoteSdp` (offer ведущего) → msid `kadr-system-audio`/`sendonly` =
  `system`, `kadr-viewer-mic`/`sendrecv` = `host`; запасные признаки — метки
  потока/дорожки; по умолчанию `system`. Без Web Audio — резервный режим
  через `<video>.volume` (только общая громкость). На iOS перед захватом
  микрофона `navigator.audioSession.type` переводится в `play-and-record`,
  после захвата — в `playback`, при выключении восстанавливается (WebKit bug
  218012; работает не на всех версиях — NOT TESTED на устройстве).
- **Cloudflare:** Worker сигнализации и Web Viewer публикуются через
  GitHub Actions при push в `main` (`deploy-signaling.yml`,
  `deploy-web.yml`): Worker `screen-share-signaling`, Pages-проект
  `screen-share` (адреса задаются переменной `SS_SIGNALING_URL`).

## Ограничения текущей реализации

- Сквозная задержка (e2e) не измеряется; доступны только компоненты.
- Смена кодека в уже идущей трансляции не выполняет SDP-реинегосиацию.
- Адаптация зрителя ограничена 60 к/с; 90/120 к/с — ручной
  экспериментальный выбор ведущего.
- Переиспользование одного кодирования между зрителями не гарантируется:
  каждый PeerConnection кодирует сам.
- Ducking и захват звука отдельного процесса не реализованы.
- Нативный видеодвижок (WGC/D3D11/Media Foundation) не реализован.
- На iOS Safari активный захват микрофона по-прежнему может ухудшать
  воспроизведение (ограничение WebKit, не обходится средствами страницы).
- Качество программного гейта/АРУ на реальных устройствах не измерялось.
