'use strict';

/* ------------------------------------------------------------------
   Варианты качества. height — целевая высота картинки,
   bitrate — максимальная скорость потока в битах в секунду.
------------------------------------------------------------------- */
const QUALITIES = [
  { label: '2K',    height: 1440, bitrate: 14_000_000 },
  { label: '1080p', height: 1080, bitrate: 7_000_000 },
  { label: '720p',  height: 720,  bitrate: 4_000_000 },
  { label: '480p',  height: 480,  bitrate: 2_000_000 },
  { label: '360p',  height: 360,  bitrate: 1_100_000 },
  { label: '144p',  height: 144,  bitrate: 450_000 },
];

/* Публичные STUN-серверы. Своего сервера нет: они только помогают
   браузерам найти друг друга. Видео идёт напрямую. */
const RTC_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

const $ = (id) => document.getElementById(id);

/* ---------------------------- Вкладки ---------------------------- */
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.panel').forEach((p) => {
      p.classList.toggle('active', p.id === 'panel-' + tab.dataset.role);
    });
  });
});

/* --------------------------- Помощники --------------------------- */
function setStatus(el, text, kind = 'idle') {
  el.textContent = text;
  el.dataset.kind = kind;
}

/* Чистим код перед разбором. Важно сохранить перевод строки
   в конце: без него браузер считает последнюю строку SDP ошибкой. */
