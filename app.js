'use strict';

/* ------------------------------------------------------------------
   Варианты качества. height — целевая высота картинки,
   bitrate — максимальная скорость потока в битах в секунду.
------------------------------------------------------------------- */
const QUALITIES = [
  { label: '2K',    height: 1440, bitrate: 10_000_000, fps: 60 },
  { label: '1080p', height: 1080, bitrate: 6_000_000,  fps: 60 },
  { label: '720p',  height: 720,  bitrate: 3_000_000,  fps: 30 },
  { label: '480p',  height: 480,  bitrate: 1_500_000,  fps: 30 },
  { label: '360p',  height: 360,  bitrate: 900_000,    fps: 30 },
  { label: '144p',  height: 144,  bitrate: 350_000,    fps: 15 },
];

/* Публичные STUN-серверы. Своего сервера нет: они только помогают
   браузерам найти друг друга. Видео идёт напрямую.
   Серверов несколько: если один недоступен (например, его блокирует
   провайдер или VPN), сработают остальные. */
/* STUN-серверы по умолчанию. TURN сюда не входит: постоянные логины
   и пароли в публичном репозитории держать нельзя. Если пользователь
   хочет TURN (для строгих сетей, CGNAT, блокировки UDP), он вводит
   свои данные в разделе «Сеть» — они хранятся только в его браузере
   (localStorage) и в код не попадают. */
const DEFAULT_STUN = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];

const TURN_KEY = 'ss-turn-config';

/* Пользовательские TURN-серверы из localStorage. Формат: массив
   { urls, username, credential }. Пустой массив — только STUN. */
function loadTurnServers() {
  try {
    const raw = localStorage.getItem(TURN_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((x) => x && typeof x.urls === 'string' && x.urls.trim())
      .map((x) => ({
        urls: x.urls.trim(),
        ...(x.username ? { username: String(x.username) } : {}),
        ...(x.credential ? { credential: String(x.credential) } : {}),
      }));
  } catch {
    return [];
  }
}

function saveTurnServers(list) {
  try {
    if (!list || list.length === 0) localStorage.removeItem(TURN_KEY);
    else localStorage.setItem(TURN_KEY, JSON.stringify(list));
  } catch { /* закрыто */ }
}

/* Итоговый RTC_CONFIG: STUN + пользовательские TURN. */
function buildRtcConfig(forceTurn) {
  const turn = loadTurnServers();
  const iceServers = [...DEFAULT_STUN, ...turn];
  const cfg = {
    iceServers,
    // Один транспорт на всё соединение: меньше служебных пакетов и портов.
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    // iceCandidatePoolSize не задаём: в старом Chromium (Яндекс.Браузер,
    // старые Opera) пул кандидатов даёт iceGatheringState === 'complete'
    // сразу, а адреса в SDP ещё не попали. Код уходит без кандидатов,
    // и соединение висит вечно.
  };
  // Принудительно только TURN (для диагностики): убираем STUN.
  if (forceTurn && turn.length > 0) cfg.iceServers = turn;
  return cfg;
}

const RTC_CONFIG = buildRtcConfig(false);

/* Настройки микрофона: эхоподавление, шумоподавление, усиление голоса,
   один канал 48 кГц — так голос чище. */
const MIC_AUDIO = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: { ideal: 1 },
  sampleRate: { ideal: 48000 },
};

const AUDIO_MAX_BITRATE = 128_000;
const VOICE_BITRATE = 64_000;

const $ = (id) => document.getElementById(id);

/* --------------------------- Тема --------------------------- */
function showBanner(text) {
  const el = $('unsupported');
  el.textContent = text;
  el.hidden = false;
}

/* Проверяем браузер и телефон сразу при открытии страницы. */
(function checkBrowser() {
  const md = navigator.mediaDevices;
  if (!window.RTCPeerConnection) {
    showBanner('Этот браузер не умеет прямое соединение. Откройте сайт в Chrome, Edge, Firefox или Safari.');
    return;
  }
  if (window.isSecureContext === false || !md || !md.getUserMedia) {
    showBanner('Страница открыта без защищённого соединения (https). Голос и видео доступны только по https.');
  }
  if (!md || !md.getDisplayMedia) {
    const hint = $('captureHint');
    hint.hidden = false;
    hint.textContent = 'Показывать экран можно только с компьютера: Chrome, Edge, Firefox или Safari. С телефона или планшета можно смотреть чужую трансляцию — откройте вкладку «Я смотрю».';
  }
})();

const THEME_KEY = 'ss-theme';
const themeBtn = $('btnTheme');

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeBtn.textContent = theme === 'dark' ? 'Тёмная тема' : 'Светлая тема';
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* закрыто */ }
}

themeBtn.addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
});

applyTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

/* ---------------------------- Вкладки ---------------------------- */
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.panel').forEach((p) => {
      p.classList.toggle('active', p.id === 'panel-' + tab.dataset.role);
    });
  });
});

/* --------------------------- Громкость --------------------------- */
let audioCtx = null;

function getAudioCtx() {
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    try { audioCtx = new Ctor(); } catch { return null; }
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

/* Плеер звука. Играем через тег <audio>: так звук надёжно работает
   во всех браузерах, включая Safari и телефоны. Если громкость поднята
   выше 100%, дополнительно включаем усилитель на Web Audio. */
const players = [];

function createPlayer(getVolume) {
  const el = document.createElement('audio');
  el.autoplay = true;
  el.setAttribute('playsinline', '');
  el.preload = 'auto';
  el.style.display = 'none';
  document.body.appendChild(el);

  let stream = null;
  let ctx = null;
  let srcNode = null;
  let gainNode = null;
  let boosted = false;

  const target = () => {
    const v = Number(getVolume());
    if (!isFinite(v)) return 1;
    return Math.max(0, Math.min(3, v));
  };

  function stopBoost() {
    if (srcNode) { try { srcNode.disconnect(); } catch { /* уже */ } srcNode = null; }
    if (gainNode) { try { gainNode.disconnect(); } catch { /* уже */ } gainNode = null; }
    boosted = false;
    el.muted = false;
  }

  function apply() {
    if (!stream) return;
    const v = target();
    if (v > 1.001) {
      if (!boosted) {
        const c = getAudioCtx();
        if (c && typeof c.createMediaStreamSource === 'function') {
          try {
            const s = c.createMediaStreamSource(stream);
            const g = c.createGain();
            s.connect(g);
            g.connect(c.destination);
            srcNode = s;
            gainNode = g;
            ctx = c;
            boosted = true;
            el.muted = true;
          } catch {
            stopBoost();
          }
        }
      }
      if (boosted && gainNode && ctx) {
        try { gainNode.gain.setTargetAtTime(v, ctx.currentTime, 0.02); } catch { gainNode.gain.value = v; }
        return;
      }
      el.volume = 1;
      return;
    }
    if (boosted) stopBoost();
    el.volume = Math.max(0, Math.min(1, v));
  }

  const player = {
    play(newStream) {
      stopBoost();
      stream = newStream;
      el.srcObject = newStream;
      apply();
      const p = el.play();
      if (p && p.catch) p.catch(() => {
        // iOS Safari не даёт играть звук без касания: показываем кнопку.
        showUnmute();
      });
    },
    update() { apply(); },
    unlock() {
      if (!stream) return;
      if (el.paused) {
        const p = el.play();
        if (p && p.catch) p.catch(() => {});
      }
      if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    },
    stop() {
      stopBoost();
      stream = null;
      el.srcObject = null;
      try { el.pause(); } catch { /* уже */ }
    },
  };
  players.push(player);
  return player;
}

/* Кнопка «включить звук» поверх видео. Показываем, когда браузер
   не дал запустить звук без касания (iOS Safari, часть Android). */
function showUnmute() {
  const btn = $('btnUnmute');
  if (btn) btn.hidden = false;
}

function hideUnmute() {
  const btn = $('btnUnmute');
  if (btn) btn.hidden = true;
}

/* Телефон и Safari иногда не дают включить звук без касания.
   Первое касание или нажатие клавиши показывает звук. */
function unlockAudio() {
  players.forEach((p) => p.unlock());
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  hideUnmute();
}
document.addEventListener('pointerdown', unlockAudio, true);
document.addEventListener('keydown', unlockAudio, true);

$('btnUnmute').addEventListener('click', (ev) => {
  ev.stopPropagation();
  unlockAudio();
});

/* Ползунок громкости. Запоминает значение в браузере. */
function initVolumeSlider(inputId, outId, key, onChange) {
  const input = $(inputId);
  const out = $(outId);
  let start = 1;
  try {
    const saved = parseFloat(localStorage.getItem(key));
    if (isFinite(saved) && saved >= 0 && saved <= 3) start = saved;
  } catch { /* закрыто */ }
  input.value = String(start);
  const render = () => {
    const val = Number(input.value);
    out.textContent = Math.round(val * 100) + '%';
    try { localStorage.setItem(key, String(val)); } catch { /* закрыто */ }
    if (onChange) onChange(val);
  };
  input.addEventListener('input', render);
  render();
  return () => Number(input.value);
}

const senderPlayer = createPlayer(() => Number($('senderVol').value));
const viewerVoicePlayer = createPlayer(() => Number($('voiceVol').value));
const viewerStreamPlayer = createPlayer(() => Number($('streamVol').value));

initVolumeSlider('senderVol', 'senderVolOut', 'ss-vol-sender-voice', () => senderPlayer.update());
initVolumeSlider('voiceVol', 'voiceVolOut', 'ss-vol-voice', () => viewerVoicePlayer.update());
initVolumeSlider('streamVol', 'streamVolOut', 'ss-vol-stream', () => viewerStreamPlayer.update());

/* --------------------------- Помощники --------------------------- */
/* Метка качества по высоте: 1440 → 2K, 1080 → 1080p и т. д. */
function labelForHeight(height) {
  const q = QUALITIES.find((x) => x.height <= height) || QUALITIES[QUALITIES.length - 1];
  return q.label;
}

/* Старые Safari не знают pc.connectionState — берём iceConnectionState. */
function pcState(pc) {
  if (pc.connectionState) return pc.connectionState;
  const ice = pc.iceConnectionState;
  if (ice === 'completed' || ice === 'connected') return 'connected';
  if (ice === 'checking') return 'connecting';
  if (ice === 'disconnected') return 'disconnected';
  if (ice === 'failed') return 'failed';
  if (ice === 'closed') return 'closed';
  return 'new';
}

function setStatus(el, text, kind = 'idle') {
  el.textContent = text;
  el.dataset.kind = kind;
}

/* Чистим код перед разбором. Важно сохранить перевод строки
   в конце: без него браузер считает последнюю строку SDP ошибкой. */
function cleanSdp(text) {
  const s = (text || '')
    .replace(/^\uFEFF/, '')
    // Невидимые символы, которые появляются при копировании из мессенджеров.
    .replace(/[\u200B-\u200D\u2060]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  return s ? s + '\n' : s;
}

function isSdp(text) {
  return text.startsWith('v=0');
}

/* Короткий код для пересылки. Код соединения (SDP) длинный, потому что
   повторяет одни и те же строки. Кодировщик (codec.js) заменяет частые
   строки номерами из словаря, отпечаток ключа пакует в 32 байта, а
   остаток сжимает и пишет в одну строку с меткой SS6. и контрольной
   суммой. Старые коды SS1:–SS5: и обычные длинные с v=0 тоже
   принимаются. */
const CODE_PREFIX = (window.SSCodec && window.SSCodec.V6_PREFIX) || 'SS6.';

/* Идентификатор сессии: 4 случайных байта. Он попадает в код
   приглашения и в ответ; при подключении сверяем, что ответ сделан
   на это же приглашение. */
function newSessionId() {
  try {
    const buf = new Uint8Array(4);
    crypto.getRandomValues(buf);
    return (buf[0] | (buf[1] << 8) | (buf[2] << 16) | (buf[3] << 24)) >>> 0;
  } catch {
    return (Math.random() * 0xffffffff) >>> 0;
  }
}

async function encodeCode(sdp, opts) {
  if (window.SSCodec) return window.SSCodec.encode(sdp, opts);
  return cleanSdp(sdp);
}

async function decodeCode(text) {
  if (window.SSCodec) return window.SSCodec.decode(text);
  return cleanSdp(text);
}

/* Разбор кода с метаданными SS6 (тип, id сессии). Для старых форматов
   возвращает только sdp. */
async function decodeCodeInfo(text) {
  if (!window.SSCodec) return { sdp: cleanSdp(text), info: null };
  const sdp = await window.SSCodec.decode(text);
  let info = null;
  try {
    if (window.SSCodec.inspect) info = window.SSCodec.inspect(text);
  } catch { info = null; }
  return { sdp, info };
}


/* Понятный текст для частых ошибок доступа к экрану и микрофону. */
function explainCaptureError(err) {
  const name = err && err.name ? err.name : '';
  if (name === 'NotAllowedError' || name === 'AbortError') return 'Вы не выбрали экран или запретили доступ. Нажмите кнопку и попробуйте снова.';
  if (name === 'NotFoundError') return 'Не найдено подходящее устройство для захвата.';
  if (name === 'NotReadableError') return 'Устройство занято другой программой. Закройте её и попробуйте снова.';
  if (name === 'OverconstrainedError') return 'Браузер не смог дать нужные параметры захвата.';
  if (name === 'SecurityError') return 'Браузер запретил захват на этой странице.';
  return 'Не удалось начать захват: ' + (err && err.message ? err.message : String(err));
}

/* Буфер воспроизведения. Два режима:
   'low'    — минимальная задержка (по умолчанию): видео 0, голос 20 мс;
   'stable' — плавнее на плохой сети: видео 120 мс, голос 60 мс.
   Режим хранится в localStorage и применяется ко всем приёмникам. */
const LATENCY_KEY = 'ss-latency-mode';
let latencyMode = 'low';
try {
  const saved = localStorage.getItem(LATENCY_KEY);
  if (saved === 'stable' || saved === 'low') latencyMode = saved;
} catch { /* закрыто */ }

function latencyDelays() {
  return latencyMode === 'stable'
    ? { video: 0.12, audio: 0.06 }
    : { video: 0, audio: 0.02 };
}

function setLowLatency(receiver, kind) {
  const d = latencyDelays();
  const delay = kind === 'audio' ? d.audio : d.video;
  try { receiver.playoutDelayHint = delay; } catch { /* не поддерживается */ }
  try { receiver.jitterBufferTarget = delay * 1000; } catch { /* не поддерживается */ }
}

function setLatencyMode(mode) {
  latencyMode = mode === 'stable' ? 'stable' : 'low';
  try { localStorage.setItem(LATENCY_KEY, latencyMode); } catch { /* закрыто */ }
  // Переприменяем к активным приёмникам.
  const pcs = [S.pc, V.pc].filter(Boolean);
  pcs.forEach((pc) => {
    try {
      pc.getTransceivers().forEach((t) => {
        if (t.receiver && t.receiver.track) setLowLatency(t.receiver, t.receiver.track.kind);
      });
    } catch { /* необязательно */ }
  });
}

/* Коротко пишем, как соединились браузеры. Это помогает понять,
   почему связь не работает: например, если кругом только VPN или
   блокировщик рекламы. */
async function describeConnection(pc) {
  try {
    const stats = await pc.getStats();
    const cands = new Map();
    let pair = null;
    stats.forEach((r) => {
      if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands.set(r.id, r);
      if (r.type === 'candidate-pair' && r.state === 'succeeded') {
        if (r.selected || r.nominated) pair = r;
        else if (!pair) pair = r;
      }
    });
    if (!pair) return '';
    const lc = cands.get(pair.localCandidateId);
    const rc = cands.get(pair.remoteCandidateId);
    const types = {
      host: 'прямая сеть',
      srflx: 'через NAT',
      prflx: 'прямая связь',
      relay: 'через промежуточный сервер',
    };
    const parts = ['Связь: ' + (types[lc && lc.candidateType] || 'установлена')];
    if (rc && rc.candidateType === 'relay') parts.push('через промежуточный сервер');
    if (typeof pair.currentRoundTripTime === 'number') {
      parts.push('отклик ' + Math.max(1, Math.round(pair.currentRoundTripTime * 1000)) + ' мс');
    }
    return parts.join(', ') + '.';
  } catch {
    return '';
  }
}

function setDiag(id, text) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
}

/* Берём микрофон с хорошими настройками. Если браузер не принял
   какие-то параметры, пробуем упрощённый набор. При ошибке вернём null.

   Важно: getUserMedia не отменяется. Если мы перестали ждать по
   таймауту, а поток пришёл позже, его дорожки надо сразу остановить,
   иначе микрофон останется включённым (индикатор в браузере горит,
   батарея садится). Параллельные запросы тоже не запускаем: один
   запрос — один ответ. */
let micRequest = null;

function stopStreamTracks(stream) {
  if (!stream) return;
  try {
    stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* уже */ } });
  } catch { /* не поток */ }
}

