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
      statDecode: $('statDecode'),
      statJitterBuffer: $('statJitterBuffer'),
      statDropped: $('statDropped'),
      statLatency: $('statLatency'),
      statRoomState: $('statRoomState'),
      qualityPick: $('qualityPick'),
      pickResolution: $('pickResolution'),
      pickFps: $('pickFps'),
      btnApplyQuality: $('btnApplyQuality'),
      btnAutoQuality: $('btnAutoQuality'),
      controls: $('controls'),
      btnMute: $('btnMute'),
      btnMic: $('btnMic'),
      volume: $('volume'),
      volumeVoice: $('volumeVoice'),
      volumeValue: $('volumeSystemValue'),
      volumeVoiceValue: $('volumeVoiceValue'),
      voiceVolWrap: $('voiceVolWrap'),
      mixNote: $('mixNote'),
      btnFullscreen: $('btnFullscreen'),
      btnRotate: $('btnRotate'),
      btnReconnect: $('btnReconnect'),
      btnLeave: $('btnLeave'),
      pauseOverlay: $('pauseOverlay'),
      btnResume: $('btnResume'),
      toast: $('toast'),
      rotateHint: $('rotateHint'),
      audioPick: $('audioPick'),
      micNoiseSuppression: $('micNoiseSuppression'),
      micEchoCancellation: $('micEchoCancellation'),
      micAutoGainControl: $('micAutoGainControl'),
      wrapMicNoise: $('wrapMicNoise'),
      wrapMicEcho: $('wrapMicEcho'),
      wrapMicGain: $('wrapMicGain'),
      micAudioNote: $('micAudioNote'),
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
    // Неизвестные показатели показываем как «Недоступно», а не как ноль.
    this._setText(this.el.statFps, s.fps == null ? 'Недоступно' : Math.round(s.fps) + ' к/с');
    this._setText(this.el.statBitrate, s.bitrateMbps == null ? 'Недоступно' : (s.bitrateMbps > 0 ? s.bitrateMbps.toFixed(1) + ' Мбит/с' : '—'));
    this._setText(this.el.statRtt, s.rttMs == null ? 'Недоступно' : s.rttMs + ' мс');
    this._setText(this.el.statLoss, s.lossPct == null ? 'Недоступно' : (Number(s.lossPct) || 0).toFixed(1) + '%');
    this._setText(this.el.statCodec, s.codec || '—');
    this._setText(this.el.statPath, s.path ? (s.path === 'TURN' ? 'TURN (ретранслятор)' : 'P2P (напрямую)') : '—');
    this._setText(this.el.statJitter, s.jitterMs == null ? 'Недоступно' : s.jitterMs + ' мс');
    this._setText(this.el.statDropped, s.framesDropped == null ? 'Недоступно' : String(s.framesDropped));
    // RTT — это не сквозная задержка. Показываем только достоверные
    // составляющие; сквозную оценку не выдумываем.
    const lat = s.latency || null;
    const ms = (v) => (v == null || !Number.isFinite(Number(v)) ? 'Нет данных' : Math.round(Number(v)) + ' мс');
    this._setText(this.el.statDecode, ms(lat ? lat.decodeMs : s.decodeMs));
    this._setText(this.el.statJitterBuffer, ms(lat ? lat.jitterBufferMs : s.jitterBufferMs));
    this._setText(this.el.statLatency, lat && lat.e2eMs != null ? ms(lat.e2eMs) : 'Нет данных');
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

  /* state: 'hidden' | 'off' | 'busy' | 'pending' | 'on'
     'pending' — микрофон включён локально, но ведущий ещё не подтвердил
     приём байтов; 'on' — подтверждён приём. */
  setMicState(state) {
    const b = this.el.btnMic;
    if (!b) return;
    this._setHidden(b, state === 'hidden' || !state);
    const on = state === 'on';
    const pending = state === 'pending';
    b.classList.toggle('active', on || pending);
    b.dataset.mic = state || 'off';
    b.textContent = state === 'busy' ? '⏳' : (on ? '🎙' : (pending ? '⏳' : '🎤'));
    const label = state === 'busy'
      ? 'Включение микрофона…'
      : pending
        ? 'Микрофон включён, ждём подтверждения ведущего (нажмите, чтобы выключить)'
        : on
          ? 'Выключить микрофон'
          : 'Включить микрофон';
    b.setAttribute('aria-label', label);
    b.title = label;
    b.disabled = state === 'busy';
  }

  /* Настройки обработки микрофона: показываем только поддерживаемые
     браузером ограничения; note — фактические применённые значения. */
  setMicAudio(prefs, support, note) {
    const p = prefs || {};
    const sup = support || {};
    const map = [
      ['noiseSuppression', this.el.wrapMicNoise, this.el.micNoiseSuppression],
      ['echoCancellation', this.el.wrapMicEcho, this.el.micEchoCancellation],
      ['autoGainControl', this.el.wrapMicGain, this.el.micAutoGainControl],
    ];
    for (const [key, wrap, input] of map) {
      if (!wrap || !input) continue;
      const supported = sup[key] !== false;
      this._setHidden(wrap, !supported);
      if (input.checked !== (p[key] !== false)) input.checked = p[key] !== false;
      input.disabled = !supported;
    }
    if (this.el.micAudioNote) {
      this._setHidden(this.el.micAudioNote, !note);
      this._setText(this.el.micAudioNote, note || '');
    }
  }

  _setRange(input, label, value) {
    if (!input) return;
    const n = Math.max(0, Math.min(1, Number(value) || 0));
    if (label) this._setText(label, Math.round(n * 100) + '%');
    if (document.activeElement !== input) {
      const v = String(n);
      if (input.value !== v) input.value = v;
    }
  }

  /* Совместимость: общая громкость — это громкость звука экрана. */
  setVolume(value) {
    this.setSystemVolume(value);
  }

  setSystemVolume(value) {
    this._setRange(this.el.volume, this.el.volumeValue, value);
  }

  setVoiceVolume(value) {
    this._setRange(this.el.volumeVoice, this.el.volumeVoiceValue, value);
  }

  /* mode: 'mixer' — раздельные громкости работают; 'element' — резервный
     путь через <video>.volume (доступна только общая громкость). */
  /* mixerSupported — Web Audio доступен и ещё не отказал. До первого
     жеста («Начать просмотр» или движение ползунка) режим ещё 'element',
     но раздельные ползунки уже рабочие: первое же движение создаст микшер.
     Резервный текст показываем только когда Web Audio действительно нет. */
  setMixerMode(mode, mixerSupported = true) {
    const mixer = mode === 'mixer' || !!mixerSupported;
    if (this.el.volumeVoice) this.el.volumeVoice.disabled = !mixer;
    if (this.el.voiceVolWrap) this.el.voiceVolWrap.classList.toggle('is-disabled', !mixer);
    if (this.el.mixNote) {
      this._setText(this.el.mixNote, mixer
        ? 'Громкость «Звук экрана» и «Голос ведущего» регулируется раздельно через Web Audio-микшер: ползунки работают и на телефоне, где громкость видео браузер не даёт менять.'
        : 'Web Audio-микшер недоступен в этом браузере: работает только общая громкость «Звук экрана», «Голос ведущего» отдельно не регулируется.');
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

  /* Ручной выбор качества: показываем только когда ведущий разрешил. */
  setQualityPicker(visible, resolutions, fpsOptions, selected) {
    this._setHidden(this.el.qualityPick, !visible);
    if (!visible) return;
    if (this.el.pickResolution.options.length !== resolutions.length) {
      this.el.pickResolution.textContent = '';
      for (const r of resolutions) {
        const opt = document.createElement('option');
        opt.value = String(r.height);
        opt.textContent = r.label;
        this.el.pickResolution.appendChild(opt);
      }
    }
    if (this.el.pickFps.options.length !== fpsOptions.length) {
      this.el.pickFps.textContent = '';
      for (const f of fpsOptions) {
        const opt = document.createElement('option');
        opt.value = String(f);
        opt.textContent = `${f} к/с`;
        this.el.pickFps.appendChild(opt);
      }
    }
    if (selected) {
      this.el.pickResolution.value = String(selected.height);
      this.el.pickFps.value = String(selected.fps);
    }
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
