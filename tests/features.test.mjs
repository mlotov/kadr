/* Тесты новых сообщений протокола: пауза и продолжение трансляции. */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildStreamPaused, buildStreamResumed, parseControlMessage, CONTROL_TYPES,
} from '../shared/protocol/control.js';

test('пауза: сообщение собирается и разбирается', () => {
  assert.deepEqual(buildStreamPaused(), { type: 'stream-paused' });
  assert.deepEqual(
    parseControlMessage(JSON.stringify(buildStreamPaused())),
    { type: CONTROL_TYPES.STREAM_PAUSED },
  );
});

test('продолжение: сообщение собирается и разбирается', () => {
  assert.deepEqual(buildStreamResumed(), { type: 'stream-resumed' });
  assert.deepEqual(
    parseControlMessage(JSON.stringify(buildStreamResumed())),
    { type: CONTROL_TYPES.STREAM_RESUMED },
  );
});

test('пауза не ломает разбор других сообщений', () => {
  // Неизвестный тип по-прежнему отбрасывается.
  assert.equal(parseControlMessage(JSON.stringify({ type: 'pause' })), null);
  assert.equal(parseControlMessage(JSON.stringify({ type: 'stream-paused', extra: 1 })).type, 'stream-paused');
  assert.equal(parseControlMessage(''), null);
  assert.equal(parseControlMessage('{}'), null);
});
