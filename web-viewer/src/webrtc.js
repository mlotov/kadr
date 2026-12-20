/* WebRTC-приёмник Web Viewer: RTCPeerConnection, входящие дорожки,
   ответ на offer отправителя, ICE-кандидаты, DataChannel и сбор
   статистики через getStats(). Видео и звук идут напрямую (P2P). */

import {
  parseControlMessage, buildQualityRequest, buildHello,
} from '../shared/protocol/control.js';
import { PROTOCOL_VERSION, DEFAULT_STUN, RESOLUTIONS, FPS_OPTIONS, bitrateFor, normalizeProfile, resolutionLabel } from '../shared/constants/index.js';
import {
  addRemoteIceCandidate, addCandidateToCounts, formatCandidateCounts,
} from '../shared/webrtc/ice.js';
import { applyVideoCodecPreferences } from '../shared/webrtc/codecs.js';
import { codecOrderForOffer } from '../shared/video/codec-manager.js';
import { lossDelta, streamKey, perFrameMs, jitterBufferMs, latencyBreakdown } from '../shared/webrtc/stats.js';
import { parseInboundAudioStats } from '../shared/webrtc/audio-stats.js';
import { findAudioRecvMid, findViewerMicMid, viewerMicDirection, classifyRemoteAudioTrack } from '../shared/webrtc/audio-routing.js';
export { findAudioRecvMid, findViewerMicMid };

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
   Порядок берётся из offer ведущего (Codec Manager ведущего), чтобы
   выбранный им кодек действительно согласовался. Если offer не содержит
   списка кодеков — используется общий совместимый порядок:
   H.264 Baseline → прочие H.264 → VP8 → VP9 → AV1 → HEVC. */
export function preferViewerVideoCodecs(pc, offerSdp = '') {
  try {
    if (!pc || typeof pc.getTransceivers !== 'function') return;
    const getCaps = (typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities)
      ? RTCRtpReceiver.getCapabilities.bind(RTCRtpReceiver)
      : (typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities
        ? RTCRtpSender.getCapabilities.bind(RTCRtpSender) : null);
    if (!getCaps) return;
    const sdp = offerSdp || (pc.remoteDescription && pc.remoteDescription.sdp) || '';
    const ordered = codecOrderForOffer(sdp, getCaps);
    if (!ordered.length) return;
    applyVideoCodecPreferences(pc, ordered);
  } catch { /* необязательная настройка */ }
}

export class ViewerPeer {
  /* opts: { iceServers, onTrack(track, stream), onState(state),
             sendAnswer(sdp), sendIce(candidate), onControl(msg) } */
  constructor(opts) {
    this.iceServers = Array.isArray(opts.iceServers) && opts.iceServers.length
      ? opts.iceServers
      : [...DEFAULT_STUN];
    this.iceTransportPolicy = opts.iceTransportPolicy === 'relay' ? 'relay' : 'all';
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
    this.micAllowed = false;
    this.remoteSdp = '';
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
      iceTransportPolicy: this.iceTransportPolicy,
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
      const stream = ev.streams && ev.streams[0] ? ev.streams[0] : null;
      const mid = ev.transceiver && ev.transceiver.mid != null ? String(ev.transceiver.mid) : '';
      this.onTrack(ev.track, stream, { mid, streamId: stream ? stream.id : '' });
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
      this.remoteSdp = String(sdp || '');
      await pc.setRemoteDescription({ type: 'offer', sdp });
      this.recordRemoteSdp(sdp);
      this.prepareMicTransceiver();
      preferViewerVideoCodecs(pc, sdp);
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
    this.remoteSdp = String(sdp || '');
    await pc.setRemoteDescription({ type: 'offer', sdp });
    this.recordRemoteSdp(sdp);
    this.prepareMicTransceiver();
    preferViewerVideoCodecs(pc, sdp);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.sendAnswer(pc.localDescription.sdp);
    await this.flushIce();
  }

  /* Что за удалённая аудиодорожка: системный звук или голос ведущего.
     Опирается на mid трансивера (RTCTrackEvent) и offer ведущего. */
  classifyAudioTrack(track, info = {}) {
    const sdp = this.remoteSdp ||
      (this.pc && this.pc.remoteDescription && this.pc.remoteDescription.sdp) || '';
    return classifyRemoteAudioTrack({
      mid: info && info.mid != null ? info.mid : '',
      streamId: info && info.streamId ? info.streamId : '',
      trackId: track && track.id ? track.id : '',
      label: track && track.label ? track.label : '',
    }, sdp);
  }