async function getMicStream() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return null;
  // Уже спрашиваем — возвращаем тот же промис, второй запрос не нужен.
  if (micRequest) return micRequest;

  const run = (async () => {
    const attempts = [
      { audio: MIC_AUDIO, video: false },
      { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false },
      { audio: true, video: false },
    ];
    for (const constraints of attempts) {
      let timer = null;
      let timedOut = false;
      try {
        // На iOS запрос может висеть, если окно разрешения закрыли или
        // система не ответила. Ограничиваем ожидание, чтобы кнопка не залипла.
        const pending = navigator.mediaDevices.getUserMedia(constraints);
        const timeout = new Promise((_, rej) => {
          timer = setTimeout(() => { timedOut = true; rej(new Error('mic-timeout')); }, 20000);
        });
        let stream;
        try {
          stream = await Promise.race([pending, timeout]);
        } catch (raceErr) {
          // Поток мог прийти уже после таймаута — гасим его, чтобы не
          // оставить микрофон включённым.
          if (timedOut) {
            pending.then((late) => stopStreamTracks(late)).catch(() => {});
          }
          throw raceErr;
        } finally {
          if (timer) clearTimeout(timer);
        }
        const track = stream.getAudioTracks()[0];
        if (track) {
          try { track.contentHint = 'speech'; } catch { /* необязательно */ }
          return stream;
        }
        stopStreamTracks(stream);
      } catch (err) {
        // Запрет доступа или отсутствие микрофона: заново не спрашиваем.
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError' || err.name === 'NotFoundError')) {
          return null;
        }
        // Таймаут или другая ошибка: пробуем следующий набор настроек.
      }
    }
    return null;
  })();

  micRequest = run;
  try {
    return await run;
  } finally {
    if (micRequest === run) micRequest = null;
  }
}

/* Маленький индикатор уровня микрофона. По нему видно, слышит ли
   нас программа и не молчит ли микрофон. */
function createMicMeter(stream, wrapEl, barEl, noteEl) {
  const track = stream.getAudioTracks()[0] || null;
  const label = (track && track.label) ? track.label : 'микрофон';
  const idleText = 'Уровень микрофона: ' + label;
  wrapEl.hidden = false;
  noteEl.textContent = idleText;

  let raf = 0;
  let analyser = null;
  let srcNode = null;
  let lastLoud = performance.now();
  let warned = false;

  const ctx = getAudioCtx();
  if (ctx && typeof ctx.createAnalyser === 'function') {
    try {
      srcNode = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      srcNode.connect(analyser);
    } catch {
      analyser = null;
    }
  }

  if (analyser && typeof analyser.getFloatTimeDomainData === 'function') {
    const buf = new Float32Array(analyser.fftSize);
    const tick = () => {
      if (!analyser) return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      const pct = Math.min(100, Math.round(rms * 400));
      barEl.style.width = pct + '%';
      if (pct > 6) {
        lastLoud = performance.now();
        warned = false;
        noteEl.textContent = idleText;
      } else if (!warned && performance.now() - lastLoud > 6000) {
        warned = true;
        noteEl.textContent = 'Микрофон молчит. Проверьте, что он включён и не занят другой программой.';
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
  } else {
    noteEl.textContent = idleText + '. Уровень в этом браузере не показывается.';
  }

  return {
    stop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      analyser = null;
      if (srcNode) { try { srcNode.disconnect(); } catch { /* уже */ } srcNode = null; }
      barEl.style.width = '0%';
      wrapEl.hidden = true;
    },
  };
}

/* Скорость звуковой дорожки. Голосу хватает 64 кбит/с — opus на этой
   скорости звучит чисто. Звуку экрана даём больше, чтобы музыка и
   эффекты не хрипели. */
async function tuneAudioSender(sender, bitrate) {
  if (!sender || !sender.track) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = bitrate || AUDIO_MAX_BITRATE;
    await sender.setParameters(params);
  } catch { /* необязательная настройка */ }
}

/* Сколько ICE-кандидатов уже попало в локальное описание. */
function countCandidates(pc) {
  try {
    const sdp = pc.localDescription && pc.localDescription.sdp ? pc.localDescription.sdp : '';
    const m = sdp.match(/^a=candidate:/gm);
    return m ? m.length : 0;
  } catch {
    return 0;
  }
}

/* Сборщик кандидатов. Вешаем сразу после создания PeerConnection,
   до createOffer: иначе события icecandidate успевают пройти раньше,
   чем мы начнём их слушать, и кандидаты теряются. Safari и часть
   сборок Chromium (Яндекс.Браузер) не кладут адреса в localDescription —
   они приходят только этими событиями. */
function createIceCollector(pc) {
  const lines = [];
  let done = pc.iceGatheringState === 'complete';
  const onCandidate = (ev) => {
    if (ev.candidate && ev.candidate.candidate) lines.push(ev.candidate.candidate);
    else if (!ev.candidate) done = true;
  };
  const onState = () => {
    if (pc.iceGatheringState === 'complete') done = true;
  };
  pc.addEventListener('icecandidate', onCandidate);
  pc.addEventListener('icegatheringstatechange', onState);
  return {
    lines,
    get done() { return done || pc.iceGatheringState === 'complete'; },
    stop() {
      pc.removeEventListener('icecandidate', onCandidate);
      pc.removeEventListener('icegatheringstatechange', onState);
    },
  };
}

/* Ждём, пока браузер соберёт сетевые адреса (кандидаты ICE).
   Считаем их двумя способами: из localDescription и из событий
   icecandidate (через сборщик). */
function waitForIce(pc, collector, timeoutMs = 12000) {
  return new Promise((resolve) => {
    const started = performance.now();
    const lines = collector ? collector.lines : [];
    let finished = false;

    const total = () => countCandidates(pc) || lines.length;

    const finish = (timedOut) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (collector) collector.stop();
      resolve({
        timedOut,
        ms: Math.round(performance.now() - started),
        candidates: total(),
        lines,
      });
    };

    const check = () => {
      const done = collector ? collector.done : pc.iceGatheringState === 'complete';
      if (done && total() > 0) finish(false);
    };

    const timer = setTimeout(() => finish(true), timeoutMs);
    // Опрос на случай, если событие не пришло (старые сборки Chromium).
    const poll = setInterval(check, 150);
    pc.addEventListener('icegatheringstatechange', check);
    pc.addEventListener('icecandidate', check);
    check();
  });
}

