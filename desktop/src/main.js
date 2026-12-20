/* Интерфейс Screen Share Desktop: связывает форму, HostSession (отправитель),
   WatchSession (режим «Смотреть»), настройки и команды Rust. */

import { BUILD_CONFIG } from './config.js';
import { RESOLUTIONS, FPS_OPTIONS, ALL_FPS_OPTIONS, EXPERIMENTAL_FPS_OPTIONS, bitrateFor } from '../shared/constants/index.js';
import { CODEC_CHOICES, normalizeCodecChoice, codecChoiceLabel } from '../shared/video/codec-manager.js';
import { measureRefreshHz, fpsAvailable } from '../shared/video/fps-capability.js';
import { bpsToMbps, mbpsToBps } from '../shared/units/bitrate.js';
import { meterPosition } from '../shared/audio/levels.js';
import { PRESETS, presetSettings, matchPreset, isPresetId } from '../shared/video/presets.js';
import { normalizeSignalingBase } from '../shared/protocol/signaling.js';
import { normalizeBaseUrl } from '../shared/protocol/invite.js';
import { loadSettings, saveSettings } from './settings.js';
import { HostSession } from './sender.js';
import { WatchSession } from './watch.js';
import {
  appVersion, openUrl, isTauri, cloudflareRequest, ghRun, firewallStatus, firewallAllow,
} from './tauri.js';
import { runCloudflareSetup, validateSetupInput } from '../shared/setup/app-setup.js';
import { renderQr } from './qr.js';
import { isCaptureSupported, getSources, listAudioDevices } from './capture.js';
import { systemAudioStatus } from './system-audio.js';
import { runDiagnostics } from './diagnostics.js';

const $ = (id) => document.getElementById(id);

const el = {
  appVersion: $('appVersion'),
  updateStatus: $('updateStatus'),
  btnCheckUpdate: $('btnCheckUpdate'),
  btnOpenSettings: $('btnOpenSettings'),

  hostStatus: $('hostStatus'),
  hostStatusText: $('hostStatusText'),
  btnStart: $('btnStart'),
  btnStop: $('btnStop'),
  startupBox: $('startupBox'),
  startupError: $('startupError'),
  startupStages: $('startupStages'),
  btnStartRetry: $('btnStartRetry'),
  liveSourceRow: $('liveSourceRow'),
  btnSwitchSource: $('btnSwitchSource'),
  btnPause: $('btnPause'),
  livePreviewBox: $('livePreviewBox'),
  livePreview: $('livePreview'),
  livePreviewLabel: $('livePreviewLabel'),
  liveBadge: $('liveBadge'),
  captureWarn: $('captureWarn'),
  firewallBox: $('firewallBox'),
  firewallTitle: $('firewallTitle'),
  firewallText: $('firewallText'),
  btnFirewallAllow: $('btnFirewallAllow'),
  btnFirewallCheck: $('btnFirewallCheck'),

  sourcesBox: $('sourcesBox'),
  sourcesCount: $('sourcesCount'),
  sourceList: $('sourceList'),
  btnRefreshSources: $('btnRefreshSources'),

  roomName: $('roomName'),
  preset: $('preset'),
  qualityMode: $('qualityMode'),
  quality: $('quality'),
  fpsCap: $('fpsCap'),
  contentHint: $('contentHint'),
  videoCodec: $('videoCodec'),
  maxBitrate: $('maxBitrate'),
  allowViewerQuality: $('allowViewerQuality'),
  maxViewers: $('maxViewers'),
  micEnabled: $('micEnabled'),
  micDevice: $('micDevice'),
  btnRefreshDevices: $('btnRefreshDevices'),
  noiseSuppression: $('noiseSuppression'),
  echoCancellation: $('echoCancellation'),
  autoGainControl: $('autoGainControl'),
  screenAudioMode: $('screenAudioMode'),
  screenAudioWarn: $('screenAudioWarn'),
  screenAudioVolume: $('screenAudioVolume'),
  screenAudioMute: $('screenAudioMute'),
  screenAudioMeter: $('screenAudioMeter'),
  screenAudioLevelText: $('screenAudioLevelText'),
  screenAudioClip: $('screenAudioClip'),
  micVolume: $('micVolume'),
  micMute: $('micMute'),
  micMeter: $('micMeter'),
  micLevelText: $('micLevelText'),
  micClip: $('micClip'),
  viewerMicEnabled: $('viewerMicEnabled'),

  watchLinkInput: $('watchLinkInput'),
  btnWatchJoin: $('btnWatchJoin'),
  watchJoinError: $('watchJoinError'),

  roomEmpty: $('roomEmpty'),
  roomActive: $('roomActive'),
  roomNameLabel: $('roomNameLabel'),
  roomMeta: $('roomMeta'),
  roomCode: $('roomCode'),
  qrBox: $('qrBox'),
  inviteLink: $('inviteLink'),
  btnCopyInvite: $('btnCopyInvite'),
  btnOpenInvite: $('btnOpenInvite'),
  btnRotateInvite: $('btnRotateInvite'),
  btnLockRoom: $('btnLockRoom'),
  btnRunDiagnostics: $('btnRunDiagnostics'),
  btnSaveDiagnostics: $('btnSaveDiagnostics'),
  diagReport: $('diagReport'),
  viewerCount: $('viewerCount'),
  viewerList: $('viewerList'),

  diagQuality: $('diagQuality'),
  diagRoomState: $('diagRoomState'),
  diagWebrtc: $('diagWebrtc'),
  diagResolution: $('diagResolution'),
  diagFps: $('diagFps'),
  diagBitrate: $('diagBitrate'),
  diagRtt: $('diagRtt'),
  diagJitter: $('diagJitter'),
  diagLoss: $('diagLoss'),
  diagPath: $('diagPath'),
  diagCodec: $('diagCodec'),
  diagCodecRequested: $('diagCodecRequested'),
  diagEncode: $('diagEncode'),
  diagScreenAudio: $('diagScreenAudio'),
  diagLimit: $('diagLimit'),
  diagBudget: $('diagBudget'),
  diagIce: $('diagIce'),
  diagStage: $('diagStage'),
  diagError: $('diagError'),

  settingsDialog: $('settingsDialog'),
  settingsForm: $('settingsForm'),
  setSignaling: $('setSignaling'),
  setViewer: $('setViewer'),
  settingsError: $('settingsError'),
  btnSettingsCancel: $('btnSettingsCancel'),
  btnHelpToken: $('btnHelpToken'),
  btnHelpAccount: $('btnHelpAccount'),
  btnHelpSecrets: $('btnHelpSecrets'),
  btnHelpVariables: $('btnHelpVariables'),
  btnHelpReadme: $('btnHelpReadme'),
  btnCheckConnection: $('btnCheckConnection'),
  settingsCheckResult: $('settingsCheckResult'),
  setCfToken: $('setCfToken'),
  setCfAccount: $('setCfAccount'),
  btnAppSetup: $('btnAppSetup'),
  btnHelpGh: $('btnHelpGh'),
  settingsSetupStatus: $('settingsSetupStatus'),
  setupRepoName: $('setupRepoName'),
  btnSettingsSave: $('btnSettingsSave'),

  watchScreen: $('watchScreen'),
  watchVideo: $('watchVideo'),
  watchPlaceholder: $('watchPlaceholder'),
  watchPlaceholderText: $('watchPlaceholderText'),
  watchUnmute: $('watchUnmute'),
  watchResult: $('watchResult'),
  watchResultTitle: $('watchResultTitle'),
  watchResultText: $('watchResultText'),
  watchRetry: $('watchRetry'),
  watchResultClose: $('watchResultClose'),
  watchTitle: $('watchTitle'),
  watchState: $('watchState'),
  watchMute: $('watchMute'),
  watchVolume: $('watchVolume'),
  watchFullscreen: $('watchFullscreen'),
  watchReconnect: $('watchReconnect'),
  watchLeave: $('watchLeave'),
  watchQuality: $('watchQuality'),
  watchPeerState: $('watchPeerState'),
  watchResolution: $('watchResolution'),
  watchFps: $('watchFps'),
  watchBitrate: $('watchBitrate'),
  watchRtt: $('watchRtt'),
  watchJitter: $('watchJitter'),
  watchLoss: $('watchLoss'),
  watchCodec: $('watchCodec'),
  watchPath: $('watchPath'),
  watchError: $('watchError'),

  toastWrap: $('toastWrap'),
};

const DIAG_IDS = [
  'diagRoomState', 'diagWebrtc', 'diagResolution', 'diagFps', 'diagBitrate',
  'diagRtt', 'diagJitter', 'diagLoss', 'diagPath', 'diagCodec', 'diagCodecRequested', 'diagEncode', 'diagScreenAudio', 'diagLimit', 'diagBudget', 'diagIce', 'diagStage', 'diagError',
];

// Состояние нативного захвата системного звука (проверяется при старте).
let systemAudioSupport = { supported: true, tauri: true, build: 0, minBuild: 19041, error: '', format: '' };

let settings = loadSettings(BUILD_CONFIG);
let sources = [];
let audioDevices = { inputs: [], outputs: [], canSelectOutput: false };
let captureSupported = true;
let renderedInviteKey = '';
let lastWatchLink = '';
let currentVersion = cleanBuildValue(BUILD_CONFIG.appVersion) || '';
let pendingUpdateUrl = '';
let updateBusy = false;

function cleanBuildValue(v) {
  return typeof v === 'string' && v && !v.includes('__') ? v : '';
}

/* ------------------------- Уведомления ------------------------- */

function showToast(text, kind = 'info', ttl = 4500) {
  if (!text) return;
  while (el.toastWrap.children.length >= 4) el.toastWrap.firstElementChild.remove();
  const node = document.createElement('div');
  node.className = 'toast';
  node.dataset.kind = kind;
  node.textContent = text;
  el.toastWrap.appendChild(node);
  setTimeout(() => { try { node.remove(); } catch { /* уже */ } }, ttl);
}

