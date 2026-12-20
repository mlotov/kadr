/* Управляющие сообщения DataChannel между отправителем и зрителем.
   Используются и Desktop, и Web Viewer. Всё, что пришло не по схеме,
   отбрасывается: размер, тип, лишние поля.

   Протокол v2: профиль качества передаётся целиком (разрешение, FPS,
   битрейт, тип контента), а не только высотой. Сообщения старого вида
   ({ type: 'quality', height }) по-прежнему разбираются — для них
   профиль собирается по умолчанию (30 к/с, битрейт по высоте). */

import { LIMITS, normalizeProfile, bitrateFor, DEFAULT_FPS, resolutionLabel } from '../constants/index.js';

export const CONTROL_TYPES = Object.freeze({
  QUALITY: 'quality',
  QUALITY_APPLIED: 'quality-applied',
  QUALITY_FAILED: 'quality-failed',
  MODE: 'mode',
  STREAM_ENDED: 'stream-ended',
  STREAM_PAUSED: 'stream-paused',
  STREAM_RESUMED: 'stream-resumed',
  HELLO: 'hello',
  STATS: 'stats',
  MIC_STATUS: 'mic-status',
});

/* Причины, по которым запрошенный профиль не достигнут. */
export const QUALITY_FAIL_REASONS = Object.freeze({
  UNSUPPORTED: 'unsupported',      // браузер не умеет индивидуальное масштабирование
  REJECTED: 'rejected',            // setParameters отклонён
  RESOLUTION: 'resolution',        // исходный экран меньше запрошенного
  FPS: 'fps',                      // кодировщик не держит выбранный FPS
  BITRATE: 'bitrate',              // не хватает исходящей пропускной способности
  DISABLED: 'disabled',            // ведущий запретил смену качества
  INVALID: 'invalid',              // профиль не прошёл проверку
});

export const QUALITY_FAIL_TEXT = Object.freeze({
  unsupported: 'браузер не умеет менять качество отдельного зрителя',
  rejected: 'браузер отклонил параметры кодировщика',
  resolution: 'исходный экран меньше запрошенного разрешения',
  fps: 'кодировщик не держит выбранную частоту кадров',
  bitrate: 'не хватает исходящей скорости',
  disabled: 'ведущий запретил менять качество',
  invalid: 'некорректный профиль',
});

/* Профиль из сообщения.

   Ошибка старой версии: если fps не передан ИЛИ равен 30, сообщение
   считалось legacy и теряло явные bitrate и contentHint. Теперь
   отсутствие fps отделено от значения 30: явный профиль (с fps, bitrate
   или contentHint) всегда нормализуется целиком. */
function profileOf(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const hasHeight = typeof msg.height === 'number' && Number.isFinite(msg.height);
  if (!hasHeight) return normalizeProfile(msg);
  const hasFps = msg.fps !== undefined && msg.fps !== null && msg.fps !== '';
  const hasBitrate = Number.isFinite(Number(msg.bitrate)) && Number(msg.bitrate) > 0;
  const hasHint = msg.contentHint !== undefined && msg.contentHint !== null;
  if (hasFps || hasBitrate || hasHint) return normalizeProfile(msg);
  // Старый формат: только height — подставляем значения по умолчанию.
  return normalizeProfile({
    height: msg.height,
    fps: DEFAULT_FPS,
    bitrate: bitrateFor(msg.height, DEFAULT_FPS),
    contentHint: 'detail',
  });
}

export function buildQualityRequest(profile) {
  const p = normalizeProfile(typeof profile === 'number' ? { height: profile, fps: DEFAULT_FPS } : profile);
  if (!p) return { type: CONTROL_TYPES.QUALITY, height: Number(profile) || 0 };
  return {
    type: CONTROL_TYPES.QUALITY,
    height: p.height,
    fps: p.fps,
    bitrate: p.bitrate,
    contentHint: p.contentHint,
  };
}

/* stage: 'params' — браузер принял параметры; 'measured' — статистика
   кодировщика подтвердила фактическое качество. */