/* Если кандидатов нет совсем, выясняем причину отдельной пробой:
   собираем адреса без STUN-серверов. Есть адреса — значит, браузер
   режет только STUN (VPN, прокси, «Защита»). Нет и их — браузер
   вообще не пускает WebRTC (политика прокси, расширение, настройка). */
async function probeIce() {
  let pc = null;
  try {
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.createDataChannel('probe');
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const lines = [];
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2500);
      pc.addEventListener('icecandidate', (ev) => {
        if (ev.candidate && ev.candidate.candidate) {
          lines.push(ev.candidate.candidate);
          clearTimeout(t);
          resolve();
        }
      });
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
      });
    });
    return { host: lines.length, sample: lines[0] || '' };
  } catch {
    return { host: 0, sample: '' };
  } finally {
    if (pc) { try { pc.close(); } catch { /* уже */ } }
  }
}

/* SDP с кандидатами. Берём и то, что браузер уже положил в
   localDescription, и то, что пришло событиями icecandidate: раньше
   при наличии хотя бы одного кандидата в SDP остальные терялись.
   Дубли убираем по строке кандидата, в конец списка ставим
   a=end-of-candidates. */
function sdpWithCandidates(sdp, lines) {
  const extra = (lines || []).filter((c) => typeof c === 'string' && c.trim());
  const arr = sdp.split('\n');
  // Что уже есть в SDP.
  const seen = new Set();
  for (const l of arr) {
    if (l.startsWith('a=candidate:')) seen.add(l.slice(2).trim());
  }
  const toAdd = [];
  for (const c of extra) {
    const key = c.trim();
    if (!seen.has(key)) { seen.add(key); toAdd.push('a=' + key); }
  }
  // Если в SDP кандидатов нет, а из событий пришли — вставляем их в
  // первую m-секцию (при BUNDLE все адреса на одном транспорте).
  const hasInSdp = /^a=candidate:/m.test(sdp);
  let out = arr;
  if (toAdd.length > 0) {
    if (hasInSdp) {
      // Дописываем после последнего кандидата в первой m-секции.
      let lastCand = -1;
      for (let i = 0; i < arr.length; i++) {
        if (arr[i].startsWith('a=candidate:')) lastCand = i;
        if (lastCand >= 0 && arr[i].startsWith('m=') && i > lastCand) break;
      }
      out = [...arr.slice(0, lastCand + 1), ...toAdd, ...arr.slice(lastCand + 1)];
    } else {
      let insertAt = arr.length;
      for (let i = 0; i < arr.length; i++) {
        if (arr[i].startsWith('m=')) {
          insertAt = arr.length;
          for (let j = i + 1; j < arr.length; j++) {
            if (arr[j].startsWith('m=')) { insertAt = j; break; }
          }
          break;
        }
      }
      out = [...arr.slice(0, insertAt), ...toAdd, ...arr.slice(insertAt)];
    }
  }
  // end-of-candidates — один раз, после последнего кандидата.
  if (!out.some((l) => l.startsWith('a=end-of-candidates'))) {
    let last = -1;
    for (let i = 0; i < out.length; i++) if (out[i].startsWith('a=candidate:')) last = i;
    if (last >= 0) out = [...out.slice(0, last + 1), 'a=end-of-candidates', ...out.slice(last + 1)];
  }
  return out.join('\n');
}

async function copyText(text, button) {
  if (!text) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    /* попробуем запасной способ */
  }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  const old = button.textContent;
  button.textContent = ok ? 'Скопировано' : 'Не удалось скопировать';
  setTimeout(() => { button.textContent = old; }, 1500);
}

/* Выбираем кодеки видео.
   Первым всегда Constrained Baseline H.264 (profile-level-id 42e0… или
   4200…): его умеют все — Chrome, Яндекс, Firefox, Safari. Если поставить
   первым High/level 5.x, Safari и Chromium не договариваются о профиле:
   соединение поднимается, а картинки нет.
   Дальше — остальные H.264, потом VP8 запасным.
   К rtx добавляем red и ulpfec, если браузер их отдаёт: без них часть
   браузеров отвергает список целиком. */
function preferH264(pc) {
  try {
    if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
    const all = RTCRtpSender.getCapabilities('video').codecs || [];
    const mime = (c) => (c.mimeType || '').toLowerCase();
    const h264 = all.filter((c) => mime(c) === 'video/h264');
    if (h264.length === 0) return;
    const vp8 = all.filter((c) => mime(c) === 'video/vp8');
    const rtx = all.filter((c) => mime(c) === 'video/rtx');
    const red = all.filter((c) => mime(c) === 'video/red');
    const ulpfec = all.filter((c) => mime(c) === 'video/ulpfec');

    const profileOf = (c) => {
      const m = /profile-level-id=([0-9a-f]{6})/i.exec(c.sdpFmtpLine || '');
      return m ? m[1].toLowerCase() : '';
    };
    const isBaseline = (c) => {
      const p = profileOf(c);
      return p.startsWith('42e0') || p.startsWith('4200');
    };
    const levelOf = (c) => {
      const p = profileOf(c);
      return p ? parseInt(p.slice(4), 16) : 0;
    };
    // Baseline первыми (внутри группы — старший уровень впереди), потом
    // остальные H.264 по убыванию уровня.
    const baseline = h264.filter(isBaseline).sort((a, b) => levelOf(b) - levelOf(a));
    const rest = h264.filter((c) => !isBaseline(c)).sort((a, b) => levelOf(b) - levelOf(a));
    const h264Sorted = [...baseline, ...rest];

    const extras = [...rtx, ...red, ...ulpfec];
    const chosen = [...h264Sorted, ...vp8, ...extras];
    if (chosen.length === 0) return;

    // Настройку ставим всем видео-трансиверам: и отправителю, и приёмнику.
    const videoTrs = pc.getTransceivers().filter((t) =>
      (t.sender && t.sender.track && t.sender.track.kind === 'video') ||
      (t.receiver && t.receiver.track && t.receiver.track.kind === 'video')
    );
    if (videoTrs.length === 0) return;

    for (const tr of videoTrs) {
      if (typeof tr.setCodecPreferences !== 'function') continue;
      try {
        tr.setCodecPreferences(chosen);
      } catch {
        // Safari строг к списку: пробуем проще — baseline, потом baseline+rtx.
        try { tr.setCodecPreferences(baseline); } catch {
          try { tr.setCodecPreferences([...baseline, ...rtx]); } catch { /* обычный выбор */ }
        }
      }
    }
  } catch {
    /* Если браузер не принял настройку, останется обычный выбор кодека */
  }
}

/* Аудио: opus первым. red, CN и telephone-event оставляем в конце —
   без них Safari и часть сборок Chromium отвергают список целиком. */
function preferOpus(pc) {
  try {
    if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
    const all = RTCRtpSender.getCapabilities('audio').codecs || [];
    const mime = (c) => (c.mimeType || '').toLowerCase();
    const opus = all.filter((c) => mime(c) === 'audio/opus');
    if (opus.length === 0) return;
    const red = all.filter((c) => mime(c) === 'audio/red');
    const cn = all.filter((c) => mime(c) === 'audio/cn');
    const tel = all.filter((c) => mime(c) === 'audio/telephone-event');
    const chosen = [...opus, ...red, ...cn, ...tel];
    if (chosen.length === 0) return;
    const audioTrs = pc.getTransceivers().filter((t) =>
      (t.sender && t.sender.track && t.sender.track.kind === 'audio') ||
      (t.receiver && t.receiver.track && t.receiver.track.kind === 'audio')
    );
    for (const t of audioTrs) {
      if (typeof t.setCodecPreferences !== 'function') continue;
      try { t.setCodecPreferences(chosen); } catch {
        try { t.setCodecPreferences(opus); } catch { /* необязательно */ }
      }
    }
  } catch {
    /* необязательная настройка */
  }
}

/* Если после принятия ответа соединение не поднялось за 35 секунд,
   показываем подсказку и состояние: ICE, кандидаты, сигнализация.
   Так видно, дело в кодах, в сети или в браузере. */
function startConnectTimeout(pc, statusEl) {
  clearTimeout(S.connectTimer);
  S.connectTimer = setTimeout(() => {
    if (!S.pc || S.pc !== pc) return;
    const st = pcState(pc);
    if (st === 'connected') return;
    const local = countCandidates(pc);
    let remote = 0;
    try {
      const sdp = pc.remoteDescription && pc.remoteDescription.sdp ? pc.remoteDescription.sdp : '';
      const m = sdp.match(/^a=candidate:/gm);
      remote = m ? m.length : 0;
    } catch { /* нет описания */ }
    setStatus(statusEl, 'Соединение не поднялось за 35 секунд.', 'error');
    setDiag('senderDiag',
      'Состояние: ' + st + ', ICE ' + pc.iceConnectionState +
      ', адресов в вашем коде ' + local + ', в ответе друга ' + remote + '. ' +
      (local === 0 || remote === 0
        ? 'Один из кодов пришёл без сетевых адресов — пересоздайте его.'
        : 'Проверьте, что ответ сделан на этот же код-приглашение. Если коды верные, мешает сеть: VPN, блокировщик рекламы или мобильный оператор с CGNAT. TURN-сервера у сайта нет, поэтому часть сетей не соединится.'));
  }, 35000);
}

function stopConnectTimeout() {
  clearTimeout(S.connectTimer);
  S.connectTimer = null;
}

/* ================================================================
   Я ТРАНСЛИРУЮ
================================================================ */
const S = {
  pc: null,
  dc: null,
  stream: null,
  track: null,
  micStream: null,
  micTrack: null,
  micMeter: null,
  videoSender: null,
  micTransceiver: null,
  screenAudioTransceiver: null,
  baseWidth: 2560,
  baseHeight: 1440,
  qualityLabel: '2K',
  statsTimer: null,
  lastBytes: 0,
  lastTs: 0,
  lastLossCheck: 0,
  lastLost: 0,
  lastSent: 0,
  autoDowngrades: 0,
  lossStreak: 0,
  qualityBusy: false,
  qualityPending: null,
  connecting: false,
  connectTimer: null,
  starting: false,
  sessionId: 0,
  smoothLoss: null,
  recoverStreak: 0,
  lastQualitySwitch: 0,
  manualQuality: false,
  reconnectTimer: null,
  forceTurn: false,
};

/* Следим за отдачей и адаптируем качество.
   Пороги разные для снижения и повышения, показатели сглаживаются,
   между переключениями пауза — чтобы не дёргать профиль из-за
   случайного всплеска. Ручной выбор зрителя отключает автоматику. */
