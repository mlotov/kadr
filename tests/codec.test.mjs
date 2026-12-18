/* Тесты кодека: SS6 encode/decode, старые форматы, повреждённые коды.
   Запуск: node --test tests/  (или npm test) */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const codecSrc = readFileSync(join(here, '..', 'shared', 'codec', 'codec.js'), 'utf8');

function loadCodec(src) {
  const sb = {
    window: {}, TextEncoder, TextDecoder, Blob, CompressionStream, DecompressionStream,
    Response, btoa, atob, Uint8Array, Uint32Array, Map, Set, Error, console, Array, Math,
  };
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(src, sb);
  return sb.window.SSCodec;
}

const C = loadCodec(codecSrc);
const norm = (s) => s.replace(/\r\n/g, '\n').trim() + '\n';

const SDP = `v=0
o=- 1292920283899093078 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1 2
a=msid-semantic: WMS dd422c8c-0527-4ccc-8490-f7ecbf253aea
m=video 58502 UDP/TLS/RTP/SAVPF 118 119 102 103
c=IN IP4 213.141.251.139
a=ice-ufrag:NAw3
a=ice-pwd:GvWOsxmrB7OpiQm89OlDU2Yr
a=fingerprint:sha-256 B5:C9:5A:12:A7:9D:64:79:8B:0A:AA:4E:97:82:9A:83:A3:00:90:CF:DC:F5:0E:E3:DE:DD:36:0A:3B:68:76:5C
a=setup:actpass
a=mid:0
a=sendrecv
a=rtpmap:118 H264/90000
a=rtpmap:119 rtx/90000
a=fmtp:119 apt=118
a=msid:dd422c8c-0527-4ccc-8490-f7ecbf253aea 59ea46e7-488f-4252-9c68-c1c6fa1e8d50
a=candidate:3264755768 1 udp 2122260223 192.168.1.35 58502 typ host generation 0 network-id 1
a=candidate:1842534662 1 udp 1686052607 213.141.251.139 58502 typ srflx raddr 192.168.1.35 rport 58502 generation 0 network-id 1
m=audio 9 UDP/TLS/RTP/SAVPF 111 63 13 110 126
c=IN IP4 0.0.0.0
a=ice-ufrag:NAw3
a=ice-pwd:GvWOsxmrB7OpiQm89OlDU2Yr
a=fingerprint:sha-256 B5:C9:5A:12:A7:9D:64:79:8B:0A:AA:4E:97:82:9A:83:A3:00:90:CF:DC:F5:0E:E3:DE:DD:36:0A:3B:68:76:5C
a=setup:actpass
a=mid:1
a=sendrecv
a=rtpmap:111 opus/48000/2
a=rtpmap:63 red/48000/2
a=fmtp:63 111/111
m=application 9 UDP/DTLS/SCTP webrtc-datachannel
c=IN IP4 0.0.0.0
a=ice-ufrag:NAw3
a=ice-pwd:GvWOsxmrB7OpiQm89OlDU2Yr
a=fingerprint:sha-256 B5:C9:5A:12:A7:9D:64:79:8B:0A:AA:4E:97:82:9A:83:A3:00:90:CF:DC:F5:0E:E3:DE:DD:36:0A:3B:68:76:5C
a=setup:actpass
a=mid:2
a=sctp-port:5000
a=max-message-size:262144
`;

test('SS6: round-trip offer', async () => {
  const code = await C.encode(SDP, { type: 'offer', sessionId: 123456 });
  assert.ok(code.startsWith('SS6.'), 'префикс SS6.');
  const back = await C.decode(code);
  assert.equal(norm(back), norm(SDP));
});

test('SS6: алфавит только base64url', async () => {
  const code = await C.encode(SDP, { type: 'offer', sessionId: 1 });
  assert.match(code, /^[A-Za-z0-9._-]+$/);
});

test('SS6: inspect возвращает тип и id сессии', async () => {
  const code = await C.encode(SDP, { type: 'answer', sessionId: 777 });
  const info = C.inspect(code);
  assert.equal(info.type, 'answer');
  assert.equal(info.sessionId, 777);
  assert.equal(info.version, 6);
});

