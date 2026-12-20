/* 4.0.7: браузерная проверка Web Audio-микшера воспроизведения.

   В настоящем Chromium (Playwright) поднимаются два RTCPeerConnection:
   ведущий отправляет два тона — «голос ведущего» (880 Гц, линия
   sendrecv kadr-viewer-mic) и «звук экрана» (220 Гц, sendonly
   kadr-system-audio). На стороне зрителя дорожки классифицируются по mid
   и offer SDP и попадают в ViewerPlayer → PlaybackMixer.

   Выход микшера (ctx.destination) подменяется AnalyserNode того же
   AudioContext, чтобы измерить РЕАЛЬНЫЙ уровень сигнала после GainNode:
     • оба ползунка на 100% — сумма тонов;
     • «Голос ведущего» = 0 — остаётся только звук экрана;
     • «Звук экрана» = 0 — остаётся только голос ведущего;
     • «Звук экрана» = 25% — пропорционально тише только система;
     • мастер-выключатель — тишина, <video> при этом всегда muted.

   Запуск: node tests/playback-mixer.browser.mjs
   Нужен Playwright с Chromium; без него тест честно пропускается. */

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
        res.end('<!doctype html><meta charset="utf-8"><title>kadr playback mixer test</title>');
        return;
      }
      let rel = decodeURIComponent(url.pathname);
      // Исходники Web Viewer импортируют '../shared/...': в сборке shared
      // лежит рядом с src, а в дереве исходников — в корне репозитория.
      if (rel.startsWith('/web-viewer/shared/')) rel = '/shared/' + rel.slice('/web-viewer/shared/'.length);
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

