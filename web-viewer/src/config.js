/* Настройки Web Viewer.
   SIGNALING_URL подставляется при сборке скриптом scripts/build-web.mjs
   из переменной окружения SS_SIGNALING_URL. Для локальной отладки
   можно передать ?server=http://127.0.0.1:8787 в адресе страницы. */
export const CONFIG = {
  signalingBaseUrl: '__SIGNALING_URL__',
  appVersion: '__APP_VERSION__',
};