function cleanSdp(text) {
  const s = (text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  return s ? s + '\n' : s;
}

function isSdp(text) {
  return text.startsWith('v=0');
}

/* Просим браузер не копить буфер: так задержка видео и звука меньше. */
function setLowLatency(receiver) {
  try { receiver.playoutDelayHint = 0; } catch { /* не поддерживается */ }
  try { receiver.jitterBufferTarget = 0; } catch { /* не поддерживается */ }
}

/* Ждём, пока браузер соберёт все сетевые адреса (кандидаты ICE).
   Тогда весь код помещается в одну строку для пересылки. */
function waitForIce(pc, timeoutMs = 4000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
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
  button.textContent = ok ? 'Скопировано ✓' : 'Не удалось скопировать';
  setTimeout(() => { button.textContent = old; }, 1500);
}

/* Ставим H.264 первым: его почти всегда кодирует видеокарта,
   и он легче всего даёт 2K при 60 кадрах в секунду. */
function preferH264(pc) {
  try {
    if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
    const transceiver = pc.getTransceivers().find(
      (t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'video'
    );
    if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return;
    const all = RTCRtpSender.getCapabilities('video').codecs || [];
    const h264 = all.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
    if (h264.length === 0) return;
    const rtx = all.filter((c) => c.mimeType.toLowerCase() === 'video/rtx');
    transceiver.setCodecPreferences([...h264, ...rtx]);
  } catch {
    /* Если браузер не принял настройку, останется обычный выбор кодека */
  }
}

/* ================================================================
   Я ТРАНСЛИРУЮ
================================================================ */
const S = {
  pc: null,
  dc: null,
  stream: null,
  track: null,
  micTrack: null,
  videoSender: null,
  baseWidth: 2560,
  baseHeight: 1440,
  qualityLabel: '2K',
};

function stopSenderSession(clearUi) {
  if (S.dc) {
    try { S.dc.close(); } catch { /* уже закрыт */ }
    S.dc = null;
  }
  if (S.pc) {
    S.pc.onconnectionstatechange = null;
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
  S.stream = null;
  S.track = null;
  S.micTrack = null;
  S.videoSender = null;

  if (clearUi) {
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
    const audio = $('remoteAudio');
    audio.pause();
    audio.srcObject = null;
    const btn = $('btnStart');
    btn.textContent = 'Начать трансляцию';
    btn.disabled = false;
  }
}

function onShareEnded() {
  stopSenderSession(true);
  setStatus($('senderStatus'), 'Трансляция остановлена.', 'idle');
}

function onSenderState(state) {
  const el = $('senderStatus');
  if (state === 'connected') {
    setStatus(el, 'Друг подключён. Трансляция идёт.', 'ok');
    $('senderQuality').hidden = false;
    $('senderQuality').textContent = 'Качество: ' + S.qualityLabel;
  } else if (state === 'connecting') {
    setStatus(el, 'Подключаемся к другу…', 'work');
  } else if (state === 'disconnected') {
    setStatus(el, 'Связь пропала. Ждём восстановления…', 'work');
  } else if (state === 'failed') {
    setStatus(el, 'Соединение не установилось. Проверьте коды и попробуйте снова.', 'error');
  } else if (state === 'closed') {
    setStatus(el, 'Трансляция остановлена.', 'idle');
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
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg && msg.type === 'quality' && typeof msg.height === 'number') {
      applySenderQuality(msg.height);
    }
  };
}

/* Меняем качество на отправителе: уменьшаем картинку и битрейт. */
async function applySenderQuality(targetHeight) {
  if (!S.videoSender || !S.track) return;
  const q = QUALITIES.find((x) => x.height === targetHeight) || QUALITIES[0];
  const scale = Math.max(1, S.baseHeight / Math.min(q.height, S.baseHeight));

  const reportOk = () => {
    S.qualityLabel = q.label;
    $('senderQuality').hidden = false;
    $('senderQuality').textContent = 'Качество: ' + q.label;
    sendSenderMsg({ type: 'quality-applied', height: q.height, label: q.label });
  };

  try {
    const params = S.videoSender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].scaleResolutionDownBy = scale;
    params.encodings[0].maxBitrate = q.bitrate;
    params.encodings[0].maxFramerate = 60;
    params.degradationPreference = 'maintain-framerate';
    await S.videoSender.setParameters(params);
    reportOk();
    return;
  } catch {
    /* запасной путь: ограничить сам захват */
  }

  try {
    const ratio = Math.min(1, q.height / S.baseHeight);
    await S.track.applyConstraints({
      width: { max: Math.max(2, Math.round(S.baseWidth * ratio)) },
      height: { max: q.height },
      frameRate: { ideal: 60 },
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
    setStatus(statusEl, 'Этот браузер не умеет захватывать экран. Откройте страницу в Chrome или Edge.', 'error');
    return;
  }

  btn.disabled = true;
  setStatus(statusEl, 'Запрашиваем доступ к экрану…', 'work');

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: 2560 },
        height: { ideal: 1440 },
        frameRate: { ideal: 60, max: 60 },
      },
      audio: false,
    });
  } catch (err) {
    btn.disabled = false;
    if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      setStatus(statusEl, 'Вы не выбрали экран. Нажмите кнопку и выберите экран снова.', 'idle');
    } else {
      setStatus(statusEl, 'Не удалось начать захват: ' + (err && err.message ? err.message : String(err)), 'error');
    }
    return;
  }

  stopSenderSession(false);

  S.stream = stream;
  S.qualityLabel = '2K';

  // Микрофон нужен, чтобы говорить с другом. Если доступа нет,
  // трансляция экрана всё равно продолжится без голоса.
  let micStream = null;
  let micTrack = null;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    micTrack = micStream.getAudioTracks()[0] || null;
  } catch {
    micTrack = null;
  }

  const track = stream.getVideoTracks()[0];
  S.track = track;
  track.contentHint = 'motion';
  track.addEventListener('ended', onShareEnded);

  const settings = track.getSettings ? track.getSettings() : {};
  const w = settings.width || 0;
  const h = settings.height || 0;
  S.baseWidth = w || 2560;
  S.baseHeight = h || 1440;
  const fps = settings.frameRate ? Math.round(settings.frameRate) : null;

  $('senderPreview').srcObject = stream;
  $('senderPreviewWrap').hidden = false;
  $('captureInfo').hidden = false;
  if (micTrack) {
    S.micTrack = micTrack;
    stream.addTrack(micTrack);
    const micBtn = $('btnSenderMic');
    micBtn.hidden = false;
    micBtn.disabled = false;
    micBtn.textContent = 'Микрофон: включён';
  }

  $('captureInfo').textContent =
    'Захват: ' + (w && h ? w + '×' + h : 'экран') +
    (fps ? ', ' + fps + ' кадров/с' : '') +
    '. Если монитор меньше 2560×1440 или его частота ниже 60 Гц, поток будет меньше. ' +
    (micTrack ? 'Микрофон включён.' : 'Микрофон недоступен: друг вас не услышит.');

  const pc = new RTCPeerConnection(RTC_CONFIG);
  S.pc = pc;

  const dc = pc.createDataChannel('control', { ordered: true });
  S.dc = dc;
  wireSenderDc(dc);

  S.videoSender = pc.addTrack(track, stream);
  preferH264(pc);

  // Голос в обе стороны: свой микрофон отправляем, микрофон друга принимаем.
  if (S.micTrack) {
    pc.addTrack(S.micTrack, stream);
  } else {
    try { pc.addTransceiver('audio', { direction: 'recvonly' }); } catch { /* без звука */ }
  }

  pc.ontrack = (ev) => {
    setLowLatency(ev.receiver);
    if (ev.track.kind === 'audio') {
      const audio = $('remoteAudio');
      audio.srcObject = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
      audio.play().catch(() => {});
    }
  };

  pc.onconnectionstatechange = () => onSenderState(pc.connectionState);

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    setStatus(statusEl, 'Готовим код…', 'work');
    await waitForIce(pc);

    $('senderOffer').value = pc.localDescription.sdp;
    $('btnCopyOffer').disabled = false;
    $('btnConnect').disabled = false;
    btn.textContent = 'Остановить трансляцию';
    setStatus(statusEl, 'Код готов. Отправьте его другу и вставьте его ответ ниже.', 'ok');
  } catch (err) {
    stopSenderSession(true);
    setStatus(statusEl, 'Не удалось создать код: ' + (err && err.message ? err.message : String(err)), 'error');
  }

  btn.disabled = false;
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
  const sdp = cleanSdp($('senderAnswer').value);

  if (!isSdp(sdp)) {
    setStatus(statusEl, 'Вставьте ответный код друга целиком. Он начинается с v=0.', 'error');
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

  try {
    setStatus(statusEl, 'Подключаемся к другу…', 'work');
    await S.pc.setRemoteDescription({ type: 'answer', sdp });
    $('btnConnect').disabled = true;
  } catch (err) {
    setStatus(statusEl, 'Не удалось принять ответ. Проверьте, что код скопирован полностью и без изменений. ' + (err && err.message ? '(' + err.message + ')' : ''), 'error');
  }
});

