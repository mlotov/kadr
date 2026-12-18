/* Управляющие сообщения DataChannel между отправителем и зрителем.
   Используются и Desktop, и Web Viewer. Всё, что пришло не по схеме,
   отбрасывается: размер, тип, лишние поля. */

import { LIMITS } from '../constants/index.js';

export const CONTROL_TYPES = Object.freeze({
  QUALITY: 'quality',
  QUALITY_APPLIED: 'quality-applied',
  QUALITY_FAILED: 'quality-failed',
  STREAM_ENDED: 'stream-ended',
  HELLO: 'hello',
  STATS: 'stats',
});

export function buildQualityRequest(height) {
  return { type: CONTROL_TYPES.QUALITY, height };
}

export function buildQualityApplied(height, label) {
  return { type: CONTROL_TYPES.QUALITY_APPLIED, height, label: String(label || '') };
}

export function buildQualityFailed(height, label) {
  return { type: CONTROL_TYPES.QUALITY_FAILED, height, label: String(label || '') };
}

export function buildStreamEnded() {
  return { type: CONTROL_TYPES.STREAM_ENDED };
}

export function buildHello(role, version) {
  return { type: CONTROL_TYPES.HELLO, role: role === 'host' ? 'host' : 'viewer', version: Number(version) || 0 };
}

/* Разбор входящего сообщения DataChannel. data — строка (может прийти
   и ArrayBuffer, но мы всегда шлём JSON-текст). */
export function parseControlMessage(data) {
  if (typeof data !== 'string' || data.length === 0 || data.length > LIMITS.maxControlBytes) return null;
  let msg;
  try { msg = JSON.parse(data); } catch { return null; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return null;
  switch (msg.type) {
    case CONTROL_TYPES.QUALITY: {
      if (typeof msg.height !== 'number' || !Number.isFinite(msg.height)) return null;
      return { type: CONTROL_TYPES.QUALITY, height: msg.height };
    }
    case CONTROL_TYPES.QUALITY_APPLIED:
    case CONTROL_TYPES.QUALITY_FAILED: {
      const height = Number(msg.height);
      if (!Number.isFinite(height)) return null;
      return { type: msg.type, height, label: String(msg.label || '').slice(0, 16) };
    }
    case CONTROL_TYPES.STREAM_ENDED:
      return { type: CONTROL_TYPES.STREAM_ENDED };
    case CONTROL_TYPES.HELLO: {
      const role = msg.role === 'host' ? 'host' : 'viewer';
      return { type: CONTROL_TYPES.HELLO, role, version: Number(msg.version) || 0 };
    }
    case CONTROL_TYPES.STATS:
      if (typeof msg.bitrate !== 'number' || typeof msg.fps !== 'number') return null;
      return {
        type: CONTROL_TYPES.STATS,
        bitrate: Math.max(0, msg.bitrate),
        fps: Math.max(0, msg.fps),
        rtt: Number(msg.rtt) || 0,
        loss: Number(msg.loss) || 0,
      };
    default:
      return null;
  }
}
