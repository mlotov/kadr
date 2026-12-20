/* Общие константы Kadr: качество, STUN, лимиты.
   Используются Desktop, Web Viewer и сервером сигнализации —
   одни и те же значения без дублирования. */

export const PROTOCOL_VERSION = 2;

/* Алфавит коротких идентификаторов комнат: без 0/O, 1/I/L, чтобы код
   было легко продиктовать и он не путался при чтении. 32^6 ≈ 1 млрд. */
export const ROOM_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_ID_LENGTH = 6;

/* Разрешения и частота кадров выбираются независимо друг от друга.
   height — целевая высота картинки. 4K (2160p) имеет смысл только если
   исходный экран реально это разрешение поддерживает: масштабирование
   вверх запрещено (см. sender.js / applyPeerQualityNow). */
export const RESOLUTIONS = Object.freeze([
  Object.freeze({ label: '360p',  height: 360 }),
  Object.freeze({ label: '480p',  height: 480 }),
  Object.freeze({ label: '540p',  height: 540 }),
  Object.freeze({ label: '720p',  height: 720 }),
  Object.freeze({ label: '900p',  height: 900 }),
  Object.freeze({ label: '1080p', height: 1080 }),
  Object.freeze({ label: '2K',    height: 1440 }),
  Object.freeze({ label: '4K',    height: 2160 }),
]);

/* Основные режимы частоты кадров. Экспериментальные (90/120) включаются
   только там, где весь путь реально их поддерживает: см. video/fps-capability.js. */
export const FPS_OPTIONS = Object.freeze([15, 24, 25, 30, 50, 60]);
export const EXPERIMENTAL_FPS_OPTIONS = Object.freeze([90, 120]);
export const ALL_FPS_OPTIONS = Object.freeze([...FPS_OPTIONS, ...EXPERIMENTAL_FPS_OPTIONS]);
export const DEFAULT_FPS = 30;

/* Потолок битрейта по высоте при 30 к/с. Для 60 к/с берётся множитель. */
export const BITRATE_BY_HEIGHT = Object.freeze({
  360: 900_000,
  480: 1_500_000,
  540: 2_200_000,
  720: 3_000_000,
  900: 5_000_000,
  1080: 6_000_000,
  1440: 10_000_000,
  2160: 18_000_000,
});

export const MIN_BITRATE = 200_000;
// Потолок профиля (автоматические таблицы и профили зрителей).
export const MAX_BITRATE = 30_000_000;
// Ручной лимит ведущего может быть выше — до 100 Мбит/с (LAN, расширенный режим).
export const MANUAL_MAX_BITRATE = 100_000_000;

/* Режимы контента: detail — документы и текст, balanced — универсальный,
   motion — видео и игры. В contentHint уходят detail/motion; balanced
   оставляет подсказку detail, но с деградацией maintain-framerate. */
export const CONTENT_HINTS = Object.freeze(['detail', 'balanced', 'motion']);
export const QUALITY_MODES = Object.freeze(['fixed', 'auto']);

export function fpsBitrateFactor(fps) {
  const f = Number(fps) || DEFAULT_FPS;
  if (f >= 120) return 2.4;
  if (f >= 90) return 2.0;
  if (f >= 60) return 1.5;
  if (f >= 50) return 1.35;
  if (f >= 30) return 1;
  if (f >= 25) return 0.9;
  if (f >= 24) return 0.9;
  return 0.7;
}

/* Потолок битрейта для сочетания «разрешение + FPS». */
export function bitrateFor(height, fps = DEFAULT_FPS) {
  const base = BITRATE_BY_HEIGHT[height] || 3_000_000;
  return Math.round((base * fpsBitrateFactor(fps)) / 1000) * 1000;
}

/* Профили по умолчанию (разрешение + 30 к/с) — для совместимости со
   старыми вызовами qualityByHeight / qualityForMaxHeight / labelForHeight.
   Порядок — от большего разрешения к меньшему. */
export const QUALITIES = Object.freeze(
  RESOLUTIONS.slice().reverse().map((r) => Object.freeze({
    label: r.label,
    height: r.height,
    bitrate: bitrateFor(r.height, DEFAULT_FPS),
    fps: DEFAULT_FPS,
  })),
);

/* Проверенный профиль: разрешение + FPS + битрейт + тип контента.
   Возвращает нормализованный объект или null, если вход не по схеме. */
export function normalizeProfile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const height = Number(input.height);
  const res = RESOLUTIONS.find((r) => r.height === height);
  if (!res) return null;
  const fps = Number(input.fps);
  if (!ALL_FPS_OPTIONS.includes(fps)) return null;
  let bitrate = Number(input.bitrate);
  if (!Number.isFinite(bitrate) || bitrate <= 0) bitrate = bitrateFor(height, fps);
  bitrate = Math.max(MIN_BITRATE, Math.min(MANUAL_MAX_BITRATE, Math.round(bitrate)));
  const contentHint = input.contentHint === 'motion' ? 'motion'
    : (input.contentHint === 'balanced' ? 'balanced' : 'detail');
  return { height, fps, bitrate, contentHint };
}