function startSenderStats() {
  stopSenderStats();
  S.statsTimer = setInterval(async () => {
    if (!S.pc) return;
    try {
      const stats = await S.pc.getStats();
      let outbound = null;
      let remoteIn = null;
      stats.forEach((r) => {
        if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) outbound = r;
        // Потери считает приёмник и присылает в RTCP — они лежат в
        // remote-inbound-rtp, а не в outbound-rtp.
        if (r.type === 'remote-inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) remoteIn = r;
      });
      if (!outbound) return;

      const now = performance.now();
      let mbps = null;
      if (S.lastTs && typeof outbound.bytesSent === 'number' && outbound.bytesSent >= S.lastBytes) {
        mbps = ((outbound.bytesSent - S.lastBytes) * 8) / ((now - S.lastTs) / 1000) / 1e6;
      }
      if (typeof outbound.bytesSent === 'number') {
        S.lastBytes = outbound.bytesSent;
        S.lastTs = now;
      }

      // Доля потерь за последний интервал: дельта packetsLost из
      // remote-inbound-rtp к дельте packetsSent из outbound-rtp.
      let lossPct = null;
      if (remoteIn && typeof remoteIn.packetsLost === 'number' &&
          typeof outbound.packetsSent === 'number') {
        const sent = outbound.packetsSent;
        const lost = remoteIn.packetsLost;
        if (S.lastLossCheck && sent >= S.lastSent && lost >= S.lastLost) {
          const dSent = sent - S.lastSent;
          const dLost = lost - S.lastLost;
          if (dSent + dLost > 0) lossPct = (dLost / (dSent + dLost)) * 100;
        }
        S.lastSent = sent;
        S.lastLost = lost;
        S.lastLossCheck = now;
      }

      // RTT и джиттер из remote-inbound-rtp.
      const rttMs = (remoteIn && typeof remoteIn.roundTripTime === 'number')
        ? Math.round(remoteIn.roundTripTime * 1000) : null;
      const jitterMs = (remoteIn && typeof remoteIn.jitter === 'number')
        ? Math.round(remoteIn.jitter * 1000) : null;

      // Сглаживание: экспоненциальное среднее (вес нового замера 0.35).
      if (lossPct !== null) {
        S.smoothLoss = S.smoothLoss === null ? lossPct : S.smoothLoss * 0.65 + lossPct * 0.35;
      }

      const parts = [];
      if (outbound.frameWidth && outbound.frameHeight) parts.push(outbound.frameWidth + '×' + outbound.frameHeight);
      if (outbound.framesPerSecond) parts.push(Math.round(outbound.framesPerSecond) + ' кадров/с');
      if (mbps !== null) parts.push(mbps.toFixed(1) + ' Мбит/с');
      if (lossPct !== null) parts.push('потери ' + lossPct.toFixed(1) + '%');
      if (rttMs !== null) parts.push('отклик ' + rttMs + ' мс');
      if (jitterMs !== null) parts.push('джиттер ' + jitterMs + ' мс');
      if (parts.length) $('senderStats').textContent = 'Отдача: ' + parts.join(' · ');

      // Адаптация. Ручной выбор зрителя отключает автоматику.
      if (S.manualQuality) return;
      const smooth = S.smoothLoss;
      if (smooth === null) return;
      const sinceSwitch = now - S.lastQualitySwitch;

      // Снижение: потери выше 8% три замера подряд и пауза после
      // прошлого переключения (не чаще раза в 8 секунд).
      if (lossPct !== null && lossPct > 8) {
        S.lossStreak++;
        if (S.lossStreak >= 3 && sinceSwitch > 8000) {
          S.lossStreak = 0;
          const idx = QUALITIES.findIndex((q) => q.label === S.qualityLabel);
          const next = QUALITIES[Math.min(QUALITIES.length - 1, idx + 1)];
          if (next && idx >= 0 && next.height !== QUALITIES[idx].height) {
            S.lastQualitySwitch = now;
            S.autoDowngrades++;
            applySenderQuality(next.height);
          }
        }
      } else if (lossPct !== null) {
        S.lossStreak = 0;
      }

      // Повышение: потери стабильно низкие (меньше 2%) восемь замеров
      // подряд (16 секунд) и есть куда расти — возвращаем ступень вверх.
      if (smooth < 2 && S.autoDowngrades > 0) {
        S.recoverStreak++;
        if (S.recoverStreak >= 8 && sinceSwitch > 16000) {
          S.recoverStreak = 0;
          const idx = QUALITIES.findIndex((q) => q.label === S.qualityLabel);
          const prev = QUALITIES[Math.max(0, idx - 1)];
          if (prev && idx > 0 && prev.height !== QUALITIES[idx].height) {
            S.lastQualitySwitch = now;
            S.autoDowngrades--;
            applySenderQuality(prev.height);
          }
        }
      } else if (smooth >= 2) {
        S.recoverStreak = 0;
      }
    } catch { /* статистика необязательна */ }
  }, 2000);
}

function stopSenderStats() {
  if (S.statsTimer) {
    clearInterval(S.statsTimer);
    S.statsTimer = null;
  }
  S.lastBytes = 0;
  S.lastTs = 0;
  S.lastLossCheck = 0;
  S.lastLost = 0;
  S.lastSent = 0;
  S.autoDowngrades = 0;
  S.lossStreak = 0;
  S.recoverStreak = 0;
  S.smoothLoss = null;
  S.lastQualitySwitch = 0;
  S.manualQuality = false;
}

function stopSenderSession(clearUi) {
  stopConnectTimeout();
  if (S.dc) {
    try { S.dc.close(); } catch { /* уже закрыт */ }
    S.dc = null;
  }
  if (S.pc) {
    S.pc.onconnectionstatechange = null;
  S.pc.oniceconnectionstatechange = null;
    try { S.pc.close(); } catch { /* уже закрыт */ }
    S.pc = null;
  }
  if (S.track) {
    S.track.removeEventListener('ended', onShareEnded);
    if (clearUi) { try { S.track.stop(); } catch { /* уже остановлен */ } }
  }
  if (clearUi && S.stream) {
    S.stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* уже остановлен */ } });
  }
  if (clearUi && S.micStream) {
    S.micStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* уже остановлен */ } });
  }
  if (S.micMeter) { S.micMeter.stop(); S.micMeter = null; }
  S.stream = null;
  S.track = null;
  S.micStream = null;
  S.micTrack = null;
  S.videoSender = null;
  S.micTransceiver = null;
  S.screenAudioTransceiver = null;
  stopSenderStats();

  if (clearUi) {
    senderPlayer.stop();
    setDiag('senderDiag', '');
    $('senderStats').textContent = '';
    $('senderOffer').value = '';
    $('senderAnswer').value = '';
    $('btnCopyOffer').disabled = true;
    $('btnConnect').disabled = true;
    $('senderPreview').srcObject = null;
    $('senderPreviewWrap').hidden = true;
    $('captureInfo').hidden = true;
    $('senderQuality').hidden = true;
    const micBtn = $('btnSenderMic');
    micBtn.hidden = true;
    micBtn.disabled = true;
    micBtn.textContent = 'Микрофон: включён';
    const btn = $('btnStart');
    btn.textContent = 'Начать трансляцию';
    btn.disabled = false;
  }
}

function onShareEnded() {
  // Сообщаем зрителю, что трансляция закончилась, пока канал ещё открыт.
  sendSenderMsg({ type: 'stream-ended' });
  stopSenderSession(true);
  setStatus($('senderStatus'), 'Трансляция остановлена.', 'idle');
}

function onSenderState(state) {
  const el = $('senderStatus');
  if (state === 'connected') {
    stopConnectTimeout();
    stopReconnectTimer();
    setStatus(el, 'Друг подключён. Трансляция идёт.', 'ok');
    $('senderQuality').hidden = false;
    $('senderQuality').textContent = 'Качество: ' + S.qualityLabel;
    startSenderStats();
    if (S.pc) describeConnection(S.pc).then((t) => { if (S.pc) setDiag('senderDiag', t); });
  } else if (state === 'connecting') {
    setStatus(el, 'Подключаемся к другу…', 'work');
  } else if (state === 'disconnected') {
    // Кратковременный обрыв не рвём: даём сети шанс, через 6 секунд
    // пробуем ICE restart, ещё через 12 — показываем подсказку.
    setStatus(el, 'Связь пропала. Ждём восстановления…', 'work');
    startReconnectTimer('sender');
  } else if (state === 'failed') {
    setStatus(el, 'Соединение не установилось. Проверьте коды и попробуйте снова.', 'error');
    setDiag('senderDiag', 'Часто мешают VPN, блокировщик рекламы или «Защита» в браузере. Выключите их и начните заново.');
    stopSenderStats();
    stopReconnectTimer();
  } else if (state === 'closed') {
    setStatus(el, 'Трансляция остановлена.', 'idle');
    stopSenderStats();
    stopReconnectTimer();
  }
}

/* Восстановление после обрыва. Сначала ждём: при переключении Wi-Fi
   связь часто возвращается сама. Если нет — делаем ICE restart
   (новые адреса на том же соединении), это не требует обмена кодами. */
function startReconnectTimer(who) {
  stopReconnectTimer();
  S.reconnectTimer = setTimeout(async () => {
    const pc = who === 'sender' ? S.pc : V.pc;
    if (!pc) return;
    const st = pcState(pc);
    if (st === 'connected' || st === 'closed') return;
    try {
      // ICE restart: новый набор кандидатов, SDP остаётся тем же.
      const offer = await pc.createOffer({ iceRestart: true });
      await pc.setLocalDescription(offer);
      // Передаём новый offer по DataChannel, если он ещё открыт.
      const dc = who === 'sender' ? S.dc : V.dc;
      if (dc && dc.readyState === 'open') {
        try { dc.send(JSON.stringify({ type: 'ice-restart', sdp: offer.sdp })); } catch { /* канал закрыт */ }
      }
      setStatus(who === 'sender' ? $('senderStatus') : $('viewerStatus'),
        'Пробуем восстановить связь…', 'work');
    } catch { /* не удалось — покажем подсказку ниже */ }
    // Ещё через 12 секунд, если всё ещё нет связи, — подсказка.
    S.reconnectTimer = setTimeout(() => {
      const pc2 = who === 'sender' ? S.pc : V.pc;
      if (!pc2) return;
      const st2 = pcState(pc2);
      if (st2 === 'connected' || st2 === 'closed') return;
      setStatus(who === 'sender' ? $('senderStatus') : $('viewerStatus'),
        'Связь не восстановилась. Перезапустите трансляцию и обменяйтесь кодами заново.', 'error');
    }, 12000);
  }, 6000);
}

function stopReconnectTimer() {
  if (S.reconnectTimer) {
    clearTimeout(S.reconnectTimer);
    S.reconnectTimer = null;
  }
}

function sendSenderMsg(obj) {
  if (S.dc && S.dc.readyState === 'open') {
    try { S.dc.send(JSON.stringify(obj)); } catch { /* канал закрылся */ }
  }
}

function wireSenderDc(dc) {
  dc.onopen = () => {
    $('senderQuality').hidden = false;
    $('senderQuality').textContent = 'Качество: ' + S.qualityLabel;
    // Зритель сам пришлёт выбранное качество сразу после открытия канала.
  };
  dc.onmessage = (ev) => {
    const msg = parseControlMessage(ev.data);
    if (!msg) return;
    if (msg.type === 'quality' && typeof msg.height === 'number') {
      // Принимаем только известные профили: неизвестное число не должно
      // превращаться в 2K.
      const q = QUALITIES.find((x) => x.height === msg.height);
      if (q) {
        // Зритель выбрал вручную: автоматика больше не вмешивается.
        S.manualQuality = true;
        applySenderQuality(q.height);
      }
    } else if (msg.type === 'ice-restart-answer') {
      // Зритель ответил на наш ICE restart.
      if (S.pc) {
        S.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(() => {});
      }
    }
  };
}

/* Разбор управляющего сообщения из DataChannel. Всё, что пришло не
   по схеме, отбрасываем: размер, тип, лишние поля. */
