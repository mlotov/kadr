/* Плеер Web Viewer: <video> с playsinline, запуск по жесту
   пользователя, звук, полноэкранный режим и поворот экрана.
   Учитывает ограничения iOS Safari и мобильных браузеров.

   4.0.7: удалённый звук выводится через Web Audio-микшер
   (playback-mixer.js) с раздельными громкостями «Звук экрана» (системный
   звук) и «Голос ведущего» (микрофон ведущего). <video> при этом остаётся
   только для картинки и всегда беззвучен, чтобы не было двойного звука
   и не зависеть от video.volume, который на телефонах для WebRTC-звука
   часто не работает. Если Web Audio недоступен — резервный путь через
   video.volume (общая громкость). */

import { PlaybackMixer, normalizeCategory, normalizeVolume } from './playback-mixer.js';

function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function resumeResult(promise, ms = 300) {
  if (!promise || typeof promise.then !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(false);
    }, ms);
    promise.then((value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(!!value);
    }, () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export class ViewerPlayer {
  /* opts: { video, stage, onPlaybackChange(state), onFullscreenChange(on),
             onUnmuteRequired(visible), onToast(text),
             systemVolume, hostVolume, env } */
  constructor(opts) {
    this.video = opts.video;
    this.stage = opts.stage;
    this.onPlaybackChange = opts.onPlaybackChange || (() => {});
    this.onFullscreenChange = opts.onFullscreenChange || (() => {});
    this.onUnmuteRequired = opts.onUnmuteRequired || (() => {});
    this.onToast = opts.onToast || (() => {});
    this.stream = new MediaStream();
    this.started = false;
    this.wantMuted = false;
    this.blanked = false;
    this.systemVolume = normalizeVolume(opts.systemVolume, 1);
    this.hostVolume = normalizeVolume(opts.hostVolume, 1);
    this.volume = this.systemVolume;
    this.audioCategories = new Map();
    this.mixer = new PlaybackMixer({
      env: opts.env || globalThis,
      system: this.systemVolume,
      host: this.hostVolume,
      muted: false,
      onState: () => this._onMixerState(),
    });
    this.orientationLocked = false;
    this._video = this.video;
    this._video.srcObject = this.stream;
    this._bind();
  }

  _bind() {
    const v = this._video;
    this._handlers = {
      play: () => this.onPlaybackChange(this.playbackState()),
      pause: () => this.onPlaybackChange(this.playbackState()),
      volumechange: () => this.onPlaybackChange(this.playbackState()),
      fullscreen: () => this.onFullscreenChange(this.isFullscreen()),
      webkitfullscreen: () => this.onFullscreenChange(this.isFullscreen()),
      webkitbegin: () => this.onFullscreenChange(true),
      webkitend: () => this.onFullscreenChange(false),
      waiting: () => this.onPlaybackChange(this.playbackState()),
      playing: () => this.onPlaybackChange(this.playbackState()),
    };
    v.addEventListener('play', this._handlers.play);
    v.addEventListener('pause', this._handlers.pause);
    v.addEventListener('volumechange', this._handlers.volumechange);
    v.addEventListener('waiting', this._handlers.waiting);
    v.addEventListener('playing', this._handlers.playing);
    v.addEventListener('webkitbeginfullscreen', this._handlers.webkitbegin);
    v.addEventListener('webkitendfullscreen', this._handlers.webkitend);
    document.addEventListener('fullscreenchange', this._handlers.fullscreen);
    document.addEventListener('webkitfullscreenchange', this._handlers.fullscreen);
  }

  /* ---------------------- Аудиовыход ---------------------- */

  _masterMuted() {
    // До «Начать просмотр» звук не выводим (и в микшере тоже): первый кадр
    // играет беззвучно, пока пользователь не запустит просмотр жестом.
    return !this.started || this.wantMuted || this.blanked;
  }

  _applyAudioOutput() {
    const v = this._video;
    if (!v) return;
    if (this.mixer.active) {
      // Звук идёт через Web Audio, а <video> остаётся беззвучным.
      // ВАЖНО: элемент должен продолжать играть тот же поток (srcObject =
      // this.stream). В Chromium удалённая аудиодорожка WebRTC попадает в
      // MediaStreamAudioSourceNode только пока поток воспроизводится
      // медиаэлементом; при этом сам элемент muted и в звук не вмешивается.
      if (!v.muted) v.muted = true;
      this.mixer.setMuted(this._masterMuted());
      return;
    }
    try { if (v.volume !== this.systemVolume) v.volume = this.systemVolume; } catch { /* iOS: только чтение */ }
    const muted = !this.started || this.wantMuted || this.blanked;
    if (v.muted !== muted) v.muted = muted;
  }

  _onMixerState() {
    if (!this._video) return;
    if (this.started && this.mixer.active && this.mixer.running && !this.wantMuted && !this.blanked) {
      this.onUnmuteRequired(false);
    } else if (this.started && this.mixer.active && this.mixer.wasRunning &&
               !this.mixer.running && !this.wantMuted && !this.blanked) {
      // Контекст был запущен и его приостановила система (например, после
      // сворачивания) — показываем кнопку «Включить звук» для жеста.
      this.onUnmuteRequired(true);
    }
    this.onPlaybackChange(this.playbackState());
  }

  /* Создаёт/возобновляет AudioContext. Вызывать синхронно в жесте. */
  primeAudio() {
    if (!this.mixer.active) this.mixer.prime();
    else this.mixer.resume();
    if (this.mixer.active) {
      this._attachAllAudio();
      this._applyAudioOutput();
    }
    return this.mixer.active;
  }

  /* Возобновление уже созданного контекста (например, по тапу). */
  resumeAudio() {
    if (!this.mixer.active) return null;
    const p = this.mixer.resume();
    this._applyAudioOutput();
    return p;
  }

  _attachAllAudio() {
    if (!this.mixer.active) return;
    for (const track of this.stream.getAudioTracks()) {
      if (!track || track.readyState === 'ended') continue;
      const key = String(track.id || '');
      const category = this.audioCategories.get(key) || this.audioCategories.get(track);
      this.mixer.attach(track, normalizeCategory(category));
    }
  }

  /* Убирает все пришедшие дорожки. Нужно перед переподключением: иначе
     остаются двойной звук и зависший последний кадр. Пользовательские
     настройки (громкости, mute, «Начать просмотр») не меняются.
     AudioContext не закрываем: он запущен жестом и понадобится снова. */
  clearTracks() {
    this.mixer.clearSources();
    const tracks = this.stream.getTracks().slice();
    for (const t of tracks) {
      try { this.stream.removeTrack(t); } catch { /* уже */ }
      try { t.stop(); } catch { /* чужая дорожка — уже */ }
    }
    this.audioCategories.clear();
    this.onPlaybackChange(this.playbackState());
  }

  /* Пауза трансляции: убираем картину и звук полностью, чтобы не остался
     последний кадр экрана. */
  blank() {
    this.blanked = true;
    try { this._video.pause(); } catch { /* уже */ }
    this._video.srcObject = null;
    this._applyAudioOutput();
    this.onPlaybackChange(this.playbackState());
  }

  /* Возврат после паузы. Пользовательские настройки не меняются. */
  restore() {
    this.blanked = false;
    if (this._video.srcObject !== this.stream) this._video.srcObject = this.stream;
    this._attachAllAudio();
    this._applyAudioOutput();
    if (!this.started) return;
    try {
      const p = this._video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* нет данных */ }
    this.onPlaybackChange(this.playbackState());
  }

  playbackState() {
    const v = this._video;
    const mixerActive = this.mixer.active;
    return {
      started: this.started,
      paused: !!v.paused,
      muted: this.wantMuted,
      volume: this.systemVolume,
      systemVolume: this.systemVolume,
      hostVolume: this.hostVolume,
      audioMode: mixerActive ? 'mixer' : 'element',
      mixerSupported: this.mixer.available && !this.mixer.failed,
      mixerRunning: this.mixer.running,
      hasVideo: this.stream.getVideoTracks().some((t) => t.readyState === 'live'),
      hasAudio: this.stream.getAudioTracks().some((t) => t.readyState === 'live') || this.mixer.sourceCount() > 0,
      readyState: v.readyState,
    };
  }

  /* Новая дорожка от отправителя. Пока зритель не нажал «Начать
     просмотр», видео играет без звука (браузеры разрешают muted
     autoplay), чтобы первый кадр был готов мгновенно. */
  addTrack(track, meta = {}) {
    if (!track) return;
    const exists = this.stream.getTracks().some((t) => t.id === track.id);
    if (!exists) this.stream.addTrack(track);
    if (track.kind === 'audio') {
      const category = normalizeCategory(meta && meta.category);
      const key = String(track.id || '');
      const mapKey = key || track;
      this.audioCategories.set(mapKey, category);
      if (this.mixer.active) {
        this.mixer.attach(track, category, (meta && meta.stream) || null);
      }
      try {
        if (typeof track.addEventListener === 'function') {
          track.addEventListener('ended', () => {
            this.audioCategories.delete(mapKey);
            this.onPlaybackChange(this.playbackState());
          }, { once: true });
        }
      } catch { /* необязательно */ }
    }
    if (!this.started) {
      if (!this._video.muted) this._video.muted = true;
      const p = this._video.play();
      if (p && p.catch) p.catch(() => {});
    } else {
      if (this.mixer.active) this._applyAudioOutput();
      if (this._video.paused) {
        const p = this._video.play();
        if (p && p.catch) p.catch(() => this.onUnmuteRequired(true));
      }
    }
    this.onPlaybackChange(this.playbackState());
  }

  /* Запуск воспроизведения по кнопке «Начать просмотр» (жест
     пользователя обязателен для звука на iOS и Android). */
  async start() {
    this.started = true;
    const v = this._video;
    // Синхронно в жесте: создаём/запускаем аудиовыход.
    this.primeAudio();
    this._applyAudioOutput();
    try {
      await v.play();
      let blocked = false;
      if (this.mixer.active) {
        if (!this.mixer.running) await resumeResult(this.mixer.resume());
        blocked = !this.mixer.running && !this.wantMuted && !this.blanked;
      }
      this.onUnmuteRequired(blocked);
      this.onPlaybackChange(this.playbackState());
      return { ok: true, muted: this.wantMuted, audioMode: this.mixer.active ? 'mixer' : 'element' };
    } catch {
      // Браузер не дал играть со звуком — запускаем без звука и
      // показываем кнопку «Включить звук».
      if (!this.mixer.active) {
        v.muted = true;
        try { await v.play(); } catch { /* нет дорожек/жест потерян */ }
      }
      this.onUnmuteRequired(!this.wantMuted);
      this.onPlaybackChange(this.playbackState());
      return { ok: true, muted: true, audioMode: this.mixer.active ? 'mixer' : 'element' };
    }
  }

  /* Отдельное включение звука по нажатию. */
  async unmute() {
    const v = this._video;
    this.wantMuted = false;
    // Жест: контекст создаётся/возобновляется синхронно.
    this.primeAudio();
    this._applyAudioOutput();
    if (!this.mixer.active && v.volume === 0) {
      this.setSystemVolume(1);
    }
    try {
      await v.play();
      let blocked = false;
      if (this.mixer.active && !this.mixer.running) {
        await resumeResult(this.mixer.resume());
        blocked = !this.mixer.running && !this.blanked;
      }
      this.onUnmuteRequired(blocked);
    } catch {
      this.onUnmuteRequired(true);
    }
    this.onPlaybackChange(this.playbackState());
  }

  setMuted(muted) {
    const v = this._video;
    this.wantMuted = !!muted;
    if (!this.wantMuted) {
      // Нажатие кнопки — жест: возобновляем контекст, если он был приостановлен.
      if (this.mixer.active) this.mixer.resume();
      else this.mixer.prime();
    }
    this._applyAudioOutput();
    if (!this.wantMuted) {
      const p = v.play();
      if (p && p.catch) p.catch(() => this.onUnmuteRequired(true));
    }
    this.onPlaybackChange(this.playbackState());
  }

  setSystemVolume(value) {
    const vol = normalizeVolume(value, this.systemVolume);
    this.systemVolume = vol;
    this.volume = vol;
    if (this.mixer.active) this.mixer.setSystemVolume(vol);
    else {
      try { this._video.volume = vol; } catch { /* iOS: только чтение */ }
    }
    this.onPlaybackChange(this.playbackState());
  }

  /* Совместимость со старым вызовом: общая громкость = звук экрана. */
  setVolume(value) {
    this.setSystemVolume(value);
  }

  setVoiceVolume(value) {
    const vol = normalizeVolume(value, this.hostVolume);
    this.hostVolume = vol;
    if (this.mixer.active) this.mixer.setHostVolume(vol);
    this.onPlaybackChange(this.playbackState());
  }

  /* Попытка возобновить воспроизведение после возврата на страницу.
     Без жеста браузер может разрешить только беззвучное воспроизведение. */
  async resumeIfNeeded() {
    const v = this._video;
    if (!this.started) return;
    if (this.mixer.active) await resumeResult(this.mixer.resume());
    const blocked = () => this.mixer.active && !this.mixer.running && !this.wantMuted && !this.blanked;
    if (!v.paused) {
      this.onUnmuteRequired(blocked());
      this.onPlaybackChange(this.playbackState());
      return;
    }
    try {
      await v.play();
      if (this.mixer.active && !this.mixer.running) await resumeResult(this.mixer.resume());
    } catch {
      if (!this.mixer.active && !v.muted) {
        v.muted = true;
        try { await v.play(); } catch { /* браузер не разрешил */ }
        this.onUnmuteRequired(true);
      }
    }
    this.onUnmuteRequired(blocked());
    this.onPlaybackChange(this.playbackState());
  }

  /* Мгновенная пауза (например, при выходе из комнаты). */
  pause() {
    try { this._video.pause(); } catch { /* уже */ }
  }

  reset() {
    const v = this._video;
    try { v.pause(); } catch { /* уже */ }
    this.mixer.clearSources();
    this.mixer.close();
    for (const t of this.stream.getTracks()) {
      try { this.stream.removeTrack(t); } catch { /* уже */ }
    }
    v.srcObject = null;
    this.stream = new MediaStream();
    v.srcObject = this.stream;
    this.started = false;
    this.blanked = false;
    this.audioCategories.clear();
    try { if (!v.muted) v.muted = true; } catch { /* уже */ }
    this.onUnmuteRequired(false);
    this.onPlaybackChange(this.playbackState());
  }

  /* ---------------------- Полный экран ---------------------- */

  isFullscreen() {
    return document.fullscreenElement === this.stage ||
      document.webkitFullscreenElement === this.stage ||
      this._video.webkitDisplayingFullscreen === true;
  }

  async enterFullscreen() {
    const v = this._video;
    const videoFullscreen = () => {
      try {
        if (typeof v.webkitEnterFullscreen === 'function') v.webkitEnterFullscreen();
        else this.onToast('Полноэкранный режим недоступен в этом браузере');
      } catch { /* не разрешил */ }
    };
    if (isIOS()) { videoFullscreen(); return; }
    try {
      if (this.stage.requestFullscreen) await this.stage.requestFullscreen({ navigationUI: 'hide' });
      else if (this.stage.webkitRequestFullscreen) this.stage.webkitRequestFullscreen();
      else videoFullscreen();
    } catch {
      videoFullscreen();
    }
  }

  async exitFullscreen() {
    const v = this._video;
    try {
      if (document.fullscreenElement && document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitFullscreenElement && document.webkitExitFullscreen) document.webkitExitFullscreen();
      else if (v.webkitDisplayingFullscreen && typeof v.webkitExitFullscreen === 'function') v.webkitExitFullscreen();
    } catch { /* уже вышли */ }
  }

  async toggleFullscreen() {
    if (this.isFullscreen()) await this.exitFullscreen();
    else await this.enterFullscreen();
  }

  /* ---------------------- Поворот экрана ---------------------- */

  canLockOrientation() {
    return !!(screen.orientation && typeof screen.orientation.lock === 'function');
  }

  async toggleLandscape() {
    const so = screen.orientation;
    if (!so || typeof so.lock !== 'function') {
      this.onToast('Поверните телефон вручную: браузер не умеет блокировать поворот');
      return false;
    }
    try {
      if (this.orientationLocked) {
        so.unlock();
        this.orientationLocked = false;
        return false;
      }
      await so.lock('landscape');
      this.orientationLocked = true;
      return true;
    } catch {
      this.onToast('Поворот доступен в полноэкранном режиме: разверните видео и нажмите ещё раз');
      return false;
    }
  }

  destroy() {
    const v = this._video;
    this.reset();
    v.removeEventListener('play', this._handlers.play);
    v.removeEventListener('pause', this._handlers.pause);
    v.removeEventListener('volumechange', this._handlers.volumechange);
    v.removeEventListener('waiting', this._handlers.waiting);
    v.removeEventListener('playing', this._handlers.playing);
    v.removeEventListener('webkitbeginfullscreen', this._handlers.webkitbegin);
    v.removeEventListener('webkitendfullscreen', this._handlers.webkitend);
    document.removeEventListener('fullscreenchange', this._handlers.fullscreen);
    document.removeEventListener('webkitfullscreenchange', this._handlers.webkitfullscreen);
  }
}