export function buildQualityApplied(profile, { stage = 'params', actual = null, label = '' } = {}) {
  const p = normalizeProfile(typeof profile === 'number' ? { height: profile, fps: DEFAULT_FPS } : profile);
  const height = p ? p.height : Number(profile) || 0;
  const msg = {
    type: CONTROL_TYPES.QUALITY_APPLIED,
    height,
    fps: p ? p.fps : DEFAULT_FPS,
    stage: stage === 'measured' ? 'measured' : 'params',
    label: String(label || resolutionLabel(height)).slice(0, 16),
  };
  if (actual && typeof actual === 'object') {
    msg.actual = {
      width: Math.max(0, Math.round(Number(actual.width) || 0)),
      height: Math.max(0, Math.round(Number(actual.height) || 0)),
      fps: Math.max(0, Math.round(Number(actual.fps) || 0)),
      bitrate: Math.max(0, Math.round(Number(actual.bitrate) || 0)),
    };
  }
  return msg;
}

export function buildQualityFailed(profile, reason = 'rejected', label = '') {
  const p = normalizeProfile(typeof profile === 'number' ? { height: profile, fps: DEFAULT_FPS } : profile);
  const height = p ? p.height : Number(profile) || 0;
  const code = Object.prototype.hasOwnProperty.call(QUALITY_FAIL_TEXT, reason) ? reason : 'rejected';
  return {
    type: CONTROL_TYPES.QUALITY_FAILED,
    height,
    fps: p ? p.fps : DEFAULT_FPS,
    reason: code,
    label: String(label || resolutionLabel(height)).slice(0, 16),
  };
}

/* Режим управления качеством: ведущий сообщает зрителям, фиксированное
   качество или автоматическое, разрешено ли зрителю менять профиль и
   каковы возможности источника (максимальные разрешение и FPS). */
export function buildModeMessage({
  mode = 'auto', allowViewerQuality = true, allowViewerMic = false, profile = null,
  sourceMaxHeight = 0, sourceMaxFps = 0,
} = {}) {
  const msg = {
    type: CONTROL_TYPES.MODE,
    mode: mode === 'fixed' ? 'fixed' : 'auto',
    allowViewerQuality: allowViewerQuality !== false,
    allowViewerMic: allowViewerMic === true,
  };
  const p = normalizeProfile(profile);
  if (p) {
    msg.height = p.height;
    msg.fps = p.fps;
    msg.bitrate = p.bitrate;
    msg.contentHint = p.contentHint;
  }
  const srcH = Number(sourceMaxHeight);
  if (Number.isFinite(srcH) && srcH > 0) msg.sourceMaxHeight = Math.round(srcH);
  const srcF = Number(sourceMaxFps);
  if (Number.isFinite(srcF) && srcF > 0) msg.sourceMaxFps = Math.round(srcF);
  return msg;
}

export function buildStreamEnded() {
  return { type: CONTROL_TYPES.STREAM_ENDED };
}

/* Пауза: ведущий перестаёт отправлять экран (replaceTrack(null)),
   зритель показывает нейтральную заставку и не хранит последний кадр. */
export function buildStreamPaused() {
  return { type: CONTROL_TYPES.STREAM_PAUSED };
}

export function buildStreamResumed() {
  return { type: CONTROL_TYPES.STREAM_RESUMED };
}

export function buildHello(role, version) {
  return { type: CONTROL_TYPES.HELLO, role: role === 'host' ? 'host' : 'viewer', version: Number(version) || 0 };
}

/* Подтверждение от ведущего, что его приёмник реально получает байты
   микрофона зрителя. Зритель показывает «микрофон передаётся» только
   после такого подтверждения (а не сразу после replaceTrack). */
export function buildMicStatus({ live = false, bytes = 0 } = {}) {
  return {
    type: CONTROL_TYPES.MIC_STATUS,
    live: live === true,
    bytes: Math.max(0, Math.round(Number(bytes) || 0)),
  };
}