function parseControlMessage(data) {
  if (typeof data !== 'string' || data.length > 4096) return null;
  let msg;
  try { msg = JSON.parse(data); } catch { return null; }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return null;
  if (msg.type === 'quality') {
    if (typeof msg.height !== 'number' || !isFinite(msg.height)) return null;
    return { type: 'quality', height: msg.height };
  }
  if (msg.type === 'quality-applied' || msg.type === 'quality-failed') {
    return { type: msg.type, height: Number(msg.height) || 0, label: String(msg.label || '') };
  }
  if (msg.type === 'stream-ended') return { type: 'stream-ended' };
  if (msg.type === 'ice-restart' && typeof msg.sdp === 'string') {
    return { type: 'ice-restart', sdp: msg.sdp };
  }
  if (msg.type === 'ice-restart-answer' && typeof msg.sdp === 'string') {
    return { type: 'ice-restart-answer', sdp: msg.sdp };
  }
  return null;
}

/* Safari (и часть сборок на старом Chromium) отвергает setParameters
   целиком, если в объекте есть хоть одно непонятное поле. Поэтому
   применяем настройки по одной и запоминаем, что именно применилось:
   частичный успех (битрейт принят, масштаб нет) — не полный профиль. */
async function setSenderParams(sender, wanted) {
  const result = { bitrate: false, fps: false, scale: false, degradation: false };
  if (!sender || typeof sender.setParameters !== 'function') return result;
  const setOne = async (key, mutate) => {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      mutate(params);
      await sender.setParameters(params);
      result[key] = true;
    } catch { /* это поле браузер не принимает */ }
  };
  if (wanted.bitrate) await setOne('bitrate', (p) => { p.encodings[0].maxBitrate = wanted.bitrate; });
  if (wanted.fps) await setOne('fps', (p) => { p.encodings[0].maxFramerate = wanted.fps; });
  if (wanted.scale) await setOne('scale', (p) => { p.encodings[0].scaleResolutionDownBy = wanted.scale; });
  if (wanted.degradation) await setOne('degradation', (p) => { p.degradationPreference = wanted.degradation; });
  return result;
}

/* Начальные параметры кодирования видео: сразу задаём потолок скорости
   и приоритет чёткости, не дожидаясь выбора зрителя. */
async function applyInitialVideoParams() {
  if (!S.videoSender) return;
  const q = QUALITIES[0];
  await setSenderParams(S.videoSender, { bitrate: q.bitrate, fps: q.fps, degradation: 'maintain-resolution' });
}

/* Меняем качество на отправителе: уменьшаем картинку и битрейт.
   Быстрые переключения ставятся в очередь: пока идёт один setParameters,
   следующий ждёт, а промежуточные значения заменяются последним. */
async function applySenderQuality(targetHeight) {
  if (!S.videoSender || !S.track) return;
  if (S.qualityBusy) {
    S.qualityPending = targetHeight;
    return;
  }
  S.qualityBusy = true;
  try {
    await applySenderQualityNow(targetHeight);
    while (S.qualityPending !== null) {
      const next = S.qualityPending;
      S.qualityPending = null;
      await applySenderQualityNow(next);
    }
  } finally {
    S.qualityBusy = false;
  }
}

async function applySenderQualityNow(targetHeight) {
  if (!S.videoSender || !S.track) return;
  const q = QUALITIES.find((x) => x.height === targetHeight) || QUALITIES[0];
  const scale = Math.max(1, S.baseHeight / Math.min(q.height, S.baseHeight));

  const reportOk = () => {
    // Нельзя показать больше, чем захвачено: берём минимум из двух.
    const realHeight = Math.min(q.height, S.baseHeight);
    const label = labelForHeight(realHeight);
    S.qualityLabel = label;
    $('senderQuality').hidden = false;
    $('senderQuality').textContent = 'Качество: ' + label;
    sendSenderMsg({ type: 'quality-applied', height: q.height, label });
  };

  // Экран: при нехватке скорости лучше сбросить кадры, чем мыло в тексте.
  const r = await setSenderParams(S.videoSender, {
    bitrate: q.bitrate, fps: q.fps, scale, degradation: 'maintain-resolution',
  });
  // Профиль применён, только если приняты и битрейт, и масштаб.
  // Если масштаб не принят, но битрейт да — картинка останется крупной,
  // и честнее ограничить сам захват.
  if (r.bitrate && r.scale) {
    reportOk();
    return;
  }
  /* запасной путь: ограничить сам захват */

  try {
    const ratio = Math.min(1, q.height / S.baseHeight);
    await S.track.applyConstraints({
      width: { max: Math.max(2, Math.round(S.baseWidth * ratio)) },
      height: { max: q.height },
      frameRate: { ideal: q.fps },
    });
    reportOk();
  } catch {
    sendSenderMsg({ type: 'quality-failed', height: q.height, label: q.label });
  }
}

async function startBroadcast() {
  const btn = $('btnStart');
  const statusEl = $('senderStatus');

  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    setStatus(statusEl, 'Этот браузер не умеет показывать экран. На телефоне показывать экран нельзя. На компьютере откройте сайт в Chrome, Edge, Firefox или Safari.', 'error');
    return;
  }
  // Защита от двойного запуска: пока идёт захват, второй клик ничего не делает.
  if (S.starting) return;
  S.starting = true;
  btn.disabled = true;
  try {
    await startBroadcastNow(btn, statusEl);
  } catch (err) {
    // Любая неожиданная ошибка: гасим всё, что успели создать.
    stopSenderSession(true);
    setStatus(statusEl, 'Не удалось начать трансляцию: ' + (err && err.message ? err.message : String(err)), 'error');
  } finally {
    S.starting = false;
    // Кнопка всегда возвращается в рабочее состояние: если трансляция
    // идёт, она станет «Остановить», иначе — снова «Начать».
    btn.disabled = false;
  }
}

async function startBroadcastNow(btn, statusEl) {
  setStatus(statusEl, 'Запрашиваем доступ к экрану…', 'work');

  // Разные браузеры (Яндекс, Opera, старые Chromium) по-разному принимают
  // настройки захвата. Пробуем от лучших к простым.
  const captureAttempts = [
    {
      video: {
        width: { ideal: 2560 },
        height: { ideal: 1440 },
        frameRate: { ideal: 60, max: 60 },
      },
      audio: true,
    },
    {
      video: {
        width: { ideal: 2560 },
        height: { ideal: 1440 },
        frameRate: { ideal: 60 },
      },
      audio: false,
    },
    { video: true, audio: false },
  ];
  let stream = null;
  let lastErr = null;
  for (const constraints of captureAttempts) {
    try {
      stream = await navigator.mediaDevices.getDisplayMedia(constraints);
      break;
    } catch (err) {
      lastErr = err;
      const name = err && err.name ? err.name : '';
      // Пользователь сам отменил выбор — дальше не пробуем.
      if (name === 'NotAllowedError' || name === 'AbortError' || name === 'SecurityError') break;
      // Остальные ошибки (TypeError, NotSupportedError, OverconstrainedError) — пробуем проще.
    }
  }
  if (!stream) {
    const name = lastErr && lastErr.name ? lastErr.name : '';
    if (name === 'NotAllowedError' || name === 'AbortError') {
      setStatus(statusEl, 'Вы не выбрали экран. Нажмите «Начать трансляцию» и выберите экран снова.', 'idle');
    } else {
      setStatus(statusEl, explainCaptureError(lastErr), 'error');
    }
    return;
  }

  stopSenderSession(false);
  setDiag('senderDiag', '');

  S.stream = stream;

  // Микрофон нужен, чтобы говорить с другом. Если доступа нет,
  // трансляция экрана всё равно продолжится без голоса.
  const micStream = await getMicStream();
  const micTrack = micStream ? micStream.getAudioTracks()[0] || null : null;
  S.micStream = micTrack ? micStream : null;
  S.micTrack = micTrack;

  // Звук самого экрана (система или вкладка), если друг отметил его при захвате.
  const screenAudioTrack = stream.getAudioTracks()[0] || null;

  const track = stream.getVideoTracks()[0];
  S.track = track;
  // Для показа экрана важнее чёткость текста, чем плавность движения.
  // Safari до 16 не знает 'detail' и может бросить — тогда ставим 'motion'.
  try { track.contentHint = 'detail'; } catch { try { track.contentHint = 'motion'; } catch { /* необязательно */ } }
  track.addEventListener('ended', onShareEnded);

  const settings = track.getSettings ? track.getSettings() : {};
  const w = settings.width || 0;
  const h = settings.height || 0;
  S.baseWidth = w || 2560;
  S.baseHeight = h || 1440;
  // Метка качества не должна врать: если экран меньше 2K, показываем
  // реальный потолок захвата, а не «2K».
  S.qualityLabel = labelForHeight(S.baseHeight);
  const fps = settings.frameRate ? Math.round(settings.frameRate) : null;

  $('senderPreview').srcObject = stream;
  $('senderPreviewWrap').hidden = false;
  $('captureInfo').hidden = false;
  if (micTrack) {
    const micBtn = $('btnSenderMic');
    micBtn.hidden = false;
    micBtn.disabled = false;
    micBtn.textContent = 'Микрофон: включён';
    if (S.micMeter) S.micMeter.stop();
    S.micMeter = createMicMeter(S.micStream, $('senderMicMeter'), $('senderMicLevel'), $('senderMicNote'));
  }

  $('captureInfo').textContent =
    'Захват: ' + (w && h ? w + '×' + h : 'экран') +
    (fps ? ', ' + fps + ' кадров/с' : '') +
    '. Если монитор меньше 2560×1440 или его частота ниже 60 Гц, поток будет меньше. ' +
    (micTrack ? 'Микрофон включён.' : 'Микрофон недоступен: друг вас не услышит.') +
    (screenAudioTrack ? ' Звук экрана передаётся.' : ' Звук экрана не передаётся.');

  const pc = new RTCPeerConnection(buildRtcConfig(S.forceTurn));
  S.pc = pc;
  // Слушаем кандидатов сразу: события могут пройти до waitForIce.
  const iceCollector = createIceCollector(pc);

  const dc = pc.createDataChannel('control', { ordered: true });
  S.dc = dc;
  wireSenderDc(dc);

  S.videoSender = pc.addTrack(track, stream);
  preferH264(pc);

  // Голос в обе стороны: сначала дорожка микрофона.
  // Safari не принимает addTransceiver с полем streams — пробуем с ним,
  // при отказе без него, в самом конце через addTrack.
  const canTransceive = typeof pc.addTransceiver === 'function';
  const addAudioTransceiver = (track, dir, stream) => {
    if (!canTransceive) return null;
    if (track) {
      try { return pc.addTransceiver(track, { direction: dir, streams: [stream] }); } catch { /* ниже */ }
      try { return pc.addTransceiver(track, { direction: dir }); } catch { /* ниже */ }
      try { pc.addTrack(track, stream); } catch { /* без дорожки */ }
      return null;
    }
    try { return pc.addTransceiver('audio', { direction: dir }); } catch { return null; }
  };

  // Голос: одна audio m-line. Если микрофона нет, всё равно оставляем
  // её в режиме recvonly — зритель вставит туда свой микрофон, и голос
  // пойдёт в обе стороны. Лишних audio m-line Safari не любит.
  if (S.micTrack) {
    S.micTransceiver = addAudioTransceiver(S.micTrack, 'sendrecv', S.micStream);
  } else {
    S.micTransceiver = addAudioTransceiver(null, 'recvonly');
  }

  // Вторая звуковая дорожка — только если реально есть звук экрана.
  // Пустой inactive m-line не создаём: Safari и часть сборок Chromium
  // на него спотыкаются, а пользы от него нет.
  if (screenAudioTrack) {
    S.screenAudioTransceiver = addAudioTransceiver(screenAudioTrack, 'sendonly', stream);
  } else {
    S.screenAudioTransceiver = null;
  }

  preferOpus(pc);
  await applyInitialVideoParams();

  pc.ontrack = (ev) => {
    setLowLatency(ev.receiver, ev.track.kind);
    if (ev.track.kind === 'audio') {
      const remote = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
      senderPlayer.play(remote);
    }
  };

  pc.onconnectionstatechange = () => onSenderState(pcState(pc));
  pc.oniceconnectionstatechange = () => onSenderState(pcState(pc));

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    setStatus(statusEl, 'Готовим код…', 'work');
    const ice = await waitForIce(pc, iceCollector);

    // Новая сессия: свой id, тип «приглашение».
    S.sessionId = newSessionId();
    $('senderOffer').value = await encodeCode(
      sdpWithCandidates(pc.localDescription.sdp, ice.lines),
      { type: 'offer', sessionId: S.sessionId }
    );
    $('btnCopyOffer').disabled = false;
    $('btnConnect').disabled = false;
    btn.textContent = 'Остановить трансляцию';
    if (ice.candidates === 0) {
      setStatus(statusEl, 'Код готов, но в нём нет сетевых адресов. Друг не сможет подключиться.', 'error');
      const probe = await probeIce();
      setDiag('senderDiag', probe.host > 0
        ? 'Браузер собрал ' + probe.host + ' локальных адресов, но ни одного через STUN. Значит, режется только STUN: выключите VPN и прокси, отключите «Защиту» и блокировщики в браузере, затем начните трансляцию заново.'
        : 'Браузер не собрал ни одного ICE-кандидата за ' + ice.ms + ' мс, даже локального. WebRTC в браузере заблокирован: проверьте настройки прокси (в Chrome и Яндекс.Браузере — «WebRTC: не использовать UDP» / политика WebRTCIPHandling), расширения-блокировщики и «Защиту» в Яндекс.Браузере. Затем перезагрузите страницу.');
    } else if (ice.timedOut) {
      setStatus(statusEl, 'Код готов, но сбор адресов занял больше 12 секунд. Часть сетей может не ответить.', 'work');
      setDiag('senderDiag', 'STUN-серверы не ответили полностью за 12 секунд: ' + ice.ms + ' мс. Код всё равно рабочий, но если друг не подключается, проверьте VPN и блокировщик рекламы.');
    } else {
      setStatus(statusEl, 'Код готов. Отправьте его другу и вставьте его ответ ниже.', 'ok');
    }
    $('captureInfo').textContent += ' Адресов в коде: ' + ice.candidates + '.';
  } catch (err) {
    stopSenderSession(true);
    setStatus(statusEl, 'Не удалось создать код: ' + (err && err.message ? err.message : String(err)), 'error');
  }
}