  /* Трансивер, в который зритель отправляет свой микрофон.
     Новый отправитель (3.1.3+) даёт его в offer как sendrecv с меткой
     a=msid:kadr-viewer-mic; старый — как отдельный recvonly-раздел.
     Ищем по mid из SDP: сначала по метке/sendrecv, затем по recvonly. */
  micTransceiver() {
    const pc = this.pc;
    if (!pc || typeof pc.getTransceivers !== 'function') return null;
    try {
      const trs = pc.getTransceivers().filter(Boolean);
      const sdp = pc.remoteDescription ? pc.remoteDescription.sdp : '';
      const mid = findViewerMicMid(sdp) || findAudioRecvMid(sdp);
      if (!mid) return null;
      const byMid = trs.find((t) => t.mid != null && String(t.mid) === String(mid));
      return byMid || null;
    } catch {
      return null;
    }
  }

  /* Вызывается ДО createAnswer: у трансивера, пришедшего в sendrecv-разделе
     ведущего, направление по умолчанию recvonly. Выставляем sendrecv, чтобы
     зритель мог отправить микрофон по этой же m-линии. После answer
     направление не меняется никогда — только replaceTrack(track/null). */
  prepareMicTransceiver() {
    const pc = this.pc;
    const tr = this.micTransceiver();
    if (!tr) return null;
    const want = viewerMicDirection();
    if (tr.direction !== want) {
      try { tr.direction = want; } catch { /* необязательно */ }
    }
    return tr;
  }

  /* Разрешение ведущего на микрофон зрителя (из сообщения mode). */
  setMicAllowed(allowed) {
    this.micAllowed = allowed === true;
    if (!this.micAllowed) this.disableMic().catch(() => {});
  }

  hasMicTransceiver() {
    if (this.micTransceiver()) return true;
    const pc = this.pc;
    const sdp = pc && pc.remoteDescription ? pc.remoteDescription.sdp : '';
    return !!(findViewerMicMid(sdp) || findAudioRecvMid(sdp));
  }

  /* Включение микрофона зрителя без повторной сигнализации:
     только replaceTrack(track) у уже согласованного отправителя. */
  async enableMic(track) {
    if (this.closed || !track) return false;
    if (!this.micAllowed) return false;
    const tr = this.micTransceiver();
    if (!tr || !tr.sender || typeof tr.sender.replaceTrack !== 'function') return false;
    try {
      await tr.sender.replaceTrack(track);
      return true;
    } catch {
      return false;
    }
  }

  /* Выключение: replaceTrack(null), направление не трогаем. */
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

