/* WebRTC-приёмник Web Viewer: RTCPeerConnection, входящие дорожки,
   ответ на offer отправителя, ICE-кандидаты, DataChannel и сбор
   статистики через getStats(). Видео и звук идут напрямую (P2P). */

import {
  parseControlMessage, buildQualityRequest, buildHello,
} from '../shared/protocol/control.js';
import { PROTOCOL_VERSION, DEFAULT_STUN } from '../shared/constants/index.js';
import {
  addRemoteIceCandidate, addCandidateToCounts, formatCandidateCounts,
} from '../shared/webrtc/ice.js';

export function pcState(pc) {
  if (!pc) return 'closed';
  if (pc.connectionState) return pc.connectionState;
  const ice = pc.iceConnectionState;
  if (ice === 'completed' || ice === 'connected') return 'connected';
  if (ice === 'checking') return 'connecting';
  if (ice === 'disconnected') return 'disconnected';
  if (ice === 'failed') return 'failed';
  if (ice === 'closed') return 'closed';
  return 'new';
}

/* Выбор видеокодека на стороне зрителя (перед createAnswer).
   Safari/iOS оставляем H.264 (так надёжнее на iPhone/iPad). Остальным
   браузерам (Chrome, Яндекс Браузер, Edge, Firefox) ставим VP8 первым:
   он лучше поддерживается в разных сборках Chromium и легче декодируется. */
export function preferViewerVideoCodecs(pc) {
  try {
    if (!pc || typeof pc.getTransceivers !== 'function') return;
    const ua = typeof navigator !== 'undefined' && navigator.userAgent ? navigator.userAgent : '';
    const isIOS = /iPad|iPhone|iPod/.test(ua) ||
      (/Macintosh/.test(ua) && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1);
    const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|YaBrowser|Edg|OPR|Firefox/i.test(ua);
    if (isIOS || isSafari) return;
    const getCaps = (typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities)
      ? RTCRtpReceiver.getCapabilities.bind(RTCRtpReceiver)
      : (typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities
        ? RTCRtpSender.getCapabilities.bind(RTCRtpSender) : null);
    if (!getCaps) return;
    const all = (getCaps('video') || {}).codecs || [];
    if (!all.length) return;
    const mime = (c) => (c.mimeType || '').toLowerCase();
    const vp8 = all.filter((c) => mime(c) === 'video/vp8');
    if (!vp8.length) return;
    const h264 = all.filter((c) => mime(c) === 'video/h264');
    const vp9 = all.filter((c) => mime(c) === 'video/vp9');
    const av1 = all.filter((c) => mime(c) === 'video/av1');
    const rtx = all.filter((c) => mime(c) === 'video/rtx');
    const red = all.filter((c) => mime(c) === 'video/red');
    const ulpfec = all.filter((c) => mime(c) === 'video/ulpfec');
    const chosen = [...vp8, ...h264, ...vp9, ...av1, ...rtx, ...red, ...ulpfec];
    for (const tr of pc.getTransceivers()) {
      if (!tr || !tr.receiver || !tr.receiver.track || tr.receiver.track.kind !== 'video') continue;
      if (tr.direction !== 'recvonly' && tr.direction !== 'sendrecv') continue;
      if (typeof tr.setCodecPreferences !== 'function') continue;
      try { tr.setCodecPreferences(chosen); } catch { /* останется выбор браузера */ }
    }
  } catch { /* необязательная настройка */ }
}

/* mid аудио-раздела в SDP, который отправитель пометил как recvonly:
   именно в него зритель может отправить свой микрофон. */
export function findAudioRecvMid(sdp) {
  let cur = null;
  for (const raw of String(sdp || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('m=')) {
      if (cur && cur.audio && cur.dir === 'recvonly' && cur.mid) return cur.mid;
      cur = { audio: line.startsWith('m=audio '), mid: '', dir: 'sendrecv' };
    } else if (cur) {
      if (line.startsWith('a=mid:')) cur.mid = line.slice(6).trim();
      else if (line === 'a=sendonly' || line === 'a=recvonly' || line === 'a=sendrecv' || line === 'a=inactive') cur.dir = line.slice(2);
    }
  }
  if (cur && cur.audio && cur.dir === 'recvonly' && cur.mid) return cur.mid;
  return '';
}