/* Публичные STUN-серверы. Видео идёт напрямую (P2P), TURN не обязателен.
   Несколько серверов: если один недоступен (VPN, провайдер), сработают
   остальные. */
export const DEFAULT_STUN = Object.freeze([
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun1.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun2.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:global.stun.twilio.com:3478' }),
]);

/* Аудио: голос — opus 64 кбит/с, звук экрана — до 128 кбит/с. */
export const VOICE_BITRATE = 64_000;
export const SCREEN_AUDIO_MAX_BITRATE = 128_000;

/* Лимиты бесплатного тарифа и защиты от злоупотреблений.
   Значения можно переопределить переменными окружения Worker (см. wrangler.toml). */
export const LIMITS = Object.freeze({
  /* Комнаты */
  maxRoomsPerDay: 300,          // глобальный дневной лимит создания комнат
  maxConcurrentRooms: 50,       // одновременно активных комнат
  roomTtlSeconds: 4 * 60 * 60,  // максимальное время жизни комнаты (4 ч)
  roomIdleSeconds: 15 * 60,     // комната без хозяина удаляется через 15 мин
  hostGraceSeconds: 90,         // сколько ждём возвращения хозяина после обрыва WS

  /* Зрители */
  defaultMaxViewers: 2,         // значение по умолчанию (настраивается)
  hardMaxViewers: 8,            // жёсткий потолок: P2P-нагрузка растёт с каждым зрителем

  /* Токены и доступ */
  minTokenLength: 16,
  maxTokenLength: 96,
  accessTokenTtlSeconds: 10 * 60, // временный токен зрителя на подключение/переподключение

  /* Защита от подбора */
  maxFailedJoinsPerMinute: 12,  // неудачных попыток входа на комнату в минуту
  joinLockSeconds: 60,          // блокировка после превышения
  maxFailedJoinsPerIpPerMinute: 30,
  ipLockSeconds: 120,

  /* Сигнализация */
  maxMessageBytes: 80 * 1024,   // максимальный размер одного сообщения
  maxSdpLength: 64 * 1024,
  maxIceCandidateLength: 1024,
  maxSignalingMessagesPerMinute: 300,
  maxControlBytes: 4096,
  maxViewerNameLength: 48,
});

/* Коды ошибок сигнализации. Клиенты показывают понятный текст по коду. */
export const ERROR_CODES = Object.freeze({
  BAD_REQUEST: 'bad-request',
  INVALID_ROOM: 'invalid-room',
  ROOM_NOT_FOUND: 'room-not-found',
  ROOM_CLOSED: 'room-closed',
  ROOM_EXPIRED: 'room-expired',
  INVALID_INVITE: 'invalid-invite',
  INVITE_REVOKED: 'invite-revoked',
  UNAUTHORIZED: 'unauthorized',
  ROOM_FULL: 'room-full',
  RATE_LIMITED: 'rate-limited',
  CAPACITY: 'capacity',
  MESSAGE_TOO_LARGE: 'message-too-large',
  TOO_FAST: 'too-fast',
  VIEWER_OFFLINE: 'viewer-offline',
  HOST_OFFLINE: 'host-offline',
  INTERNAL: 'internal',
});

export const ERROR_MESSAGES = Object.freeze({
  'bad-request': 'Некорректный запрос.',
  'invalid-room': 'Неверный идентификатор комнаты.',
  'room-not-found': 'Комната не найдена или уже закрыта.',
  'room-closed': 'Трансляция завершена.',
  'room-expired': 'Срок действия комнаты истёк.',
  'invalid-invite': 'Приглашение недействительно. Попросите новую ссылку.',
  'invite-revoked': 'Приглашение отозвано. Попросите новую ссылку.',
  unauthorized: 'Нет доступа к комнате.',
  'room-full': 'Комната заполнена: достигнут лимит зрителей.',
  'rate-limited': 'Слишком много попыток. Подождите немного и попробуйте снова.',
  capacity: 'Сервер временно недоступен: исчерпан бесплатный лимит комнат. Попробуйте позже.',
  'message-too-large': 'Сообщение слишком большое.',
  'too-fast': 'Слишком много сообщений. Подождите секунду.',
  'viewer-offline': 'Зритель не в сети.',
  'host-offline': 'Отправитель не в сети.',
  internal: 'Внутренняя ошибка сервера.',
});

export function qualityByHeight(height) {
  return QUALITIES.find((q) => q.height === height) || null;
}

export function labelForHeight(height) {
  const q = QUALITIES.find((x) => x.height <= height) || QUALITIES[QUALITIES.length - 1];
  return q.label;
}

export function qualityForMaxHeight(maxHeight) {
  for (const q of QUALITIES) {
    if (q.height <= maxHeight) return q;
  }
  return QUALITIES[QUALITIES.length - 1];
}

export function resolutionLabel(height) {
  const r = RESOLUTIONS.find((x) => x.height === height);
  return r ? r.label : `${height}p`;
}
