/* Общие константы Screen Share: качество, STUN, лимиты.
   Используются Desktop, Web Viewer и сервером сигнализации —
   одни и те же значения без дублирования. */

export const PROTOCOL_VERSION = 1;

/* Алфавит коротких идентификаторов комнат: без 0/O, 1/I/L, чтобы код
   было легко продиктовать и он не путался при чтении. 32^6 ≈ 1 млрд. */
export const ROOM_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_ID_LENGTH = 6;

/* Профили качества. height — целевая высота картинки, bitrate — потолок
   скорости видео в битах/с, fps — целевая частота кадров. */
export const QUALITIES = Object.freeze([
  Object.freeze({ label: '2K',    height: 1440, bitrate: 10_000_000, fps: 60 }),
  Object.freeze({ label: '1080p', height: 1080, bitrate: 6_000_000,  fps: 60 }),
  Object.freeze({ label: '720p',  height: 720,  bitrate: 3_000_000,  fps: 30 }),
  Object.freeze({ label: '480p',  height: 480,  bitrate: 1_500_000,  fps: 30 }),
  Object.freeze({ label: '360p',  height: 360,  bitrate: 900_000,    fps: 30 }),
  Object.freeze({ label: '144p',  height: 144,  bitrate: 350_000,    fps: 15 }),
]);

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
  'unauthorized': 'Нет доступа к комнате.',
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