export class ViewerPeer {
  /* opts: { iceServers, onTrack(track, stream), onState(state),
             sendAnswer(sdp), sendIce(candidate), onControl(msg) } */
  constructor(opts) {
    this.iceServers = Array.isArray(opts.iceServers) && opts.iceServers.length
      ? opts.iceServers
      : [...DEFAULT_STUN];
    this.onTrack = opts.onTrack || (() => {});
    this.onState = opts.onState || (() => {});
    this.sendAnswer = opts.sendAnswer || (() => {});
    this.sendIce = opts.sendIce || (() => {});
    this.onControl = opts.onControl || (() => {});
    this.pc = null;
    this.dc = null;
    this.pendingIce = [];
    this.lastState = 'new';
    this.lastStats = null;
    this.prev = null;
    this.closed = false;
    this.ice = { local: {}, remote: {}, remoteSeen: new Set(), errors: [] };
  }

  recordLocalCandidate(candidate) {
    if (!candidate) return;
    addCandidateToCounts(this.ice.local, candidate);
  }

  recordRemoteCandidate(candidate) {
    if (!candidate) return;
    const text = String(candidate).trim().replace(/^a=/, '');
    if (!text || this.ice.remoteSeen.has(text)) return;
    if (this.ice.remoteSeen.size >= 128) return;
    this.ice.remoteSeen.add(text);
    addCandidateToCounts(this.ice.remote, text);
  }