$('btnStart').addEventListener('click', () => {
  if (S.stream) {
    stopSenderSession(true);
    setStatus($('senderStatus'), 'Трансляция остановлена.', 'idle');
    return;
  }
  startBroadcast();
});

$('btnSenderMic').addEventListener('click', () => {
  if (!S.micTrack) return;
  S.micTrack.enabled = !S.micTrack.enabled;
  $('btnSenderMic').textContent = S.micTrack.enabled ? 'Микрофон: включён' : 'Микрофон: выключен';
});

$('btnCopyOffer').addEventListener('click', () => {
  copyText($('senderOffer').value, $('btnCopyOffer'));
});

$('btnConnect').addEventListener('click', async () => {
  const statusEl = $('senderStatus');
  if (S.connecting) return;
  S.connecting = true;
  $('btnConnect').disabled = true;
  try {
    await connectSenderAnswer(statusEl);
  } finally {
    S.connecting = false;
    // Кнопка снова активна, если ответ ещё не принят: можно исправить
    // код и попробовать снова, перезагружать страницу не нужно.
    const accepted = S.pc && S.pc.signalingState !== 'have-local-offer';
    $('btnConnect').disabled = !!accepted;
  }
});

async function connectSenderAnswer(statusEl) {
  let sdp;
  let info = null;
  try {
    const parsed = await decodeCodeInfo($('senderAnswer').value);
    sdp = parsed.sdp;
    info = parsed.info;
  } catch (err) {
    setStatus(statusEl, explainCodeError(err).status, 'error');
    setDiag('senderDiag', explainCodeError(err).diag);
    return;
  }

  if (!isSdp(sdp)) {
    setStatus(statusEl, 'Вставьте ответный код друга целиком. Он начинается с SS6. или с v=0.', 'error');
    return;
  }
  if (!S.pc) {
    setStatus(statusEl, 'Сначала нажмите «Начать трансляцию».', 'error');
    return;
  }
  if (S.pc.signalingState !== 'have-local-offer') {
    setStatus(statusEl, 'Ответ уже принят. Чтобы подключиться заново, начните трансляцию заново.', 'error');
    return;
  }
  // Ответ должен быть именно ответом и на это же приглашение.
  if (info && info.type === 'offer') {
    setStatus(statusEl, 'Это код-приглашение, а нужен ответный код. Попросите друга нажать «Создать ответ».', 'error');
    return;
  }
  if (info && info.sessionId && S.sessionId && info.sessionId !== S.sessionId) {
    setStatus(statusEl, 'Этот ответ сделан на другое приглашение. Попросите друга вставить ваш код заново.', 'error');
    return;
  }

  try {
    setStatus(statusEl, 'Подключаемся к другу…', 'work');
    await S.pc.setRemoteDescription({ type: 'answer', sdp });
    $('btnConnect').disabled = true;
    if (S.micTransceiver) tuneAudioSender(S.micTransceiver.sender, VOICE_BITRATE);
    if (S.screenAudioTransceiver) tuneAudioSender(S.screenAudioTransceiver.sender, AUDIO_MAX_BITRATE);
    startConnectTimeout(S.pc, statusEl);
  } catch (err) {
    const info = explainSdpError(err);
    setStatus(statusEl, info.status, 'error');
    setDiag('senderDiag', info.diag);
    // Ответ не принят — кнопка должна снова работать.
    $('btnConnect').disabled = false;
  }
}

/* Понятный текст для ошибки разбора кода. */
function explainCodeError(err) {
  const msg = (err && err.message) ? err.message : String(err || '');
  const low = msg.toLowerCase();
  if (/слишком большой/.test(low)) {
    return { status: 'Код слишком большой.', diag: 'Сообщение: ' + msg };
  }
  if (/версия|версии/.test(low)) {
    return { status: 'Код сделан другой версией сайта. Обновите страницу.', diag: 'Сообщение: ' + msg };
  }
  if (/сжат|распаков/.test(low)) {
    return { status: 'Не удалось распаковать код. Скопируйте его заново.', diag: 'Сообщение: ' + msg };
  }
  if (/лишние данные/.test(low)) {
    return { status: 'В коде лишние символы. Скопируйте его целиком и вставьте снова.', diag: 'Сообщение: ' + msg };
  }
  if (/повреждён/.test(low)) {
    return { status: 'Код повреждён при копировании. Скопируйте его заново.', diag: 'Сообщение: ' + msg };
  }
  if (/обрезан/.test(low)) {
    return { status: 'Код обрезан. Скопируйте его целиком.', diag: 'Сообщение: ' + msg };
  }
  return { status: 'Код повреждён или скопирован не полностью. Скопируйте его целиком и вставьте снова.', diag: 'Сообщение: ' + msg };
}

/* Понятный текст для ошибки setRemoteDescription. Чаще всего это либо
   несовместимый кодек (Safari и Chromium не сошлись на профиле H.264),
   либо сеть, либо просто обрезанный код. */
function explainSdpError(err) {
  const name = (err && err.name) ? err.name : '';
  const msg = (err && err.message) ? err.message : String(err || '');
  const low = (name + ' ' + msg).toLowerCase();
  if (/codec|payload|h264|h\.264|vp8|profile|fmtp|rtpmap|invalidaccesserror|notsupported/.test(low)) {
    return {
      status: 'Браузеры не договорились о видеокодеке.',
      diag: 'Ошибка: ' + name + ' — ' + msg + '. Обновите Safari и Яндекс.Браузер до последних версий или попробуйте Chrome. ' +
        'Если не помогло, начните трансляцию заново: код должен быть создан в том же браузере, что и ответ.',
    };
  }
  if (/ice|network|candidate|transport|sdp.*line|parse|sessiondescription/.test(low)) {
    return {
      status: 'Не удалось принять код: он повреждён или не подходит к этому приглашению.',
      diag: 'Ошибка: ' + name + ' — ' + msg + '. Проверьте, что код скопирован целиком и что ответ сделан на это же приглашение.',
    };
  }
  return {
    status: 'Не удалось принять ответ. Проверьте, что код скопирован полностью и без изменений.',
    diag: 'Ошибка: ' + name + ' — ' + msg,
  };
}

/* Голос или звук экрана? Голос — первый аудио-m-line приглашения,
   звук экрана — второй. Список аудио-mid в порядке m-line берём из
   трансиверов после setRemoteDescription; дорожка сверяется по mid
   (или по id, если mid недоступен). */
function audioMidOrder(pc) {
  try {
    return pc.getTransceivers()
      .filter((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio')
      .map((t) => t.mid)
      .filter((m) => typeof m === 'string');
  } catch {
    return [];
  }
}

function classifyAudio(ev, pc, audioMids, streamIds) {
  let mid = null;
  try {
    if (ev.transceiver && typeof ev.transceiver.mid === 'string') mid = ev.transceiver.mid;
  } catch { /* нет доступа */ }
  if (mid === null) {
    try {
      const trs = pc.getTransceivers().filter(
        (t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio'
      );
      const found = trs.find((t) => t.receiver.track.id === ev.track.id);
      if (found && typeof found.mid === 'string') mid = found.mid;
    } catch { /* нет доступа */ }
  }
  if (mid !== null && audioMids.length > 0) {
    return audioMids.indexOf(mid) === 0;
  }
  // Совсем старый браузер: различаем по id потока.
  const sid = ev.streams && ev.streams[0] ? ev.streams[0].id : ev.track.id;
  if (!streamIds.has(sid)) streamIds.set(sid, streamIds.size);
  return streamIds.get(sid) === 0;
}

/* ================================================================
   Я СМОТРЮ
================================================================ */
const V = {
  pc: null,
  dc: null,
  micStream: null,
  micTrack: null,
  micMeter: null,
  micTransceiver: null,
  selectedHeight: 1440,
  statsTimer: null,
  lastBytes: 0,
  lastTs: 0,
  busy: false,
  connectTimer: null,
  sessionId: 0,
  forceTurn: false,
};

function setQualityButtonsEnabled(enabled) {
  document.querySelectorAll('#qualityBtns .qbtn').forEach((b) => { b.disabled = !enabled; });
}

function setActiveQuality(height) {
  document.querySelectorAll('#qualityBtns .qbtn').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.height) === height);
  });
}

function setQualityNote(text) {
  $('qualityNote').textContent = text;
}

function stopViewerStats() {
  if (V.statsTimer) {
    clearInterval(V.statsTimer);
    V.statsTimer = null;
  }
  V.lastBytes = 0;
  V.lastTs = 0;
}

