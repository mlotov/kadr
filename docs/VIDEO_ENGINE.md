# Видеодвижок КАДР 4.0.0

## Текущий движок

WebRTC из WebView2 (Chromium): `getDisplayMedia` → MediaStreamTrack →
RTCPeerConnection на каждого зрителя. Кодирование выполняет браузерный
стек; аппаратное ускорение зависит от WebView2 и драйвера и не
объявляется подтверждённым без данных.

## Управление качеством

Каждый зритель имеет свой RTCRtpSender. Профиль (высота, FPS, битрейт,
contentHint) применяется через `setParameters`, включая
`scaleResolutionDownBy`. Общая видеодорожка не меняется.

Потолок соединения — `peerIndependentCap()`: собственный
`availableOutgoingBitrate` минус реально передаваемое аудио, с запасом
15%. Минимум оценок по зрителям НЕ используется как канал ведущего.

Общий лимит ведущего (`totalUplinkBps`) вводится только если он задан
вручную или видна устойчивая перегрузка у всех соединений. Тогда бюджет
делится weighted max-min fairness (`allocateFairShares`).

## Адаптация

`AdaptiveQualityController` (`shared/protocol/adaptive.js`):
скользящие серии плохих и хороших замеров, минимальные интервалы между
переключениями, отдельные `initialFps`, `deviceMaxFps`, `sourceMaxFps`,
состояния STARTING/STABLE/PROBING/NETWORK_LIMITED/ENCODER_LIMITED/
DECODER_LIMITED/RECOVERING/SOURCE_STATIC/MANUAL и журнал решений.

Статичный источник не считается проблемой: при `contentStatic` и
исправной сети качество не снижается.

## Что не реализовано

- Отдельные пресеты «Игры», «Кино», «Рабочий стол», «Экономный»,
  «Локальная сеть» (есть тип контента и ручные параметры).
- Разрешения 540p, 900p и ультраширокие.
- 90/120 к/с.
- Codec Manager с выбором AV1/VP9/HEVC по возможностям и питанию.
- Нативный движок: WGC/DXGI → D3D11 → Media Foundation/NVENC/QSV/AMF.
  Требует отдельного транспорта: `replaceTrack()` принимает только
  MediaStreamTrack, готовый H.264-поток в него не передать.
- Измерения SSIM/PSNR/VMAF не проводились.
