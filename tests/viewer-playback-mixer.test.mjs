/* 4.0.7: Web Audio-микшер звука Web Viewer.

   Проверяем:
     • классификацию удалённых аудиодорожек (системный звук / голос ведущего)
       по mid трансивера и offer SDP;
     • раздельные GainNode для «Звука экрана» и «Голоса ведущего»,
       мастер-mute, подключение/отключение дорожек, очистку;
     • настройки громкости в localStorage (ключ kadr-viewer-audio-mix-v1);
     • интеграцию с ViewerPlayer: <video> всегда беззвучен в режиме микшера,
       ползунки меняют только свои группы, blank/restore/reset/clearTracks;
     • резервный путь без Web Audio через <video>.volume;
     • обходной путь iOS navigator.audioSession (play-and-record → playback);
     • разметку с двумя ползунками и отсутствие старых обещаний «звук не меняется». */

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL && context.parentURL.includes('/web-viewer/src/') &&
        specifier.startsWith('../shared/')) {
      const mapped = new URL(specifier, context.parentURL).href
        .replace('/web-viewer/shared/', '/shared/');
      return nextResolve(mapped, context);
    }
    return nextResolve(specifier, context);
  },
});

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const {
  HOST_MIC_STREAM_ID, HOST_SYSTEM_AUDIO_STREAM_ID,
  AUDIO_CATEGORY_SYSTEM, AUDIO_CATEGORY_HOST,
  classifyRemoteAudioTrack,
} = await import('../shared/webrtc/audio-routing.js');
const {
  PLAYBACK_PREFS_KEY, PlaybackMixer, playbackMixerSupported,
  loadPlaybackPrefs, savePlaybackPrefs, normalizeVolume,
} = await import('../web-viewer/src/playback-mixer.js');
const {
  createIosMicSessionGuard, iosAudioSessionAvailable, iosAudioSessionType,
  setIosAudioSessionType,
} = await import('../web-viewer/src/audio-session.js');
const { ViewerPlayer } = await import('../web-viewer/src/player.js');

const OFFER_SDP = [
  'v=0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=mid:0',
  'a=sendonly',
  'a=msid:host-video video-track',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:1',
  'a=sendrecv',
  `a=msid:${HOST_MIC_STREAM_ID} mic-track`,
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'a=mid:2',
  'a=sendonly',
  `a=msid:${HOST_SYSTEM_AUDIO_STREAM_ID} sys-track`,
  '',
].join('\r\n');

/* --------------------- Классификация дорожек --------------------- */

test('классификация: голос ведущего — sendrecv/kadr-viewer-mic, звук экрана — sendonly/kadr-system-audio', () => {
  assert.equal(classifyRemoteAudioTrack({ mid: '1' }, OFFER_SDP), AUDIO_CATEGORY_HOST);
  assert.equal(classifyRemoteAudioTrack({ mid: '2' }, OFFER_SDP), AUDIO_CATEGORY_SYSTEM);
  // По метке потока/дорожки, если mid не пришёл.
  assert.equal(classifyRemoteAudioTrack({ streamId: HOST_MIC_STREAM_ID }, ''), AUDIO_CATEGORY_HOST);
  assert.equal(classifyRemoteAudioTrack({ trackId: HOST_SYSTEM_AUDIO_STREAM_ID }, ''), AUDIO_CATEGORY_SYSTEM);
  assert.equal(classifyRemoteAudioTrack({ label: 'kadr-viewer-mic' }, ''), AUDIO_CATEGORY_HOST);
  // Метка важнее направления раздела.
  assert.equal(classifyRemoteAudioTrack({ mid: '2', streamId: HOST_MIC_STREAM_ID }, OFFER_SDP), AUDIO_CATEGORY_HOST);
  // Неизвестная дорожка по умолчанию считается системным звуком.
  assert.equal(classifyRemoteAudioTrack({}, ''), AUDIO_CATEGORY_SYSTEM);
  assert.equal(classifyRemoteAudioTrack({ mid: '9' }, OFFER_SDP), AUDIO_CATEGORY_SYSTEM);
  // Старый формат: recvonly-раздел — линия микрофона ведущего.
  const old = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:4', 'a=recvonly', ''].join('\r\n');
  assert.equal(classifyRemoteAudioTrack({ mid: '4' }, old), AUDIO_CATEGORY_HOST);
});

