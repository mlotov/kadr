import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMediaSections,
  iceCandidateInit,
  candidateType,
  addCandidateToCounts,
  addSdpCandidatesToCounts,
  formatCandidateCounts,
  addRemoteIceCandidate,
} from '../shared/webrtc/ice.js';

/* SDP в стиле Safari/WebKit: CRLF, video + application (DataChannel),
   общий ice-ufrag, кандидаты внутри SDP. */
const SAFARI_LIKE_OFFER = [
  'v=0',
  'o=- 1234567890 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0 1',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98',
  'c=IN IP4 0.0.0.0',
  'a=rtcp:9 IN IP4 0.0.0.0',
  'a=ice-ufrag:Safr',
  'a=ice-pwd:abcdefghijklmnopqrstuvwx',
  'a=setup:actpass',
  'a=mid:0',
  'a=candidate:1 1 UDP 2122260223 192.168.1.35 52060 typ host',
  'a=candidate:2 1 UDP 1686052863 213.141.248.229 52060 typ srflx raddr 192.168.1.35 rport 52060',
  'a=end-of-candidates',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:Safr',
  'a=ice-pwd:abcdefghijklmnopqrstuvwx',
  'a=setup:actpass',
  'a=mid:1',
  'a=sctp-port:5000',
  '',
].join('\r\n');

test('parseMediaSections разбирает video + application и CRLF', () => {
  const sections = parseMediaSections(SAFARI_LIKE_OFFER);
  assert.equal(sections.length, 2);
  assert.deepEqual(sections[0], { index: 0, mid: '0', ufrag: 'Safr', port: '9' });
  assert.deepEqual(sections[1], { index: 1, mid: '1', ufrag: 'Safr', port: '9' });
});

test('iceCandidateInit: кандидат Safari в SDP получает mid и m-line', () => {
  const pc = { remoteDescription: { sdp: SAFARI_LIKE_OFFER } };
  const init = iceCandidateInit(pc, 'candidate:1 1 UDP 2122260223 192.168.1.35 52060 typ host');
  assert.equal(init.sdpMid, '0');
  assert.equal(init.sdpMLineIndex, 0);
  assert.match(init.candidate, /^candidate:/);
});

test('iceCandidateInit: кандидат с чужим/без ufrag попадает в первый раздел с mid', () => {
  const pc = { remoteDescription: { sdp: SAFARI_LIKE_OFFER } };
  const noUfrag = iceCandidateInit(pc, 'candidate:7 1 UDP 2122260223 10.0.0.2 50000 typ host');
  assert.equal(noUfrag.sdpMid, '0');
  assert.equal(noUfrag.sdpMLineIndex, 0);

  const foreign = iceCandidateInit(pc, 'candidate:7 1 UDP 2122260223 10.0.0.2 50000 typ host ufrag zzzz');
  assert.equal(foreign.sdpMLineIndex, 0);
});

test('iceCandidateInit: без remoteDescription — безопасный вариант по умолчанию', () => {
  assert.deepEqual(iceCandidateInit(null, 'candidate:1 1 UDP 1 1.2.3.4 5 typ host'), {
    candidate: 'candidate:1 1 UDP 1 1.2.3.4 5 typ host',
    sdpMid: '0',
    sdpMLineIndex: 0,
  });
});