/* ================================================================
   Я СМОТРЮ
================================================================ */
const V = {
  pc: null,
  dc: null,
  micStream: null,
  micTrack: null,
  selectedHeight: 1440,
  statsTimer: null,
  lastBytes: 0,
  lastTs: 0,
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
  if (V.dc) {
    try { V.dc.close(); } catch { /* уже закрыт */ }
    V.dc = null;
  }
  if (V.pc) {
    V.pc.ontrack = null;
    V.pc.ondatachannel = null;
    V.pc.onconnectionstatechange = null;
    try { V.pc.close(); } catch { /* уже закрыт */ }
    V.pc = null;
  }
  if (V.micStream) {
    V.micStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* уже остановлен */ } });
    V.micStream = null;
  }
  V.micTrack = null;
  const micBtn = $('btnViewerMic');
  micBtn.hidden = true;
  micBtn.disabled = true;
  micBtn.textContent = 'Микрофон: включён';
  $('viewerAudioNote').textContent = 'Микрофон включится вместе с ответом. Вы сможете выключить его кнопкой.';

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
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (!msg) return;
    if (msg.type === 'quality-applied') {
      V.selectedHeight = msg.height;
      setActiveQuality(msg.height);
      setQualityNote('Качество: ' + msg.label);
    } else if (msg.type === 'quality-failed') {
      setActiveQuality(V.selectedHeight);
      setQualityNote('Не удалось переключить качество. Попробуйте другое.');
    }
  };
}