/* --------------------- Настройки громкости --------------------- */

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
  };
}

test('настройки: ключ kadr-viewer-audio-mix-v1, значения по умолчанию 100/100, ограничение 0..1', () => {
  assert.equal(PLAYBACK_PREFS_KEY, 'kadr-viewer-audio-mix-v1');
  assert.equal(normalizeVolume(undefined), 1);
  assert.equal(normalizeVolume(-1), 0);
  assert.equal(normalizeVolume(5), 1);
  assert.equal(normalizeVolume('0.35'), 0.35);
  const empty = fakeStorage();
  assert.deepEqual(loadPlaybackPrefs(empty), { system: 1, host: 1 });
  assert.equal(savePlaybackPrefs({ system: 0.25, host: 0.6 }, empty), true);
  assert.equal(empty.map.get(PLAYBACK_PREFS_KEY), JSON.stringify({ system: 0.25, host: 0.6 }));
  assert.deepEqual(loadPlaybackPrefs(empty), { system: 0.25, host: 0.6 });
  // Повреждённые данные не роняют загрузку.
  const broken = fakeStorage({ [PLAYBACK_PREFS_KEY]: '{oops' });
  assert.deepEqual(loadPlaybackPrefs(broken), { system: 1, host: 1 });
  const clamped = fakeStorage({ [PLAYBACK_PREFS_KEY]: JSON.stringify({ system: 3, host: -2 }) });
  assert.deepEqual(loadPlaybackPrefs(clamped), { system: 1, host: 0 });
});

/* --------------------- Фейковый Web Audio --------------------- */

function fakeAudioEnv({ supported = true, resumeMode = 'sync' } = {}) {
  const log = { contexts: [], pairs: [], sources: [], closed: 0, resumed: 0 };
  class FakeGain {
    constructor(ctx, kind) {
      this.ctx = ctx;
      this.kind = kind;
      this.gain = { value: 1 };
      this.outputs = [];
    }
    connect(n) {
      this.outputs.push(n);
      log.pairs.push([this.kind, n && n.kind ? n.kind : 'dest']);
      return n;
    }
    disconnect() { this.disconnected = true; }
  }
  class FakeSource {
    constructor(ctx, stream) {
      this.ctx = ctx;
      this.kind = 'source';
      this.stream = stream;
      this.outputs = [];
    }
    connect(n) { this.outputs.push(n); log.pairs.push(['source', n.kind]); return n; }
    disconnect() { this.disconnected = true; }
  }
  class FakeCtx {
    constructor(opts) {
      this.opts = opts || {};
      this.state = 'suspended';
      this.destination = { kind: 'destination' };
      this._listeners = new Map();
      log.contexts.push(this);
    }
    createGain() {
      const g = new FakeGain(this, 'gain');
      return g;
    }
    createMediaStreamSource(stream) {
      const s = new FakeSource(this, stream);
      log.sources.push(s);
      return s;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      this._listeners.set(type, list.filter((f) => f !== fn));
    }
    emit(type) {
      for (const fn of (this._listeners.get(type) || []).slice()) fn();
    }
    resume() {
      if (this.resumeNever) return new Promise(() => {});
      this.state = 'running';
      log.resumed++;
      this.emit('statechange');
      return Promise.resolve();
    }
    close() {
      this.state = 'closed';
      log.closed++;
      return Promise.resolve();
    }
  }
  class FakeMediaStream {
    constructor(tracks = []) { this.tracks = tracks.slice(); this.id = 'ms-' + (++fakeAudioEnv.seq); }
    getTracks() { return this.tracks.slice(); }
    getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
    getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); }
    addTrack(t) { this.tracks.push(t); }
    removeTrack(t) { this.tracks = this.tracks.filter((x) => x !== t); }
  }
  fakeAudioEnv.seq = (fakeAudioEnv.seq || 0);
  const env = { MediaStream: FakeMediaStream };
  if (supported) env.AudioContext = FakeCtx;
  return { env, log, FakeCtx, FakeMediaStream };
}

function fakeTrack(id, kind = 'audio') {
  const listeners = new Map();
  return {
    id, kind, label: id, readyState: 'live', stopped: false,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) || []).filter((f) => f !== fn));
    },
    emit(type) { for (const fn of (listeners.get(type) || []).slice()) fn(); },
    stop() { this.stopped = true; this.readyState = 'ended'; },
  };
}

