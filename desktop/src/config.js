/* Значения по умолчанию, подставляемые при сборке (scripts/build-desktop.mjs).
   Пустые строки означают, что адреса нужно указать в настройках приложения
   (они хранятся локально и в исходники не попадают). */
export const BUILD_CONFIG = {
  signalingBaseUrl: '__SIGNALING_URL__',
  viewerBaseUrl: '__VIEWER_URL__',
  appVersion: '__APP_VERSION__',
  repo: '__REPO__',
};
