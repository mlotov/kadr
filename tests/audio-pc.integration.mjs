#!/usr/bin/env node
/* Реальный интеграционный тест аудиомаршрутизации: два настоящих
   RTCPeerConnection в Chromium (headless) — «ведущий» и «зритель».

   Проверяет:
     • offer ведущего: микрофон — sendrecv с a=msid:kadr-viewer-mic,
       системный звук — отдельный sendonly с a=msid:kadr-system-audio;
     • зритель находит mic-линию по msid/направлению, выставляет sendrecv
       до answer и отправляет свой тон через replaceTrack(track);
     • answer: mic-линия sendrecv, системная — recvonly;
     • ведущий реально получает байты микрофона зрителя (inbound-rtp),
       зритель получает обе дорожки ведущего; своего голоса не получает;
     • replaceTrack(null) останавливает приём, повторный replaceTrack(track)
       возобновляет.

   Запуск: node tests/audio-pc.integration.mjs
   Нужен Playwright с Chromium (или переменная KADR_PLAYWRIGHT — путь к
   index.mjs пакета playwright). Без него тест честно пропускается. */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

async function loadPlaywright() {
  const candidates = [
    process.env.KADR_PLAYWRIGHT,
    'playwright',
    join(process.env.LOCALAPPDATA || '', 'Temp', 'opencode', 'pw', 'node_modules', 'playwright', 'index.mjs'),
    '/tmp/opencode/pw/node_modules/playwright/index.mjs',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      const spec = c === 'playwright' || !existsSync(c) ? c : pathToFileURL(c).href;
      const mod = await import(spec);
      if (mod && mod.chromium) return mod.chromium;
    } catch { /* пробуем следующий вариант */ }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function startStaticServer() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>kadr audio-pc test</title>');
        return;
      }
      const rel = decodeURIComponent(url.pathname);
      const full = resolve(ROOT, '.' + rel);
      if (!full.startsWith(ROOT + sep) && full !== ROOT) { res.writeHead(403); res.end(); return; }
      const body = await readFile(full);
      res.writeHead(200, { 'content-type': MIME[extname(full)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404); res.end('not found');
    }
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

/* Код, исполняемый в браузере: два RTCPeerConnection и настоящие тона. */
async function browserScenario() {
  const routing = await import('/shared/webrtc/audio-routing.js');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function makeTone(freq) {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    osc.frequency.value = freq;
    const gain = ctx.createGain();
    gain.gain.value = 0.2;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(gain).connect(dest);
    osc.start();
    return { ctx, osc, track: dest.stream.getAudioTracks()[0] };
  }

  const host = new RTCPeerConnection();
  const viewer = new RTCPeerConnection();
  host.onicecandidate = (e) => { if (e.candidate) viewer.addIceCandidate(e.candidate).catch(() => {}); };
  viewer.onicecandidate = (e) => { if (e.candidate) host.addIceCandidate(e.candidate).catch(() => {}); };

  const hostMicTone = makeTone(880);
  const hostSysTone = makeTone(220);
  const viewerTone = makeTone(440);

  // --- Ведущий: микрофон sendrecv с меткой, системный звук sendonly.
  // Та же логика, что tagAudioSender() в desktop/src/sender.js.
  function tag(sender, id) {
    if (typeof sender.setStreamIds === 'function') { sender.setStreamIds([id]); return; }
    if (typeof sender.setStreams === 'function') sender.setStreams(new MediaStream());
  }
  const hostMicTr = host.addTransceiver('audio', { direction: 'sendrecv' });
  const hasSetStreamIds = typeof hostMicTr.sender.setStreamIds === 'function';
  const hasSetStreams = typeof hostMicTr.sender.setStreams === 'function';
  tag(hostMicTr.sender, 'kadr-viewer-mic');
  await hostMicTr.sender.replaceTrack(hostMicTone.track);
  const hostSysTr = host.addTransceiver('audio', { direction: 'sendonly' });
  tag(hostSysTr.sender, 'kadr-system-audio');
  await hostSysTr.sender.replaceTrack(hostSysTone.track);

  const offer = await host.createOffer();
  await host.setLocalDescription(offer);
  const offerSdp = host.localDescription.sdp;
  const micMid = routing.findViewerMicMid(offerSdp);
  const sysMid = String(hostSysTr.mid);
  const offerSections = routing.parseAudioSections(offerSdp);
  const offerMicSec = offerSections.find((s) => String(s.mid) === String(micMid));
  const offerSysSec = offerSections.find((s) => String(s.mid) === String(sysMid));

  // --- Зритель: находит mic-линию, выставляет sendrecv ДО answer,
  //     подставляет свой микрофон через replaceTrack.
  const viewerInboundTracks = [];
  viewer.ontrack = (e) => viewerInboundTracks.push({ kind: e.track.kind, id: e.track.id });
  await viewer.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  const vMicTr = viewer.getTransceivers().find((t) => t.mid != null && String(t.mid) === String(micMid));
  const viewerMicDirectionBefore = vMicTr ? vMicTr.direction : '';
  if (vMicTr) {
    vMicTr.direction = routing.viewerMicDirection(); // всегда sendrecv
    await vMicTr.sender.replaceTrack(viewerTone.track);
  }
  const answer = await viewer.createAnswer();
  await viewer.setLocalDescription(answer);
  const answerSdp = viewer.localDescription.sdp;
  await host.setRemoteDescription({ type: 'answer', sdp: answerSdp });

  const answerSections = routing.parseAudioSections(answerSdp);
  const answerMicSec = answerSections.find((s) => String(s.mid) === String(micMid));
  const answerSysSec = answerSections.find((s) => String(s.mid) === String(sysMid));

  async function waitConnected(pc, ms = 8000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (pc.connectionState === 'connected') return true;
      await sleep(100);
    }
    return false;
  }
  const connected = (await waitConnected(host)) && (await waitConnected(viewer));

  // Суммарные входящие байты аудио по mid.
  async function inboundAudioByMid(pc) {
    const out = {};
    const report = await pc.getStats();
    report.forEach((r) => {
      if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) {
        const key = r.mid != null ? String(r.mid) : 'no-mid';
        out[key] = (out[key] || 0) + (Number(r.bytesReceived) || 0);
      }
    });
    return out;
  }
  async function waitBytes(pc, mid, ms = 6000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const m = await inboundAudioByMid(pc);
      if ((m[String(mid)] || 0) > 1000) return m[String(mid)] || 0;
      await sleep(150);
    }
    return 0;
  }

  const hostBytes = await waitBytes(host, micMid); // голос зрителя у ведущего
  const viewerMicBytes = await waitBytes(viewer, micMid); // микрофон ведущего у зрителя
  const viewerSysBytes = await waitBytes(viewer, sysMid); // системный звук у зрителя
  const hostInbound = await inboundAudioByMid(host);
  const viewerInbound = await inboundAudioByMid(viewer);

  // Выключение: replaceTrack(null) — приём у ведущего должен остановиться.
  let disabledDelta = null;
  let resumedDelta = null;
  if (vMicTr && hostBytes > 0) {
    await vMicTr.sender.replaceTrack(null);
    await sleep(400);
    const b1 = (await inboundAudioByMid(host))[String(micMid)] || 0;
    await sleep(1500);
    const b2 = (await inboundAudioByMid(host))[String(micMid)] || 0;
    disabledDelta = b2 - b1;
    await vMicTr.sender.replaceTrack(viewerTone.track);
    await sleep(300);
    const b3 = (await inboundAudioByMid(host))[String(micMid)] || 0;
    await sleep(1500);
    const b4 = (await inboundAudioByMid(host))[String(micMid)] || 0;
    resumedDelta = b4 - b3;
  }

  const result = {
    hasSetStreamIds,
    hasSetStreams,
    connected,
    micMid,
    sysMid,
    offerMic: offerMicSec ? { dir: offerMicSec.dir, msid: offerMicSec.msid } : null,
    offerSys: offerSysSec ? { dir: offerSysSec.dir, msid: offerSysSec.msid } : null,
    answerMic: answerMicSec ? { dir: answerMicSec.dir } : null,
    answerSys: answerSysSec ? { dir: answerSysSec.dir } : null,
    viewerMicDirectionBefore,
    viewerMicDirectionAfter: vMicTr ? vMicTr.direction : '',
    hostBytes,
    viewerMicBytes,
    viewerSysBytes,
    hostInboundAudioMids: Object.keys(hostInbound),
    viewerInboundAudioMids: Object.keys(viewerInbound),
    viewerInboundTracks: viewerInboundTracks.length,
    disabledDelta,
    resumedDelta,
  };
  host.close(); viewer.close();
  hostMicTone.ctx.close(); hostSysTone.ctx.close(); viewerTone.ctx.close();
  return result;
}

