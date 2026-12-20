/* Схема локальных настроек Desktop: значения по умолчанию, нормализация
   и разбор сохранённого. Чистые функции — без localStorage, чтобы их
   можно было тестировать вне браузера. */

import { RESOLUTIONS, ALL_FPS_OPTIONS, QUALITY_MODES, CONTENT_HINTS } from '../constants/index.js';
import { isPresetId } from '../video/presets.js';
import { normalizeCodecChoice } from '../video/codec-manager.js';

export const SETTINGS_KEY = 'ss-desktop-settings-v3';

export function defaultSettings(buildConfig = {}) {
  return {
    signalingBaseUrl: buildConfig.signalingBaseUrl || '',
    viewerBaseUrl: buildConfig.viewerBaseUrl || '',
    roomName: '',
    preset: 'auto',               // готовый профиль качества
    qualityHeight: 1080,
    fpsCap: 30,
    qualityMode: 'auto',          // 'fixed' | 'auto'
    allowViewerQuality: true,
    contentHint: 'detail',        // 'detail' | 'motion'
    videoCodec: 'auto',           // 'auto' | 'h264' | 'vp8' | 'vp9' | 'av1' | 'hevc'
    maxBitrate: 0,                // 0 = по профилю
    maxViewers: 2,
    micEnabled: true,
    micDeviceId: '',
    noiseSuppression: true,
    echoCancellation: true,
    autoGainControl: true,
    systemAudio: true,
    screenAudioVolume: 1,          // громкость системного звука для зрителей
    screenAudioMuted: false,
    micVolume: 1,                  // громкость микрофона для зрителей
    micMuted: false,
    viewerMicEnabled: true,       // ведущий по умолчанию принимает микрофон зрителя
    sourceId: '',
  };
}

/* Разбор сохранённого объекта. Всё, что не по схеме, заменяется
   значением по умолчанию. */
export function normalizeStoredSettings(raw, base) {
  const out = { ...base };
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.roomName === 'string') out.roomName = raw.roomName.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 48);
  if (isPresetId(raw.preset)) out.preset = raw.preset;
  if (RESOLUTIONS.some((q) => q.height === raw.qualityHeight)) out.qualityHeight = raw.qualityHeight;
  if (ALL_FPS_OPTIONS.includes(raw.fpsCap)) out.fpsCap = raw.fpsCap;
  if (QUALITY_MODES.includes(raw.qualityMode)) out.qualityMode = raw.qualityMode;
  if (typeof raw.allowViewerQuality === 'boolean') out.allowViewerQuality = raw.allowViewerQuality;
  if (CONTENT_HINTS.includes(raw.contentHint)) out.contentHint = raw.contentHint;
  out.videoCodec = normalizeCodecChoice(raw.videoCodec);
  // Ручной лимит допускает до 100 Мбит/с (LAN, локальные сети).
  if (Number.isFinite(raw.maxBitrate)) out.maxBitrate = Math.max(0, Math.min(100_000_000, Math.round(raw.maxBitrate)));
  if (Number.isFinite(raw.maxViewers)) out.maxViewers = Math.max(1, Math.min(4, Math.floor(raw.maxViewers)));
  if (typeof raw.micEnabled === 'boolean') out.micEnabled = raw.micEnabled;
  if (typeof raw.micDeviceId === 'string') out.micDeviceId = raw.micDeviceId.slice(0, 200);
  if (typeof raw.noiseSuppression === 'boolean') out.noiseSuppression = raw.noiseSuppression;
  if (typeof raw.echoCancellation === 'boolean') out.echoCancellation = raw.echoCancellation;
  if (typeof raw.autoGainControl === 'boolean') out.autoGainControl = raw.autoGainControl;
  if (typeof raw.systemAudio === 'boolean') out.systemAudio = raw.systemAudio;
  if (Number.isFinite(raw.screenAudioVolume)) out.screenAudioVolume = Math.max(0, Math.min(1, Number(raw.screenAudioVolume)));
  if (typeof raw.screenAudioMuted === 'boolean') out.screenAudioMuted = raw.screenAudioMuted;
  if (Number.isFinite(raw.micVolume)) out.micVolume = Math.max(0, Math.min(1, Number(raw.micVolume)));
  if (typeof raw.micMuted === 'boolean') out.micMuted = raw.micMuted;
  if (typeof raw.viewerMicEnabled === 'boolean') out.viewerMicEnabled = raw.viewerMicEnabled;
  if (typeof raw.sourceId === 'string') out.sourceId = raw.sourceId.slice(0, 200);
  return out;
}

/* Объект для записи в localStorage. */
export function serializeSettings(settings) {
  return {
    roomName: settings.roomName || '',
    preset: isPresetId(settings.preset) ? settings.preset : 'auto',
    qualityHeight: settings.qualityHeight,
    fpsCap: settings.fpsCap,
    qualityMode: settings.qualityMode === 'fixed' ? 'fixed' : 'auto',
    allowViewerQuality: settings.allowViewerQuality !== false,
    contentHint: CONTENT_HINTS.includes(settings.contentHint) ? settings.contentHint : 'detail',
    videoCodec: normalizeCodecChoice(settings.videoCodec),
    maxBitrate: Number(settings.maxBitrate) || 0,
    maxViewers: settings.maxViewers,
    micEnabled: !!settings.micEnabled,
    micDeviceId: settings.micDeviceId || '',
    noiseSuppression: settings.noiseSuppression !== false,
    echoCancellation: settings.echoCancellation !== false,
    autoGainControl: settings.autoGainControl !== false,
    systemAudio: !!settings.systemAudio,
    screenAudioVolume: Number.isFinite(Number(settings.screenAudioVolume)) ? Math.max(0, Math.min(1, Number(settings.screenAudioVolume))) : 1,
    screenAudioMuted: settings.screenAudioMuted === true,
    micVolume: Number.isFinite(Number(settings.micVolume)) ? Math.max(0, Math.min(1, Number(settings.micVolume))) : 1,
    micMuted: settings.micMuted === true,
    viewerMicEnabled: settings.viewerMicEnabled !== false,
    sourceId: settings.sourceId || '',
  };
}
