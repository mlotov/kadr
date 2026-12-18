#!/usr/bin/env node
/* Сборка фронтенда Desktop в desktop/dist/ (его забирает Tauri:
   frontendDist = "../dist" в desktop/src-tauri/tauri.conf.json).
   Переменные окружения (обычно пустые — адреса задаются в настройках
   приложения, но для готового установщика их можно прописать заранее):
     SS_SIGNALING_URL — адрес сервера сигнализации по умолчанию
     SS_VIEWER_URL    — адрес сайта просмотра по умолчанию
     SS_APP_VERSION   — версия (по умолчанию из desktop/package.json) */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ROOT, copyShared, copyTree, env, fillPlaceholders, findPlaceholders, formatBytes, listFiles, resetDir,
} from './build-common.mjs';

const appDir = join(ROOT, 'desktop');
const dist = join(appDir, 'dist');

const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
const pkg = readJson(join(appDir, 'package.json'));
const version = env('SS_APP_VERSION', pkg.version || '3.0.0');
const signaling = env('SS_SIGNALING_URL').trim().replace(/\/+$/, '');
const viewer = env('SS_VIEWER_URL').trim().replace(/\/+$/, '');
const repo = env('SS_REPO', 'mlotov/screen_share');

for (const [name, value] of [['SS_SIGNALING_URL', signaling], ['SS_VIEWER_URL', viewer]]) {
  if (value && !/^https?:\/\/[^\s]+$/i.test(value)) {
    console.error(`${name} должен начинаться с https:// (получено: ${value})`);
    process.exit(1);
  }
}

resetDir(dist);
copyTree(join(appDir, 'index.html'), join(dist, 'index.html'));
copyTree(join(appDir, 'styles'), join(dist, 'styles'));
copyTree(join(appDir, 'src'), join(dist, 'src'));
copyTree(join(appDir, 'vendor'), join(dist, 'vendor'));
copyShared(dist);

// Режим «Смотреть» в Desktop использует тот же приёмник WebRTC и ту же
// клиентскую сигнализацию, что и Web Viewer, — копируем эти два модуля
// без изменений (их импорты ../shared/... разрешаются из dist/shared).
const peerDir = join(dist, 'viewer-peer');
copyTree(join(ROOT, 'web-viewer', 'src', 'webrtc.js'), join(peerDir, 'webrtc.js'));
copyTree(join(ROOT, 'web-viewer', 'src', 'signaling.js'), join(peerDir, 'signaling.js'));

fillPlaceholders(join(dist, 'src', 'config.js'), {
  SIGNALING_URL: signaling,
  VIEWER_URL: viewer,
  APP_VERSION: version,
  REPO: repo,
});

const leftovers = findPlaceholders(dist);
if (leftovers.length) {
  console.error('В сборке остались незаполненные плейсхолдеры:\n  ' + leftovers.join('\n  '));
  process.exit(1);
}

let total = 0;
const files = listFiles(dist);
for (const f of files) total += readFileSync(f).length;
console.log(`desktop/dist готов: ${files.length} файлов, ${formatBytes(total)}`);
console.log(`  сервер сигнализации по умолчанию: ${signaling || '(задаётся в настройках приложения)'}`);
console.log(`  сайт просмотра по умолчанию: ${viewer || '(задаётся в настройках приложения)'}`);
