/* Плеер Web Viewer: <video> с playsinline, запуск по жесту
   пользователя, звук, полноэкранный режим и поворот экрана.
   Учитывает ограничения iOS Safari и мобильных браузеров. */

function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export class ViewerPlayer {
  /* opts: { video, stage, onPlaybackChange(state), onFullscreenChange(on),
             onUnmuteRequired(visible), onToast(text) } */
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
    this.volume = 1;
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

  /* Убирает все пришедшие дорожки. Нужно перед переподключением: иначе
     остаются двойной звук и зависший последний кадр. Пользовательские
     настройки (громкость, mute, «Начать просмотр») не меняются. */
  clearTracks() {
    const tracks = this.stream.getTracks().slice();
    for (const t of tracks) {
      try { this.stream.removeTrack(t); } catch { /* уже */ }
      try { t.stop(); } catch { /* чужая дорожка — уже */ }
    }
  }

  /* Пауза трансляции: убираем картину полностью, чтобы не остался
     последний кадр экрана. */
  blank() {
    try { this._video.pause(); } catch { /* уже */ }
    this._video.srcObject = null;
  }

  /* Возврат после паузы. Пользовательские настройки не меняются. */
  restore() {
    if (this._video.srcObject !== this.stream) this._video.srcObject = this.stream;
    if (!this.started) return;
    try {
      const p = this._video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* нет данных */ }
  }

  playbackState() {
    const v = this._video;
    return {
      started: this.started,
      paused: !!v.paused,
      muted: !!v.muted,
      volume: v.volume,
      hasVideo: this.stream.getVideoTracks().some((t) => t.readyState === 'live'),
      hasAudio: this.stream.getAudioTracks().some((t) => t.readyState === 'live'),
      readyState: v.readyState,
    };
  }

  /* Новая дорожка от отправителя. Пока зритель не нажал «Начать
     просмотр», видео играет без звука (браузеры разрешают muted
     autoplay), чтобы первый кадр был готов мгновенно. */
  addTrack(track) {
    if (!track) return;
    const exists = this.stream.getTracks().some((t) => t.id === track.id);
    if (!exists) this.stream.addTrack(track);
    if (!this.started) {
      this._video.muted = true;
      const p = this._video.play();
      if (p && p.catch) p.catch(() => {});
    } else if (this._video.paused) {
      const p = this._video.play();
      if (p && p.catch) p.catch(() => this.onUnmuteRequired(true));
    }
    this.onPlaybackChange(this.playbackState());
  }

  /* Запуск воспроизведения по кнопке «Начать просмотр» (жест
     пользователя обязателен для звука на iOS и Android). */
  async start() {
    this.started = true;
    const v = this._video;
    v.volume = this.volume;
    v.muted = this.wantMuted;
    try {
      await v.play();
      this.onUnmuteRequired(false);
      this.onPlaybackChange(this.playbackState());
      return { ok: true, muted: v.muted };
    } catch {
      // Браузер не дал играть со звуком — запускаем без звука и
      // показываем кнопку «Включить звук».
      v.muted = true;
      try { await v.play(); } catch { /* нет дорожек/жест потерян */ }
      this.onUnmuteRequired(!this.wantMuted);
      this.onPlaybackChange(this.playbackState());
      return { ok: true, muted: true };
    }
  }

  /* Отдельное включение звука по нажатию. */
  async unmute() {
    const v = this._video;
    this.wantMuted = false;
    v.muted = false;
    if (v.volume === 0) { this.volume = 1; v.volume = 1; }
    try {
      await v.play();
      this.onUnmuteRequired(false);
    } catch {
      this.onUnmuteRequired(true);
    }
    this.onPlaybackChange(this.playbackState());
  }

  setMuted(muted) {
    const v = this._video;
    this.wantMuted = !!muted;
    v.muted = this.wantMuted;
    if (!this.wantMuted) {
      const p = v.play();
      if (p && p.catch) p.catch(() => this.onUnmuteRequired(true));
    }
    this.onPlaybackChange(this.playbackState());
  }

  setVolume(value) {
    const vol = Math.max(0, Math.min(1, Number(value) || 0));
    this.volume = vol;
    this._video.volume = vol;
    this.onPlaybackChange(this.playbackState());
  }

  /* Попытка возобновить воспроизведение после возврата на страницу.
     Без жеста браузер может разрешить только беззвучное воспроизведение. */
  async resumeIfNeeded() {
    const v = this._video;
    if (!this.started) return;
    if (!v.paused) return;
    try {
      await v.play();
    } catch {
      if (!v.muted) {
        v.muted = true;
        try { await v.play(); } catch { /* браузер не разрешил */ }
        this.onUnmuteRequired(true);
      }
    }
    this.onPlaybackChange(this.playbackState());
  }

  /* Мгновенная пауза (например, при выходе из комнаты). */
  pause() {
    try { this._video.pause(); } catch { /* уже */ }
  }

  reset() {
    const v = this._video;
    try { v.pause(); } catch { /* уже */ }
    for (const t of this.stream.getTracks()) {
      try { this.stream.removeTrack(t); } catch { /* уже */ }
    }
    v.srcObject = null;
    this.stream = new MediaStream();
    v.srcObject = this.stream;
    this.started = false;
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