function resetViewer() {
  stopViewerStats();
  viewerVoicePlayer.stop();
  viewerStreamPlayer.stop();
  setDiag('viewerDiag', '');
  if (V.dc) {
    try { V.dc.close(); } catch { /* уже закрыт */ }
    V.dc = null;
  }
  if (V.pc) {
    V.pc.ontrack = null;
    V.pc.ondatachannel = null;
    V.pc.onconnectionstatechange = null;
    V.pc.oniceconnectionstatechange = null;
    try { V.pc.close(); } catch { /* уже закрыт */ }
    V.pc = null;
  }
  if (V.micStream) {
    V.micStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* уже остановлен */ } });
    V.micStream = null;
  }
  if (V.micMeter) { V.micMeter.stop(); V.micMeter = null; }
  V.micTrack = null;
  V.micTransceiver = null;
  const micBtn = $('btnViewerMic');
  micBtn.hidden = true;
  micBtn.disabled = true;
  micBtn.textContent = 'Микрофон: включён';
  $('viewerAudioNote').textContent = 'Микрофон включится вместе с ответом. Вы сможете выключить его кнопкой.';
  $('streamNote').textContent = 'Звук экрана и голос регулируются отдельно. Звук экрана идёт, только если друг разрешил его при захвате.';

  $('remoteVideo').srcObject = null;
  $('screenPlaceholder').hidden = false;
  $('viewerStats').textContent = '';
  setQualityNote('');
  V.selectedHeight = 1440;
  setActiveQuality(1440);
  setQualityButtonsEnabled(false);
}

function sendViewerQuality(height) {
  if (!V.dc || V.dc.readyState !== 'open') return false;
  try {
    V.dc.send(JSON.stringify({ type: 'quality', height }));
    return true;
  } catch {
    return false;
  }
}

function wireViewerDc(dc) {
  dc.onopen = () => {
    // Сразу сообщаем своё текущее качество отправителю.
    sendViewerQuality(V.selectedHeight);
  };
  dc.onmessage = (ev) => {
    const msg = parseControlMessage(ev.data);
    if (!msg) return;
    if (msg.type === 'quality-applied') {
      V.selectedHeight = msg.height;
      setActiveQuality(msg.height);
      setQualityNote('Качество: ' + msg.label);
    } else if (msg.type === 'quality-failed') {
      setActiveQuality(V.selectedHeight);
      setQualityNote('Не удалось переключить качество. Попробуйте другое.');
    } else if (msg.type === 'stream-ended') {
      setStatus($('viewerStatus'), 'Трансляция остановлена. Друг закончил показ экрана.', 'idle');
      setQualityButtonsEnabled(false);
      stopViewerStats();
    } else if (msg.type === 'ice-restart') {
      // Отправитель перезапустил ICE: принимаем его offer и отвечаем.
      handleIceRestart(msg.sdp);
    }
  };
}

/* ICE restart со стороны отправителя: принимаем offer с новыми
   адресами и отвечаем своим answer. Коды пересылать не нужно. */
async function handleIceRestart(sdp) {
  const pc = V.pc;
  if (!pc) return;
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (V.dc && V.dc.readyState === 'open') {
      try { V.dc.send(JSON.stringify({ type: 'ice-restart-answer', sdp: answer.sdp })); } catch { /* закрыт */ }
    }
    setStatus($('viewerStatus'), 'Пробуем восстановить связь…', 'work');
  } catch { /* не удалось — останется текущее состояние */ }
}

function startViewerStats() {
  stopViewerStats();
  V.statsTimer = setInterval(async () => {
    if (!V.pc) return;
    try {
      const stats = await V.pc.getStats();
      let inbound = null;
      let pair = null;
      stats.forEach((r) => {
        if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r;
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.selected || r.nominated)) pair = r;
      });
      if (!inbound) return;

      const now = performance.now();
      let bitrate = '';
      if (V.lastTs && typeof inbound.bytesReceived === 'number' && inbound.bytesReceived >= V.lastBytes) {
        const mbps = ((inbound.bytesReceived - V.lastBytes) * 8) / ((now - V.lastTs) / 1000) / 1e6;
        if (isFinite(mbps)) bitrate = ' · ' + mbps.toFixed(1) + ' Мбит/с';
      }
      if (typeof inbound.bytesReceived === 'number') {
        V.lastBytes = inbound.bytesReceived;
        V.lastTs = now;
      }

      const parts = [];
      if (inbound.frameWidth && inbound.frameHeight) parts.push(inbound.frameWidth + '×' + inbound.frameHeight);
      if (inbound.framesPerSecond) parts.push(Math.round(inbound.framesPerSecond) + ' кадров/с');
      if (inbound.packetsLost && inbound.packetsReceived) {
        const total = inbound.packetsLost + inbound.packetsReceived;
        if (total > 0) parts.push('потери ' + ((inbound.packetsLost / total) * 100).toFixed(1) + '%');
      }
      if (typeof inbound.jitter === 'number') parts.push('джиттер ' + Math.round(inbound.jitter * 1000) + ' мс');
      if (pair && typeof pair.currentRoundTripTime === 'number') {
        parts.push('отклик ' + Math.round(pair.currentRoundTripTime * 1000) + ' мс');
      }
      if (typeof inbound.framesDropped === 'number' && inbound.framesDropped > 0) {
        parts.push('пропущено кадров ' + inbound.framesDropped);
      }
      if (parts.length) $('viewerStats').textContent = 'Входящий поток: ' + parts.join(' · ') + bitrate;
    } catch {
      /* статистика необязательна */
    }
  }, 1000);
}

function onViewerState(state) {
  const el = $('viewerStatus');
  if (state === 'connected') {
    stopReconnectTimer();
    setStatus(el, 'Подключено. Смотрите трансляцию.', 'ok');
    setQualityButtonsEnabled(true);
    startViewerStats();
    if (V.pc) describeConnection(V.pc).then((t) => { if (V.pc) setDiag('viewerDiag', t); });
  } else if (state === 'connecting') {
    setStatus(el, 'Подключаемся к другу…', 'work');
  } else if (state === 'disconnected') {
    setStatus(el, 'Связь пропала. Ждём восстановления…', 'work');
    setQualityButtonsEnabled(false);
    startReconnectTimer('viewer');
  } else if (state === 'failed') {
    setStatus(el, 'Соединение не установилось. Попробуйте создать ответ заново.', 'error');
    setDiag('viewerDiag', 'Часто мешают VPN, блокировщик рекламы или «Защита» в браузере. Выключите их и нажмите «Создать ответ» снова.');
    setQualityButtonsEnabled(false);
    stopViewerStats();
    stopReconnectTimer();
  } else if (state === 'closed') {
    setQualityButtonsEnabled(false);
    stopReconnectTimer();
  }
}

/* iOS Safari требует, чтобы getUserMedia вызывался прямо в обработчике
   клика, до любого await: иначе жест пользователя теряется, запрос
   висит без ответа, а кнопка остаётся заблокированной. Поэтому запускаем
   запрос микрофона синхронно в обработчике и передаём сюда готовый промис. */
async function createViewerAnswer(micPromise) {
  const statusEl = $('viewerStatus');
  if (V.busy) return;
  V.busy = true;
  $('btnAnswer').disabled = true;
  try {
    await createViewerAnswerNow(statusEl, micPromise);
  } finally {
    V.busy = false;
    $('btnAnswer').disabled = false;
  }
}