/* Исполняется в браузере. */
async function browserScenario() {
  const { ViewerPlayer } = await import('/web-viewer/src/player.js');
  const routing = await import('/shared/webrtc/audio-routing.js');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function makeTone(freq, amp = 0.2) {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    osc.frequency.value = freq;
    const gain = ctx.createGain();
    gain.gain.value = amp;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(gain).connect(dest);
    osc.start();
    return { ctx, osc, gain, track: dest.stream.getAudioTracks()[0] };
  }

  /* AudioContext, у которого destination — AnalyserNode того же контекста.
     Микшер подключает master к ctx.destination, а мы измеряем, что реально
     приходит на выход после всех GainNode. */
  class TapAudioContext {
    constructor(opts) {
      const real = new (window.AudioContext || window.webkitAudioContext)(opts);
      this._real = real;
      this._analyser = real.createAnalyser();
      this._analyser.fftSize = 2048;
      // «destination» — узел-разветвитель: звук идёт и в настоящий выход
      // (в headless он никому не слышен), и в анализатор. Так граф точно
      // протянут до destination и Web Audio его обрабатывает.
      this._hub = real.createGain();
      this._hub.connect(real.destination);
      this._hub.connect(this._analyser);
    }
    get state() { return this._real.state; }
    get destination() { return this._hub; }
    createGain() { return this._real.createGain(); }
    createMediaStreamSource(s) { return this._real.createMediaStreamSource(s); }
    addEventListener(...a) { return this._real.addEventListener(...a); }
    removeEventListener(...a) { return this._real.removeEventListener(...a); }
    resume() { return this._real.resume(); }
    close() { return this._real.close(); }
  }

  // Настоящий <video muted playsinline>, как в index.html: в Chromium
  // удалённый звук WebRTC декодируется/подаётся и в медиаэлемент, и в
  // MediaStreamAudioSourceNode. Элемент остаётся беззвучным (muted), звук
  // идёт только через микшер.
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.width = 160;
  video.height = 90;
  document.body.appendChild(video);
  // В реальном просмотре в потоке есть и видео, и звук; в этом тесте
  // ведущий шлёт только аудио, и <video> без видеодорожки может держать
  // play() в ожидании. Запускаем воспроизведение элемента по-настоящему,
  // но плееру сразу сообщаем «играет» — для проверки микшера важен запуск
  // медиаэлемента, потребляющего удалённые аудиодорожки.
  const realPlay = video.play.bind(video);
  video.play = () => { realPlay().catch(() => {}); return Promise.resolve(); };
  const player = new ViewerPlayer({
    video,
    stage: { requestFullscreen: async () => {} },
    env: { AudioContext: TapAudioContext, MediaStream: window.MediaStream },
    systemVolume: 1,
    hostVolume: 1,
  });

  const host = new RTCPeerConnection();
  const viewer = new RTCPeerConnection();
  host.onicecandidate = (e) => { if (e.candidate) viewer.addIceCandidate(e.candidate).catch(() => {}); };
  viewer.onicecandidate = (e) => { if (e.candidate) host.addIceCandidate(e.candidate).catch(() => {}); };

  const hostMicTone = makeTone(880, 0.2);   // голос ведущего
  const hostSysTone = makeTone(220, 0.2);   // системный звук

  function tag(sender, id) {
    if (typeof sender.setStreamIds === 'function') { sender.setStreamIds([id]); return; }
    if (typeof sender.setStreams === 'function') sender.setStreams(new MediaStream());
  }
  const micTr = host.addTransceiver('audio', { direction: 'sendrecv' });
  tag(micTr.sender, 'kadr-viewer-mic');
  await micTr.sender.replaceTrack(hostMicTone.track);
  const sysTr = host.addTransceiver('audio', { direction: 'sendonly' });
  tag(sysTr.sender, 'kadr-system-audio');
  await sysTr.sender.replaceTrack(hostSysTone.track);

  const offer = await host.createOffer();
  await host.setLocalDescription(offer);
  const offerSdp = host.localDescription.sdp;

  let remoteSdp = offerSdp;
  const seen = [];
  viewer.ontrack = (ev) => {
    const stream = ev.streams && ev.streams[0] ? ev.streams[0] : null;
    const info = {
      mid: ev.transceiver && ev.transceiver.mid != null ? String(ev.transceiver.mid) : '',
      streamId: stream ? stream.id : '',
      trackId: ev.track.id,
      label: ev.track.label,
    };
    if (ev.track.kind !== 'audio') return;
    const category = routing.classifyRemoteAudioTrack(info, remoteSdp);
    seen.push({ mid: info.mid, streamId: info.streamId, category });
    player.addTrack(ev.track, { category, stream });
  };
  await viewer.setRemoteDescription({ type: 'offer', sdp: offerSdp });
  // Как в реальном ViewerPeer: mic-линия остаётся sendrecv (в неё зритель
  // подставляет свой микрофон, если ведущий разрешил). Без этого Chromium
  // не примет answer с recvonly на sendrecv-линию ведущего.
  const micMid = routing.findViewerMicMid(offerSdp);
  const vMicTr = viewer.getTransceivers().find((t) => t.mid != null && String(t.mid) === String(micMid));
  const viewerTone = makeTone(440, 0.05);
  if (vMicTr) {
    vMicTr.direction = routing.viewerMicDirection();
    await vMicTr.sender.replaceTrack(viewerTone.track);
  }
  const answer = await viewer.createAnswer();
  await viewer.setLocalDescription(answer);
  await host.setRemoteDescription({ type: 'answer', sdp: viewer.localDescription.sdp });

  async function waitConnected(pc, ms = 8000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (pc.connectionState === 'connected') return true;
      await sleep(100);
    }
    return false;
  }
  const connected = (await waitConnected(host)) && (await waitConnected(viewer));
  // Даём дорожкам дойти и подключиться к микшеру.
  const untilTracks = Date.now() + 5000;
  while (Date.now() < untilTracks && seen.length < 2) await sleep(50);

  const startRes = await Promise.race([
    player.start(),
    sleep(8000).then(() => ({ ok: false, timeout: true, audioMode: 'timeout' })),
  ]);
  assertEqual(startRes.audioMode, 'mixer', 'плеер должен работать через Web Audio-микшер');
  await player.mixer.resume();
  const tap = player.mixer.ctx;
  assertOk(tap && tap._analyser, 'нет доступа к AnalyserNode');
  const analyser = tap._analyser;

  async function rms(ms = 300) {
    const buf = new Float32Array(analyser.fftSize);
    let sum = 0;
    let n = 0;
    // Даём графу «провернуться» после смены GainNode: буфер анализатора
    // (~43 мс) должен заполниться уже новым сигналом.
    await sleep(120);
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      analyser.getFloatTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      n += buf.length;
      await sleep(25);
    }
    return Math.sqrt(sum / Math.max(1, n));
  }

  const out = { connected, seen, audioMode: startRes.audioMode, videoMutedAtStart: video.muted };
  // Прогрев: ждём, пока звук реально дойдёт до анализатора.
  await sleep(400);
  // 1) Оба ползунка на 100%: два тона по 0.2 → RMS ≈ 0.2.
  out.bothFull = await rms();
  // 2) Только голос ведущего: «Звук экрана» = 0 → RMS ≈ 0.2/√2 ≈ 0.141.
  player.setSystemVolume(0);
  out.onlyVoice = await rms();
  // 3) Только звук экрана: «Голос ведущего» = 0, «Звук экрана» = 1.
  player.setSystemVolume(1);
  player.setVoiceVolume(0);
  out.onlySystem = await rms();
  // 4) Голос 100%, звук экрана 25% → система тише в 4 раза (RMS ≈ 0.035 + голос 0.141).
  player.setVoiceVolume(1);
  player.setSystemVolume(0.25);
  out.systemQuarter = await rms();
  // 5) Оба на 25% → RMS ≈ 0.05.
  player.setVoiceVolume(0.25);
  out.bothQuarter = await rms();
  // 6) Мастер-выключатель → тишина, но громкости не сбрасываются.
  player.setMuted(true);
  out.muted = await rms(250);
  out.gainsKept = {
    system: player.mixer.groups.system.gain.value,
    host: player.mixer.groups.host.gain.value,
    master: player.mixer.master.gain.value,
  };
  player.setMuted(false);
  out.unmutedRms = await rms(250);
  // 7) Предупреждение: видеоэлемент всегда беззвучен в режиме микшера.
  out.videoMutedEnd = video.muted;
  out.state = player.playbackState();
  // 8) Сброс закрывает контекст.
  player.reset();
  out.closedAfterReset = player.mixer.ctx === null;
  out.realClosed = tap._real.state === 'closed';

  try { host.close(); } catch { /* уже */ }
  try { viewer.close(); } catch { /* уже */ }
  try { hostMicTone.osc.stop(); hostMicTone.ctx.close(); } catch { /* уже */ }
  try { hostSysTone.osc.stop(); hostSysTone.ctx.close(); } catch { /* уже */ }
  try { viewerTone.osc.stop(); viewerTone.ctx.close(); } catch { /* уже */ }
  return out;

  function assertEqual(a, b, msg) { if (a !== b) throw new Error(`${msg}: ${a} !== ${b}`); }
  function assertOk(v, msg) { if (!v) throw new Error(msg); }
}

