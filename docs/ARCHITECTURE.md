# Архитектура КАДР 4.0.0

## Общая схема

```
Desktop (Tauri 2 + Rust + WebView2)          Web Viewer (браузер)
  захват экрана (getDisplayMedia)              приём RTCPeerConnection
  WASAPI process loopback (Rust)               DataChannel управление
  AudioWorklet + ring buffer                   адаптация качества
  RTCPeerConnection на каждого зрителя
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
| `desktop/src/sender.js` | HostSession: комната, сигнализация, PeerConnection, качество |
| `desktop/src/watch.js` | режим «Смотреть» в Desktop |
| `desktop/src/main.js` | интерфейс Desktop |
| `desktop/src/system-audio.js` | нативный системный звук (WASAPI → AudioWorklet) |
| `desktop/src-tauri/src/audio_loopback.rs` | захват системного звука в Rust |
| `web-viewer/src/viewer.js` | точка входа зрителя |
| `web-viewer/src/webrtc.js` | ViewerPeer: приём, статистика |
| `shared/protocol/adaptive.js` | адаптация качества с гистерезисом |
| `shared/protocol/control.js` | сообщения DataChannel |
| `shared/webrtc/outbound-budget.js` | бюджет исходящего видео |
| `shared/webrtc/stats.js` | расчёты по getStats() (v4.0.0) |
| `shared/units/bitrate.js` | единицы битрейта (v4.0.0) |
| `shared/constants/index.js` | разрешения, FPS, битрейты, STUN, лимиты |

## Качество видео в 4.0.0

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

## Звук

Системный звук: WASAPI process loopback в Rust (исключает WebView2 и его
AudioService) → PCM 16 бит / 48 кГц / стерео → Tauri Channel → AudioWorklet
→ кольцевой буфер с предбуфером и фейдами → MediaStreamTrack → Opus.

Микрофон: отдельный поток, обработка (шумоподавление, эхоподавление, АРУ)
применяется только к микрофону и никогда к системному звуку.

## Ограничения текущей реализации

- Адаптивный аудиобуфер и компенсация clock drift не реализованы:
  предбуфер фиксирован (80 мс), передискретизация есть.
- Переиспользование одного кодирования между зрителями не гарантируется:
  каждый PeerConnection кодирует сам.
- Нативный видеодвижок (WGC/D3D11/Media Foundation) не реализован.
