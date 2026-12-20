/* Аудиомикшер микрофона без браузера: проверяем безопасный отказ и настройки. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { defaultSettings, normalizeStoredSettings, serializeSettings } from '../shared/settings/desktop-settings.js';

/* Импорты Desktop указывают на ../shared, как в собранном dist/. */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL && context.parentURL.includes('/desktop/src/') && specifier.startsWith('../shared/')) {
      const mapped = new URL(specifier, context.parentURL).href.replace('/desktop/shared/', '/shared/');
      return nextResolve(mapped, context);
    }
    return nextResolve(specifier, context);
  },
});

const { MicMixer } = await import('../desktop/src/mic-mixer.js');

test('микшер микрофона: без Web Audio mount возвращает null и не падает', async () => {
  assert.equal(typeof globalThis.AudioContext, 'undefined');
  const mixer = new MicMixer();
  const out = await mixer.mount({ getAudioTracks: () => [] }, { volume: 0.5, muted: true });
  assert.equal(out, null);
  assert.deepEqual(mixer.levels(), { levelDb: -120, rmsDb: -120, clipping: false });
  mixer.setVolume(0.2);
  mixer.setMuted(true);
  mixer.destroy();
  mixer.destroy();
});

test('настройки: громкость и mute микрофона и звука экрана сохраняются с ограничениями', () => {
  const base = defaultSettings({});
  assert.equal(base.micVolume, 1);
  assert.equal(base.micMuted, false);
  const s = normalizeStoredSettings({ micVolume: 0.4, micMuted: true, screenAudioVolume: 0.3, screenAudioMuted: true }, base);
  assert.equal(s.micVolume, 0.4);
  assert.equal(s.micMuted, true);
  assert.equal(s.screenAudioVolume, 0.3);
  assert.equal(s.screenAudioMuted, true);
  assert.equal(normalizeStoredSettings({ micVolume: 5 }, base).micVolume, 1);
  assert.equal(normalizeStoredSettings({ micVolume: -2 }, base).micVolume, 0);
  const raw = serializeSettings(s);
  assert.equal(raw.micVolume, 0.4);
  assert.equal(raw.micMuted, true);
  assert.equal(raw.screenAudioVolume, 0.3);
  assert.equal(raw.screenAudioMuted, true);
});