/* --------------------- PlaybackMixer --------------------- */

test('микшер: без Web Audio недоступен и не создаёт контекст', () => {
  const { env } = fakeAudioEnv({ supported: false });
  assert.equal(playbackMixerSupported(env), false);
  const mixer = new PlaybackMixer({ env });
  assert.equal(mixer.available, false);
  assert.equal(mixer.prime(), false);
  assert.equal(mixer.active, false);
  assert.equal(mixer.attach(fakeTrack('a')), false);
});

test('микшер: prime создаёт граф, дорожки идут в свои группы, громкости независимы', () => {
  const { env, log } = fakeAudioEnv();
  assert.equal(playbackMixerSupported(env), true);
  const mixer = new PlaybackMixer({ env, system: 0.8, host: 0.6 });
  assert.equal(mixer.prime(), true);
  assert.equal(mixer.active, true);
  assert.equal(mixer.running, true);
  const ctx = log.contexts[0];
  // system → master, host → master, master → destination
  assert.deepEqual(log.pairs, [['gain', 'gain'], ['gain', 'gain'], ['gain', 'destination']]);
  assert.equal(mixer.groups.system.gain.value, 0.8);
  assert.equal(mixer.groups.host.gain.value, 0.6);
  assert.equal(mixer.master.gain.value, 1);

  const sys = fakeTrack('sys-1');
  const host = fakeTrack('host-1');
  const video = fakeTrack('vid-1', 'video');
  assert.equal(mixer.attach(sys, AUDIO_CATEGORY_SYSTEM), true);
  assert.equal(mixer.attach(host, AUDIO_CATEGORY_HOST), true);
  assert.equal(mixer.attach(video, AUDIO_CATEGORY_HOST), false);
  assert.equal(mixer.sourceCount(), 2);
  assert.deepEqual(mixer.sourceCounts(), { system: 1, host: 1 });
  // Источник system подключён к groups.system, host — к groups.host.
  assert.equal(log.sources[0].outputs[0], mixer.groups.system);
  assert.equal(log.sources[1].outputs[0], mixer.groups.host);
  // Повторное подключение той же дорожки не плодит источники.
  assert.equal(mixer.attach(sys, AUDIO_CATEGORY_SYSTEM), true);
  assert.equal(mixer.sourceCount(), 2);

  // Громкость «Звук экрана» меняет только систему.
  mixer.setSystemVolume(0.25);
  assert.equal(mixer.groups.system.gain.value, 0.25);
  assert.equal(mixer.groups.host.gain.value, 0.6);
  // Громкость «Голос ведущего» — только голос.
  mixer.setHostVolume(0.9);
  assert.equal(mixer.groups.host.gain.value, 0.9);
  assert.equal(mixer.groups.system.gain.value, 0.25);
  // Mute — мастер-усилитель в 0, группы не сбрасываются.
  mixer.setMuted(true);
  assert.equal(mixer.master.gain.value, 0);
  assert.equal(mixer.groups.system.gain.value, 0.25);
  assert.equal(mixer.groups.host.gain.value, 0.9);
  mixer.setMuted(false);
  assert.equal(mixer.master.gain.value, 1);

  // Смена категории переподключает источник.
  assert.equal(mixer.attach(sys, AUDIO_CATEGORY_HOST), true);
  assert.deepEqual(mixer.sourceCounts(), { system: 0, host: 2 });

  // Окончание дорожки отключает источник.
  host.emit('ended');
  assert.equal(mixer.sourceCount(), 1);
  // Отключение по дорожке/идентификатору.
  assert.equal(mixer.detach(sys), true);
  assert.equal(mixer.sourceCount(), 0);
  assert.equal(log.sources[0].disconnected, true);

  assert.equal(mixer.attach(fakeTrack('sys-2'), AUDIO_CATEGORY_SYSTEM), true);
  assert.equal(mixer.clearSources(), 1);
  assert.equal(mixer.sourceCount(), 0);
  mixer.close();
  assert.equal(ctx.state, 'closed');
  assert.equal(mixer.active, false);
  assert.equal(mixer.ctx, null);
});