function startViewerStats() {
  stopViewerStats();
  V.statsTimer = setInterval(async () => {
    if (!V.pc) return;
    try {
      const stats = await V.pc.getStats();
      let inbound = null;
      stats.forEach((r) => {
        if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r;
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
      if (parts.length) $('viewerStats').textContent = 'Входящий поток: ' + parts.join(' · ') + bitrate;
    } catch {
      /* статистика необязательна */
    }
  }, 1000);
}

function onViewerState(state) {
  const el = $('viewerStatus');
  if (state === 'connected') {
    setStatus(el, 'Подключено. Смотрите трансляцию.', 'ok');
    setQualityButtonsEnabled(true);
    startViewerStats();
  } else if (state === 'connecting') {
    setStatus(el, 'Подключаемся к другу…', 'work');
  } else if (state === 'disconnected') {
    setStatus(el, 'Связь пропала. Ждём восстановления…', 'work');
    setQualityButtonsEnabled(false);
  } else if (state === 'failed') {
    setStatus(el, 'Соединение не установилось. Попробуйте создать ответ заново.', 'error');
    setQualityButtonsEnabled(false);
    stopViewerStats();
  } else if (state === 'closed') {
    setQualityButtonsEnabled(false);
  }
}

async function createViewerAnswer() {
  const statusEl = $('viewerStatus');
  const sdp = cleanSdp($('viewerOffer').value);

  if (!isSdp(sdp)) {
    setStatus(statusEl, 'Вставьте код-приглашение целиком. Он начинается с v=0.', 'error');
    return;
  }

  resetViewer();
  $('viewerAnswer').value = '';
  $('btnCopyAnswer').disabled = true;
  setStatus(statusEl, 'Готовим ответ…', 'work');

  // Микрофон зрителя: без него друг вас не услышит.
  let micStream = null;
  let micTrack = null;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    micTrack = micStream.getAudioTracks()[0] || null;
  } catch {
    micTrack = null;
  }
  V.micStream = micStream;
  V.micTrack = micTrack;

  const pc = new RTCPeerConnection(RTC_CONFIG);
  V.pc = pc;

  pc.ontrack = (ev) => {
    setLowLatency(ev.receiver);
    const video = $('remoteVideo');
    if (!video.srcObject) video.srcObject = new MediaStream();
    video.srcObject.addTrack(ev.track);
    if (ev.track.kind === 'video') $('screenPlaceholder').hidden = true;
    video.play().catch(() => {});
  };

  pc.ondatachannel = (ev) => {
    V.dc = ev.channel;
    wireViewerDc(V.dc);
  };

  pc.onconnectionstatechange = () => onViewerState(pc.connectionState);

  try {
    await pc.setRemoteDescription({ type: 'offer', sdp });

    // Вставляем свой микрофон в звуковую дорожку из кода-приглашения.
    if (micTrack) {
      const audioTr = pc.getTransceivers().find(
        (t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio'
      );
      if (audioTr) {
        try {
          await audioTr.sender.replaceTrack(micTrack);
          audioTr.direction = 'sendrecv';
        } catch {
          /* останемся без своего голоса */
        }
      }
    }

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    setStatus(statusEl, 'Готовим ответ…', 'work');
    await waitForIce(pc);

    $('viewerAnswer').value = pc.localDescription.sdp;
    $('btnCopyAnswer').disabled = false;
    if (micTrack) {
      const micBtn = $('btnViewerMic');
      micBtn.hidden = false;
      micBtn.disabled = false;
      micBtn.textContent = 'Микрофон: включён';
      $('viewerAudioNote').textContent = 'Ваш микрофон передаётся другу. Нажмите кнопку, чтобы выключить.';
    } else {
      $('viewerAudioNote').textContent = 'Микрофон недоступен: друг вас не услышит.';
    }
    setStatus(statusEl, 'Ответ готов. Отправьте его другу и ждите поток.', 'ok');
  } catch (err) {
    resetViewer();
    $('viewerAnswer').value = '';
    $('btnCopyAnswer').disabled = true;
    setStatus(statusEl, 'Не удалось создать ответ. Проверьте, что код-приглашение вставлен полностью и без изменений. ' + (err && err.message ? '(' + err.message + ')' : ''), 'error');
  }
}

$('btnAnswer').addEventListener('click', createViewerAnswer);

$('btnViewerMic').addEventListener('click', () => {
  if (!V.micTrack) return;
  V.micTrack.enabled = !V.micTrack.enabled;
  $('btnViewerMic').textContent = V.micTrack.enabled ? 'Микрофон: включён' : 'Микрофон: выключен';
});

$('btnCopyAnswer').addEventListener('click', () => {
  copyText($('viewerAnswer').value, $('btnCopyAnswer'));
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
