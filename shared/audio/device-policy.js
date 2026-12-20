/* Предупреждение зрителю о влиянии микрофона на звук трансляции.

   Основано на открытых отчётах WebKit (311451, 326286) и Chromium
   (режим связи при Bluetooth-микрофоне). Текст описывает ограничение
   платформы, а не утверждает, что переключение уже произошло. */

export function detectMobilePlatform(userAgent = '', maxTouchPoints = 0) {
  const ua = String(userAgent || '');
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  // iPadOS 13+ может представляться как Macintosh с сенсорным экраном.
  if (/Macintosh/i.test(ua) && Number(maxTouchPoints) > 1) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return '';
}

export function micDegradationNote(platform) {
  if (platform === 'ios') {
    return 'На iPhone и iPad при включённом микрофоне звук трансляции может стать моно, тише или с треском — это ограничение браузера. Если звук ухудшился, выключите микрофон или наденьте наушники.';
  }
  if (platform === 'android') {
    return 'На Android при включённом микрофоне звук может измениться: при микрофоне Bluetooth-наушников воспроизведение часто переключается в режим телефонного разговора. Для лучшего звука используйте микрофон телефона или отдельный USB-микрофон.';
  }
  return '';
}
