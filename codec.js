/* ------------------------------------------------------------------
   Кодирование кода соединения (SDP) в короткую строку.

   Формат SS2: словарь частых строк SDP + deflate-raw + base64url.
   Формат SS1 (старый) и обычный SDP (v=0) тоже читаются.
------------------------------------------------------------------- */
(function (global) {
  'use strict';

  /* Частые строки SDP. Порядок и состав менять нельзя без смены
     версии формата: обе стороны должны иметь одинаковый словарь. */
  const DICT = [
    'v=0',
    's=-',
    't=0 0',
    'a=extmap-allow-mixed',
    'a=msid-semantic: WMS stream',
    'c=IN IP4 0.0.0.0',
    'a=rtcp:9 IN IP4 0.0.0.0',
    'a=ice-options:trickle',
    'a=setup:actpass',
    'a=setup:active',
    'a=setup:passive',
    'a=rtcp-mux',
    'a=rtcp-rsize',
    'a=sendrecv',
    'a=sendonly',
    'a=recvonly',
    'a=inactive',
    'a=extmap:1 urn:ietf:params:rtp-hdrext:toffset',
    'a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time',
    'a=extmap:3 urn:3gpp:video-orientation',
    'a=extmap:4 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
    'a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay',
    'a=extmap:6 http://www.webrtc.org/experiments/rtp-hdrext/video-content-type',
    'a=extmap:7 http://www.webrtc.org/experiments/rtp-hdrext/video-timing',
    'a=extmap:8 http://www.webrtc.org/experiments/rtp-hdrext/color-space',
    'a=extmap:9 urn:ietf:params:rtp-hdrext:sdes:mid',
    'a=extmap:10 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id',
    'a=extmap:11 urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id',
    'a=extmap:14 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
    'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
    'a=extmap:2 urn:ietf:params:rtp-hdrext:csrc-audio-level',
    'a=extmap:3 urn:ietf:params:rtp-hdrext:sdes:mid',
    'a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id',
    'a=extmap:5 urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id',
    'a=rtpmap:111 opus/48000/2',
    'a=rtpmap:63 red/48000/2',
    'a=fmtp:63 111/111',
    'a=rtpmap:13 CN/8000',
    'a=rtpmap:110 telephone-event/8000',
    'a=rtpmap:110 telephone-event/48000',
    'a=rtpmap:126 telephone-event/8000',
    'a=fmtp:110 0-15',
    'a=rtcp-fb:111 transport-cc',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
    'a=fmtp:104 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f',
    'a=fmtp:108 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    'a=fmtp:114 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f',
    'a=fmtp:116 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f',
    'a=fmtp:39 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=4d001f',
    'a=fmtp:118 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f',
    'a=rtcp-fb:114 goog-remb',
    'a=rtcp-fb:114 transport-cc',
    'a=rtcp-fb:114 ccm fir',
    'a=rtcp-fb:114 nack',
    'a=rtcp-fb:114 nack pli',
    'a=rtcp-fb:116 goog-remb',
    'a=rtcp-fb:116 transport-cc',
    'a=rtcp-fb:116 ccm fir',
    'a=rtcp-fb:116 nack',
    'a=rtcp-fb:116 nack pli',
    'a=rtcp-fb:39 goog-remb',
    'a=rtcp-fb:39 transport-cc',
    'a=rtcp-fb:39 ccm fir',
    'a=rtcp-fb:39 nack',
    'a=rtcp-fb:39 nack pli',
    'a=rtcp-fb:118 goog-remb',
    'a=rtcp-fb:118 transport-cc',
    'a=rtcp-fb:118 ccm fir',
    'a=rtcp-fb:118 nack',
    'a=rtcp-fb:118 nack pli',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    'a=mid:0',
    'a=mid:1',
    'a=mid:2',
    'a=mid:3',
    'a=msid:stream track',
    'a=msid:stream mic',
    'a=msid:stream screen-audio',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    'a=rtpmap:98 VP9/90000',
    'a=rtpmap:99 rtx/90000',
    'a=fmtp:99 apt=98',
    'a=rtpmap:100 VP9/90000',
    'a=rtpmap:101 rtx/90000',
    'a=fmtp:101 apt=100',
    'a=rtpmap:102 H264/90000',
    'a=rtpmap:103 rtx/90000',
    'a=fmtp:103 apt=102',
    'a=rtpmap:104 H264/90000',
    'a=rtpmap:105 rtx/90000',
    'a=fmtp:105 apt=104',
    'a=rtpmap:106 H264/90000',
    'a=rtpmap:107 rtx/90000',
    'a=fmtp:107 apt=106',
    'a=rtpmap:108 AV1/90000',
    'a=rtpmap:109 rtx/90000',
    'a=fmtp:109 apt=108',
    'a=rtpmap:35 AV1/90000',
    'a=rtpmap:36 rtx/90000',
    'a=fmtp:36 apt=35',
    'a=rtpmap:9 G722/8000',
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
    'a=group:BUNDLE 0 1 2',
    'a=group:BUNDLE 0 1',
    'a=group:BUNDLE 0 1 2 3',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'a=rtcp-fb:96 goog-remb',
    'a=rtcp-fb:96 transport-cc',
    'a=rtcp-fb:96 ccm fir',
    'a=rtcp-fb:96 nack',
    'a=rtcp-fb:96 nack pli',
    'a=rtcp-fb:98 goog-remb',
    'a=rtcp-fb:98 transport-cc',
    'a=rtcp-fb:98 ccm fir',
    'a=rtcp-fb:98 nack',
    'a=rtcp-fb:98 nack pli',
    'a=rtcp-fb:100 goog-remb',
    'a=rtcp-fb:100 transport-cc',
    'a=rtcp-fb:100 ccm fir',
    'a=rtcp-fb:100 nack',
    'a=rtcp-fb:100 nack pli',
    'a=rtcp-fb:102 goog-remb',
    'a=rtcp-fb:102 transport-cc',
    'a=rtcp-fb:102 ccm fir',
    'a=rtcp-fb:102 nack',
    'a=rtcp-fb:102 nack pli',
    'a=rtcp-fb:104 goog-remb',
    'a=rtcp-fb:104 transport-cc',
    'a=rtcp-fb:104 ccm fir',
    'a=rtcp-fb:104 nack',
    'a=rtcp-fb:104 nack pli',
    'a=rtcp-fb:106 goog-remb',
    'a=rtcp-fb:106 transport-cc',
    'a=rtcp-fb:106 ccm fir',
    'a=rtcp-fb:106 nack',
    'a=rtcp-fb:106 nack pli',
    'a=rtcp-fb:108 goog-remb',
    'a=rtcp-fb:108 transport-cc',
    'a=rtcp-fb:108 ccm fir',
    'a=rtcp-fb:108 nack',
    'a=rtcp-fb:108 nack pli',
    'a=rtcp-fb:35 goog-remb',
    'a=rtcp-fb:35 transport-cc',
    'a=rtcp-fb:35 ccm fir',
    'a=rtcp-fb:35 nack',
    'a=rtcp-fb:35 nack pli',
  ];

  const DICT_MAP = new Map(DICT.map((line, i) => [line, i]));

  const PREFIX = 'SS2:';
  const PLAIN_PREFIX = 'SS3:';
  const LEGACY_PREFIX = 'SS1:';
  /* SS4: тот же словарь, но с заголовком [длина 2 байта][CRC32 4 байта].
     Позволяет отличить обрезанный код от испорченного и не отдавать
     в SDP мусор. Старые SS1/SS2/SS3 читаются по-прежнему. */
  const CHECK_PREFIX = 'SS4:';

  /* CRC32 (IEEE 802.3), таблица считается один раз. */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /* ------------------------- base64url ------------------------- */
  function bytesToB64url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64urlToBytes(text) {
    // Убираем пробелы и невидимые символы, которые появляются при
    // копировании кода из мессенджеров (U+200B…U+200D, U+2060).
    let b64 = text.replace(/[\s\u200B-\u200D\u2060]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* --------------------- отпечаток (fingerprint) --------------------- */
  const FP_RE = /^a=fingerprint:sha-256 (.+)$/;

  function packFingerprint(line) {
    const m = FP_RE.exec(line);
    if (!m) return null;
    const hex = m[1].replace(/:/g, '');
    if (hex.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  function unpackFingerprint(bytes) {
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0').toUpperCase();
    const parts = [];
    for (let i = 0; i < hex.length; i += 2) parts.push(hex.substr(i, 2));
    return 'a=fingerprint:sha-256 ' + parts.join(':');
  }

  /* --------------------------- строки --------------------------- */
  const TAG_DICT = 0x01;
  const TAG_LITERAL = 0x02;
  const TAG_FP = 0x03;
  const TAG_CAND = 0x04;

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const CAND_RE = /^a=candidate:(\S+) (\d+) (\S+) (\d+) (\S+) (\d+) typ (\S+)(?: tcptype (\S+))?(?: raddr (\S+))?(?: rport (\d+))?(?: generation (\d+))?(?: network-id (\d+))?(?: network-cost (\d+))?$/;
  const CAND_TYPES = { host: 0, srflx: 1, prflx: 2, relay: 3 };
  const CAND_TYPES_REV = ['host', 'srflx', 'prflx', 'relay'];
  const TCP_TYPES = { active: 0, passive: 1, so: 2 };
  const TCP_TYPES_REV = ['active', 'passive', 'so'];
  // Транспорт пишут по-разному: Chrome — udp, Firefox — UDP.
  const TRANSPORTS = ['udp', 'tcp', 'UDP', 'TCP'];
  const TRANSPORTS_REV = { udp: 0, tcp: 1, UDP: 2, TCP: 3 };

  /* Кандидат ICE — самая длинная и самая повторяющаяся часть SDP.
     Пишем его полями: адрес 4 байта вместо строки, порт 2 байта,
     приоритет 4 байта, тип — один байт. */
  function packCandidate(line) {
    const m = CAND_RE.exec(line);
    if (!m) return null;
    const [, foundation, component, transport, priority, ip, port, typ, tcptype, raddr, rport, gen, netid, cost] = m;
    const out = [];
    const fb = enc.encode(foundation);
    if (fb.length > 255) return null;
    out.push(fb.length, ...fb);
    out.push(Number(component) & 0xff);
    out.push(TRANSPORTS_REV[transport] !== undefined ? TRANSPORTS_REV[transport] : 0);
    const p = Number(priority) >>> 0;
    out.push(p & 0xff, (p >>> 8) & 0xff, (p >>> 16) & 0xff, (p >>> 24) & 0xff);
    const oct = ip.split('.').map(Number);
    if (oct.length === 4 && oct.every((n) => n >= 0 && n <= 255)) {
      out.push(0, ...oct);
    } else {
      const ib = enc.encode(ip);
      if (ib.length > 255) return null;
      out.push(1, ib.length, ...ib);
    }
    const pt = Number(port) & 0xffff;
    out.push(pt & 0xff, (pt >>> 8) & 0xff);
    out.push(CAND_TYPES[typ] !== undefined ? CAND_TYPES[typ] : 9);
    out.push(tcptype && TCP_TYPES[tcptype] !== undefined ? TCP_TYPES[tcptype] : 9);
    // raddr/rport (есть у srflx в Firefox): 0 — нет, 1 — IPv4, 2 — IPv6/имя
    if (raddr) {
      const ro = raddr.split('.').map(Number);
      if (ro.length === 4 && ro.every((n) => n >= 0 && n <= 255)) {
        out.push(1, ...ro);
      } else {
        const rb = enc.encode(raddr);
        if (rb.length > 255) return null;
        out.push(2, rb.length, ...rb);
      }
      const rp = Number(rport) & 0xffff;
      out.push(rp & 0xff, (rp >>> 8) & 0xff);
    } else {
      out.push(0);
    }
    out.push(gen !== undefined ? Number(gen) & 0xff : 255);
    out.push(netid !== undefined ? Number(netid) & 0xff : 255);
    out.push(cost !== undefined ? Number(cost) & 0xff : 255);
    return new Uint8Array(out);
  }

  function unpackCandidate(bytes, start) {
    let i = start;
    const flen = bytes[i++];
    const foundation = dec.decode(bytes.subarray(i, i + flen));
    i += flen;
    const component = bytes[i++];
    const transportCode = bytes[i++];
    const transport = TRANSPORTS[transportCode] || 'udp';
    const priority = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
    i += 4;
    const ipKind = bytes[i++];
    let ip;
    if (ipKind === 0) {
      ip = bytes[i] + '.' + bytes[i + 1] + '.' + bytes[i + 2] + '.' + bytes[i + 3];
      i += 4;
    } else {
      const ilen = bytes[i++];
      ip = dec.decode(bytes.subarray(i, i + ilen));
      i += ilen;
    }
    const port = bytes[i] | (bytes[i + 1] << 8);
    i += 2;
    const typ = CAND_TYPES_REV[bytes[i++]] || 'host';
    const tcpIdx = bytes[i++];
    const tcptype = tcpIdx !== 9 && TCP_TYPES_REV[tcpIdx] ? TCP_TYPES_REV[tcpIdx] : null;
    const raddrKind = bytes[i++];
    let raddr = null;
    let rport = 0;
    if (raddrKind === 1) {
      raddr = bytes[i] + '.' + bytes[i + 1] + '.' + bytes[i + 2] + '.' + bytes[i + 3];
      i += 4;
      rport = bytes[i] | (bytes[i + 1] << 8);
      i += 2;
    } else if (raddrKind === 2) {
      const rlen = bytes[i++];
      raddr = dec.decode(bytes.subarray(i, i + rlen));
      i += rlen;
      rport = bytes[i] | (bytes[i + 1] << 8);
      i += 2;
    }
    const gen = bytes[i++];
    const netid = bytes[i++];
    const cost = bytes[i++];

    let line = 'a=candidate:' + foundation + ' ' + component + ' ' + transport + ' ' + priority +
      ' ' + ip + ' ' + port + ' typ ' + typ;
    if (tcptype) line += ' tcptype ' + tcptype;
    if (raddr) line += ' raddr ' + raddr + ' rport ' + rport;
    if (gen !== 255) line += ' generation ' + gen;
    if (netid !== 255) line += ' network-id ' + netid;
    if (cost !== 255) line += ' network-cost ' + cost;
    return { line, next: i };
  }

  function encodeLines(sdpText) {
    const lines = sdpText.split('\n');
    const chunks = [];
    const push = (arr) => { for (let i = 0; i < arr.length; i++) chunks.push(arr[i]); };

    for (const line of lines) {
      if (!line) continue;
      const idx = DICT_MAP.get(line);
      if (idx !== undefined) {
        push([TAG_DICT, idx & 0xff, (idx >> 8) & 0xff]);
        continue;
      }
      const fp = packFingerprint(line);
      if (fp) {
        push([TAG_FP]);
        push(fp);
        continue;
      }
      const cand = packCandidate(line);
      if (cand) {
        push([TAG_CAND]);
        push(cand);
        continue;
      }
      const bytes = enc.encode(line);
      push([TAG_LITERAL, bytes.length & 0xff, (bytes.length >> 8) & 0xff]);
      push(bytes);
    }
    return new Uint8Array(chunks);
  }

  function decodeLines(bytes) {
    const lines = [];
    let i = 0;
    const need = (n) => {
      if (i + n > bytes.length) throw new Error('Код обрезан. Скопируйте его целиком.');
    };
    while (i < bytes.length) {
      const tag = bytes[i++];
      if (tag === TAG_DICT) {
        need(2);
        const idx = bytes[i] | (bytes[i + 1] << 8);
        i += 2;
        if (idx >= DICT.length) throw new Error('Повреждённый код: нет строки словаря ' + idx);
        lines.push(DICT[idx]);
      } else if (tag === TAG_FP) {
        need(32);
        const fp = bytes.subarray(i, i + 32);
        i += 32;
        lines.push(unpackFingerprint(fp));
      } else if (tag === TAG_CAND) {
        const { line, next } = unpackCandidate(bytes, i);
        i = next;
        lines.push(line);
      } else if (tag === TAG_LITERAL) {
        need(2);
        const len = bytes[i] | (bytes[i + 1] << 8);
        i += 2;
        need(len);
        lines.push(dec.decode(bytes.subarray(i, i + len)));
        i += len;
      } else {
        throw new Error('Повреждённый код: неизвестный тег ' + tag);
      }
    }
    return lines.join('\n') + '\n';
  }

  /* ---------------------- deflate-raw ---------------------- */
  const canCompress = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

  async function deflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function inflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /* ---- Запасной распаковщик deflate-raw на чистом JS ----
     Нужен там, где нет DecompressionStream: Safari до 16.4,
     старые Яндекс.Браузер и Opera, встроенные браузеры. */
  const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
    35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
    3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
    257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
    7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  function buildHuffman(lengths) {
    const maxBits = Math.max.apply(null, lengths) || 0;
    const counts = new Array(maxBits + 1).fill(0);
    for (let i = 0; i < lengths.length; i++) counts[lengths[i]]++;
    counts[0] = 0;
    const offsets = new Array(maxBits + 1).fill(0);
    for (let i = 1; i <= maxBits; i++) offsets[i] = offsets[i - 1] + counts[i - 1];
    const symbols = new Array(lengths.length);
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i]) symbols[offsets[lengths[i]]++] = i;
    }
    return { counts, symbols, maxBits };
  }

  function inflateRawJS(input) {
    const out = [];
    let pos = 0;
    let bitBuf = 0;
    let bitCnt = 0;

    function bits(n) {
      while (bitCnt < n) {
        if (pos >= input.length) throw new Error('Код оборван');
        bitBuf |= input[pos++] << bitCnt;
        bitCnt += 8;
      }
      const v = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return v;
    }

    function decodeSym(h) {
      let code = 0;
      let first = 0;
      let index = 0;
      for (let len = 1; len <= h.maxBits; len++) {
        code |= bits(1);
        const count = h.counts[len];
        if (code - first < count) return h.symbols[index + (code - first)];
        index += count;
        first = (first + count) << 1;
        code <<= 1;
      }
      throw new Error('Плохой код Хаффмана');
    }

    let last = 0;
    while (!last) {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitBuf = 0; bitCnt = 0;
        const len = input[pos] | (input[pos + 1] << 8);
        pos += 4;
        for (let i = 0; i < len; i++) out.push(input[pos++]);
        continue;
      }
      let litH, distH;
      if (type === 1) {
        const litLens = new Array(288);
        for (let i = 0; i < 144; i++) litLens[i] = 8;
        for (let i = 144; i < 256; i++) litLens[i] = 9;
        for (let i = 256; i < 280; i++) litLens[i] = 7;
        for (let i = 280; i < 288; i++) litLens[i] = 8;
        litH = buildHuffman(litLens);
        distH = buildHuffman(new Array(30).fill(5));
      } else if (type === 2) {
        const hlit = bits(5) + 257;
        const hdist = bits(5) + 1;
        const hclen = bits(4) + 4;
        const clLens = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = bits(3);
        const clH = buildHuffman(clLens);
        const lens = [];
        while (lens.length < hlit + hdist) {
          const sym = decodeSym(clH);
          if (sym < 16) lens.push(sym);
          else if (sym === 16) {
            const prev = lens[lens.length - 1];
            const rep = bits(2) + 3;
            for (let i = 0; i < rep; i++) lens.push(prev);
          } else if (sym === 17) {
            const rep = bits(3) + 3;
            for (let i = 0; i < rep; i++) lens.push(0);
          } else {
            const rep = bits(7) + 11;
            for (let i = 0; i < rep; i++) lens.push(0);
          }
        }
        litH = buildHuffman(lens.slice(0, hlit));
        distH = buildHuffman(lens.slice(hlit, hlit + hdist));
      } else {
        throw new Error('Плохой блок deflate');
      }

      for (;;) {
        const sym = decodeSym(litH);
        if (sym < 256) { out.push(sym); continue; }
        if (sym === 256) break;
        const li = sym - 257;
        const length = LEN_BASE[li] + bits(LEN_EXTRA[li]);
        const di = decodeSym(distH);
        const dist = DIST_BASE[di] + bits(DIST_EXTRA[di]);
        const start = out.length - dist;
        for (let i = 0; i < length; i++) out.push(out[start + i]);
      }
    }
    return new Uint8Array(out);
  }

  /* --------------------------- API --------------------------- */
  function cleanSdp(text) {
    const s = (text || '')
      .replace(/^\uFEFF/, '')
      .replace(/[\u200B-\u200D\u2060]/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .trim();
    return s ? s + '\n' : s;
  }

  /* Распаковка: сначала встроенным средством, если его нет — своим JS. */
  async function inflateAny(bytes) {
    if (canCompress) {
      try { return await inflateRaw(bytes); } catch { /* пробуем свой */ }
    }
    return inflateRawJS(bytes);
  }

  /* Заголовок SS4: [флаги 1 байт][длина 2 байта LE][CRC32 4 байта LE] + данные.
     Флаг 0x01 — данные сжаты deflate-raw, 0x00 — просто словарь. */
  function wrapChecked(payload, compressed) {
    const out = new Uint8Array(7 + payload.length);
    out[0] = compressed ? 1 : 0;
    out[1] = payload.length & 0xff;
    out[2] = (payload.length >> 8) & 0xff;
    const crc = crc32(payload);
    out[3] = crc & 0xff;
    out[4] = (crc >>> 8) & 0xff;
    out[5] = (crc >>> 16) & 0xff;
    out[6] = (crc >>> 24) & 0xff;
    out.set(payload, 7);
    return out;
  }

  function unwrapChecked(bytes) {
    if (bytes.length < 7) throw new Error('Код обрезан. Скопируйте его целиком.');
    const flags = bytes[0];
    const len = bytes[1] | (bytes[2] << 8);
    const crc = (bytes[3] | (bytes[4] << 8) | (bytes[5] << 16) | (bytes[6] << 24)) >>> 0;
    const payload = bytes.subarray(7);
    if (payload.length !== len) throw new Error('Код обрезан. Скопируйте его целиком.');
    if (crc32(payload) !== crc) throw new Error('Код повреждён при копировании. Скопируйте его заново.');
    return { payload, compressed: (flags & 1) === 1 };
  }

  async function encode(sdp) {
    const clean = cleanSdp(sdp);
    const lines = encodeLines(clean);
    // Сжатие есть не во всех браузерах: тогда пишем словарь без deflate.
    if (!canCompress || typeof Blob === 'undefined') {
      return CHECK_PREFIX + bytesToB64url(wrapChecked(lines, false));
    }
    try {
      const packed = await deflateRaw(lines);
      return CHECK_PREFIX + bytesToB64url(wrapChecked(packed, true));
    } catch {
      return CHECK_PREFIX + bytesToB64url(wrapChecked(lines, false));
    }
  }

  async function decode(text) {
    const t = (text || '').replace(/[\u200B-\u200D\u2060]/g, '').trim();
    if (!t) throw new Error('Пустой код');
    if (t.startsWith(CHECK_PREFIX)) {
      const { payload, compressed } = unwrapChecked(b64urlToBytes(t.slice(CHECK_PREFIX.length)));
      const unpacked = compressed ? await inflateAny(payload) : payload;
      return cleanSdp(decodeLines(unpacked));
    }
    if (t.startsWith(PREFIX)) {
      const raw = b64urlToBytes(t.slice(PREFIX.length));
      const unpacked = await inflateAny(raw);
      return cleanSdp(decodeLines(unpacked));
    }
    if (t.startsWith(PLAIN_PREFIX)) {
      const raw = b64urlToBytes(t.slice(PLAIN_PREFIX.length));
      return cleanSdp(decodeLines(raw));
    }
    if (t.startsWith(LEGACY_PREFIX)) {
      const raw = b64urlToBytes(t.slice(LEGACY_PREFIX.length));
      const unpacked = await inflateAny(raw);
      return cleanSdp(dec.decode(unpacked));
    }
    return cleanSdp(t);
  }

  global.SSCodec = {
    encode,
    decode,
    cleanSdp,
    PREFIX,
    PLAIN_PREFIX,
    LEGACY_PREFIX,
    CHECK_PREFIX,
    DICT_SIZE: DICT.length,
    canCompress,
    inflateRawJS,
    crc32,
  };
})(typeof window !== 'undefined' ? window : globalThis);