async function createViewerAnswerNow(statusEl, micPromise) {
  let sdp;
  let info = null;
  try {
    const parsed = await decodeCodeInfo($('viewerOffer').value);
    sdp = parsed.sdp;
    info = parsed.info;
  } catch (err) {
    const e = explainCodeError(err);
    setStatus(statusEl, e.status, 'error');
    setDiag('viewerDiag', e.diag);
    return;
  }

  if (!isSdp(sdp)) {
    setStatus(statusEl, 'Вставьте код-приглашение целиком. Он начинается с SS6. или с v=0.', 'error');
    return;
  }
  // Приглашение должно быть приглашением, а не ответом.
  if (info && info.type === 'answer') {
    setStatus(statusEl, 'Это ответный код, а нужно приглашение. Попросите друга прислать код с вкладки «Я транслирую».', 'error');
    return;
  }
  // Запоминаем id сессии: ответ уйдёт с тем же.
  V.sessionId = info && info.sessionId ? info.sessionId : 0;

  resetViewer();
  $('viewerAnswer').value = '';
  $('btnCopyAnswer').disabled = true;
  setStatus(statusEl, 'Готовим ответ…', 'work');

  // Микрофон зрителя: без него друг вас не услышит. Промис уже запущен
  // в обработчике клика (см. btnAnswer), здесь только ждём его.
  const micStream = await (micPromise || getMicStream());
  const micTrack = micStream ? micStream.getAudioTracks()[0] || null : null;
  V.micStream = micTrack ? micStream : null;
  V.micTrack = micTrack;

  const pc = new RTCPeerConnection(buildRtcConfig(V.forceTurn));
  V.pc = pc;
  // Слушаем кандидатов сразу: события могут пройти до waitForIce.
  const iceCollector = createIceCollector(pc);

  // Классифицируем звук по mid дорожки: в приглашении голос всегда идёт
  // первым аудио-m-line, звук экрана — вторым. Порядок прихода дорожек
  // не совпадает с порядком m-line (если у друга нет микрофона, звук
  // экрана приходит первым), поэтому считаем по mid.
  // В старом Safari ev.transceiver может быть не задан — тогда по id потока.
  const audioMids = []; // заполняется после setRemoteDescription
  const streamIds = new Map();
  pc.ontrack = (ev) => {
    setLowLatency(ev.receiver, ev.track.kind);
    if (ev.track.kind === 'video') {
      const video = $('remoteVideo');
      // Safari надёжнее работает с новым MediaStream, чем с addTrack.
      if (!video.srcObject || typeof video.srcObject.addTrack !== 'function') {
        video.srcObject = new MediaStream([ev.track]);
      } else {
        const has = video.srcObject.getVideoTracks().some((t) => t.id === ev.track.id);
        if (!has) video.srcObject.addTrack(ev.track);
      }
      $('screenPlaceholder').hidden = true;
      video.play().catch(() => {});
      return;
    }
    if (ev.track.kind === 'audio') {
      const stream = new MediaStream([ev.track]);
      const isVoice = classifyAudio(ev, pc, audioMids, streamIds);
      if (isVoice) {
        viewerVoicePlayer.play(stream);
      } else {
        viewerStreamPlayer.play(stream);
        $('streamNote').textContent = 'Звук экрана идёт. Его громкость и громкость голоса регулируются отдельно.';
      }
    }
  };

  pc.ondatachannel = (ev) => {
    V.dc = ev.channel;
    wireViewerDc(V.dc);
  };

  pc.onconnectionstatechange = () => onViewerState(pcState(pc));
  pc.oniceconnectionstatechange = () => onViewerState(pcState(pc));

  try {
    await pc.setRemoteDescription({ type: 'offer', sdp });

    // Порядок аудио-m-line из приглашения: [голос, звук экрана].
    audioMids.push(...audioMidOrder(pc));

    // Вставляем свой микрофон в первую звуковую дорожку из кода-приглашения.
    // Safari не умеет replaceTrack на дорожке без потока — тогда пробуем
    // addTrack и, если не вышло, остаёмся без своего голоса.
    if (micTrack) {
      const audioTr = pc.getTransceivers().find(
        (t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio'
      );
      let attached = false;
      if (audioTr && audioTr.sender && typeof audioTr.sender.replaceTrack === 'function') {
        try {
          await audioTr.sender.replaceTrack(micTrack);
          audioTr.direction = 'sendrecv';
          V.micTransceiver = audioTr;
          attached = true;
        } catch { /* ниже */ }
      }
      if (!attached) {
        try {
          pc.addTrack(micTrack, V.micStream);
          attached = true;
        } catch { /* без голоса */ }
      }
    }

    // Кодеки в ответе берутся из кода-приглашения: отправитель уже
    // оставил там только H.264, VP8 и opus. Здесь их не трогаем.

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (V.micTransceiver) tuneAudioSender(V.micTransceiver.sender, VOICE_BITRATE);
    setStatus(statusEl, 'Готовим ответ…', 'work');
    const ice = await waitForIce(pc, iceCollector);

    // Ответ несёт тот же id сессии, что и приглашение.
    $('viewerAnswer').value = await encodeCode(
      sdpWithCandidates(pc.localDescription.sdp, ice.lines),
      { type: 'answer', sessionId: V.sessionId }
    );
    if (ice.candidates === 0) {
      setDiag('viewerDiag', 'Браузер не собрал ни одного ICE-кандидата за ' + ice.ms + ' мс. Проверьте https и перезагрузите страницу.');
    } else if (ice.timedOut) {
      setDiag('viewerDiag', 'Сбор адресов занял ' + ice.ms + ' мс: STUN-серверы ответили не полностью. Если друг не подключается, проверьте VPN и блокировщик рекламы.');
    }
    $('btnCopyAnswer').disabled = false;
    if (micTrack) {
      const micBtn = $('btnViewerMic');
      micBtn.hidden = false;
      micBtn.disabled = false;
      micBtn.textContent = 'Микрофон: включён';
      $('viewerAudioNote').textContent = 'Ваш микрофон передаётся другу. Нажмите кнопку, чтобы выключить.';
      V.micMeter = createMicMeter(V.micStream, $('viewerMicMeter'), $('viewerMicLevel'), $('viewerMicNote'));
    } else {
      $('viewerAudioNote').textContent = 'Микрофон недоступен: друг вас не услышит.';
    }
    setStatus(statusEl, 'Ответ готов. Отправьте его другу и ждите поток.', 'ok');
  } catch (err) {
    resetViewer();
    $('viewerAnswer').value = '';
    $('btnCopyAnswer').disabled = true;
    const info = explainSdpError(err);
    setStatus(statusEl, info.status, 'error');
    setDiag('viewerDiag', info.diag);
  }
}

$('btnAnswer').addEventListener('click', () => {
  if (V.busy) return;
  // getUserMedia запускаем синхронно, пока жив жест пользователя (iOS Safari).
  const micPromise = getMicStream();
  createViewerAnswer(micPromise);
});

$('btnViewerMic').addEventListener('click', () => {
  if (!V.micTrack) return;
  V.micTrack.enabled = !V.micTrack.enabled;
  $('btnViewerMic').textContent = V.micTrack.enabled ? 'Микрофон: включён' : 'Микрофон: выключен';
});

$('btnCopyAnswer').addEventListener('click', () => {
  copyText($('viewerAnswer').value, $('btnCopyAnswer'));
});

/* ------------------------ Диагностика ------------------------
   Короткий отчёт: версия, браузер, состояние WebRTC, параметры
   потока. Без паролей, полных SDP и кодов. */
async function buildDiagReport() {
  const lines = [];
  lines.push('screen_share ' + (window.APP_VERSION || '2.0'));
  lines.push('Формат кода: ' + CODE_PREFIX);
  lines.push('Браузер: ' + navigator.userAgent);
  lines.push('Экран: ' + screen.width + '×' + screen.height);
  lines.push('Онлайн: ' + navigator.onLine);
  lines.push('CompressionStream: ' + (typeof CompressionStream === 'function'));
  lines.push('DecompressionStream: ' + (typeof DecompressionStream === 'function'));
  lines.push('TURN задан: ' + (loadTurnServers().length > 0));
  lines.push('Буфер: ' + latencyMode);
  lines.push('Тема: ' + document.documentElement.dataset.theme);

  const pc = S.pc || V.pc;
  if (pc) {
    lines.push('--- WebRTC ---');
    lines.push('Состояние: ' + pcState(pc) + ', ICE ' + pc.iceConnectionState + ', сигнализация ' + pc.signalingState);
    try {
      const stats = await pc.getStats();
      let pair = null; let cands = new Map(); let inb = null; let out = null;
      stats.forEach((r) => {
        if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands.set(r.id, r);
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.selected || r.nominated)) pair = r;
        if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inb = r;
        if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) out = r;
      });
      if (pair) {
        const lc = cands.get(pair.localCandidateId);
        const rc = cands.get(pair.remoteCandidateId);
        lines.push('Путь: ' + (lc ? lc.candidateType : '?') + ' → ' + (rc ? rc.candidateType : '?') +
          (lc && lc.candidateType === 'relay' || rc && rc.candidateType === 'relay' ? ' (TURN)' : ' (P2P)'));
        if (typeof pair.currentRoundTripTime === 'number') {
          lines.push('Отклик: ' + Math.round(pair.currentRoundTripTime * 1000) + ' мс');
        }
      }
      if (inb) {
        lines.push('Входящий: ' + (inb.frameWidth || '?') + '×' + (inb.frameHeight || '?') +
          ', ' + Math.round(inb.framesPerSecond || 0) + ' кадров/с' +
          ', потери ' + (inb.packetsLost || 0) + ', джиттер ' + Math.round((inb.jitter || 0) * 1000) + ' мс');
      }
      if (out) {
        lines.push('Исходящий: ' + (out.frameWidth || '?') + '×' + (out.frameHeight || '?') +
          ', ' + Math.round(out.framesPerSecond || 0) + ' кадров/с');
      }
    } catch { lines.push('Статистика недоступна'); }
  } else {
    lines.push('--- WebRTC: соединение не создано ---');
  }
  lines.push('Последняя ошибка: ' + ($('senderDiag').textContent || $('viewerDiag').textContent || 'нет'));
  return lines.join('\n');
}

$('btnDiag').addEventListener('click', async () => {
  const out = $('diagOut');
  out.hidden = false;
  out.textContent = 'Собираем…';
  try {
    const text = await buildDiagReport();
    out.textContent = text;
    $('diagNote').textContent = 'Отчёт готов. Скопируйте его и пришлите, если что-то не работает.';
  } catch (err) {
    out.textContent = 'Не удалось собрать отчёт: ' + (err && err.message ? err.message : String(err));
  }
});

/* ------------------------ Настройка TURN ------------------------ */
function renderTurnUi() {
  const list = loadTurnServers();
  const note = $('turnNote');
  if (!note) return;
  if (list.length === 0) {
    note.textContent = 'TURN не задан. Работает прямое соединение.';
    return;
  }
  const urls = list.map((x) => x.urls).join(', ');
  note.textContent = 'TURN задан: ' + urls + '. Если прямое соединение не выйдет, пойдёт через него.';
  const first = list[0];
  if (first) {
    $('turnUrl').value = first.urls;
    $('turnUser').value = first.username || '';
    $('turnPass').value = first.credential || '';
  }
}

$('btnTurnSave').addEventListener('click', () => {
  const urls = $('turnUrl').value.trim();
  if (!urls) {
    $('turnNote').textContent = 'Введите адрес TURN-сервера, например turn:example.com:3478.';
    return;
  }
  // Один сервер: URL, логин, пароль. Можно указать несколько адресов
  // через запятую — они пойдут как один сервер с несколькими urls.
  const entry = { urls };
  const u = $('turnUser').value.trim();
  const p = $('turnPass').value;
  if (u) entry.username = u;
  if (p) entry.credential = p;
  saveTurnServers([entry]);
  renderTurnUi();
  $('turnNote').textContent = 'TURN сохранён в этом браузере. Начните трансляцию заново, чтобы он применился.';
});

$('btnTurnClear').addEventListener('click', () => {
  saveTurnServers([]);
  $('turnUrl').value = '';
  $('turnUser').value = '';
  $('turnPass').value = '';
  renderTurnUi();
});

$('turnForce').addEventListener('change', () => {
  S.forceTurn = $('turnForce').checked;
  V.forceTurn = $('turnForce').checked;
});

renderTurnUi();

$('latencyBtns').addEventListener('click', (ev) => {
  const btn = ev.target.closest('.qbtn');
  if (!btn) return;
  setLatencyMode(btn.dataset.latency);
  document.querySelectorAll('#latencyBtns .qbtn').forEach((b) => {
    b.classList.toggle('active', b === btn);
  });
});
// При загрузке отмечаем сохранённый режим.
document.querySelectorAll('#latencyBtns .qbtn').forEach((b) => {
  b.classList.toggle('active', b.dataset.latency === latencyMode);
});

$('qualityBtns').addEventListener('click', (ev) => {
  const btn = ev.target.closest('.qbtn');
  if (!btn || btn.disabled) return;
  const height = Number(btn.dataset.height);
  if (!sendViewerQuality(height)) return;
  V.selectedHeight = height;
  setActiveQuality(height);
  const q = QUALITIES.find((x) => x.height === height);
  setQualityNote('Переключаем на ' + (q ? q.label : height) + '…');
});

/* ------------------------ Полный экран ------------------------ */
const screenBox = $('screenBox');
const btnFullscreen = $('btnFullscreen');

function isFullscreen() {
  return document.fullscreenElement === screenBox ||
    document.webkitFullscreenElement === screenBox ||
    $('remoteVideo').webkitDisplayingFullscreen === true;
}

function enterFullscreen() {
  const video = $('remoteVideo');
  // На iPhone во весь экран умеет только само видео.
  const videoFullscreen = () => {
    try {
      if (video && typeof video.webkitEnterFullscreen === 'function') video.webkitEnterFullscreen();
    } catch { /* браузер не разрешил */ }
  };
  // iPhone/iPad: у контейнера requestFullscreen нет или он не работает —
  // сразу разворачиваем видео, не пытаясь сначала контейнер.
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) { videoFullscreen(); return; }
  try {
    if (screenBox.requestFullscreen) {
      screenBox.requestFullscreen().catch(videoFullscreen);
    } else if (screenBox.webkitRequestFullscreen) {
      screenBox.webkitRequestFullscreen();
    } else {
      videoFullscreen();
    }
  } catch {
    videoFullscreen();
  }
}

function exitFullscreen() {
  const video = $('remoteVideo');
  try {
    if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    else if (video && typeof video.webkitExitFullscreen === 'function') video.webkitExitFullscreen();
  } catch { /* уже вышли */ }
}

function onFullscreenChange() {
  const on = isFullscreen();
  btnFullscreen.textContent = on ? 'Выйти из полного экрана' : 'Во весь экран';
  screenBox.classList.toggle('is-fullscreen', on);
}

document.addEventListener('fullscreenchange', onFullscreenChange);
document.addEventListener('webkitfullscreenchange', onFullscreenChange);
$('remoteVideo').addEventListener('webkitbeginfullscreen', onFullscreenChange);
$('remoteVideo').addEventListener('webkitendfullscreen', onFullscreenChange);

btnFullscreen.addEventListener('click', () => {
  if (isFullscreen()) exitFullscreen();
  else enterFullscreen();
});

screenBox.addEventListener('dblclick', () => {
  if (isFullscreen()) exitFullscreen();
  else enterFullscreen();
});