test('SS6: обрезанный код — понятная ошибка', async () => {
  const code = await C.encode(SDP, { type: 'offer', sessionId: 1 });
  await assert.rejects(() => C.decode(code.slice(0, code.length - 10)), /обрезан/i);
});

test('SS6: испорченный код — ошибка CRC', async () => {
  const code = await C.encode(SDP, { type: 'offer', sessionId: 1 });
  const mid = Math.floor(code.length / 2);
  const bad = code.slice(0, mid) + (code[mid] === 'A' ? 'B' : 'A') + code.slice(mid + 1);
  await assert.rejects(() => C.decode(bad), /повреждён/i);
});

test('SS6: лишние данные в конце — ошибка', async () => {
  const code = await C.encode(SDP, { type: 'offer', sessionId: 1 });
  await assert.rejects(() => C.decode(code + 'AAAA'), /лишние/i);
});

test('SS6: недопустимые символы — ошибка', async () => {
  await assert.rejects(() => C.decode('SS6.!!!'), /недопустимые/i);
});

test('SS6: пустой код — ошибка', async () => {
  await assert.rejects(() => C.decode(''), /Пустой/i);
});

test('SS6: невидимые символы при вставке не ломают код', async () => {
  const code = await C.encode(SDP, { type: 'offer', sessionId: 1 });
  const dirty = code.slice(0, 20) + '\u200B' + code.slice(20) + '\u2060';
  const back = await C.decode(dirty);
  assert.equal(norm(back), norm(SDP));
});

test('SS6: переносы строк при вставке не ломают код', async () => {
  const code = await C.encode(SDP, { type: 'offer', sessionId: 1 });
  const wrapped = code.slice(0, 40) + '\n' + code.slice(40, 80) + '\r\n' + code.slice(80);
  const back = await C.decode(wrapped);
  assert.equal(norm(back), norm(SDP));
});

test('SS6: неверная версия формата — ошибка', async () => {
  const code = await C.encode(SDP, { type: 'offer', sessionId: 1 });
  // Подменяем первый байт пакета (версия) на 9.
  const body = code.slice(4).replace(/-/g, '+').replace(/_/g, '/');
  const padded = body + '='.repeat((4 - (body.length % 4)) % 4);
  const bytes = Buffer.from(padded, 'base64');
  bytes[0] = 9;
  const bad = 'SS6.' + bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await assert.rejects(() => C.decode(bad), /версия/i);
});

test('SS6: код без сжатия (браузер без CompressionStream)', async () => {
  const sb = {
    window: {}, TextEncoder, TextDecoder, Blob, Response, btoa, atob,
    Uint8Array, Uint32Array, Map, Set, Error, console, Array, Math,
  };
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(codecSrc, sb);
  const C2 = sb.window.SSCodec;
  const code = await C2.encode(SDP, { type: 'offer', sessionId: 5 });
  const back = await C2.decode(code);
  assert.equal(norm(back), norm(SDP));
});

test('старый SS5 читается новым декодером', async () => {
  // Собираем SS5 вручную: тот же словарь DICT5, deflate + z85.
  const oldSrc = readFileSync(join(here, 'fixtures', 'ss5-code.txt'), 'utf8').trim();
  const back = await C.decode(oldSrc);
  assert.ok(back.startsWith('v=0'));
});

test('старый SS1 читается новым декодером', async () => {
  const ss1 = 'SS1:' + zlib.deflateRawSync(Buffer.from(SDP)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const back = await C.decode(ss1);
  assert.equal(norm(back), norm(SDP));
});

test('сырой SDP v=0 принимается', async () => {
  const back = await C.decode(SDP);
  assert.equal(norm(back), norm(SDP));
});

test('SS6: очень большой код отклоняется', async () => {
  // Собираем пакет с заявленной длиной больше предела.
  const bytes = new Uint8Array(18);
  bytes[0] = 6; bytes[1] = 0; bytes[2] = 1; bytes[7] = 1;
  bytes[8] = 0xff; bytes[9] = 0xff; // длина 65535
  const code = 'SS6.' + Buffer.from(bytes).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await assert.rejects(() => C.decode(code), /обрезан|слишком/i);
});