/* ------------------------- Заполнение формы ------------------------- */

function fillSelect(select, options) {
  select.textContent = '';
  for (const [value, label] of options) {
    const opt = document.createElement('option');
    opt.value = String(value);
    opt.textContent = label;
    select.appendChild(opt);
  }
}

function initSelects() {
  fillSelect(el.preset, PRESETS.map((p) => [p.id, p.label]));
  // Разрешение задаётся высотой; ширина сохраняет пропорции источника
  // (в том числе ультраширокие 21:9 и вертикальные мониторы), поэтому
  // в подписи — типичная ширина 16:9, а не жёсткое требование.
  fillSelect(el.quality, RESOLUTIONS.slice().reverse().map((r) => [
    r.height,
    `${r.label} — до ${Math.round((r.height * 16) / 9)}×${r.height}`,
  ]));
  fillSelect(el.fpsCap, FPS_OPTIONS.slice().reverse().map((f) => [f, `${f} к/с`]));
  if (el.videoCodec) fillSelect(el.videoCodec, CODEC_CHOICES.map((c) => [c.id, c.label]));
  addExperimentalFpsOptions();
  const maxViewersOptions = [];
  for (let i = 1; i <= 4; i++) {
    const word = i === 1 ? 'зритель' : (i < 5 ? 'зрителя' : 'зрителей');
    maxViewersOptions.push([i, `${i} ${word}`]);
  }
  fillSelect(el.maxViewers, maxViewersOptions);
}

/* Экспериментальные 90/120 к/с добавляются в список только если экран
   действительно сообщает подходящую частоту обновления. Если измерить
   её не удалось — не обещаем режим. */
let fpsRefreshHz = null;
async function addExperimentalFpsOptions() {
  try {
    fpsRefreshHz = await measureRefreshHz(
      (cb) => requestAnimationFrame(cb),
      () => performance.now(),
    );
  } catch { fpsRefreshHz = null; }
  const hz = Number(fpsRefreshHz);
  const stored = Number(settings.fpsCap);
  const storedExperimental = EXPERIMENTAL_FPS_OPTIONS.includes(stored);
  if (!el.fpsCap || !Number.isFinite(hz) || hz < 90) {
    // Экран не подтвердил 90+ Гц (или частоту не удалось измерить):
    // сохранённые экспериментальные 90/120 честно откатываем на 60.
    if (storedExperimental) {
      settings.fpsCap = 60;
      persist();
      if (el.fpsCap) el.fpsCap.value = '60';
      showToast('Экспериментальная частота кадров недоступна на этом экране. Выбрано 60 к/с.', 'info', 4500);
    }
    return;
  }
  for (const f of EXPERIMENTAL_FPS_OPTIONS) {
    if (!fpsAvailable(f, { refreshHz: hz, sourceFps: hz })) continue;
    if ([...el.fpsCap.options].some((o) => Number(o.value) === f)) continue;
    const opt = document.createElement('option');
    opt.value = String(f);
    opt.textContent = `${f} к/с (эксперимент)`;
    opt.dataset.experimental = '1';
    el.fpsCap.insertBefore(opt, el.fpsCap.firstChild);
  }
  if (storedExperimental && !fpsAvailable(stored, { refreshHz: hz, sourceFps: hz })) {
    // Сохранённые 120 при экране 90 Гц: 90 доступно, 120 — нет.
    settings.fpsCap = 60;
    persist();
    showToast(`Экран ${hz} Гц не подтверждает ${stored} к/с. Выбрано 60 к/с.`, 'info', 4500);
  }
  if (ALL_FPS_OPTIONS.includes(Number(settings.fpsCap))) el.fpsCap.value = String(settings.fpsCap);
}

function applySettingsToControls() {
  el.roomName.value = settings.roomName || '';
  el.preset.value = isPresetId(settings.preset) ? settings.preset : matchPreset(settings);
  el.qualityMode.value = settings.qualityMode === 'fixed' ? 'fixed' : 'auto';
  el.quality.value = String(settings.qualityHeight);
  el.fpsCap.value = String(settings.fpsCap);
  el.contentHint.value = ['detail', 'balanced', 'motion'].includes(settings.contentHint) ? settings.contentHint : 'detail';
  if (el.videoCodec) el.videoCodec.value = normalizeCodecChoice(settings.videoCodec);
  // Внутри настройки хранятся в бит/с, в поле показываем Мбит/с.
  el.maxBitrate.value = String(bpsToMbps(settings.maxBitrate));
  el.allowViewerQuality.checked = settings.allowViewerQuality !== false;
  el.maxViewers.value = String(Math.max(1, Math.min(4, settings.maxViewers || 2)));
  el.micEnabled.checked = !!settings.micEnabled;
  el.noiseSuppression.checked = settings.noiseSuppression !== false;
  el.echoCancellation.checked = settings.echoCancellation !== false;
  el.autoGainControl.checked = settings.autoGainControl !== false;
  el.screenAudioMode.value = settings.systemAudio === false ? 'off' : 'system';
  if (!systemAudioSupport.supported) el.screenAudioMode.value = 'off';
  el.screenAudioVolume.value = String(settings.screenAudioVolume ?? 1);
  el.screenAudioMute.checked = settings.screenAudioMuted === true;
  el.micVolume.value = String(settings.micVolume ?? 1);
  el.micMute.checked = settings.micMuted === true;
  el.viewerMicEnabled.checked = settings.viewerMicEnabled !== false;
  syncMicControls();
}

/* Применение готового профиля: значения реально уходят в захват,
   кодировщик и потолки зрителей, а не только в подписи. */
function applyPreset(id) {
  if (!isPresetId(id)) return;
  const next = presetSettings(id);
  settings.preset = id;
  if (next) {
    Object.assign(settings, next);
    persist();
    applySettingsToControls();
    if (host.active) {
      host.setQuality(settings.qualityHeight);
      host.setQualityMode(settings.qualityMode);
      host.setContentHint(settings.contentHint);
      host.setMaxBitrate(settings.maxBitrate);
      host.setFpsCap(settings.fpsCap);
    }
    renderHost();
    showToast('Профиль «' + (PRESETS.find((p) => p.id === id) || {}).label + '» применён.', 'info', 2500);
  }
}

/* Ручное изменение параметров переводит профиль в «Пользовательский». */
function markCustomPreset() {
  const matched = matchPreset(settings);
  settings.preset = matched;
  if (el.preset) el.preset.value = matched;
}

function syncMicControls() {
  el.micDevice.disabled = !settings.micEnabled || audioDevices.inputs.length === 0;
}

function persist() {
  saveSettings(settings);
}

/* ------------------------- Источники захвата ------------------------- */

async function refreshSources() {
  if (!el.sourceList) return;
  el.sourceList.textContent = '';
  const loading = document.createElement('div');
  loading.className = 'source-empty';
  loading.textContent = 'Загружаем список мониторов и окон…';
  el.sourceList.appendChild(loading);
  sources = await getSources();
  // Сохранённый источник мог исчезнуть (окно закрыли) — сбрасываем выбор.
  if (settings.sourceId && !sources.some((s) => s.id === settings.sourceId)) {
    settings.sourceId = '';
    persist();
  }
  renderSources();
}

function renderSources() {
  el.sourceList.textContent = '';
  const monitors = sources.filter((s) => s.kind === 'monitor');
  const windows = sources.filter((s) => s.kind === 'window');
  el.sourcesCount.textContent = sources.length
    ? `${monitors.length} экр. · ${windows.length} окн.`
    : '';

  if (sources.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'source-empty';
    empty.textContent = 'Список недоступен (системный выбор всё равно откроется при запуске).';
    el.sourceList.appendChild(empty);
    return;
  }

  const addItem = (src) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'source-item';
    btn.setAttribute('role', 'listitem');
    btn.setAttribute('aria-pressed', settings.sourceId === src.id ? 'true' : 'false');

    const kind = document.createElement('span');
    kind.className = 'source-kind';
    kind.dataset.kind = src.kind;
    kind.textContent = src.kind === 'monitor' ? 'ЭКРАН' : 'ОКНО';
    btn.appendChild(kind);

    const title = document.createElement('span');
    title.className = 'source-title';
    title.textContent = src.title || (src.kind === 'monitor' ? 'Монитор' : 'Окно');
    btn.appendChild(title);

    const meta = document.createElement('span');
    meta.className = 'source-meta';
    const parts = [];
    if (src.kind === 'window' && src.app) parts.push(src.app);
    if (src.width && src.height) parts.push(`${src.width}×${src.height}`);
    if (src.kind === 'monitor' && src.primary) parts.push('основной');
    meta.textContent = parts.join(' · ');
    btn.appendChild(meta);

    btn.addEventListener('click', () => {
      settings.sourceId = settings.sourceId === src.id ? '' : src.id;
      persist();
      renderSources();
    });
    el.sourceList.appendChild(btn);
  };
  for (const s of sources) addItem(s);
}

/* ------------------------- Устройства звука ------------------------- */

/* Проверка поддержки нативного звука экрана (Windows 10 2004+ и Tauri). */
async function refreshSystemAudioSupport() {
  const st = await systemAudioStatus();
  systemAudioSupport = {
    supported: !!st.supported,
    tauri: st.tauri !== false,
    build: Number(st.build) || 0,
    minBuild: Number(st.minBuild) || 19041,
    error: st.error || '',
    format: st.format || '',
  };
  const warn = el.screenAudioWarn;
  if (!st.supported) {
    settings.systemAudio = false;
    el.screenAudioMode.value = 'off';
    persist();
    if (warn) {
      warn.hidden = false;
      warn.textContent = st.tauri === false
        ? 'Звук экрана доступен только в приложении Кадр. Здесь трансляция идёт без звука системы.'
        : `Звук экрана недоступен: нужна Windows 10 версии 2004 (сборка ${st.minBuild || 19041}) или новее (установлена сборка ${st.build || '?'}). Трансляция продолжится без звука системы.`;
    }
  } else if (warn) {
    warn.hidden = true;
  }
  renderHost();
}

