/* Локальные настройки Desktop-приложения (localStorage).
   Секреты (hostToken, inviteToken) здесь не хранятся: они живут только
   в памяти на время трансляции.

   Схема и нормализация — в shared/settings/desktop-settings.js, чтобы их
   можно было тестировать вне браузера. */

import { normalizeBaseUrl } from '../shared/protocol/invite.js';
import { normalizeSignalingBase } from '../shared/protocol/signaling.js';
import {
  SETTINGS_KEY, defaultSettings as sharedDefaults, normalizeStoredSettings, serializeSettings,
} from '../shared/settings/desktop-settings.js';

function cleanUrl(configValue) {
  return configValue && !configValue.includes('__') ? configValue : '';
}

export function defaultSettings(buildConfig) {
  const base = sharedDefaults({
    signalingBaseUrl: cleanUrl(buildConfig.signalingBaseUrl),
    viewerBaseUrl: cleanUrl(buildConfig.viewerBaseUrl),
  });
  return base;
}

export function loadSettings(buildConfig) {
  const base = defaultSettings(buildConfig);
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null'); } catch { raw = null; }
  const out = normalizeStoredSettings(raw, base);
  if (raw && typeof raw === 'object') {
    if (typeof raw.signalingBaseUrl === 'string') {
      // Пустая строка — осознанный выбор пользователя (адрес не задан).
      out.signalingBaseUrl = normalizeSignalingBase(raw.signalingBaseUrl);
    }
    if (typeof raw.viewerBaseUrl === 'string') {
      out.viewerBaseUrl = normalizeBaseUrl(raw.viewerBaseUrl);
    }
  }
  return out;
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      ...serializeSettings(settings),
      signalingBaseUrl: normalizeSignalingBase(settings.signalingBaseUrl) || settings.signalingBaseUrl || '',
      viewerBaseUrl: normalizeBaseUrl(settings.viewerBaseUrl) || settings.viewerBaseUrl || '',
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