const chromium = await loadPlaywright();
if (!chromium) {
  console.log('SKIP: Playwright/Chromium не найден — реальный интеграционный тест не запускался.');
  console.log('      Установите playwright или задайте KADR_PLAYWRIGHT=<path/to/playwright/index.mjs>.');
  process.exit(0);
}

const server = await startStaticServer();
const port = server.address().port;
let browser;
try {
  const launchArgs = [
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
  ];
  // Сначала пробуем установленный Chrome/Edge (канал), затем встроенный Chromium Playwright.
  const attempts = [
    { channel: process.env.KADR_BROWSER_CHANNEL || 'chrome', headless: true, args: launchArgs },
    { channel: 'msedge', headless: true, args: launchArgs },
    { headless: true, args: launchArgs },
  ];
  let lastErr = null;
  for (const opts of attempts) {
    try { browser = await chromium.launch(opts); lastErr = null; break; } catch (e) { lastErr = e; }
  }
  if (!browser) throw lastErr || new Error('не удалось запустить браузер');
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
  // Модули грузим с того же origin (127.0.0.1 — защищённый контекст) через dynamic import.
  const r = await page.evaluate(browserScenario);

  assert.equal(r.connected, true, 'соединение должно установиться');
  // Mic-линия найдена по метке (или по sendrecv, если setStreamIds недоступен).
  assert.ok(r.micMid, 'mic-линия должна быть найдена');
  assert.notEqual(r.micMid, r.sysMid, 'микрофон и системный звук — разные m-линии');
  assert.equal(r.offerMic.dir, 'sendrecv');
  assert.equal(r.offerSys.dir, 'sendonly');
  if (r.hasSetStreamIds) {
    assert.ok(r.offerMic.msid.startsWith('kadr-viewer-mic'), `msid микрофона: ${r.offerMic.msid}`);
    assert.ok(r.offerSys.msid.startsWith('kadr-system-audio'), `msid системного звука: ${r.offerSys.msid}`);
  } else {
    // Chromium/WebView2: setStreamIds нет, но msid не должен быть «-» благодаря setStreams.
    assert.equal(r.hasSetStreams, true, 'ожидается RTCRtpSender.setStreams');
    assert.ok(!String(r.offerMic.msid).startsWith('- '), `msid микрофона: ${r.offerMic.msid}`);
    assert.ok(!String(r.offerSys.msid).startsWith('- '), `msid системного звука: ${r.offerSys.msid}`);
  }
  assert.equal(r.answerMic.dir, 'sendrecv', 'answer: mic-линия sendrecv');
  assert.equal(r.answerSys.dir, 'recvonly', 'answer: системная линия recvonly');
  // Ведущий реально получает голос зрителя только по mic-линии.
  assert.ok(r.hostBytes > 1000, `ведущий получил байты микрофона зрителя: ${r.hostBytes}`);
  assert.deepEqual(r.hostInboundAudioMids, [String(r.micMid)], 'у ведущего один входящий аудиопоток — микрофон зрителя');
  // Зритель получает обе дорожки ведущего и не получает свой голос отдельным потоком.
  assert.ok(r.viewerMicBytes > 1000, `зритель получил микрофон ведущего: ${r.viewerMicBytes}`);
  assert.ok(r.viewerSysBytes > 1000, `зритель получил системный звук: ${r.viewerSysBytes}`);
  assert.equal(r.viewerInboundAudioMids.length, 2, 'у зрителя ровно два входящих аудиопотока');
  assert.ok(!r.viewerInboundAudioMids.includes('no-mid'));
  // Выключение и повторное включение через replaceTrack.
  assert.ok(r.disabledDelta != null, 'проверка выключения выполнена');
  assert.ok(r.disabledDelta < 600, `после replaceTrack(null) приём остановлен (прирост ${r.disabledDelta} Б)`);
  assert.ok(r.resumedDelta > 1000, `после replaceTrack(track) приём возобновлён (прирост ${r.resumedDelta} Б)`);

  console.log('OK: реальный тест двух RTCPeerConnection пройден');
  console.log(JSON.stringify(r, null, 2));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}