  recordRemoteSdp(sdp) {
    if (typeof sdp !== 'string' || !sdp) return;
    for (const raw of sdp.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith('a=candidate:')) this.recordRemoteCandidate(line.slice(2));
    }
  }

  /* Сводка ICE для диагностики: какие кандидаты собраны и получены,
     были ли ошибки сбора (например, STUN недоступен в сети). */
  iceDiagnostics() {
    const errors = this.ice.errors.slice(0, 8);
    return {
      local: formatCandidateCounts(this.ice.local),
      remote: formatCandidateCounts(this.ice.remote),
      errors,
      text: `локальные: ${formatCandidateCounts(this.ice.local) || '—'}; удалённые: ${formatCandidateCounts(this.ice.remote) || '—'}${errors.length ? `; ошибок сбора: ${this.ice.errors.length}` : ''}`,
    };
  }

  ensurePc() {
    if (this.pc && this.pc.connectionState !== 'closed' && this.pc.signalingState !== 'closed') return this.pc;
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    this.pc = pc;
    this.pendingIce = [];
    this.prev = null;
    this.ice = { local: {}, remote: {}, remoteSeen: new Set(), errors: [] };

    pc.onicecandidate = (ev) => {
      if (this.pc !== pc) return;
      const candidate = ev.candidate && ev.candidate.candidate ? ev.candidate.candidate : null;
      this.recordLocalCandidate(candidate);
      this.sendIce(candidate);
    };
    pc.onicecandidateerror = (ev) => {
      if (this.pc !== pc) return;
      if (this.ice.errors.length >= 8) return;
      this.ice.errors.push({
        errorCode: Number(ev && ev.errorCode) || 0,
        errorText: String((ev && ev.errorText) || ''),
        url: String((ev && ev.url) || ''),
        hostCandidate: String((ev && ev.hostCandidate) || ''),
      });
    };
    pc.ontrack = (ev) => {
      if (this.pc !== pc) return;
      this.onTrack(ev.track, ev.streams && ev.streams[0] ? ev.streams[0] : null);
    };
    pc.ondatachannel = (ev) => {
      if (this.pc !== pc) return;
      this.attachDataChannel(ev.channel);
    };
    const onState = () => {
      if (this.pc !== pc) return;
      this.emitState(pcState(pc));
    };
    pc.onconnectionstatechange = onState;
    pc.oniceconnectionstatechange = onState;
    return pc;
  }

  emitState(state) {
    if (state === this.lastState) return;
    this.lastState = state;
    this.onState(state);
  }

  attachDataChannel(dc) {
    this.dc = dc;
    dc.onopen = () => {
      try { dc.send(JSON.stringify(buildHello('viewer', PROTOCOL_VERSION))); } catch { /* закрыт */ }
      this.onControl({ type: 'dc-open' });
    };
    dc.onclose = () => {
      if (this.dc === dc) this.dc = null;
      this.onControl({ type: 'dc-close' });
    };
    dc.onmessage = (ev) => {
      const msg = parseControlMessage(typeof ev.data === 'string' ? ev.data : '');
      if (msg) this.onControl(msg);
    };
  }

  /* Обработка offer от отправителя. Если соединение уже установлено
     (ICE restart) — принимаем новый offer в том же PeerConnection;
     иначе создаём новое соединение. */
  async handleOffer(sdp) {
    if (this.closed) return;
    const pc = this.ensurePc();
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      this.recordRemoteSdp(sdp);
      this.prepareMicTransceiver();
      preferViewerVideoCodecs(pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.sendAnswer(pc.localDescription.sdp);
      // Кандидаты, пришедшие раньше offer, добавляем только после того,
      // как установлено и удалённое, и локальное описание (так безопаснее
      // для Safari/WebKit: addIceCandidate не вызывается до setLocalDescription).
      await this.flushIce();
    } catch (err) {
      // Например, пришёл offer для нового соединения, а старое ещё живо.
      if (pc.signalingState !== 'stable') {
        this.closePc();
        await this.handleOfferFresh(sdp);
      } else {
        throw err;
      }
    }
  }

  async handleOfferFresh(sdp) {
    const pc = this.ensurePc();
    await pc.setRemoteDescription({ type: 'offer', sdp });
    this.recordRemoteSdp(sdp);
    this.prepareMicTransceiver();
    preferViewerVideoCodecs(pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.sendAnswer(pc.localDescription.sdp);
    await this.flushIce();
  }

  /* Трансивер, в который зритель может отправить свой микрофон.
     Отправитель добавляет в offer отдельный аудио-раздел «recvonly»;
     на стороне зрителя он виден как аудио-трансивер с направлением
     sendonly. */
  micTransceiver() {
    const pc = this.pc;
    if (!pc || typeof pc.getTransceivers !== 'function') return null;
    try {
      const trs = pc.getTransceivers().filter(Boolean);
      const sdp = pc.remoteDescription ? pc.remoteDescription.sdp : '';
      const mid = findAudioRecvMid(sdp);
      if (mid) {
        const byMid = trs.find((t) => t.mid != null && String(t.mid) === String(mid));
        if (byMid) return byMid;
      }
      // Safari может не заполнить mid до применения ответа. У зрителя
      // нет своих аудиодорожек, поэтому подходит любой аудио-трансивер.
      return trs.find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') ||
        trs.find((t) => t.sender && t.sender.track && t.sender.track.kind === 'audio') || null;
    } catch {
      return null;
    }
  }

  prepareMicTransceiver() {
    const pc = this.pc;
    const tr = this.micTransceiver();
    if (!tr) return null;
    let list = [tr];
    try {
      if (pc && typeof pc.getTransceivers === 'function') list = pc.getTransceivers().filter(Boolean);
    } catch { list = [tr]; }
    for (const t of list) {
      if (!t || !t.receiver || !t.receiver.track || t.receiver.track.kind !== 'audio') continue;
      if (t.direction !== 'sendonly') {
        try { t.direction = 'sendonly'; } catch { /* необязательно */ }
      }
    }
    return tr;
  }

  hasMicTransceiver() {
    if (this.micTransceiver()) return true;
    const pc = this.pc;
    const sdp = pc && pc.remoteDescription ? pc.remoteDescription.sdp : '';
    return !!findAudioRecvMid(sdp);
  }

  /* Включение микрофона зрителя без повторной сигнализации:
     подменяем дорожку у уже согласованного аудио-отправителя. */
  async enableMic(track) {
    if (this.closed || !track) return false;
    const tr = this.micTransceiver();
    if (!tr) return false;
    if (tr.direction !== 'sendonly') {
      try { tr.direction = 'sendonly'; } catch { /* необязательно */ }
    }
    if (!tr.sender || typeof tr.sender.replaceTrack !== 'function') return false;
    try {
      await tr.sender.replaceTrack(track);
      return true;
    } catch {
      return false;
    }
  }

  async disableMic() {
    const tr = this.micTransceiver();
    if (!tr || !tr.sender || typeof tr.sender.replaceTrack !== 'function') return;
    try { await tr.sender.replaceTrack(null); } catch { /* уже */ }
  }

  async handleIce(candidate) {
    if (!candidate) return; // end-of-candidates
    this.recordRemoteCandidate(candidate);
    const pc = this.pc;
    if (!pc || !pc.remoteDescription) {
      if (this.pendingIce.length < 64) this.pendingIce.push(candidate);
      return;
    }
    await this.addIce(pc, candidate);
  }

  async addIce(pc, candidate) {
    // Кандидат приходит строкой без sdpMid/sdpMLineIndex — раздел
    // определяется по ice-ufrag из удалённого SDP.
    await addRemoteIceCandidate(pc, candidate);
  }

  async flushIce() {
    const pc = this.pc;
    const list = this.pendingIce.splice(0);
    if (!pc) return;
    for (const c of list) await this.addIce(pc, c);
  }

  sendQuality(height) {
    if (!this.dc || this.dc.readyState !== 'open') return false;
    try {
      this.dc.send(JSON.stringify(buildQualityRequest(height)));
      return true;
    } catch {
      return false;
    }
  }

  /* Снимок статистики для компактной панели и адаптации качества.
     Считать дельты (битрейт, потери за интервал) можно только между
     последовательными вызовами; при скрытой вкладке опрос не идёт. */
  async collectStats() {
    const pc = this.pc;
    if (!pc) return null;
    let report;
    try { report = await pc.getStats(); } catch { return null; }
    const now = performance.now();
    let inbound = null;
    let pair = null;
    let localCand = null;
    let remoteCand = null;
    const codecs = new Map();
    report.forEach((r) => {
      if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r;
      if (r.type === 'candidate-pair' && r.state === 'succeeded') {
        if (r.selected || r.nominated) pair = r;
        else if (!pair) pair = r;
      }
      if (r.type === 'local-candidate' || r.type === 'remote-candidate') codecs.set(r.id, r);
      if (r.type === 'codec' && typeof r.mimeType === 'string') codecs.set('codec:' + r.id, r);
    });

    const out = {
      ts: now,
      resolution: '',
      width: 0, height: 0,
      fps: 0,
      bitrateMbps: 0,
      rttMs: null,
      jitterMs: null,
      lossPct: 0,
      framesDropped: 0,
      codec: '',
      path: '',
      availableOutgoingBitrate: null,
    };

    if (inbound) {
      out.width = inbound.frameWidth || 0;
      out.height = inbound.frameHeight || 0;
      out.resolution = out.width && out.height ? `${out.width}×${out.height}` : '';
      out.fps = Number(inbound.framesPerSecond) || 0;
      out.framesDropped = Number(inbound.framesDropped) || 0;
      const framesDecoded = Number(inbound.framesDecoded) || 0;
      out.jitterMs = typeof inbound.jitter === 'number' ? Math.round(inbound.jitter * 1000) : null;
      if (inbound.codecId) {
        const c = codecs.get('codec:' + inbound.codecId);
        if (c && c.mimeType) out.codec = c.mimeType.replace(/^video\//i, '').toUpperCase();
      }
      const prev = this.prev;
      if (prev && prev.ts && typeof inbound.bytesReceived === 'number' && inbound.bytesReceived >= prev.bytesReceived) {
        const dt = (now - prev.ts) / 1000;
        if (dt > 0.2) {
          const mbps = ((inbound.bytesReceived - prev.bytesReceived) * 8) / dt / 1e6;
          if (Number.isFinite(mbps) && mbps >= 0) out.bitrateMbps = mbps;
        }
      }
      // Safari не всегда отдаёт framesPerSecond — считаем FPS сами
      // по приросту декодированных кадров.
      if (!out.fps && prev && prev.ts && framesDecoded >= (prev.framesDecoded || 0)) {
        const dt = (now - prev.ts) / 1000;
        if (dt > 0.2) {
          const df = framesDecoded - (prev.framesDecoded || 0);
          if (df >= 0) out.fps = df / dt;
        }
      }
      const lost = Number(inbound.packetsLost) || 0;
      const received = Number(inbound.packetsReceived) || 0;
      if (prev && Number.isFinite(lost) && Number.isFinite(received) &&
          lost >= prev.lost && received >= prev.received) {
        const dLost = lost - prev.lost;
        const dRec = received - prev.received;
        if (dLost + dRec > 0) out.lossPct = Math.max(0, (dLost / (dLost + dRec)) * 100);
      }
      this.prev = {
        ts: now,
        bytesReceived: Number(inbound.bytesReceived) || 0,
        packetsLost: lost,
        packetsReceived: received,
        framesDecoded,
      };
    }

    if (pair) {
      if (typeof pair.currentRoundTripTime === 'number') out.rttMs = Math.round(pair.currentRoundTripTime * 1000);
      if (typeof pair.availableOutgoingBitrate === 'number') out.availableOutgoingBitrate = pair.availableOutgoingBitrate;
      const lc = codecs.get(pair.localCandidateId);
      const rc = codecs.get(pair.remoteCandidateId);
      localCand = lc || null;
      remoteCand = rc || null;
      if (lc || rc) {
        const lt = lc ? lc.candidateType : '?';
        const rt = rc ? rc.candidateType : '?';
        const relay = lt === 'relay' || rt === 'relay';
        out.path = relay ? 'TURN' : 'P2P';
        out.localType = lt;
        out.remoteType = rt;
      }
    }
    this.lastStats = out;
    return out;
  }

  state() {
    return pcState(this.pc);
  }

  closePc() {
    if (this.dc) {
      try { this.dc.onmessage = this.dc.onopen = this.dc.onclose = null; this.dc.close(); } catch { /* уже */ }
      this.dc = null;
    }
    const pc = this.pc;
    this.pc = null;
    this.pendingIce = [];
    this.prev = null;
    this.lastState = 'new';
    if (pc) {
      try {
        pc.onicecandidate = pc.ontrack = pc.ondatachannel = null;
        pc.onconnectionstatechange = pc.oniceconnectionstatechange = null;
        pc.close();
      } catch { /* уже */ }
    }
  }

  close() {
    this.closed = true;
    this.closePc();
  }
}

/* Оценка разумного потолка качества по устройству и сети.
   Телефону не нужен 2K: экономим батарею и декодер. */
export function computeDeviceMaxHeight({ saveData = false, effectiveType = '', cores = 8, mobile = false, longSideCss = 900, dpr = 1 } = {}) {
  if (saveData || /^(slow-2g|2g)$/.test(effectiveType)) return 360;
  if (effectiveType === '3g') return 480;
  if (mobile) {
    // Телефонам (включая iPhone) по умолчанию даём Full HD 1920×1080:
    // современные экраны и декодеры его тянут. При плохой сети качество
    // снизит адаптация, поэтому число ядер здесь не ограничивает.
    void cores; void longSideCss; void dpr;
    return 1080;
  }
  return 1440;
}

export function qualityLevelFromStats(s) {
  if (!s) return { key: 'unknown', label: '—' };
  const loss = Number(s.lossPct) || 0;
  const rtt = s.rttMs == null ? 0 : s.rttMs;
  const jitter = s.jitterMs == null ? 0 : s.jitterMs;
  if (loss > 8 || rtt > 700 || jitter > 150) return { key: 'poor', label: 'Плохое' };
  if (loss > 3 || rtt > 350 || jitter > 70) return { key: 'weak', label: 'Слабое' };
  if (loss > 1 || rtt > 200 || jitter > 30) return { key: 'fair', label: 'Хорошее' };
  return { key: 'good', label: 'Отличное' };
}