/* Разбор входящего сообщения DataChannel. data — строка (может прийти
   и ArrayBuffer, но мы всегда шлём JSON-текст). */
export function parseControlMessage(data) {
  if (typeof data !== 'string' || data.length === 0 || data.length > LIMITS.maxControlBytes) return null;
  let msg;
  try { msg = JSON.parse(data); } catch { return null; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return null;
  switch (msg.type) {
    case CONTROL_TYPES.QUALITY: {
      if (typeof msg.height !== 'number' || !Number.isFinite(msg.height)) return null;
      const profile = profileOf(msg);
      if (!profile) return null;
      return { type: CONTROL_TYPES.QUALITY, height: profile.height, profile };
    }
    case CONTROL_TYPES.QUALITY_APPLIED:
    case CONTROL_TYPES.QUALITY_FAILED: {
      const height = Number(msg.height);
      if (!Number.isFinite(height)) return null;
      const out = {
        type: msg.type,
        height,
        fps: Number(msg.fps) || DEFAULT_FPS,
        label: String(msg.label || '').slice(0, 16),
      };
      if (msg.type === CONTROL_TYPES.QUALITY_APPLIED) {
        out.stage = msg.stage === 'measured' ? 'measured' : 'params';
        if (msg.actual && typeof msg.actual === 'object') {
          out.actual = {
            width: Math.max(0, Math.round(Number(msg.actual.width) || 0)),
            height: Math.max(0, Math.round(Number(msg.actual.height) || 0)),
            fps: Math.max(0, Math.round(Number(msg.actual.fps) || 0)),
            bitrate: Math.max(0, Math.round(Number(msg.actual.bitrate) || 0)),
          };
        }
      } else {
        out.reason = Object.prototype.hasOwnProperty.call(QUALITY_FAIL_TEXT, msg.reason) ? msg.reason : 'rejected';
      }
      return out;
    }
    case CONTROL_TYPES.MODE: {
      const out = {
        type: CONTROL_TYPES.MODE,
        mode: msg.mode === 'fixed' ? 'fixed' : 'auto',
        allowViewerQuality: msg.allowViewerQuality !== false,
        allowViewerMic: msg.allowViewerMic === true,
      };
      const profile = profileOf(msg);
      if (profile) out.profile = profile;
      const srcH = Number(msg.sourceMaxHeight);
      if (Number.isFinite(srcH) && srcH > 0) out.sourceMaxHeight = Math.round(srcH);
      const srcF = Number(msg.sourceMaxFps);
      if (Number.isFinite(srcF) && srcF > 0) out.sourceMaxFps = Math.round(srcF);
      return out;
    }
    case CONTROL_TYPES.STREAM_ENDED:
      return { type: CONTROL_TYPES.STREAM_ENDED };
    case CONTROL_TYPES.STREAM_PAUSED:
      return { type: CONTROL_TYPES.STREAM_PAUSED };
    case CONTROL_TYPES.STREAM_RESUMED:
      return { type: CONTROL_TYPES.STREAM_RESUMED };
    case CONTROL_TYPES.HELLO: {
      const role = msg.role === 'host' ? 'host' : 'viewer';
      return { type: CONTROL_TYPES.HELLO, role, version: Number(msg.version) || 0 };
    }
    case CONTROL_TYPES.STATS:
      if (typeof msg.bitrate !== 'number' || typeof msg.fps !== 'number') return null;
      return {
        type: CONTROL_TYPES.STATS,
        bitrate: Math.max(0, msg.bitrate),
        fps: Math.max(0, msg.fps),
        rtt: Number(msg.rtt) || 0,
        loss: Number(msg.loss) || 0,
      };
    case CONTROL_TYPES.MIC_STATUS:
      if (typeof msg.live !== 'boolean') return null;
      return {
        type: CONTROL_TYPES.MIC_STATUS,
        live: msg.live,
        bytes: Math.max(0, Math.round(Number(msg.bytes) || 0)),
      };
    default:
      return null;
  }
}
