/* Диагностика Kadr: сбор проверок в отчёт.

   Отчёт НЕ содержит секретов: токенов комнат, полных URL приглашений,
   паролей и персональных данных. Всё, что похоже на секрет, вырезается. */

export const DIAG_VERSION = 1;

/* Вырезает секреты из строки: приглашения вида /j/CODE#TOKEN, токены
   в query/hash, длинные base64url-строки. */
export function redactSecrets(text) {
  let s = String(text || '');
  // Приглашение: /j/КОД#СЕКРЕТ → /j/КОД#***
  s = s.replace(/(\/j\/[A-Z0-9]{6})#[A-Za-z0-9_-]+/gi, '$1#***');
  // ?t=... / ?token=... / token=... / invite=...
  s = s.replace(/([?&\s]?(?:t|token|invite|inviteToken|accessToken|key|secret)=)[^&\s]+/gi, '$1***');
  // Длинные base64url-токены (24+ символов).
  s = s.replace(/\b[A-Za-z0-9_-]{24,}\b/g, '***');
  return s;
}

/* Одна проверка: { id, title, status: 'ok'|'warn'|'fail'|'skip', detail } */
export function makeCheck(id, title, status, detail = '') {
  return { id, title, status, detail: redactSecrets(detail) };
}

/* Итоговый вердикт по списку проверок. */
export function summarizeChecks(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const count = (s) => list.filter((c) => c.status === s).length;
  return {
    total: list.length,
    ok: count('ok'),
    warn: count('warn'),
    fail: count('fail'),
    skip: count('skip'),
    verdict: count('fail') > 0 ? 'fail' : (count('warn') > 0 ? 'warn' : 'ok'),
  };
}

/* Текстовый отчёт (TXT). */
export function formatReportText(report) {
  const r = report || {};
  const lines = [];
  lines.push('Диагностика Kadr');
  lines.push('Версия отчёта: ' + (r.version || DIAG_VERSION));
  lines.push('Время: ' + (r.time || ''));
  lines.push('Платформа: ' + (r.platform || ''));
  lines.push('Версия приложения: ' + (r.appVersion || ''));
  lines.push('');
  lines.push('Итог: ' + (r.summary ? r.summary.verdict : '—'));
  lines.push('');
  for (const c of (r.checks || [])) {
    const mark = c.status === 'ok' ? '[OK]' : c.status === 'warn' ? '[WARN]' : c.status === 'skip' ? '[SKIP]' : '[FAIL]';
    lines.push(`${mark} ${c.title}${c.detail ? ': ' + c.detail : ''}`);
  }
  return redactSecrets(lines.join('\n'));
}

export function formatReportJson(report) {
  const r = report || {};
  return JSON.stringify({
    version: r.version || DIAG_VERSION,
    time: r.time || '',
    platform: r.platform || '',
    appVersion: r.appVersion || '',
    summary: r.summary || summarizeChecks(r.checks),
    checks: (r.checks || []).map((c) => ({
      id: c.id, title: c.title, status: c.status, detail: redactSecrets(c.detail || ''),
    })),
  }, null, 2);
}

/* Сборка отчёта из результатов проверок. */
export function buildReport({ checks, platform = '', appVersion = '', time = '' } = {}) {
  const list = (checks || []).map((c) => ({ ...c, detail: redactSecrets(c.detail || '') }));
  return {
    version: DIAG_VERSION,
    time: time || new Date().toISOString(),
    platform,
    appVersion,
    summary: summarizeChecks(list),
    checks: list,
  };
}