test('микшер: сбой создания контекста включает резервный режим без исключения', () => {
  class BrokenCtx {}
  const env = { AudioContext: BrokenCtx };
  // Формально методы есть в prototype, но конструктор/узлы падают.
  BrokenCtx.prototype.createGain = function () { throw new Error('boom'); };
  BrokenCtx.prototype.createMediaStreamSource = function () {};
  const mixer = new PlaybackMixer({ env });
  assert.equal(mixer.prime(), false);
  assert.equal(mixer.active, false);
  assert.equal(mixer.failed, true);
  assert.equal(mixer.prime(), false, 'повторный prime после сбоя не бросает');
});

/* --------------------- ViewerPlayer --------------------- */

function fakeVideo() {
  const listeners = new Map();
  return {
    muted: true, volume: 1, paused: true, readyState: 4, srcObject: null,
    videoWidth: 1920, videoHeight: 1080,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) || []).filter((f) => f !== fn));
    },
    emit(type) { for (const fn of (listeners.get(type) || []).slice()) fn(); },
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
}

function makePlayer(envOpts = {}, playerOpts = {}) {
  const { env, log } = fakeAudioEnv(envOpts);
  const prevDocument = globalThis.document;
  const prevMediaStream = globalThis.MediaStream;
  const prevScreen = globalThis.screen;
  globalThis.document = {
    fullscreenElement: null,
    webkitFullscreenElement: null,
    addEventListener() {}, removeEventListener() {},
  };
  globalThis.MediaStream = env.MediaStream;
  globalThis.screen = { orientation: null };
  const video = fakeVideo();
  const events = { playback: [], unmute: [] };
  const player = new ViewerPlayer({
    video,
    stage: { requestFullscreen: async () => {} },
    env,
    onPlaybackChange: (st) => events.playback.push(st),
    onUnmuteRequired: (v) => events.unmute.push(v),
    ...playerOpts,
  });
  const restoreGlobals = () => {
    globalThis.document = prevDocument;
    globalThis.MediaStream = prevMediaStream;
    globalThis.screen = prevScreen;
  };
  return { player, video, env, log, events, restoreGlobals };
}

test('плеер: в режиме микшера <video> всегда беззвучен, ползунки меняют раздельные GainNode', async () => {
  const ctx = makePlayer({}, { systemVolume: 0.5, hostVolume: 0.7 });
  try {
    const { player, video, log, events } = ctx;
    const sysTrack = fakeTrack('remote-sys');
    const hostTrack = fakeTrack('remote-host');
    player.addTrack(sysTrack, { category: AUDIO_CATEGORY_SYSTEM });
    player.addTrack(hostTrack, { category: AUDIO_CATEGORY_HOST });
    assert.equal(video.muted, true, 'до старта видео беззвучно');
    assert.equal(player.playbackState().audioMode, 'element', 'до жеста микшер ещё не создан');

    const res = await player.start();
    assert.equal(res.audioMode, 'mixer');
    assert.equal(player.playbackState().audioMode, 'mixer');
    assert.equal(video.muted, true, 'в режиме микшера видео всегда беззвучно');
    assert.equal(log.contexts.length, 1);
    assert.deepEqual(player.mixer.sourceCounts(), { system: 1, host: 1 });
    // Видеоэлемент не участвует в громкости.
    assert.equal(player.mixer.groups.system.gain.value, 0.5);
    assert.equal(player.mixer.groups.host.gain.value, 0.7);

    // Ползунок «Звук экрана» меняет только систему.
    player.setSystemVolume(0.2);
    assert.equal(player.mixer.groups.system.gain.value, 0.2);
    assert.equal(player.mixer.groups.host.gain.value, 0.7);
    assert.equal(video.muted, true);
    // Ползунок «Голос ведущего» — только голос.
    player.setVoiceVolume(0.35);
    assert.equal(player.mixer.groups.host.gain.value, 0.35);
    assert.equal(player.mixer.groups.system.gain.value, 0.2);
    const st = player.playbackState();
    assert.equal(st.systemVolume, 0.2);
    assert.equal(st.hostVolume, 0.35);
    assert.equal(st.muted, false);

    // Mute глушит мастер, видео остаётся беззвучным, состояние — muted.
    player.setMuted(true);
    assert.equal(player.mixer.master.gain.value, 0);
    assert.equal(player.playbackState().muted, true);
    assert.equal(video.muted, true);
    player.setMuted(false);
    assert.equal(player.mixer.master.gain.value, 1);
    assert.equal(video.muted, true);

    // Пауза трансляции (blank) глушит микшер, restore возвращает звук.
    player.blank();
    assert.equal(player.mixer.master.gain.value, 0);
    assert.equal(video.srcObject, null);
    player.restore();
    assert.equal(player.mixer.master.gain.value, 1);
    assert.equal(video.srcObject, player.stream);

    // Дорожка, пришедшая после старта, сразу подключается к микшеру.
    const late = fakeTrack('late-sys');
    player.addTrack(late, { category: AUDIO_CATEGORY_SYSTEM });
    assert.equal(player.mixer.sourceCount(), 3);
    assert.equal(video.muted, true);

    // Переподключение: дорожки снимаются, контекст остаётся для новых.
    player.clearTracks();
    assert.equal(player.mixer.sourceCount(), 0);
    assert.equal(log.contexts.length, 1);
    assert.equal(player.playbackState().hasAudio, false);

    // Полный сброс закрывает контекст.
    player.reset();
    assert.equal(log.closed, 1);
    assert.equal(player.mixer.active, false);
    assert.ok(events.playback.length > 0);
  } finally {
    ctx.restoreGlobals();
  }
});

