/* Конфигурация ICE-серверов: STUN всегда, TURN — опционально.

   TURN не обязателен и не оплачивается автоматически. Если в окружении
   сервера сигнализации задан TURN (TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL),
   он добавляется к списку. Секреты TURN не хранятся в исходном коде и не
   попадают в клиентские файлы — они приходят только в auth-ok по
   защищённому WebSocket.

   Режим relay (только через TURN) — для диагностики. */

export const ICE_TRANSPORTS = Object.freeze(['udp', 'tcp', 'tls']);

/* Разбор списка TURN-адресов из переменной окружения. Поддерживает
   несколько адресов через запятую и указание транспорта в самом URL
   (turn:host:3478?transport=tcp, turns:host:5349). */
export function parseTurnUrls(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^turns?:/i.test(s))
    .slice(0, 8);
}

/* Собирает список ICE-серверов: STUN по умолчанию + необязательный TURN.
   Возвращает массив, пригодный для RTCPeerConnection. */
export function buildIceServers({ stun = [], turnUrls = [], username = '', credential = '' } = {}) {
  const out = (Array.isArray(stun) ? stun : []).map((x) => (typeof x === 'string' ? { urls: x } : { urls: x.urls }));
  const urls = Array.isArray(turnUrls) ? turnUrls : parseTurnUrls(turnUrls);
  if (urls.length) {
    const turn = { urls: urls.length === 1 ? urls[0] : urls };
    if (username) turn.username = String(username);
    if (credential) turn.credential = String(credential);
    out.push(turn);
  }
  return out;
}

/* Есть ли TURN в списке. */
export function hasTurn(iceServers) {
  return (Array.isArray(iceServers) ? iceServers : []).some((s) => {
    const u = Array.isArray(s.urls) ? s.urls : [s.urls];
    return u.some((x) => /^turns?:/i.test(String(x || '')));
  });
}

/* Политика ICE: 'all' — обычная (STUN + TURN), 'relay' — только TURN
   (диагностика). */
export function iceTransportPolicy(relayOnly) {
  return relayOnly === true ? 'relay' : 'all';
}
