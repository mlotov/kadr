#!/usr/bin/env node
/* Сборка Web Viewer в web-viewer/dist/ для Cloudflare Pages.
   Переменные окружения:
     SS_SIGNALING_URL — адрес сервера сигнализации (https://...workers.dev)
     SS_APP_VERSION   — версия для диагностики (необязательно) */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ROOT, copyShared, copyTree, env, fillPlaceholders, findPlaceholders, formatBytes, listFiles, resetDir,
} from './build-common.mjs';

const appDir = join(ROOT, 'web-viewer');
const dist = join(appDir, 'dist');

const signaling = env('SS_SIGNALING_URL').trim().replace(/\/+$/, '');
if (signaling && !/^https?:\/\/[^\s]+$/i.test(signaling)) {
  console.error(`SS_SIGNALING_URL должен начинаться с https:// (получено: ${signaling})`);
  process.exit(1);
}
if (signaling && signaling.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(signaling)) {
  console.error('SS_SIGNALING_URL для публичного сайта должен использовать https:// (http:// допустим только для localhost).');
  process.exit(1);
}

const version = env('SS_APP_VERSION', readJson(join(ROOT, 'package.json')).version || '3.0.0');
const repo = env('SS_REPO', 'mlotov/screen_share');

resetDir(dist);

copyTree(join(appDir, 'styles'), join(dist, 'styles'));
copyTree(join(appDir, 'src'), join(dist, 'src'));
copyTree(join(appDir, 'public'), dist);
for (const name of ['index.html', 'manifest.webmanifest']) {
  copyTree(join(appDir, name), join(dist, name));
}
copyShared(dist);

fillPlaceholders(join(dist, 'src', 'config.js'), {
  SIGNALING_URL: signaling,
  APP_VERSION: version,
  REPO: repo,
});
// index.html не содержит плейсхолдеров, но версию в манифесте подставим.
fillPlaceholders(join(dist, 'manifest.webmanifest'), { APP_VERSION: version });

if (!signaling) {
  console.warn('! SS_SIGNALING_URL не задан: сайт соберётся, но при открытии сообщит «Сервер не настроен».');
}

const leftovers = findPlaceholders(dist);
if (leftovers.length) {
  console.error('В сборке остались незаполненные плейсхолдеры:\n  ' + leftovers.join('\n  '));
  process.exit(1);
}

let total = 0;
const files = listFiles(dist);
for (const f of files) total += readFileSync(f).length;
console.log(`web-viewer/dist готов: ${files.length} файлов, ${formatBytes(total)}`);
console.log(`  сервер сигнализации: ${signaling || '(не задан — укажите в настройках сборки)'}`);

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
}

if (existsSync(join(dist, '_redirects'))) console.log('  SPA-маршрутизация: _redirects на месте');