async function refreshDevices() {
  audioDevices = await listAudioDevices();
  const select = el.micDevice;
  select.textContent = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = 'Микрофон по умолчанию';
  select.appendChild(def);
  for (const d of audioDevices.inputs) {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label;
    select.appendChild(opt);
  }
  if (settings.micDeviceId && !audioDevices.inputs.some((d) => d.deviceId === settings.micDeviceId)) {
    // Устройство отключили — возвращаемся к микрофону по умолчанию.
    settings.micDeviceId = '';
    persist();
  }
  select.value = settings.micDeviceId || '';
  syncMicControls();
}

/* ------------------------- Отправитель (HostSession) ------------------------- */

function setHostStatus(text, kind = 'idle') {
  el.hostStatus.dataset.kind = kind;
  el.hostStatusText.textContent = text;
}

function formatStageDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return Math.round(value) + ' мс';
  return (value / 1000).toFixed(1) + ' с';
}

/* Этапы запуска: текущий шаг, время каждого шага, понятная ошибка и «Повторить». */
function renderStartup(progress) {
  if (!el.startupBox) return;
  const p = progress || { stages: [], error: '', canRetry: false };
  const stages = Array.isArray(p.stages) ? p.stages : [];
  if (!stages.length) {
    el.startupBox.hidden = true;
    el.startupStages.textContent = '';
    el.startupError.hidden = true;
    el.startupError.textContent = '';
    el.btnStartRetry.hidden = true;
    return;
  }
  el.startupBox.hidden = false;
  el.startupStages.textContent = '';
  for (const st of stages) {
    const li = document.createElement('li');
    li.className = 'startup-stage';
    li.dataset.state = st.state || 'pending';
    const mark = st.state === 'done' ? '✓' : st.state === 'active' ? '…' : st.state === 'error' ? '✕' : '·';
    const name = document.createElement('span');
    name.className = 'startup-stage-name';
    name.textContent = `${mark} ${st.label || st.id}`;
    const time = document.createElement('span');
    time.className = 'startup-stage-time';
    time.textContent = st.state === 'pending' ? '—' : formatStageDuration(st.durationMs);
    li.appendChild(name);
    li.appendChild(time);
    el.startupStages.appendChild(li);
  }
  if (p.error) {
    el.startupError.textContent = p.error;
    el.startupError.hidden = false;
  } else {
    el.startupError.textContent = '';
    el.startupError.hidden = true;
  }
  el.btnStartRetry.hidden = !p.canRetry;
  el.btnStartRetry.disabled = !!host.starting;
}

function resetDiagnostics() {
  for (const id of DIAG_IDS) el[id].textContent = '—';
  el.diagQuality.textContent = '';
}

function formatDiag(d) {
  const s = d || {};
  return {
    diagRoomState: s.roomState || '—',
    diagWebrtc: s.webrtcState || '—',
    diagResolution: s.resolution || '—',
    diagFps: s.fps != null ? `${Math.round(s.fps)} к/с` : '—',
    diagBitrate: s.bitrateMbps != null ? `${Number(s.bitrateMbps).toFixed(1)} Мбит/с` : '—',
    diagRtt: s.rttMs != null ? `${s.rttMs} мс` : '—',
    diagJitter: s.jitterMs != null ? `${s.jitterMs} мс` : '—',
    diagLoss: s.lossPct != null ? `${Number(s.lossPct).toFixed(1)} %` : '—',
    diagPath: s.path
      ? (s.path === 'TURN' ? 'TURN (ретранслятор)' : `P2P (${s.localType || '?'} → ${s.remoteType || '?'})`)
      : '—',
    diagCodec: s.codec || '—',
    diagCodecRequested: s.codecRequested || 'Авто',
    diagEncode: s.encodeMs != null ? `${Number(s.encodeMs).toFixed(1)} мс` : 'Нет данных',
    diagScreenAudio: (() => {
      if (!s.screenAudioSource && !s.screenAudioActive) return '—';
      if (s.screenAudioSource === 'выключен') return 'выключен';
      const parts = [];
      parts.push(s.screenAudioActive ? (s.screenAudioSource || 'захват активен') : (s.screenAudioSource || 'не активен'));
      if (s.screenAudioFormat) parts.push(s.screenAudioFormat);
      if (s.screenAudioActive) {
        const db = Number(s.screenAudioLevelDb);
        parts.push('уровень ' + (Number.isFinite(db) ? db.toFixed(1) : '-120.0') + ' dBFS');
      }
      if (s.screenAudioReconnects > 0) parts.push('переактиваций: ' + s.screenAudioReconnects);
      if (s.screenAudioError) parts.push('ошибка: ' + s.screenAudioError);
      return parts.join(' · ');
    })(),
    diagLimit: s.qualityLimitationReason
      ? ({ cpu: 'процессор', bandwidth: 'сеть', other: 'другое', none: 'нет' }[s.qualityLimitationReason] || s.qualityLimitationReason)
      : '—',
    diagBudget: (() => {
      const parts = [];
      if (s.totalOutgoingMbps != null) parts.push(`исходящий: ${Number(s.totalOutgoingMbps).toFixed(1)} Мбит/с`);
      if (s.budgetState === 'insufficient') parts.push('не хватает скорости');
      else if (s.budgetState === 'zero') parts.push('нет доступной скорости');
      if (s.budgetNote) parts.push(s.budgetNote);
      return parts.join(' · ') || '—';
    })(),
    diagIce: (s.iceSent || s.iceRecv || s.iceErrors)
      ? `отпр.: ${s.iceSent || '—'} · получ.: ${s.iceRecv || '—'}${s.iceErrors ? ` · ошибок STUN: ${s.iceErrors}` : ''}`
      : '—',
    diagStage: s.stage || '—',
    diagError: s.lastError || '—',
  };
}

/* Индикатор уровня системного звука для аудиомикшера. */
function renderScreenAudioMixer() {
  if (!el.screenAudioMeter) return;
  const on = host.active && systemAudioSupport.supported;
  const levels = on ? host.getScreenAudioLevels() : { levelDb: -120, rmsDb: -120, clipping: false };
  const db = Number(levels.levelDb);
  const pos = meterPosition(db);
  el.screenAudioMeter.style.width = `${Math.round(pos * 100)}%`;
  el.screenAudioMeter.dataset.hot = pos > 0.9 ? '1' : '0';
  if (el.screenAudioLevelText) {
    el.screenAudioLevelText.textContent = on
      ? `Уровень: ${Number.isFinite(db) && db > -120 ? db.toFixed(0) + ' dBFS' : 'тишина'}`
      : 'Уровень: нет данных';
  }
  if (el.screenAudioClip) el.screenAudioClip.hidden = !levels.clipping;
  if (el.screenAudioVolume) el.screenAudioVolume.disabled = !on;
  if (el.screenAudioMute) el.screenAudioMute.disabled = !on;
}

/* Индикатор уровня микрофона. */
function renderMicMixer() {
  if (!el.micMeter) return;
  const on = host.active && !!settings.micEnabled;
  const levels = on ? host.getMicLevels() : { levelDb: -120, rmsDb: -120, clipping: false };
  const db = Number(levels.levelDb);
  const pos = meterPosition(db);
  el.micMeter.style.width = `${Math.round(pos * 100)}%`;
  el.micMeter.dataset.hot = pos > 0.9 ? '1' : '0';
  if (el.micLevelText) {
    el.micLevelText.textContent = on
      ? `Уровень: ${Number.isFinite(db) && db > -120 ? db.toFixed(0) + ' dBFS' : 'тишина'}`
      : 'Уровень: нет данных';
  }
  if (el.micClip) el.micClip.hidden = !levels.clipping;
  if (el.micVolume) el.micVolume.disabled = !settings.micEnabled;
  if (el.micMute) el.micMute.disabled = !settings.micEnabled;
}

function renderDiagnostics(d) {
  const values = formatDiag(d);
  for (const id of DIAG_IDS) el[id].textContent = values[id];
  el.diagQuality.textContent = d && d.qualityLabel ? `Качество: ${d.qualityLabel}` : '';
}

function stateLabel(state) {
  switch (state) {
    case 'connected': return 'подключён';
    case 'connecting': return 'соединяется…';
    case 'new': return 'ждёт ответа…';
    case 'disconnected': return 'связь прервалась, восстанавливаем…';
    case 'failed': return 'ошибка соединения, перезапуск…';
    case 'closed': return 'закрыт';
    default: return 'ожидает';
  }
}

