/* Чистые помощники настройки Cloudflare и GitHub.
   Используются и консольным скриптом scripts/setup-cloudflare.mjs,
   и автоматической настройкой внутри Desktop-приложения. */

export const CF_API = 'https://api.cloudflare.com/client/v4';
export const TOKEN_PAGE_URL = 'https://dash.cloudflare.com/?to=/:account/settings/profile/api-tokens';
export const WORKERS_PAGE_URL = 'https://dash.cloudflare.com/?to=/:account/workers-and-pages';
export const DEFAULT_WORKER_NAME = 'screen-share-signaling';
export const DEFAULT_PAGES_PROJECT = 'screen-share';
export const DEFAULT_REPO = 'mlotov/kadr';
export const WORKFLOW_SIGNALING = 'deploy-signaling.yml';
export const WORKFLOW_WEB = 'deploy-web.yml';
export const WORKFLOW_RELEASE = 'release.yml';

const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isAccountId(value) {
  return typeof value === 'string' && ACCOUNT_ID_RE.test(value.trim());
}

export function isValidRepo(value) {
  return typeof value === 'string' && REPO_RE.test(value.trim());
}

export function normalizeRepo(value) {
  const s = String(value || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  return isValidRepo(s) ? s : '';
}

/* Имя Worker из signaling-server/wrangler.toml. */
export function readWorkerName(tomlText) {
  const m = /^\s*name\s*=\s*"([a-z0-9-]+)"/m.exec(String(tomlText || ''));
  return m ? m[1] : DEFAULT_WORKER_NAME;
}

/* Имя проекта Pages из .github/workflows/deploy-web.yml (--project-name=...). */
export function readPagesProject(ymlText) {
  const m = /--project-name[= ]([a-z0-9-]+)/.exec(String(ymlText || ''));
  return m ? m[1] : DEFAULT_PAGES_PROJECT;
}

export function normalizeWorkerSubdomain(value) {
  let s = String(value || '').trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.workers\.dev$/i, '');
  return SUBDOMAIN_RE.test(s) ? s : '';
}

export function normalizePagesHost(value) {
  let s = String(value || '').trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!s) return '';
  if (!s.endsWith('.pages.dev')) s += '.pages.dev';
  const label = s.slice(0, -'.pages.dev'.length);
  return SUBDOMAIN_RE.test(label) ? s : '';
}

export function buildWorkerUrl(workerName, subdomain) {
  const host = normalizeWorkerSubdomain(subdomain);
  if (!host) return '';
  return `https://${workerName}.${host}.workers.dev`;
}

export function buildViewerUrl(pagesHost) {
  const host = normalizePagesHost(pagesHost);
  return host ? `https://${host}` : '';
}

export function cloudflareErrorText(res) {
  const errors = (res && Array.isArray(res.errors) && res.errors) || [];
  if (errors.length) {
    return errors
      .map((e) => `${e && e.message ? e.message : 'ошибка'}${e && e.code !== undefined ? ` (код ${e.code})` : ''}`)
      .join('; ');
  }
  if (res && res.status) return `HTTP ${res.status}`;
  return 'неизвестная ошибка';
}