test('плеер: резервный режим без Web Audio управляет <video>.volume и muted', async () => {
  const ctx = makePlayer({ supported: false }, { systemVolume: 0.4, hostVolume: 0.6 });
  try {
    const { player, video } = ctx;
    assert.equal(player.playbackState().audioMode, 'element');
    const track = fakeTrack('remote-audio');
    player.addTrack(track, { category: AUDIO_CATEGORY_SYSTEM });
    assert.equal(video.muted, true);
    const res = await player.start();
    assert.equal(res.audioMode, 'element');
    assert.equal(video.muted, false);
    assert.equal(video.volume, 0.4);
    player.setSystemVolume(0.25);
    assert.equal(video.volume, 0.25);
    // Отдельный голос в резервном режиме недоступен — общая громкость не меняется.
    player.setVoiceVolume(0.9);
    assert.equal(video.volume, 0.25);
    player.setMuted(true);
    assert.equal(video.muted, true);
    assert.equal(player.playbackState().muted, true);
    player.setMuted(false);
    assert.equal(video.muted, false);
    assert.equal(player.playbackState().audioMode, 'element');
  } finally {
    ctx.restoreGlobals();
  }
});

test('плеер: AudioContext, приостановленный системой, возобновляется и показывает кнопку звука', async () => {
  const ctx = makePlayer({}, {});
  try {
    const { player, video, log, events } = ctx;
    const track = fakeTrack('a1');
    player.addTrack(track, { category: AUDIO_CATEGORY_HOST });
    await player.start();
    const audioCtx = log.contexts[0];
    assert.equal(audioCtx.state, 'running');
    // Имитация прерывания системой после сворачивания.
    audioCtx.state = 'suspended';
    audioCtx.emit('statechange');
    assert.equal(events.unmute.at(-1), true, 'должна появиться кнопка «Включить звук»');
    // Возврат на страницу: resume() запускает контекст, кнопка скрывается.
    await player.resumeIfNeeded();
    assert.equal(audioCtx.state, 'running');
    assert.equal(events.unmute.at(-1), false);
    assert.equal(video.muted, true);
  } finally {
    ctx.restoreGlobals();
  }
});

/* --------------------- iOS audioSession guard --------------------- */

