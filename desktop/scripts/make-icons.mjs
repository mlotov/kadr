#!/usr/bin/env node
/* Генератор иконок Desktop-приложения (PNG + ICO) без внешних зависимостей.
   Рисуем знак Screen Share: скруглённый квадрат с градиентом и монитор.
   Запуск: node desktop/scripts/make-icons.mjs */

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'src-tauri', 'icons');
mkdirSync(outDir, { recursive: true });

/* ---------- Мини-растеризатор (RGBA, 4× суперсэмплинг) ---------- */

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function mix(a, b, t) { return a + (b - a) * clamp01(t); }

/* Расстояние до скруглённого прямоугольника (отрицательное — внутри). */
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(qx, qy), 0) - r;
}

function drawIcon(size) {
  const SS = 4; // суперсэмплинг
  const out = new Uint8ClampedArray(size * size * 4);
  const s = size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = (x + (sx + 0.5) / SS) / s; // 0..1
          const py = (y + (sy + 0.5) / SS) / s;
          const c = shade(px, py);
          r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3];
        }
      }
      const n = SS * SS;
      const alpha = a / n;
      const i = (y * size + x) * 4;
      if (alpha > 0.0001) {
        out[i] = Math.round(r / a);
        out[i + 1] = Math.round(g / a);
        out[i + 2] = Math.round(b / a);
        out[i + 3] = Math.round(alpha * 255);
      }
    }
  }
  return out;
}

/* Цвет точки в единичном квадрате: [r,g,b,alpha]. */
function shade(px, py) {
  // Фон: скруглённый квадрат с отступом 4% и градиентом indigo → teal.
  const d = sdRoundRect(px, py, 0.5, 0.5, 0.46, 0.46, 0.21);
  if (d > 0.004) return [0, 0, 0, 0];
  const bgA = clamp01(0.5 - d / 0.008);
  const t = clamp01((px * 0.55 + py * 0.75 - 0.12) / 1.0);
  let R = mix(0x6c, 0x3f, t), G = mix(0x8c, 0xd6, t), B = mix(0xff, 0xc1, t);
  // Лёгкий блик сверху.
  const gloss = Math.max(0, 1 - py * 2.2) * 0.10;
  R += 255 * gloss; G += 255 * gloss; B += 255 * gloss;

  // Монитор: контур экрана.
  const scr = sdRoundRect(px, py, 0.5, 0.45, 0.27, 0.185, 0.045);
  const stroke = 0.036;
  const ringA = clamp01(0.5 - (Math.abs(scr + stroke * 0.5) - stroke * 0.5) / 0.008);
  // Подставка: ножка и основание.
  const leg = sdRoundRect(px, py, 0.5, 0.685, 0.026, 0.065, 0.012);
  const base = sdRoundRect(px, py, 0.5, 0.755, 0.135, 0.028, 0.028);
  const legA = clamp01(0.5 - leg / 0.008);
  const baseA = clamp01(0.5 - base / 0.008);
  // Внутри экрана — маленькая «волна» (демонстрация экрана).
  const inner = -scr - stroke; // > 0 внутри экрана
  let waveA = 0;
  if (inner > 0) {
    const wy = 0.45 + Math.sin((px - 0.31) * 17) * 0.035;
    waveA = clamp01(1 - Math.abs(py - wy) / 0.022) * clamp01(inner / 0.02);
  }
  const white = Math.max(ringA, legA, baseA, waveA * 0.95);
  const wr = 255, wg = 255, wb = 255;
  R = mix(R, wr, white); G = mix(G, wg, white); B = mix(B, wb, white);
  return [R, G, B, bgA];
}

/* ---------- PNG ---------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // глубина цвета
  ihdr[9] = 6;  // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- ICO (PNG внутри) ---------- */

function encodeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + images.length * 16;
  for (const img of images) {
    const e = Buffer.alloc(16);
    e[0] = img.size >= 256 ? 0 : img.size;
    e[1] = img.size >= 256 ? 0 : img.size;
    e[2] = 0; e[3] = 0;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(img.png.length, 8);
    e.writeUInt32LE(offset, 12);
    entries.push(e);
    offset += img.png.length;
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.png)]);
}

/* ---------- Сборка ---------- */

const cache = new Map();
function pngFor(size) {
  if (!cache.has(size)) cache.set(size, encodePng(size, size, drawIcon(size)));
  return cache.get(size);
}

const files = [
  ['32x32.png', 32],
  ['128x128.png', 128],
  ['128x128@2x.png', 256],
  ['icon.png', 512],
  ['Square30x30Logo.png', 30],
  ['Square44x44Logo.png', 44],
  ['Square71x71Logo.png', 71],
  ['Square89x89Logo.png', 89],
  ['Square107x107Logo.png', 107],
  ['Square142x142Logo.png', 142],
  ['Square150x150Logo.png', 150],
  ['Square284x284Logo.png', 284],
  ['Square310x310Logo.png', 310],
  ['StoreLogo.png', 50],
];
for (const [name, size] of files) {
  writeFileSync(join(outDir, name), pngFor(size));
}
const ico = encodeIco([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: pngFor(size) })));
writeFileSync(join(outDir, 'icon.ico'), ico);

console.log(`Иконки готовы: ${files.length} PNG + icon.ico (${ico.length} байт) → ${outDir}`);