test('candidateType и счётчики кандидатов', () => {
  assert.equal(candidateType('candidate:1 1 UDP 2122260223 192.168.1.35 52060 typ host'), 'host');
  assert.equal(candidateType('candidate:2 1 UDP 1686052863 213.141.248.229 52060 typ srflx raddr 192.168.1.35 rport 52060'), 'srflx');
  assert.equal(candidateType('candidate:3 1 TCP 1518280447 192.168.1.35 9 typ host tcptype active'), 'host');
  assert.equal(candidateType('candidate:4 1 UDP 41885439 203.0.113.5 3478 typ relay raddr 0.0.0.0 rport 0'), 'relay');
  assert.equal(candidateType('candidate:5 1 UDP 1 10.0.0.2 1234 typ prflx'), 'prflx');
  assert.equal(candidateType(''), '');

  const counts = {};
  addCandidateToCounts(counts, 'candidate:1 1 UDP 1 192.168.1.35 52060 typ host');
  addCandidateToCounts(counts, 'candidate:2 1 UDP 1 213.141.248.229 52060 typ srflx');
  addCandidateToCounts(counts, 'candidate:3 1 UDP 1 213.141.248.229 52061 typ srflx');
  addCandidateToCounts(counts, 'candidate:4 1 TCP 1 192.168.1.35 9 typ host tcptype active');
  addSdpCandidatesToCounts(counts, SAFARI_LIKE_OFFER);
  assert.deepEqual(counts, { host: 3, srflx: 3 });
  assert.equal(formatCandidateCounts(counts), 'host×3, srflx×3');
  assert.equal(formatCandidateCounts({ relay: 1, prflx: 2 }), 'prflx×2, relay×1');
  assert.equal(formatCandidateCounts({}), '');
  assert.equal(formatCandidateCounts(null), '');
});

/* Имитация RTCPeerConnection: фиксируем все вызовы addIceCandidate. */
function fakePc({ failFirst = 0, alwaysFail = false } = {}) {
  const calls = [];
  let failures = failFirst;
  return {
    calls,
    remoteDescription: { sdp: SAFARI_LIKE_OFFER },
    signalingState: 'stable',
    addIceCandidate(init) {
      calls.push(init);
      if (alwaysFail || failures > 0) {
        failures--;
        return Promise.reject(new Error('mock reject'));
      }
      // Строгий вариант: принимает только объект с sdpMid (плюс m-line).
      const valid = init && typeof init === 'object' &&
        typeof init.sdpMid === 'string' && typeof init.sdpMLineIndex === 'number';
      return valid ? Promise.resolve() : Promise.reject(new TypeError('sdpMid or sdpMLineIndex required'));
    },
  };
}

test('addRemoteIceCandidate: Safari-подобный pc принимает кандидата с первой попытки', async () => {
  const pc = fakePc();
  const ok = await addRemoteIceCandidate(pc, 'candidate:1 1 UDP 2122260223 192.168.1.35 52060 typ host');
  assert.equal(ok, true);
  assert.equal(pc.calls.length, 1);
  assert.equal(pc.calls[0].sdpMid, '0');
  assert.equal(pc.calls[0].sdpMLineIndex, 0);
  assert.match(pc.calls[0].candidate, /^candidate:/);
});

test('addRemoteIceCandidate: если первый вариант отклонён — пробует sdpMid-only и переданный mid', async () => {
  // Первый вызов отклоняем: второй (без sdpMid) тоже невалиден для «Safari»,
  // третий — { sdpMid: '0', sdpMLineIndex: 0 } — принимается.
  const pc = fakePc({ failFirst: 1 });
  const ok = await addRemoteIceCandidate(pc, 'candidate:2 1 UDP 1686052863 213.141.248.229 52060 typ srflx');
  assert.equal(ok, true);
  assert.equal(pc.calls.length, 3);
  assert.equal(pc.calls[2].sdpMid, '0');
  assert.equal(pc.calls[2].sdpMLineIndex, 0);
});

test('addRemoteIceCandidate: все варианты отклонены — false, без исключения', async () => {
  const pc = fakePc({ alwaysFail: true });
  const ok = await addRemoteIceCandidate(pc, 'candidate:1 1 UDP 2122260223 192.168.1.35 52060 typ host');
  assert.equal(ok, false);
  assert.equal(pc.calls.length, 4);
});

test('addRemoteIceCandidate: пустой кандидат и закрытый pc не вызывают addIceCandidate', async () => {
  const pc = fakePc();
  assert.equal(await addRemoteIceCandidate(pc, ''), false);
  assert.equal(await addRemoteIceCandidate(pc, null), false);
  assert.equal(await addRemoteIceCandidate(null, 'candidate:1 1 UDP 1 1.2.3.4 5 typ host'), false);
  assert.equal(pc.calls.length, 0);
  const closed = fakePc();
  closed.signalingState = 'closed';
  assert.equal(await addRemoteIceCandidate(closed, 'candidate:1 1 UDP 1 1.2.3.4 5 typ host'), false);
  assert.equal(closed.calls.length, 0);
});
