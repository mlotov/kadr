/* Работа с navigator.audioSession в iOS Safari (16.4+).

   WebKit bug 218012/311451: при захвате микрофона браузер переключает
   AVAudioSession в режим записи, и звук трансляции становится тише/уходит
   на разговорный динамик. В обсуждении WebKit есть обходной путь:
     до getUserMedia:   navigator.audioSession.type = 'play-and-record'
     после getUserMedia: navigator.audioSession.type = 'playback'
   после выключения микрофона возвращаем исходное значение.

   API есть не во всех версиях и работает не на всех устройствах, поэтому
   всё делается только при наличии свойства и в try/catch; это обходной
   путь платформы, а не гарантия. */

export function iosAudioSessionAvailable(env = globalThis) {
  try {
    const s = env && env.navigator && env.navigator.audioSession;
    return !!(s && typeof s === 'object' && 'type' in s);
  } catch {
    return false;
  }
}

export function iosAudioSessionType(env = globalThis) {
  try {
    const s = env && env.navigator && env.navigator.audioSession;
    if (!s || typeof s !== 'object' || !('type' in s)) return '';
    return String(s.type == null ? '' : s.type);
  } catch {
    return '';
  }
}

export function setIosAudioSessionType(type, env = globalThis) {
  try {
    const s = env && env.navigator && env.navigator.audioSession;
    if (!s || typeof s !== 'object' || !('type' in s)) return false;
    s.type = type;
    return String(s.type) === String(type);
  } catch {
    return false;
  }
}

export function createIosMicSessionGuard(env = globalThis) {
  let saved = null;
  let active = false;
  return {
    get active() { return active; },
    get saved() { return saved; },
    /* Вызывать до getUserMedia. Только для iOS и только при наличии API. */
    beforeCapture(platform) {
      if (platform !== 'ios' || active) return false;
      if (!iosAudioSessionAvailable(env)) return false;
      saved = iosAudioSessionType(env) || 'auto';
      active = true;
      return setIosAudioSessionType('play-and-record', env);
    },
    /* Вызывать сразу после успешного getUserMedia. */
    afterCapture() {
      if (!active) return false;
      return setIosAudioSessionType('playback', env);
    },
    /* Вызывать при выключении/освобождении захвата микрофона. */
    restore() {
      if (!active) return false;
      active = false;
      const target = saved && saved !== 'play-and-record' ? saved : 'auto';
      saved = null;
      return setIosAudioSessionType(target, env);
    },
  };
}
