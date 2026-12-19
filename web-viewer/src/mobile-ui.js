/* Мобильный интерфейс Web Viewer: экраны, статус, компактная
   статистика, кнопки управления. Обновляет DOM только при изменении
   значений — лишние перерисовки на телефоне не нужны. */

const $ = (id) => document.getElementById(id);

export class ViewerUI {
  constructor() {
    this.app = $('app');
    this.screens = {
      loading: $('screen-loading'),
      message: $('screen-message'),
      start: $('screen-start'),
      room: $('screen-room'),
    };
    this.el = {
      msgIcon: $('msgIcon'),
      msgTitle: $('msgTitle'),
      msgText: $('msgText'),
      btnMsgRetry: $('btnMsgRetry'),
      btnMsgHome: $('btnMsgHome'),
      startRoomName: $('startRoomName'),
      startHint: $('startHint'),
      btnStartWatch: $('btnStartWatch'),
      stage: $('stage'),
      video: $('remoteVideo'),
      placeholder: $('videoPlaceholder'),
      placeholderText: $('placeholderText'),
      btnUnmute: $('btnUnmute'),
      roomName: $('roomName'),
      roomCode: $('roomCode'),
      connPill: $('connPill'),
      connText: $('connText'),
      statsBar: $('statsBar'),
      statQuality: $('statQuality'),
      statResolution: $('statResolution'),
      statFps: $('statFps'),
      statBitrate: $('statBitrate'),
      statRtt: $('statRtt'),
      statLoss: $('statLoss'),
      statCodec: $('statCodec'),
      statPath: $('statPath'),
      statJitter: $('statJitter'),
      statDropped: $('statDropped'),
      statRoomState: $('statRoomState'),
      controls: $('controls'),
      btnMute: $('btnMute'),
      btnMic: $('btnMic'),
      volume: $('volume'),
      btnFullscreen: $('btnFullscreen'),
      btnRotate: $('btnRotate'),
      btnReconnect: $('btnReconnect'),
      btnLeave: $('btnLeave'),
      pauseOverlay: $('pauseOverlay'),
      btnResume: $('btnResume'),
      toast: $('toast'),
      rotateHint: $('rotateHint'),
    };
    this._cache = new Map();
    this._toastTimer = 0;
  }

  _setText(el, text) {
    if (!el) return;
    const key = el;
    if (this._cache.get(key) === text) return;
    this._cache.set(key, text);
    el.textContent = text;
  }

  _setHidden(el, hidden) {
    if (!el) return;
    if (el.hidden !== hidden) el.hidden = hidden;
  }

  showScreen(name) {
    for (const [key, el] of Object.entries(this.screens)) {
      if (el) el.hidden = key !== name;
    }
    this.app.dataset.screen = name;
    if (name === 'room') {
      this._setHidden(this.el.statsBar, false);
    }
  }

  /* Экран сообщения: ошибка, завершение, выход. kind: error | ended | info */
  showMessage({ kind = 'info', title = '', text = '', retry = false, home = false }) {
    const icon = kind === 'error' ? '!' : kind === 'ended' ? '✓' : 'i';
    this.el.msgIcon.textContent = icon;
    this.el.msgIcon.dataset.kind = kind;
    this._setText(this.el.msgTitle, title);
    this._setText(this.el.msgText, text);
    this._setHidden(this.el.btnMsgRetry, !retry);
    this._setHidden(this.el.btnMsgHome, !home);
    this.showScreen('message');
  }

  showStart(roomName, roomId, hint) {
    this._setText(this.el.startRoomName, roomName || 'Трансляция экрана');
    this._setText(this.el.startHint, hint || '');
    this._setHidden(this.el.startHint, !hint);
    this._setText(this.el.roomCode, roomId ? '#' + roomId : '');
    this._setText(this.el.roomName, roomName || 'Трансляция экрана');
    this.showScreen('start');
  }

  setRoom(roomName, roomId) {
    this._setText(this.el.roomName, roomName || 'Трансляция экрана');
    this._setText(this.el.roomCode, roomId ? '#' + roomId : '');
  }

  setStatus(text, kind = 'work') {
    this._setText(this.el.connText, text);
    if (this.el.connPill.dataset.kind !== kind) this.el.connPill.dataset.kind = kind;
    this.app.dataset.state = kind;
  }