function renderViewers(list, maxViewers) {
  el.viewerList.textContent = '';
  if (!list || list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'viewer-empty';
    empty.textContent = 'Пока никто не подключился. Отправьте зрителю ссылку или QR-код.';
    el.viewerList.appendChild(empty);
    return;
  }
  for (const v of list) {
    const item = document.createElement('div');
    item.className = 'viewer-item';

    const dot = document.createElement('span');
    dot.className = 'viewer-dot';
    dot.dataset.state = v.state || 'new';
    item.appendChild(dot);

    const info = document.createElement('div');
    info.className = 'viewer-info';
    const name = document.createElement('div');
    name.className = 'viewer-name';
    name.textContent = v.name || 'Зритель';
    info.appendChild(name);
    const sub = document.createElement('div');
    sub.className = 'viewer-sub';
    const parts = [v.stateLabel || stateLabel(v.state)];
    if (v.qualityLabel) parts.push(`качество ${v.qualityLabel}`);
    // Состояние фактического качества: подтверждено / ограничено / неизвестно.
    const qs = v.qualityState || '';
    if (qs === 'confirmed') parts.push('подтверждено');
    else if (qs === 'limited-hw') parts.push('ограничено оборудованием');
    else if (qs === 'limited-net') parts.push('ограничено сетью');
    else if (qs === 'accepted') parts.push('параметры приняты');
    else if (qs === 'requested') parts.push('запрошено');
    if (v.stats && v.stats.width) {
      parts.push(v.stats.resolution);
      parts.push(`${Math.round(v.stats.fps)} к/с`);
      parts.push(`${Number(v.stats.bitrateMbps).toFixed(1)} Мбит/с`);
      if (v.stats.path) parts.push(v.stats.path);
    }
    if (v.mic) parts.push('микрофон вкл');
    if (v.iceRestarts > 0) parts.push(`ICE-рестартов: ${v.iceRestarts}`);
    if (v.state !== 'connected' && (v.iceSent || v.iceRecv)) {
      parts.push(`ICE отпр.: ${v.iceSent || '—'} / получ.: ${v.iceRecv || '—'}${v.iceErrors ? ` (ошибок STUN: ${v.iceErrors})` : ''}`);
    }
    sub.textContent = parts.join(' · ');
    info.appendChild(sub);
    item.appendChild(info);

    // Голос конкретного зрителя: громкость и mute только на этом ПК.
    if (v.mic) {
      const voice = document.createElement('div');
      voice.className = 'viewer-voice';
      const mute = document.createElement('button');
      mute.type = 'button';
      mute.className = 'btn ghost small viewer-voice-mute';
      mute.dataset.voiceMute = v.id;
      mute.dataset.muted = v.voiceMuted ? '1' : '0';
      mute.textContent = v.voiceMuted ? 'Выкл' : 'Звук';
      mute.title = v.voiceMuted ? 'Включить голос зрителя' : 'Заглушить голос зрителя';
      voice.appendChild(mute);
      const vol = document.createElement('input');
      vol.type = 'range';
      vol.min = '0';
      vol.max = '100';
      vol.step = '1';
      vol.value = String(Math.round((v.voiceVolume == null ? 1 : v.voiceVolume) * 100));
      vol.dataset.voiceVolume = v.id;
      vol.setAttribute('aria-label', `Громкость голоса: ${v.name || 'Зритель'}`);
      vol.title = 'Громкость голоса зрителя';
      voice.appendChild(vol);
      const val = document.createElement('span');
      val.className = 'viewer-voice-val';
      val.textContent = `${vol.value}%`;
      voice.appendChild(val);
      item.appendChild(voice);
    }

    const kick = document.createElement('button');
    kick.type = 'button';
    kick.className = 'btn ghost small viewer-kick';
    kick.dataset.kick = v.id;
    kick.textContent = 'Отключить';
    kick.title = 'Отключить зрителя (его приглашение продолжит работать для других)';
    item.appendChild(kick);

    el.viewerList.appendChild(item);
  }
}

function renderHost() {
  const running = host.running;
  const active = host.active;

  el.btnStart.hidden = running;
  el.btnStop.hidden = !running;
  el.btnStart.disabled = host.starting || !captureSupported;
  el.btnStop.disabled = !!(host.closing && !running);

  // Все параметры можно менять и во время трансляции.
  el.roomName.disabled = false;
  el.qualityMode.disabled = false;
  el.fpsCap.disabled = false;
  el.contentHint.disabled = false;
  el.maxBitrate.disabled = false;
  el.allowViewerQuality.disabled = false;
  el.maxViewers.disabled = false;
  el.micEnabled.disabled = false;
  el.noiseSuppression.disabled = !settings.micEnabled;
  el.echoCancellation.disabled = !settings.micEnabled;
  el.autoGainControl.disabled = !settings.micEnabled;
  el.screenAudioMode.disabled = !systemAudioSupport.supported;
  el.screenAudioVolume.disabled = !systemAudioSupport.supported;
  el.screenAudioMute.disabled = !systemAudioSupport.supported;
  el.viewerMicEnabled.disabled = false;
  el.btnRefreshDevices.disabled = false;
  el.btnRefreshSources.disabled = false;
  el.quality.disabled = !active && host.starting;
  if (el.liveSourceRow) el.liveSourceRow.hidden = !active;
  if (el.btnSwitchSource) el.btnSwitchSource.disabled = !active;
  renderLivePreview(active, host.paused === true);
  syncMicControls();

  el.roomEmpty.hidden = active;
  el.roomActive.hidden = !active;

  if (active && host.room) {
    const room = host.room;
    el.roomNameLabel.textContent = room.name || 'Трансляция экрана';
    el.roomCode.textContent = room.roomId;

    const meta = [];
    if (room.expiresAt) {
      const until = new Date(room.expiresAt);
      const time = until.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      const sameDay = until.toDateString() === new Date().toDateString();
      meta.push(sameDay ? `до ${time}` : `до ${until.toLocaleDateString('ru-RU')} ${time}`);
    }
    meta.push(`зрителей до ${room.maxViewers}`);
    el.roomMeta.textContent = meta.join(' · ');

    el.inviteLink.value = host.inviteUrl || '';
    el.btnRotateInvite.disabled = !host.inviteUrl;
    el.btnLockRoom.textContent = room.locked ? 'Открыть для новых зрителей' : 'Закрыть для новых зрителей';
    el.btnOpenInvite.disabled = !host.inviteUrl;

    const key = `${room.roomId}|${room.inviteToken}|${host.inviteUrl}`;
    if (key !== renderedInviteKey) {
      renderedInviteKey = key;
      if (host.inviteUrl) renderQr(el.qrBox, host.inviteUrl, { size: 184, quiet: 3 });
      else el.qrBox.textContent = '';
    }

    const viewers = host.getViewers();
    const connected = viewers.filter((v) => v.state === 'connected').length;
    el.viewerCount.textContent = `${connected} в эфире · ${viewers.length} из ${room.maxViewers}`;
    renderViewers(viewers, room.maxViewers);
    renderDiagnostics(host.getDiagnostics());
    renderScreenAudioMixer();
    renderMicMixer();
  } else {
    renderedInviteKey = '';
    el.viewerCount.textContent = '';
    resetDiagnostics();
  }
}

/* Локальный предпросмотр: показывает тот же захваченный поток, без
   второго захвата экрана и без звука. */
function renderLivePreview(active, paused) {
  if (!el.livePreviewBox || !el.livePreview) return;
  const box = el.livePreviewBox;
  const video = el.livePreview;
  box.hidden = !active;
  if (el.btnPause) {
    el.btnPause.hidden = !active;
    el.btnPause.disabled = !active;
    el.btnPause.textContent = paused ? 'Продолжить' : 'Пауза';
    el.btnPause.setAttribute('aria-pressed', paused ? 'true' : 'false');
  }
  if (!active) {
    if (video.srcObject) { try { video.pause(); } catch { /* уже */ } video.srcObject = null; }
    return;
  }
  const stream = host.captureStream || null;
  if (video.srcObject !== stream) video.srcObject = stream;
  box.dataset.paused = paused ? '1' : '0';
  if (el.liveBadge) el.liveBadge.textContent = paused ? 'Пауза' : 'В эфире';
  if (el.livePreviewLabel) {
    const info = host.captureInfo || {};
    el.livePreviewLabel.textContent = paused
      ? 'Пауза · зрители видят заставку'
      : [info.width && info.height ? `${info.width}×${info.height}` : '', info.fps ? `${info.fps} к/с` : '', info.label || ''].filter(Boolean).join(' · ');
  }
  if (!paused && video.paused) {
    const p = video.play();
    if (p && typeof p.catch === 'function') p.catch(() => { /* поток ещё не готов */ });
  }
}

function onHostEvent(type, payload) {
  switch (type) {
    case 'state':
      renderHost();
      renderStartup(host.getStartupProgress());
      if (host.active && host.getViewers().some((v) => v.state === 'failed')) maybeRefreshFirewallForFailed();
      break;
    case 'status':
      if (payload) setHostStatus(payload.text || '', payload.kind || 'work');
      break;
    case 'toast':
      if (payload) showToast(payload.text, payload.kind || 'info');
      break;
    case 'diag':
      if (host.active && payload) renderDiagnostics(payload);
      renderScreenAudioMixer();
      renderMicMixer();
      break;
    case 'progress':
      renderStartup(payload);
      break;
    case 'stopped':
      onHostStopped(payload || {});
      break;
    case 'need-settings':
      openSettings();
      break;
    default:
      break;
  }
}

function onHostStopped(payload) {
  const reason = payload.reason || 'user';
  renderStartup(host.getStartupProgress());
  if (reason === 'startup-failed') {
    const title = payload.title || 'Не удалось подключиться';
    const text = payload.text || 'Проверьте адрес сервера и попробуйте снова.';
    setHostStatus(title, 'error');
    showToast(`${title}. ${text}`, 'error', 9000);
    return;
  }
  if (reason === 'user') {
    setHostStatus('Трансляция остановлена', 'idle');
    showToast('Трансляция остановлена, комната закрыта.', 'info');
  } else if (reason === 'capture-ended') {
    setHostStatus('Захват экрана прекращён', 'idle');
    showToast('Демонстрация остановлена: источник захвата закрыт или остановлен из системы.', 'info', 6000);
  } else if (reason === 'room-closed') {
    const title = payload.title || 'Комната закрыта';
    const text = payload.text || 'Сервер закрыл комнату. Начните трансляцию заново.';
    setHostStatus(title, 'error');
    showToast(`${title}. ${text}`, 'error', 9000);
  }
}

const host = new HostSession({
  emit: onHostEvent,
  getSettings: () => settings,
  getSources: () => sources,
});

