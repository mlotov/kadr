/* QR-код приглашения в виде SVG. Использует qrcode-generator (MIT,
   Kazuhiko Arase), лежащий рядом в vendor/qrcode-generator.js —
   без CDN и внешних запросов. */

const SVG_NS = 'http://www.w3.org/2000/svg';

export function createQrSvg(text, { size = 220, quiet = 3 } = {}) {
  const factory = window.qrcode;
  if (typeof factory !== 'function') return null;
  let qr;
  try {
    qr = factory(0, 'M'); // тип подбирается автоматически, коррекция M (~15%)
    qr.addData(String(text), 'Byte');
    qr.make();
  } catch {
    return null;
  }
  const count = qr.getModuleCount();
  const total = count + quiet * 2;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR-код для подключения к трансляции');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.classList.add('qr-svg');

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(total));
  bg.setAttribute('height', String(total));
  bg.setAttribute('fill', '#ffffff');
  svg.appendChild(bg);

  // Все тёмные модули — одним контуром: SVG получается компактным и чётким.
  let d = '';
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) {
        d += `M${col + quiet} ${row + quiet}h1v1h-1z`;
      }
    }
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#0b1020');
  svg.appendChild(path);
  return svg;
}

export function renderQr(container, text, opts) {
  container.textContent = '';
  const svg = createQrSvg(text, opts);
  if (svg) {
    container.appendChild(svg);
    return true;
  }
  const note = document.createElement('div');
  note.className = 'qr-fallback';
  note.textContent = 'QR-код недоступен — скопируйте ссылку';
  container.appendChild(note);
  return false;
}
