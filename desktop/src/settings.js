/* Локальные настройки Desktop-приложения (localStorage).
   Секреты (hostToken, inviteToken) здесь не хранятся: они живут только
   в памяти на время трансляции. */

import { QUALITIES } from '../shared/constants/index.js';
import { normalizeBaseUrl } from '../shared/protocol/invite.js';
import { normalizeSignalingBase } from '../shared/protocol/signaling.js';

const KEY = 'ss-desktop-settings-v2';

function cleanUrl(configValue) {
  return configValue && !configValue.includes('__') ? configValue : '';
}

export function defaultSettings(buildConfig) {
  return {
    signalingBaseUrl: cleanUrl(buildConfig.signalingBaseUrl),
    viewerBaseUrl: cleanUrl(buildConfig.viewerBaseUrl),
    roomName: '',
    qualityHeight: 1080,
    fpsCap: 60,
    maxViewers: 2,
    micEnabled: true,
    micDeviceId: '',
    systemAudio: true,
    viewerMicEnabled: true,
    sourceId: '',
  };
}

export function loadSettings(buildConfig) {
  const base = defaultSettings(buildConfig);
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { raw = null; }
  if (!raw || typeof raw !== 'object') return base;
  const out = { ...base };
  if (typeof raw.signalingBaseUrl === 'string') {
    const n = normalizeSignalingBase(raw.signalingBaseUrl);
    // Пустая строка — осознанный выбор пользователя (адрес не задан).
    out.signalingBaseUrl = n;
  }
  if (typeof raw.viewerBaseUrl === 'string') {
    out.viewerBaseUrl = normalizeBaseUrl(raw.viewerBaseUrl);
  }
  if (typeof raw.roomName === 'string') out.roomName = raw.roomName.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 48);
  if (QUALITIES.some((q) => q.height === raw.qualityHeight)) out.qualityHeight = raw.qualityHeight;
  if ([15, 24, 30, 60].includes(raw.fpsCap)) out.fpsCap = raw.fpsCap;
  if (Number.isFinite(raw.maxViewers)) out.maxViewers = Math.max(1, Math.min(4, Math.floor(raw.maxViewers)));
  if (typeof raw.micEnabled === 'boolean') out.micEnabled = raw.micEnabled;
  if (typeof raw.micDeviceId === 'string') out.micDeviceId = raw.micDeviceId.slice(0, 200);
  if (typeof raw.systemAudio === 'boolean') out.systemAudio = raw.systemAudio;
  if (typeof raw.viewerMicEnabled === 'boolean') out.viewerMicEnabled = raw.viewerMicEnabled;
  if (typeof raw.sourceId === 'string') out.sourceId = raw.sourceId.slice(0, 200);
  return out;
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify({
      signalingBaseUrl: normalizeSignalingBase(settings.signalingBaseUrl) || settings.signalingBaseUrl || '',
      viewerBaseUrl: normalizeBaseUrl(settings.viewerBaseUrl) || settings.viewerBaseUrl || '',
      roomName: settings.roomName || '',
      qualityHeight: settings.qualityHeight,
      fpsCap: settings.fpsCap,
      maxViewers: settings.maxViewers,
      micEnabled: !!settings.micEnabled,
      micDeviceId: settings.micDeviceId || '',
      systemAudio: !!settings.systemAudio,
      viewerMicEnabled: settings.viewerMicEnabled !== false,
      sourceId: settings.sourceId || '',
    }));
    return true;
  } catch {
    return false;
  }
}

/* Проверка адресов перед началом трансляции. Возвращает текст ошибки
   или пустую строку. */
export function validateSettings(settings) {
  const sig = normalizeSignalingBase(settings.signalingBaseUrl);
  if (!sig) return 'Укажите адрес сервера сигнализации в настройках (например, https://screen-share-signaling.ваш-поддомен.workers.dev).';
  const viewer = normalizeBaseUrl(settings.viewerBaseUrl);
  if (!viewer) return 'Укажите адрес сайта просмотра в настройках (например, https://screen-share.pages.dev) — из него строится ссылка-приглашение.';
  return '';
}