/* ------------------------- Брандмауэр Windows ------------------------- */
/* Без разрешающего правила брандмауэра входящие UDP/TCP-подключения
   зрителей к msedgewebview2.exe блокируются (особенно в общедоступной
   сети Wi-Fi). Правило добавляется только по кнопке и с подтверждением
   администратора Windows. */

let firewallState = {
  supported: false, allowed: false, failed: false, busy: false, loading: false,
  detail: '', allowError: '', checkedAt: 0,
};
let firewallCheckToken = 0;

function renderFirewall() {
  const box = el.firewallBox;
  if (!box) return;
  const st = firewallState;
  if (!st.supported) { box.hidden = true; return; }
  if (!st.busy && st.allowed && !st.allowError) { box.hidden = true; return; }
  box.hidden = false;
  box.className = 'notice firewall-box ' + (st.failed || st.allowError ? 'error' : 'warn');
  el.btnFirewallAllow.hidden = false;
  el.btnFirewallCheck.hidden = false;
  el.btnFirewallAllow.disabled = st.busy || st.loading;
  el.btnFirewallCheck.disabled = st.busy || st.loading;
  if (st.busy) {
    el.firewallTitle.textContent = 'Ожидание подтверждения администратора…';
    el.firewallText.textContent = 'Подтвердите запрос Windows (UAC), чтобы разрешить входящие подключения для WebView2. Если окно запроса не появилось — проверьте панель задач.';
    el.btnFirewallAllow.textContent = 'Ожидание…';
    return;
  }
  el.btnFirewallAllow.textContent = 'Разрешить входящие подключения';
  if (st.allowError) {
    el.firewallTitle.textContent = 'Входящие подключения пока заблокированы';
    el.firewallText.textContent = `${st.allowError} Без разрешающего правила брандмауэра зрители с других устройств подключиться не смогут.`;
    return;
  }
  if (st.failed) {
    el.firewallTitle.textContent = 'Не удалось проверить брандмауэр Windows';
    el.firewallText.textContent = `${st.detail || 'Проверка недоступна.'} Можно всё равно попробовать разрешить входящие подключения.`;
    return;
  }
  el.firewallTitle.textContent = 'Брандмауэр Windows блокирует входящие подключения';
  el.firewallText.textContent = 'Зрители на телефоне или другом компьютере не смогут подключиться, пока Windows не пропускает входящие UDP/TCP к WebView2. Нажмите кнопку и подтвердите запрос администратора — правило затронет только msedgewebview2.exe этого приложения.';
}

async function refreshFirewallStatus({ silent = false } = {}) {
  if (firewallState.busy) return firewallState;
  const token = ++firewallCheckToken;
  firewallState.loading = true;
  renderFirewall();
  const st = await firewallStatus();
  if (token !== firewallCheckToken) return firewallState;
  const wasAllowed = firewallState.allowed;
  firewallState = {
    ...firewallState,
    loading: false,
    supported: st.supported,
    allowed: st.allowed,
    failed: st.supported && !st.allowed && !!st.detail,
    detail: st.detail,
    allowError: st.allowed ? '' : firewallState.allowError,
    checkedAt: Date.now(),
  };
  renderFirewall();
  if (!silent && st.supported) {
    if (st.allowed && !wasAllowed) showToast('Входящие подключения для WebView2 разрешены в брандмауэре Windows.', 'ok', 4000);
    else if (st.allowed) showToast('Правило брандмауэра Windows на месте: входящие подключения разрешены.', 'ok', 3000);
    else if (!firewallState.failed) showToast('Брандмауэр Windows всё ещё блокирует входящие подключения.', 'info', 3500);
  }
  return firewallState;
}

async function allowFirewall() {
  if (firewallState.busy) return;
  firewallState.busy = true;
  firewallState.allowError = '';
  renderFirewall();
  const res = await firewallAllow();
  firewallState.busy = false;
  if (res.ok && res.status) {
    firewallState = {
      supported: true,
      allowed: !!res.status.allowed,
      failed: false,
      busy: false,
      loading: false,
      detail: String(res.status.detail || ''),
      allowError: '',
      checkedAt: Date.now(),
    };
    renderFirewall();
    if (firewallState.allowed) {
      showToast('Готово: входящие подключения для WebView2 разрешены в брандмауэре Windows. Теперь зритель может подключиться.', 'ok', 6000);
    } else {
      showToast('Правило добавлено, но Windows его пока не видит. Нажмите «Проверить снова».', 'info', 5000);
    }
  } else {
    firewallState.allowError = res.error || 'Не удалось добавить правило брандмауэра.';
    renderFirewall();
  }
}

function maybeRefreshFirewallForFailed() {
  if (firewallState.busy || firewallState.loading) return;
  if (!firewallState.supported) return;
  if (Date.now() - firewallState.checkedAt < 8000) return;
  refreshFirewallStatus({ silent: true });
}

/* ------------------------- Приглашение ------------------------- */

async function copyText(text, input) {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* ниже — запасной способ */ }
  try {
    input.focus();
    input.select();
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

/* ------------------------- Настройки ------------------------- */

let appSetupBusy = false;

function openSettings() {
  el.setSignaling.value = settings.signalingBaseUrl || '';
  el.setViewer.value = settings.viewerBaseUrl || '';
  el.setCfToken.value = '';
  el.setCfAccount.value = '';
  el.setupRepoName.textContent = settingsRepo();
  el.settingsError.hidden = true;
  el.settingsError.textContent = '';
  setCheckResult('', '');
  if (!appSetupBusy) setupStatusReset();
  if (typeof el.settingsDialog.showModal === 'function') {
    if (!el.settingsDialog.open) el.settingsDialog.showModal();
  } else {
    el.settingsDialog.setAttribute('open', '');
  }
}

function closeSettings() {
  if (appSetupBusy) return;
  if (typeof el.settingsDialog.close === 'function') el.settingsDialog.close();
  else el.settingsDialog.removeAttribute('open');
}

function isLocalHttp(url) {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url);
}

function saveSettingsFromDialog() {
  const rawSig = el.setSignaling.value.trim();
  const rawViewer = el.setViewer.value.trim();
  const sig = rawSig ? normalizeSignalingBase(rawSig) : '';
  const viewer = rawViewer ? normalizeBaseUrl(rawViewer) : '';
  let error = '';
  if (rawSig && !sig) error = 'Адрес сервера сигнализации указан неверно. Пример: https://screen-share-signaling.имя.workers.dev';
  else if (rawSig && sig.startsWith('http://') && !isLocalHttp(sig)) error = 'Для сервера сигнализации нужен https:// (http:// допустим только для localhost при отладке).';
  else if (rawViewer && !viewer) error = 'Адрес сайта просмотра указан неверно. Пример: https://screen-share.pages.dev';
  else if (rawViewer && viewer.startsWith('http://') && !isLocalHttp(viewer)) error = 'Для сайта просмотра нужен https:// (http:// допустим только для localhost при отладке).';
  if (error) {
    el.settingsError.textContent = error;
    el.settingsError.hidden = false;
    return;
  }
  const sigChanged = sig !== settings.signalingBaseUrl;
  settings.signalingBaseUrl = sig;
  settings.viewerBaseUrl = viewer;
  persist();
  closeSettings();
  showToast('Настройки сохранены.', 'ok', 3000);
  // Адрес сигнализации изменён на ходу — пересоздаём приглашение при активной трансляции.
  if (sigChanged && host.active) {
    showToast('Новый адрес сервера сигнализации начнёт действовать со следующей трансляции.', 'info', 5000);
    host.rebuildInvite && host.rebuildInvite();
  }
}

/* ------------------------- Помощь с адресами и проверка связи ------------------------- */

function settingsRepo() {
  const repo = cleanBuildValue(BUILD_CONFIG.repo) || 'mlotov/kadr2';
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : 'mlotov/kadr2';
}

function settingsHelpUrls() {
  const repo = settingsRepo();
  return {
    token: 'https://dash.cloudflare.com/?to=/:account/settings/profile/api-tokens',
    account: 'https://dash.cloudflare.com/?to=/:account/workers-and-pages',
    secrets: `https://github.com/${repo}/settings/secrets/actions`,
    variables: `https://github.com/${repo}/settings/variables/actions`,
    readme: `https://github.com/${repo}/blob/main/README.md`,
    gh: 'https://cli.github.com/',
  };
}

async function openHelpPage(url) {
  const ok = await openUrl(url);
  if (!ok) showToast('Не удалось открыть браузер. Адрес: ' + url, 'error', 8000);
}

function setCheckResult(text, kind) {
  el.settingsCheckResult.hidden = !text;
  el.settingsCheckResult.textContent = text || '';
  el.settingsCheckResult.className = 'hint' + (kind ? ' ' + kind : '');
}

