/* Общие шаги сборки статических фронтендов (Desktop и Web Viewer).
   Сборщика как такового нет: исходники — обычные ES-модули, поэтому
   сборка раскладывает файлы в dist/ и подставляет адреса из переменных
   окружения. */

import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function copyTree(from, to, { filter } = {}) {
  if (!existsSync(from)) return;
  cpSync(from, to, { recursive: true, filter });
}

export function resetDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

export function listFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/* Заменяет плейсхолдеры __NAME__ в текстовом файле. */
export function fillPlaceholders(file, values) {
  let text = readFileSync(file, 'utf8');
  for (const [key, value] of Object.entries(values)) {
    text = text.split(`__${key}__`).join(String(value ?? ''));
  }
  writeFileSync(file, text, 'utf8');
}

/* Проверяет, что ни один плейсхолдер не остался в dist. */
export function findPlaceholders(dir) {
  const found = [];
  for (const file of listFiles(dir)) {
    if (!/\.(js|html|json|css|webmanifest)$/i.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    const m = text.match(/__[A-Z][A-Z0-9_]+__/g);
    if (m) {
      // __TAURI__ и __TAURI_INTERNALS__ — глобальные объекты Tauri, а не плейсхолдеры сборки.
      const names = [...new Set(m)].filter((name) => !['__TAURI__', '__TAURI_INTERNALS__'].includes(name));
      if (names.length) found.push(`${file}: ${names.join(', ')}`);
    }
  }
  return found;
}

export function copyShared(distDir) {
  // Кодек, протокол, константы и приглашения — одни и те же файлы для
  // Desktop, Web Viewer и сервера сигнализации.
  copyTree(join(ROOT, 'shared'), join(distDir, 'shared'), {
    filter: (src) => !/[\\/](node_modules|tests?|\.DS_Store)([\\/]|$)/.test(src),
  });
}

export function env(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

export function formatBytes(n) {
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / 1024 / 1024).toFixed(2)} МБ`;
}
