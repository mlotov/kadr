import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PRESETS, presetSettings, matchPreset, isPresetId,
} from '../shared/video/presets.js';
import { normalizeProfile, FPS_OPTIONS, RESOLUTIONS } from '../shared/constants/index.js';

test('профили: каждый готовый профиль меняет реальные параметры', () => {
  for (const p of PRESETS) {
    if (p.id === 'custom') {
      assert.equal(presetSettings('custom'), null);
      continue;
    }
    const s = presetSettings(p.id);
    assert.ok(s, p.id);
    assert.ok(RESOLUTIONS.some((r) => r.height === s.qualityHeight), p.id + ': разрешение');
    assert.ok(FPS_OPTIONS.includes(s.fpsCap), p.id + ': FPS');
    assert.ok(['detail', 'balanced', 'motion'].includes(s.contentHint), p.id + ': contentHint');
    assert.ok(s.maxBitrate >= 0, p.id + ': битрейт');
    // Профиль должен проходить проверку протокола.
    const prof = normalizeProfile({ height: s.qualityHeight, fps: s.fpsCap, bitrate: s.maxBitrate || undefined });
    assert.ok(prof, p.id + ': normalizeProfile');
  }
});

test('профили: игры дают 60 к/с и motion, экономный — 720p', () => {
  assert.equal(presetSettings('games').fpsCap, 60);
  assert.equal(presetSettings('games').contentHint, 'motion');
  assert.equal(presetSettings('economy').qualityHeight, 720);
  assert.ok(presetSettings('economy').maxBitrate < presetSettings('cinema').maxBitrate);
  assert.ok(presetSettings('lan').maxBitrate > presetSettings('auto').maxBitrate);
});

test('профили: matchPreset находит профиль и иначе даёт custom', () => {
  const games = presetSettings('games');
  assert.equal(matchPreset(games), 'games');
  assert.equal(matchPreset({ ...games, fpsCap: 24 }), 'custom');
  assert.equal(isPresetId('lan'), true);
  assert.equal(isPresetId('unknown'), false);
  assert.equal(presetSettings('unknown'), null);
});