const chromium = await loadPlaywright();
if (!chromium) {
  console.log('SKIP: Playwright/Chromium не найден — браузерная проверка микшера не запускалась.');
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
  const r = await page.evaluate(browserScenario);

  assert.equal(r.connected, true, 'WebRTC-соединение должно установиться');
  assert.equal(r.seen.length, 2, 'зритель должен получить две аудиодорожки');
  const cats = r.seen.map((s) => s.category).sort();
  assert.deepEqual(cats, ['host', 'system'], `классификация по mid: ${JSON.stringify(r.seen)}`);
  assert.equal(r.videoMutedAtStart, true, 'видео беззвучно до старта');
  assert.equal(r.videoMutedEnd, true, 'в режиме микшера видео всегда беззвучно');
  assert.equal(r.state.audioMode, 'mixer');
  assert.equal(r.state.systemVolume, 0.25);
  assert.equal(r.state.hostVolume, 0.25);
  assert.equal(r.gainsKept.master, 0, 'mute обнуляет мастер-GainNode');
  assert.equal(r.gainsKept.system, 0.25, 'mute не сбрасывает громкость системы');
  assert.equal(r.gainsKept.host, 0.25, 'mute не сбрасывает громкость голоса');
  assert.equal(r.closedAfterReset, true, 'reset убирает микшер');
  assert.equal(r.realClosed, true, 'AudioContext закрыт после reset');

  const near = (name, value, expected, tol) => {
    assert.ok(Math.abs(value - expected) <= tol,
      `${name}: ожидалось ~${expected.toFixed(3)} ±${tol}, получено ${value.toFixed(4)}`);
  };
  // RMS синуса амплитуды A = A/√2. Два некоррелированных тона по 0.2 → 0.2.
  // Opus может слегка менять уровень — допуск щедрый, но различия между
  // режимами кратны и проверяются явно.
  near('оба тона на 100%', r.bothFull, 0.2, 0.06);
  near('только голос ведущего', r.onlyVoice, 0.1414, 0.05);
  near('только звук экрана', r.onlySystem, 0.1414, 0.05);
  near('звук экрана 25% + голос 100%', r.systemQuarter, 0.1457, 0.05);
  near('оба на 25%', r.bothQuarter, 0.05, 0.025);
  assert.ok(r.muted < 0.01, `мастер-выключатель: тишина, получено ${r.muted}`);
  near('после включения звука', r.unmutedRms, 0.05, 0.025);
  // Независимость: «только голос» громче, чем «оба на 25%», а «звук экрана 25%»
  // громче, чем «оба на 25%» — оба ползунка реально влияют на свой сигнал.
  assert.ok(r.onlyVoice > r.bothQuarter * 2, 'голос ведущего должен быть слышен при нулевом звуке экрана');
  assert.ok(r.onlySystem > r.bothQuarter * 2, 'звук экрана должен быть слышен при нулевом голосе');
  assert.ok(r.bothFull > r.systemQuarter * 1.15, 'уменьшение «Звука экрана» должно снижать общий уровень');

  console.log('OK: реальный Web Audio-микшер в Chromium: раздельные громкости проверены по уровню сигнала');
  console.log(JSON.stringify({
    seen: r.seen, bothFull: r.bothFull, onlyVoice: r.onlyVoice, onlySystem: r.onlySystem,
    systemQuarter: r.systemQuarter, bothQuarter: r.bothQuarter, muted: r.muted, unmutedRms: r.unmutedRms,
  }, null, 2));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}