  /* Запрос профиля (разрешение + FPS). Принимает объект профиля или
     число (тогда FPS берётся по умолчанию). */
  sendQuality(profile) {
    if (!this.dc || this.dc.readyState !== 'open') return false;
    try {
      this.dc.send(JSON.stringify(buildQualityRequest(profile)));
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
      fps: null,
      bitrateMbps: null,
      rttMs: null,
      jitterMs: null,
      lossPct: null,
      framesDropped: null,
      framesDecoded: null,
      decodeMs: null,
      jitterBufferMs: null,
      codec: '',
      path: '',
      availableOutgoingBitrate: null,
      qualityLimitationReason: '',
      audio: parseInboundAudioStats(report),
    };

    if (inbound) {
      out.width = inbound.frameWidth || 0;
      out.height = inbound.frameHeight || 0;
      out.resolution = out.width && out.height ? `${out.width}×${out.height}` : '';
      out.fps = Number.isFinite(inbound.framesPerSecond) && inbound.framesPerSecond > 0
        ? Number(inbound.framesPerSecond) : null;
      out.framesDropped = Number.isFinite(inbound.framesDropped) ? Number(inbound.framesDropped) : null;
      const framesDecoded = Number(inbound.framesDecoded) || 0;
      out.framesDecoded = Number.isFinite(inbound.framesDecoded) ? framesDecoded : null;
      out.jitterMs = typeof inbound.jitter === 'number' ? Math.round(inbound.jitter * 1000) : null;
      if (typeof inbound.qualityLimitationReason === 'string') out.qualityLimitationReason = inbound.qualityLimitationReason;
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
      if (out.fps == null && prev && prev.ts && framesDecoded >= (prev.framesDecoded || 0)) {
        const dt = (now - prev.ts) / 1000;
        if (dt > 0.2) {
          const df = framesDecoded - (prev.framesDecoded || 0);
          if (df >= 0) out.fps = df / dt;
        }
      }
      // Потери — разница между соседними замерами. Смена SSRC/трека,
      // сброс счётчиков и отрицательная коррекция packetsLost дают null
      // («нет данных»), а не 0 %.
      const lost = Number(inbound.packetsLost);
      const received = Number(inbound.packetsReceived);
      const key = streamKey(inbound);
      const reset = !prev || prev.key !== key;
      if (prev && !reset) {
        const d = lossDelta({
          lost,
          received,
          prevLost: prev.packetsLost,
          prevReceived: prev.packetsReceived,
          reset,
        });
        if (d) out.lossPct = d.lossPct;
      }
      // Среднее время декодирования кадра и задержка jitter-буфера —
      // только по разнице соседних замеров, иначе null («нет данных»).
      if (prev && prev.key === key) {
        const dec = perFrameMs({
          time: inbound.totalDecodeTime,
          frames: inbound.framesDecoded,
          prevTime: prev.totalDecodeTime,
          prevFrames: prev.framesDecoded,
        });
        if (dec != null) out.decodeMs = Math.round(dec * 10) / 10;
        const jb = jitterBufferMs({
          delay: inbound.jitterBufferDelay,
          emitted: inbound.jitterBufferEmittedCount,
          prevDelay: prev.jitterBufferDelay,
          prevEmitted: prev.jitterBufferEmittedCount,
        });
        if (jb != null) out.jitterBufferMs = Math.round(jb * 10) / 10;
      }
      this.prev = {
        key,
        ts: now,
        bytesReceived: Number(inbound.bytesReceived) || 0,
        packetsLost: Number.isFinite(lost) ? lost : 0,
        packetsReceived: Number.isFinite(received) ? received : 0,
        framesDecoded,
        totalDecodeTime: Number(inbound.totalDecodeTime) || 0,
        jitterBufferDelay: Number(inbound.jitterBufferDelay) || 0,
        jitterBufferEmittedCount: Number(inbound.jitterBufferEmittedCount) || 0,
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
    // RTT — не сквозная задержка: отдаём составляющие по отдельности,
    // сквозная оценка остаётся null, пока её нельзя честно измерить.
    out.latency = latencyBreakdown({
      rtt: out.rttMs,
      jitter: out.jitterMs,
      decodeMs: out.decodeMs,
      jitterBufferMs: out.jitterBufferMs,
    });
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
    this.remoteSdp = '';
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
  // Разумный стартовый потолок: телефон получает 1080p, компьютер 1440p.
  // Это только стартовая точка — дальше адаптация идёт по фактическим
  // показателям декодирования и сети, а зритель может выбрать выше, если
  // ведущий разрешил. Модель телефона и размеры экрана не являются
  // единственным критерием.
  void cores; void longSideCss; void dpr;
  if (mobile) return 1080;
  return 1440;
}

export function qualityLevelFromStats(s) {
  if (!s) return { key: 'unknown', label: '—' };
  const loss = Number.isFinite(s.lossPct) ? s.lossPct : null;
  const rtt = s.rttMs == null ? null : s.rttMs;
  const jitter = s.jitterMs == null ? null : s.jitterMs;
  if ((loss != null && loss > 8) || (rtt != null && rtt > 700) || (jitter != null && jitter > 150)) return { key: 'poor', label: 'Плохое' };
  if ((loss != null && loss > 3) || (rtt != null && rtt > 350) || (jitter != null && jitter > 70)) return { key: 'weak', label: 'Слабое' };
  if ((loss != null && loss > 1) || (rtt != null && rtt > 200) || (jitter != null && jitter > 30)) return { key: 'fair', label: 'Хорошее' };
  return { key: 'good', label: 'Отличное' };
}