  setPlaceholder(text, visible) {
    this._setText(this.el.placeholderText, text);
    this._setHidden(this.el.placeholder, !visible);
    this.el.stage.classList.toggle('has-video', !visible);
  }

  setStats(s, quality, roomState) {
    if (!s) {
      this._setText(this.el.statResolution, '—');
      this._setText(this.el.statFps, '—');
      this._setText(this.el.statBitrate, '—');
      this._setText(this.el.statRtt, '—');
      this._setText(this.el.statLoss, '—');
      return;
    }
    this._setText(this.el.statQuality, quality.label);
    if (this.el.statQuality.dataset.level !== quality.key) this.el.statQuality.dataset.level = quality.key;
    this._setText(this.el.statResolution, s.resolution || '—');
    this._setText(this.el.statFps, s.width ? Math.round(s.fps) + ' к/с' : '—');
    this._setText(this.el.statBitrate, s.bitrateMbps > 0 ? s.bitrateMbps.toFixed(1) + ' Мбит/с' : '—');
    this._setText(this.el.statRtt, s.rttMs == null ? '—' : s.rttMs + ' мс');
    this._setText(this.el.statLoss, (Number(s.lossPct) || 0).toFixed(1) + '%');
    this._setText(this.el.statCodec, s.codec || '—');
    this._setText(this.el.statPath, s.path ? (s.path === 'TURN' ? 'TURN (ретранслятор)' : 'P2P (напрямую)') : '—');
    this._setText(this.el.statJitter, s.jitterMs == null ? '—' : s.jitterMs + ' мс');
    this._setText(this.el.statDropped, String(s.framesDropped || 0));
    this._setText(this.el.statRoomState, roomState || '—');
  }

  setStarted(started) {
    this.app.classList.toggle('is-started', !!started);
    this._setHidden(this.el.controls, false);
  }

  setMuted(muted) {
    this.el.btnMute.dataset.muted = muted ? '1' : '0';
    this._setText(this.el.btnMute, muted ? '🔇' : '🔊');
    this.el.btnMute.setAttribute('aria-label', muted ? 'Включить звук' : 'Выключить звук');
    this.el.btnMute.setAttribute('title', muted ? 'Включить звук' : 'Выключить звук');
  }

  /* state: 'hidden' | 'off' | 'busy' | 'on' */
  setMicState(state) {
    const b = this.el.btnMic;
    if (!b) return;
    this._setHidden(b, state === 'hidden' || !state);
    const on = state === 'on';
    b.classList.toggle('active', on);
    b.dataset.mic = state || 'off';
    b.textContent = state === 'busy' ? '⏳' : (on ? '🎙' : '🎤');
    const label = on ? 'Выключить микрофон' : 'Включить микрофон';
    b.setAttribute('aria-label', label);
    b.title = label;
    b.disabled = state === 'busy';
  }

  setVolume(value) {
    if (document.activeElement !== this.el.volume) {
      const v = String(value);
      if (this.el.volume.value !== v) this.el.volume.value = v;
    }
  }

  setFullscreen(on) {
    this._setText(this.el.btnFullscreen, on ? '⤢' : '⛶');
    this.el.btnFullscreen.setAttribute('aria-label', on ? 'Выйти из полноэкранного режима' : 'Во весь экран');
    this.el.btnFullscreen.classList.toggle('active', on);
    this.app.classList.toggle('is-fullscreen', !!on);
  }

  setRotateAvailable(available) {
    this._setHidden(this.el.btnRotate, !available);
  }

  setUnmuteVisible(visible) {
    this._setHidden(this.el.btnUnmute, !visible);
  }

  setPauseOverlay(visible) {
    this._setHidden(this.el.pauseOverlay, !visible);
  }

  setPortraitHint(visible) {
    this._setHidden(this.el.rotateHint, !visible);
  }

  toast(text, ms = 3200) {
    const t = this.el.toast;
    t.textContent = text;
    t.hidden = false;
    t.classList.add('show');
    if (this._toastTimer) clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      t.classList.remove('show');
      this._toastTimer = setTimeout(() => { t.hidden = true; }, 250);
    }, ms);
  }
}