test('iOS audioSession: play-and-record до захвата, playback после, восстановление при выключении', () => {
  const nav = { audioSession: { type: 'auto' } };
  const env = { navigator: nav };
  assert.equal(iosAudioSessionAvailable(env), true);
  assert.equal(iosAudioSessionType(env), 'auto');
  const guard = createIosMicSessionGuard(env);
  // На других платформах ничего не трогаем.
  assert.equal(guard.beforeCapture('android'), false);
  assert.equal(nav.audioSession.type, 'auto');
  assert.equal(guard.beforeCapture('ios'), true);
  assert.equal(nav.audioSession.type, 'play-and-record');
  assert.equal(guard.afterCapture(), true);
  assert.equal(nav.audioSession.type, 'playback');
  assert.equal(guard.restore(), true);
  assert.equal(nav.audioSession.type, 'auto');
  assert.equal(guard.active, false);
  // Повторный цикл и сохранение нестандартного исходного типа.
  nav.audioSession.type = 'soloAmbient';
  const guard2 = createIosMicSessionGuard(env);
  assert.equal(guard2.beforeCapture('ios'), true);
  assert.equal(guard2.afterCapture(), true);
  assert.equal(guard2.restore(), true);
  assert.equal(nav.audioSession.type, 'soloAmbient');
  // Без API — тихий отказ.
  const noApi = { navigator: {} };
  assert.equal(iosAudioSessionAvailable(noApi), false);
  assert.equal(setIosAudioSessionType('playback', noApi), false);
  assert.equal(createIosMicSessionGuard(noApi).beforeCapture('ios'), false);
  // Исключение в свойстве не ломает приложение.
  const throwing = { navigator: {} };
  Object.defineProperty(throwing.navigator, 'audioSession', {
    get() { throw new Error('denied'); },
  });
  assert.equal(iosAudioSessionAvailable(throwing), false);
  assert.equal(createIosMicSessionGuard(throwing).beforeCapture('ios'), false);
});

/* --------------------- Статические проверки UI/интеграции --------------------- */

test('UI: два отдельных ползунка «Звук экрана» и «Голос ведущего», честный текст', () => {
  const html = readFileSync(join(root, 'web-viewer', 'index.html'), 'utf8');
  const sys = html.match(/<input[^>]*id="volume"[^>]*>/);
  const voice = html.match(/<input[^>]*id="volumeVoice"[^>]*>/);
  assert.ok(sys, 'ползунок звука экрана должен быть в разметке');
  assert.ok(voice, 'ползунок голоса ведущего должен быть в разметке');
  assert.match(html, /id="volume"[\s\S]*type="range"|type="range"[^>]*id="volume"/);
  assert.match(html, /type="range"[^>]*id="volumeVoice"|id="volumeVoice"[^>]*type="range"/);
  assert.match(html, /Звук экрана/);
  assert.match(html, /Голос ведущего/);
  assert.match(html, /id="mixNote"/);
  assert.doesNotMatch(html, /звук трансляции не меняется/, 'старое обещание про неизменный звук убрано');
  assert.doesNotMatch(html, /не переключают звук телефона в режим звонка/);
  const css = readFileSync(join(root, 'web-viewer', 'styles', 'viewer.css'), 'utf8');
  assert.match(css, /\.mix\s*\{[\s\S]*grid-template-columns/);
  assert.match(css, /\.vol\.is-disabled/);
});

test('интеграция: viewer использует микшер, классификацию по mid и iOS-обход', () => {
  const viewer = readFileSync(join(root, 'web-viewer', 'src', 'viewer.js'), 'utf8');
  const player = readFileSync(join(root, 'web-viewer', 'src', 'player.js'), 'utf8');
  const webrtc = readFileSync(join(root, 'web-viewer', 'src', 'webrtc.js'), 'utf8');
  assert.match(viewer, /loadPlaybackPrefs\(/);
  assert.match(viewer, /savePlaybackPrefs\(/);
  assert.match(viewer, /player\.setSystemVolume\(/);
  assert.match(viewer, /player\.setVoiceVolume\(/);
  assert.match(viewer, /player\.primeAudio\(/);
  assert.match(viewer, /classifyAudioTrack\(/);
  assert.match(viewer, /iosMicSession\.beforeCapture\(/);
  assert.match(viewer, /iosMicSession\.afterCapture\(/);
  assert.match(viewer, /iosMicSession\.restore\(/);
  assert.doesNotMatch(viewer, /player\.setMuted\(!v\.muted\)/, 'mute не должен смотреть на video.muted в режиме микшера');
  assert.match(player, /playback-mixer\.js/);
  assert.match(player, /setHostVolume\(/);
  assert.match(player, /_applyAudioOutput\(/);
  assert.match(player, /mixer\.clearSources\(/);
  assert.match(webrtc, /ev\.transceiver/);
  assert.match(webrtc, /classifyAudioTrack\(/);
});