async function probeWithTimeout(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

async function checkSignalingUrl(url) {
  try {
    const res = await probeWithTimeout(url + '/health', { headers: { accept: 'application/json' } });
    if (!res.ok) return { ok: false, text: `Сервер сигнализации: HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    if (data && data.ok === true && data.service === 'screen-share-signaling') {
      return { ok: true, text: 'Сервер сигнализации отвечает ✓' };
    }
    return { ok: false, text: 'Сервер сигнализации: по адресу отвечает не Кадр' };
  } catch (e) {
    return {
      ok: false,
      text: 'Сервер сигнализации недоступен' + (e && e.name === 'AbortError' ? ' (таймаут)' : ''),
    };
  }
}

async function checkViewerUrl(url) {
  try {
    const res = await probeWithTimeout(url + '/', { redirect: 'follow' });
    if (!res.ok) return { ok: false, text: `Сайт просмотра: HTTP ${res.status}` };
    const html = await res.text().catch(() => '');
    if (/Кадр|Kadr|Screen Share/i.test(html) || /viewer/i.test(html)) {
      return { ok: true, text: 'Сайт просмотра доступен ✓' };
    }
    return { ok: false, text: 'Сайт просмотра: страница не похожа на Кадр' };
  } catch (e) {
    // Cloudflare Pages не обязан отдавать CORS-заголовки для статики:
    // проверяем хотя бы сетевую доступность домена.
    try {
      await probeWithTimeout(url + '/', { mode: 'no-cors', redirect: 'follow' });
      return { ok: true, text: 'Сайт просмотра отвечает ✓' };
    } catch {
      return {
        ok: false,
        text: 'Сайт просмотра недоступен' + (e && e.name === 'AbortError' ? ' (таймаут)' : ''),
      };
    }
  }
}

async function checkConnectionFromDialog() {
  if (el.btnCheckConnection.disabled) return;
  const rawSig = el.setSignaling.value.trim();
  const rawViewer = el.setViewer.value.trim();
  const sig = rawSig ? normalizeSignalingBase(rawSig) : '';
  const viewer = rawViewer ? normalizeBaseUrl(rawViewer) : '';
  el.settingsError.hidden = true;
  el.settingsError.textContent = '';
  if (!rawSig || !rawViewer) {
    el.settingsError.textContent = 'Для проверки укажите оба адреса: сервер сигнализации и сайт просмотра.';
    el.settingsError.hidden = false;
    return;
  }
  if (!sig || (sig.startsWith('http://') && !isLocalHttp(sig))) {
    el.settingsError.textContent = 'Адрес сервера сигнализации указан неверно или без https://.';
    el.settingsError.hidden = false;
    return;
  }
  if (!viewer || (viewer.startsWith('http://') && !isLocalHttp(viewer))) {
    el.settingsError.textContent = 'Адрес сайта просмотра указан неверно или без https://.';
    el.settingsError.hidden = false;
    return;
  }

  const label = el.btnCheckConnection.textContent;
  el.btnCheckConnection.disabled = true;
  el.btnCheckConnection.textContent = 'Проверяем…';
  setCheckResult('Проверяем сервер и сайт…', '');
  try {
    const [sigRes, viewerRes] = await Promise.all([checkSignalingUrl(sig), checkViewerUrl(viewer)]);
    setCheckResult(
      [sigRes.text, viewerRes.text].join(' · '),
      sigRes.ok && viewerRes.ok ? 'ok' : 'error',
    );
  } finally {
    el.btnCheckConnection.disabled = false;
    el.btnCheckConnection.textContent = label || 'Проверить подключение';
  }
}

/* ------------------------- Автоматическая настройка Cloudflare/GitHub ------------------------- */

function setupStatusReset() {
  el.settingsSetupStatus.hidden = true;
  el.settingsSetupStatus.textContent = '';
  el.settingsSetupStatus.className = 'setup-status';
}

function setupStatusLine(text, kind = '') {
  const prefixes = { ok: '✓ ', warn: '! ', error: '✗ ', hint: '   ', info: '• ', step: '' };
  const prefix = Object.prototype.hasOwnProperty.call(prefixes, kind) ? prefixes[kind] : '• ';
  const line = prefix + String(text || '');
  let next = el.settingsSetupStatus.textContent;
  if (kind === 'step' && next) next += '\n';
  next += line + '\n';
  el.settingsSetupStatus.textContent = next;
  el.settingsSetupStatus.hidden = false;
  el.settingsSetupStatus.className = 'setup-status' + (kind === 'error' ? ' error' : '');
  el.settingsSetupStatus.scrollTop = el.settingsSetupStatus.scrollHeight;
}

function setAppSetupBusy(busy) {
  appSetupBusy = busy;
  el.btnAppSetup.disabled = busy;
  el.btnAppSetup.textContent = busy ? 'Настраиваем…' : 'Настроить автоматически';
  el.setCfToken.disabled = busy;
  el.setCfAccount.disabled = busy;
  el.btnSettingsCancel.disabled = busy;
  el.btnSettingsSave.disabled = busy;
}

function applySetupUrls(signalingUrl, viewerUrl) {
  const sig = normalizeSignalingBase(signalingUrl);
  const viewer = normalizeBaseUrl(viewerUrl);
  if (!sig || !viewer) return false;
  const sigChanged = sig !== settings.signalingBaseUrl;
  settings.signalingBaseUrl = sig;
  settings.viewerBaseUrl = viewer;
  persist();
  if (sigChanged && host.active) {
    showToast('Новый адрес сервера сигнализации начнёт действовать со следующей трансляции.', 'info', 5000);
    host.rebuildInvite && host.rebuildInvite();
  }
  return true;
}

async function runAppSetup() {
  if (appSetupBusy) return;
  el.settingsError.hidden = true;
  el.settingsError.textContent = '';
  if (!isTauri()) {
    el.settingsError.textContent = 'Автоматическая настройка работает только в приложении Кадр (не в браузере).';
    el.settingsError.hidden = false;
    return;
  }
  const token = el.setCfToken.value.trim();
  const accountId = el.setCfAccount.value.trim();
  const inputError = validateSetupInput(token, accountId);
  if (inputError) {
    el.settingsError.textContent = inputError;
    el.settingsError.hidden = false;
    return;
  }

  setupStatusReset();
  setCheckResult('', '');
  setAppSetupBusy(true);
  try {
    const result = await runCloudflareSetup({
      token,
      accountId,
      repo: settingsRepo(),
      cf: (args) => cloudflareRequest(args),
      gh: (args, input) => ghRun(args, input),
      log: (text, kind) => setupStatusLine(text, kind),
      checkSignaling: checkSignalingUrl,
      checkViewer: checkViewerUrl,
      onUrls: ({ signalingUrl, viewerUrl }) => {
        el.setSignaling.value = signalingUrl;
        el.setViewer.value = viewerUrl;
      },
    });
    el.setSignaling.value = result.signalingUrl;
    el.setViewer.value = result.viewerUrl;
    applySetupUrls(result.signalingUrl, result.viewerUrl);
    el.setCfToken.value = '';
    el.setCfAccount.value = '';
    if (result.warnings.length) {
      setupStatusLine('Готово! Адреса вписаны в настройки и сохранены. Есть предупреждения — смотрите выше.', 'warn');
      showToast('Настройка завершена с предупреждениями — адреса сохранены.', 'info', 6000);
    } else {
      setupStatusLine('Готово! Адреса вписаны в настройки и сохранены.', 'ok');
      showToast('Cloudflare и GitHub настроены — адреса сохранены.', 'ok', 6000);
    }
  } catch (e) {
    const message = e && e.message ? e.message : String(e || 'неизвестная ошибка');
    setupStatusLine(message, 'error');
    const hints = e && Array.isArray(e.hints) ? e.hints : [];
    for (const hint of hints) setupStatusLine(hint, 'hint');
    el.settingsSetupStatus.className = 'setup-status error';
    el.settingsSetupStatus.scrollTop = el.settingsSetupStatus.scrollHeight;
  } finally {
    setAppSetupBusy(false);
  }
}

/* ------------------------- Проверка обновлений ------------------------- */

function compareVersions(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10));
  const pb = String(b || '').replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

async function checkForUpdates() {
  if (updateBusy) return;
  if (pendingUpdateUrl) {
    const url = pendingUpdateUrl;
    const ok = await openUrl(url);
    if (!ok) showToast('Не удалось открыть браузер. Страница релиза: ' + url, 'error', 8000);
    return;
  }
  const repo = cleanBuildValue(BUILD_CONFIG.repo) || 'mlotov/kadr2';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return;
  updateBusy = true;
  el.btnCheckUpdate.disabled = true;
  el.updateStatus.hidden = false;
  el.updateStatus.textContent = 'Проверяем обновления…';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let res;
    try {
      res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { accept: 'application/vnd.github+json' },
        signal: ctrl.signal,
        cache: 'no-store',
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 404) {
      el.updateStatus.textContent = 'Опубликованных релизов пока нет.';
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const latest = String(data && data.tag_name ? data.tag_name : '').replace(/^v/i, '');
    const url = data && typeof data.html_url === 'string' && /^https:\/\/github\.com\//.test(data.html_url) ? data.html_url : '';
    if (!latest) {
      el.updateStatus.textContent = 'Не удалось определить версию релиза.';
      return;
    }
    if (!currentVersion) {
      el.updateStatus.textContent = `Последний релиз: ${latest}.`;
      return;
    }
    if (compareVersions(latest, currentVersion) > 0) {
      el.updateStatus.textContent = `Доступна версия ${latest}.`;
      el.btnCheckUpdate.textContent = `Скачать ${latest}`;
      if (url) pendingUpdateUrl = url;
    } else {
      el.updateStatus.textContent = `Установлена последняя версия (${currentVersion}).`;
    }
  } catch (err) {
    const aborted = err && err.name === 'AbortError';
    el.updateStatus.textContent = aborted ? 'Сервер обновлений не ответил.' : 'Не удалось проверить обновления.';
  } finally {
    updateBusy = false;
    el.btnCheckUpdate.disabled = false;
  }
}

/* ------------------------- Режим «Смотреть» (WatchSession) ------------------------- */

const watch = new WatchSession({
  emit: (type) => { if (type === 'watch') renderWatch(); },
});

function peerStateLabel(st) {
  switch (st) {
    case 'new': return 'новое';
    case 'connecting': return 'соединяется…';
    case 'connected': return 'подключено';
    case 'disconnected': return 'связь прервалась';
    case 'failed': return 'ошибка';
    case 'closed': return 'закрыто';
    default: return st || '—';
  }
}

function renderWatch() {
  const v = watch.getView();
  const show = v.active || v.state === 'ended';
  if (!show) {
    if (!el.watchScreen.hidden) el.watchScreen.hidden = true;
    return;
  }
  el.watchScreen.hidden = false;

  el.watchTitle.textContent = v.room && v.room.name
    ? `${v.room.name} · ${v.room.id}`
    : 'Просмотр трансляции';

  const stateTexts = {
    connecting: 'Подключение…',
    waiting: 'Ожидаем видео…',
    connected: 'В эфире',
    reconnecting: 'Переподключение…',
    ended: 'Завершено',
    idle: '',
  };
  const stateKinds = {
    connecting: 'work', waiting: 'work', connected: 'ok', reconnecting: 'work', ended: 'idle', idle: 'idle',
  };
  el.watchState.textContent = stateTexts[v.state] || v.state;
  el.watchState.dataset.kind = stateKinds[v.state] || 'idle';

  const waiting = v.paused || v.state === 'connecting' || v.state === 'waiting' || v.state === 'reconnecting';
  el.watchPlaceholder.hidden = !waiting;
  if (waiting) {
    el.watchPlaceholderText.textContent = v.paused
      ? 'Трансляция на паузе. Ведущий скоро продолжит.'
      : v.state === 'waiting'
        ? 'Ожидаем, пока отправитель начнёт передачу…'
        : v.state === 'reconnecting'
          ? 'Восстанавливаем соединение…'
          : 'Подключаемся к отправителю…';
  }
  if (v.paused) {
    el.watchState.textContent = 'Пауза';
    el.watchState.dataset.kind = 'idle';
  }

  el.watchUnmute.hidden = !(v.state === 'connected' && v.needUnmute && v.muted);

  const hasResult = !!v.result;
  el.watchResult.hidden = !hasResult;
  if (hasResult) {
    el.watchResultTitle.textContent = v.result.title || 'Просмотр завершён';
    el.watchResultText.textContent = v.result.text || '';
    el.watchRetry.hidden = !lastWatchLink;
  }

  if (v.lastError && !hasResult) {
    el.watchError.textContent = v.lastError;
    el.watchError.hidden = false;
  } else {
    el.watchError.hidden = true;
  }

  el.watchMute.dataset.muted = v.muted ? '1' : '0';
  el.watchMute.textContent = v.muted ? '🔇' : '🔊';
  el.watchMute.title = v.muted ? 'Включить звук' : 'Выключить звук';
  el.watchMute.setAttribute('aria-label', el.watchMute.title);
  if (document.activeElement !== el.watchVolume) el.watchVolume.value = String(v.volume);

  el.watchQuality.textContent = v.quality
    ? `${v.quality.label} (${v.quality.manual ? 'вручную' : 'авто'})`
    : '—';
  el.watchPeerState.textContent = peerStateLabel(v.peerState);
  const s = v.statsLine;
  el.watchResolution.textContent = s ? s.resolution : '—';
  el.watchFps.textContent = s ? s.fps + ' к/с' : '—';
  el.watchBitrate.textContent = s ? s.bitrate : '—';
  el.watchRtt.textContent = s ? s.rtt : '—';
  el.watchJitter.textContent = s ? s.jitter : '—';
  el.watchLoss.textContent = s ? s.loss : '—';
  el.watchCodec.textContent = s ? s.codec : '—';
  el.watchPath.textContent = s ? s.path : '—';
}

async function joinWatch(linkText) {
  const text = String(linkText || '').trim();
  el.watchJoinError.hidden = true;
  el.watchJoinError.textContent = '';
  if (!text) {
    el.watchJoinError.textContent = 'Вставьте ссылку-приглашение.';
    el.watchJoinError.hidden = false;
    return;
  }
  lastWatchLink = text;
  watch.attachVideo(el.watchVideo);
  const res = await watch.join(text, settings);
  if (!res || !res.ok) {
    const message = (res && res.error) || 'Не удалось начать просмотр.';
    el.watchJoinError.textContent = message;
    el.watchJoinError.hidden = false;
  }
}

function leaveWatch() {
  watch.leave(true);
  el.watchScreen.hidden = true;
  if (document.fullscreenElement) {
    try { document.exitFullscreen().catch(() => {}); } catch { /* уже */ }
  }
}

async function toggleWatchFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await el.watchScreen.requestFullscreen();
  } catch { /* полноэкранный режим недоступен */ }
}

/* ------------------------- Привязка событий ------------------------- */

function bind() {
  // Запуск и остановка трансляции.
  el.btnStart.addEventListener('click', () => {
    host.start();
    // Перепроверяем брандмауэр при каждом запуске: после обновления
    // WebView2 путь к msedgewebview2.exe меняется, и старое правило
    // перестаёт действовать.
    refreshFirewallStatus({ silent: true });
  });
  if (el.btnStartRetry) {
    el.btnStartRetry.addEventListener('click', () => {
      host.start();
      refreshFirewallStatus({ silent: true });
    });
  }
  el.btnStop.addEventListener('click', () => { host.stop('user'); });
  if (el.btnPause) {
    el.btnPause.addEventListener('click', async () => {
      if (!host.active) return;
      await host.setPaused(!host.paused);
      renderLivePreview(host.active, host.paused);
    });
  }
  el.btnFirewallAllow.addEventListener('click', () => { allowFirewall(); });
  el.btnFirewallCheck.addEventListener('click', () => { refreshFirewallStatus(); });

  el.btnRefreshSources.addEventListener('click', () => { refreshSources(); });
  el.btnRefreshDevices.addEventListener('click', async () => { await refreshDevices(); showToast('Список устройств обновлён.', 'info', 2500); });
  if (el.btnSwitchSource) {
    el.btnSwitchSource.addEventListener('click', async () => {
      if (!host.active) return;
      el.btnSwitchSource.disabled = true;
      try { await host.switchSource(); } finally { el.btnSwitchSource.disabled = !host.active; }
    });
  }

  el.btnOpenSettings.addEventListener('click', openSettings);
  el.btnSettingsCancel.addEventListener('click', closeSettings);
  el.settingsForm.addEventListener('submit', (e) => { e.preventDefault(); saveSettingsFromDialog(); });
  el.settingsDialog.addEventListener('click', (e) => { if (e.target === el.settingsDialog) closeSettings(); });
  el.btnHelpToken.addEventListener('click', () => { openHelpPage(settingsHelpUrls().token); });
  el.btnHelpAccount.addEventListener('click', () => { openHelpPage(settingsHelpUrls().account); });
  el.btnHelpSecrets.addEventListener('click', () => { openHelpPage(settingsHelpUrls().secrets); });
  el.btnHelpVariables.addEventListener('click', () => { openHelpPage(settingsHelpUrls().variables); });
  el.btnHelpReadme.addEventListener('click', () => { openHelpPage(settingsHelpUrls().readme); });
  el.btnHelpGh.addEventListener('click', () => { openHelpPage(settingsHelpUrls().gh); });
  el.btnCheckConnection.addEventListener('click', () => { checkConnectionFromDialog(); });
  el.btnAppSetup.addEventListener('click', () => { runAppSetup(); });
  el.settingsDialog.addEventListener('cancel', (e) => { if (appSetupBusy) e.preventDefault(); });

  el.btnCheckUpdate.addEventListener('click', () => { checkForUpdates(); });

  // Параметры.
  el.roomName.addEventListener('input', () => {
    settings.roomName = el.roomName.value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 48);
    persist();
  });
  el.roomName.addEventListener('change', () => {
    if (host.active) host.setRoomName(settings.roomName);
  });
  el.preset.addEventListener('change', () => { applyPreset(el.preset.value); });
  el.qualityMode.addEventListener('change', () => {
    settings.qualityMode = el.qualityMode.value === 'fixed' ? 'fixed' : 'auto';
    markCustomPreset();
    persist();
    if (host.active) host.setQualityMode(settings.qualityMode);
  });
  el.quality.addEventListener('change', () => {
    const h = Number(el.quality.value);
    if (!RESOLUTIONS.some((r) => r.height === h)) return;
    settings.qualityHeight = h;
    markCustomPreset();
    persist();
    if (host.active) host.setQuality(h);
  });
  el.fpsCap.addEventListener('change', async () => {
    const f = Number(el.fpsCap.value);
    if (!ALL_FPS_OPTIONS.includes(f)) return;
    if (EXPERIMENTAL_FPS_OPTIONS.includes(f) && !fpsAvailable(f, { refreshHz: fpsRefreshHz, sourceFps: fpsRefreshHz })) {
      showToast('Ваш экран или захват не подтверждает эту частоту кадров. Оставлено прежнее значение.', 'info', 4000);
      el.fpsCap.value = String(settings.fpsCap);
      return;
    }
    settings.fpsCap = f;
    markCustomPreset();
    persist();
    if (host.active) {
      const res = await host.setFpsCap(f);
      // Браузер не дал выбранный предел — показываем фактическое значение.
      if (res && res.ok === false && res.fps) {
        el.fpsCap.value = String(res.fps);
        settings.fpsCap = res.fps;
        persist();
      }
    }
  });
  el.contentHint.addEventListener('change', () => {
    settings.contentHint = ['detail', 'balanced', 'motion'].includes(el.contentHint.value) ? el.contentHint.value : 'detail';
    markCustomPreset();
    persist();
    if (host.active) host.setContentHint(settings.contentHint);
  });
  if (el.videoCodec) {
    el.videoCodec.addEventListener('change', () => {
      settings.videoCodec = normalizeCodecChoice(el.videoCodec.value);
      markCustomPreset();
      persist();
      if (host.active) {
        const res = host.setVideoCodec(settings.videoCodec);
        showToast(
          res && res.ok === false
            ? res.note
            : `Кодек «${codecChoiceLabel(settings.videoCodec)}» применяется к новым подключениям.`,
          'info', 3500,
        );
      }
    });
  }
  el.maxBitrate.addEventListener('change', () => {
    const v = Math.max(0, Math.min(100, Number(el.maxBitrate.value) || 0));
    settings.maxBitrate = mbpsToBps(v);
    el.maxBitrate.value = String(bpsToMbps(settings.maxBitrate));
    markCustomPreset();
    persist();
    if (host.active) host.setMaxBitrate(settings.maxBitrate);
  });
  el.allowViewerQuality.addEventListener('change', () => {
    settings.allowViewerQuality = el.allowViewerQuality.checked;
    persist();
    if (host.active) host.setAllowViewerQuality(settings.allowViewerQuality);
  });
  el.maxViewers.addEventListener('change', () => {
    const m = Math.max(1, Math.min(4, Number(el.maxViewers.value) || 2));
    settings.maxViewers = m;
    persist();
    if (host.active) host.setMaxViewers(m);
  });
  el.micEnabled.addEventListener('change', () => {
    settings.micEnabled = el.micEnabled.checked;
    persist();
    syncMicControls();
    if (host.active) {
      host.setMicEnabled(settings.micEnabled).then((res) => {
        if (res && res.ok === false && res.error !== 'cancelled') {
          settings.micEnabled = false;
          el.micEnabled.checked = false;
          persist();
          syncMicControls();
        }
      });
    }
  });
  el.micDevice.addEventListener('change', () => {
    settings.micDeviceId = el.micDevice.value || '';
    persist();
    if (host.active && settings.micEnabled) host.setMicEnabled(true);
  });
  const onMicProcessing = () => {
    settings.noiseSuppression = el.noiseSuppression.checked;
    settings.echoCancellation = el.echoCancellation.checked;
    settings.autoGainControl = el.autoGainControl.checked;
    persist();
    if (host.active) {
      host.setMicProcessing({
        noiseSuppression: settings.noiseSuppression,
        echoCancellation: settings.echoCancellation,
        autoGainControl: settings.autoGainControl,
      });
    }
  };
  el.noiseSuppression.addEventListener('change', onMicProcessing);
  el.echoCancellation.addEventListener('change', onMicProcessing);
  el.autoGainControl.addEventListener('change', onMicProcessing);
  el.micVolume.addEventListener('input', () => {
    settings.micVolume = Math.max(0, Math.min(1, Number(el.micVolume.value)));
    if (host.active) host.setMicVolume(settings.micVolume);
    persist();
  });
  el.micMute.addEventListener('change', () => {
    settings.micMuted = el.micMute.checked;
    if (host.active) host.setMicMuted(settings.micMuted);
    persist();
    renderMicMixer();
  });
  el.screenAudioVolume.addEventListener('input', () => {
    settings.screenAudioVolume = Math.max(0, Math.min(1, Number(el.screenAudioVolume.value)));
    if (host.active) host.setScreenAudioVolume(settings.screenAudioVolume);
    persist();
  });
  el.screenAudioVolume.addEventListener('change', () => renderScreenAudioMixer());
  el.screenAudioMute.addEventListener('change', () => {
    settings.screenAudioMuted = el.screenAudioMute.checked;
    if (host.active) host.setScreenAudioMuted(settings.screenAudioMuted);
    persist();
    renderScreenAudioMixer();
  });
  el.screenAudioMode.addEventListener('change', () => {
    const want = el.screenAudioMode.value === 'system';
    settings.systemAudio = want;
    persist();
    if (host.active) {
      host.setSystemAudio(want).then((res) => {
        // Не удалось включить (нет поддержки Windows или ошибка активации) —
        // возвращаем выбор и показываем причину.
        if (res && res.ok === false) {
          settings.systemAudio = !want;
          el.screenAudioMode.value = want ? 'off' : 'system';
          persist();
          showToast(res.error || 'Не удалось включить звук экрана.', 'error', 6000);
        }
        renderHost();
      });
    }
  });
  el.viewerMicEnabled.addEventListener('change', () => {
    settings.viewerMicEnabled = el.viewerMicEnabled.checked;
    persist();
    if (host.active) host.setViewerMicEnabled(settings.viewerMicEnabled);
  });

  // Приглашение.
  el.btnCopyInvite.addEventListener('click', async () => {
    const ok = await copyText(el.inviteLink.value, el.inviteLink);
    if (ok) showToast('Ссылка скопирована. Отправьте её зрителю.', 'ok', 3000);
    else showToast('Не удалось скопировать автоматически — выделите ссылку в поле и нажмите Ctrl+C.', 'error', 6000);
  });
  el.inviteLink.addEventListener('focus', () => { try { el.inviteLink.select(); } catch { /* нет */ } });
  el.btnOpenInvite.addEventListener('click', async () => {
    if (!host.inviteUrl) return;
    const ok = await openUrl(host.inviteUrl);
    if (!ok) showToast('Не удалось открыть браузер. Скопируйте ссылку и откройте её вручную.', 'error', 5000);
  });
  el.btnRotateInvite.addEventListener('click', () => { host.rotateInvite(); });
  el.btnRunDiagnostics.addEventListener('click', async () => {
    el.btnRunDiagnostics.disabled = true;
    el.btnRunDiagnostics.textContent = 'Проверяем…';
    try {
      const res = await runDiagnostics({
        signalingBaseUrl: normalizeSignalingBase(settings.signalingBaseUrl),
        viewerBaseUrl: settings.viewerBaseUrl,
        appVersion: currentVersion,
        host,
      });
      el.diagReport.hidden = false;
      el.diagReport.textContent = res.text;
      el.btnSaveDiagnostics.hidden = false;
      el.btnSaveDiagnostics.onclick = () => {
        try {
          const blob = new Blob([res.text], { type: 'text/plain;charset=utf-8' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'kadr-diagnostics.txt';
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        } catch { showToast('Не удалось сохранить отчёт', 'error'); }
      };
      showToast('Диагностика завершена', 'ok', 2500);
    } catch (e) {
      showToast('Диагностика не удалась: ' + (e && e.message ? e.message : String(e)), 'error');
    } finally {
      el.btnRunDiagnostics.disabled = false;
      el.btnRunDiagnostics.textContent = 'Диагностика Kadr';
    }
  });
  el.btnLockRoom.addEventListener('click', () => {
    const locked = host.setRoomLocked(!(host.room && host.room.locked));
    showToast(locked ? 'Комната закрыта для новых зрителей.' : 'Комната снова открыта для новых зрителей.', 'info');
  });

  // Список зрителей: делегирование для кнопок «Отключить» и голоса зрителя.
  el.viewerList.addEventListener('click', (e) => {
    const target = e.target && e.target.closest ? e.target.closest('button[data-kick], button[data-voice-mute]') : null;
    if (!target) return;
    if (target.dataset.voiceMute) {
      const id = target.dataset.voiceMute;
      const nextMuted = target.dataset.muted !== '1';
      if (id) host.setViewerVoiceMuted(id, nextMuted);
      return;
    }
    const id = target.dataset.kick;
    if (id) host.kickViewer(id);
  });
  el.viewerList.addEventListener('input', (e) => {
    const target = e.target;
    if (!target || !target.dataset || !target.dataset.voiceVolume) return;
    const label = target.parentElement && target.parentElement.querySelector('.viewer-voice-val');
    if (label) label.textContent = `${target.value}%`;
  });
  el.viewerList.addEventListener('change', (e) => {
    const target = e.target;
    if (!target || !target.dataset || !target.dataset.voiceVolume) return;
    const id = target.dataset.voiceVolume;
    if (id) host.setViewerVoiceVolume(id, Number(target.value) / 100);
  });

  // Режим «Смотреть».
  el.btnWatchJoin.addEventListener('click', () => { joinWatch(el.watchLinkInput.value); });
  el.watchLinkInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); joinWatch(el.watchLinkInput.value); }
  });
  el.btnWatchJoin.disabled = false;

  el.watchMute.addEventListener('click', () => { watch.toggleMute(); });
  el.watchVolume.addEventListener('input', () => { watch.setVolume(Number(el.watchVolume.value)); });
  el.watchFullscreen.addEventListener('click', () => { toggleWatchFullscreen(); });
  el.watchReconnect.addEventListener('click', () => {
    if (watch.active) watch.reconnectNow();
    else if (lastWatchLink) joinWatch(lastWatchLink);
  });
  el.watchUnmute.addEventListener('click', () => { watch.enableSound(); });
  el.watchLeave.addEventListener('click', leaveWatch);
  el.watchResultClose.addEventListener('click', leaveWatch);
  el.watchRetry.addEventListener('click', () => { if (lastWatchLink) joinWatch(lastWatchLink); });
  el.watchVideo.addEventListener('click', () => {
    if (watch.needUnmute && watch.muted) watch.enableSound();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) watch.onVisibilityReturn();
  });

  window.addEventListener('beforeunload', () => {
    try { watch.leave(true); } catch { /* уже */ }
    try { host.destroy(); } catch { /* уже */ }
  });
}

/* ------------------------- Старт приложения ------------------------- */

async function init() {
  initSelects();
  applySettingsToControls();
  bind();

  captureSupported = isCaptureSupported();
  if (!captureSupported) {
    el.captureWarn.textContent = 'WebView2 в этой системе не поддерживает захват экрана (getDisplayMedia). Обновите Microsoft Edge WebView2 Runtime или Windows 10/11 и перезапустите приложение.';
    el.captureWarn.hidden = false;
  }

  renderHost();
  resetDiagnostics();
  renderStartup(host.getStartupProgress());
  setHostStatus('Готово к запуску', 'idle');

  // Версия приложения (из Rust) и заголовок окна.
  try {
    const v = await appVersion(cleanBuildValue(BUILD_CONFIG.appVersion));
    if (v) {
      currentVersion = String(v);
      el.appVersion.textContent = 'v' + currentVersion;
      el.appVersion.hidden = false;
    }
  } catch { /* необязательно */ }

  // Список источников и устройств подгружаем параллельно.
  refreshSources();
  refreshDevices();
  await refreshSystemAudioSupport();
  // Проверка брандмауэра Windows (в браузере/не-Windows — не поддерживается).
  refreshFirewallStatus({ silent: true });
}

init();
