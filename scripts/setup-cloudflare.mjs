#!/usr/bin/env node
/* Автоматическая настройка Cloudflare и GitHub для Screen Share.
 *
 * Что делает скрипт:
 *   1. Проверяет API-токен Cloudflare и сам определяет Account ID.
 *   2. Создаёт проект Cloudflare Pages (если его ещё нет).
 *   3. Вычисляет адреса Worker сигнализации и сайта просмотра.
 *   4. Записывает секреты и переменные в GitHub через `gh` CLI.
 *   5. Запускает deploy-signaling.yml и deploy-web.yml, ждёт окончания
 *      и проверяет, что сервер и сайт отвечают.
 *   6. По желанию пересобирает установщик в GitHub Releases с адресами
 *      по умолчанию (workflow release.yml).
 *
 * Сам API-токен Cloudflare автоматически создать нельзя: Cloudflare требует
 * входа в аккаунт и подтверждения в браузере. Всё остальное скрипт делает сам.
 * Токен не сохраняется на диск и передаётся только в GitHub Secrets.
 *
 * Запуск: npm run setup:cloudflare (или setup-cloudflare.cmd в Windows).
 */

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SetupError extends Error {
  constructor(message, hints = []) {
    super(message);
    this.name = 'SetupError';
    this.hints = hints.filter(Boolean);
  }
}

/* ------------------------- Чистые помощники (покрыты тестами) ------------------------- */

export function parseArgs(argv) {
  const out = {
    help: false,
    token: '',
    account: '',
    repo: '',
    noBrowser: false,
    skipRelease: false,
    release: false,
    yes: false,
  };
  const valueFlags = new Map([
    ['--token', 'token'],
    ['--account', 'account'],
    ['--repo', 'repo'],
  ]);
  const boolFlags = new Map([
    ['--no-browser', 'noBrowser'],
    ['--skip-release', 'skipRelease'],
    ['--release', 'release'],
    ['--yes', 'yes'],
    ['-y', 'yes'],
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (boolFlags.has(arg)) { out[boolFlags.get(arg)] = true; continue; }
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (valueFlags.has(name)) {
      const key = valueFlags.get(name);
      out[key] = eq > 0 ? arg.slice(eq + 1) : String(argv[++i] ?? '');
    }
  }
  return out;
}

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

/* ------------------------- Ввод-вывод и подсказки ------------------------- */

class Ui {
  constructor(opts) {
    this.opts = opts;
    this.rl = null;
    this.interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  }

  say(text = '') { process.stdout.write(String(text) + '\n'); }
  step(n, total, title) { this.say(''); this.say(`[${n}/${total}] ${title}`); }
  info(text) { this.say('  ' + text); }
  ok(text) { this.say('  OK  ' + text); }
  warn(text) { this.say('  !   ' + text); }

  getRl() {
    if (!this.rl) {
      this.rl = createInterface({ input: process.stdin, output: process.stdout, terminal: this.interactive });
    }
    return this.rl;
  }

  closeRl() {
    if (this.rl) {
      try { this.rl.close(); } catch { /* уже закрыт */ }
      this.rl = null;
    }
  }

  async ask(question) {
    if (!this.interactive) return '';
    const answer = await this.getRl().question(question);
    return String(answer || '').trim();
  }

  async confirm(question, defaultValue = true) {
    if (!this.interactive) return defaultValue;
    const hint = defaultValue ? ' [Д/н] ' : ' [д/Н] ';
    const answer = (await this.ask(question + hint)).toLowerCase();
    if (!answer) return defaultValue;
    return ['д', 'да', 'y', 'yes', '1'].includes(answer);
  }

  /* Скрытый ввод (токен не отображается на экране). */
  async askHidden(question) {
    if (!this.interactive) {
      throw new SetupError('Нет интерактивного терминала для ввода токена.', [
        'Передайте токен параметром --token или переменной окружения CLOUDFLARE_API_TOKEN.',
      ]);
    }
    this.closeRl();
    const stdin = process.stdin;
    const stdout = process.stdout;
    const wasRaw = typeof stdin.isRaw === 'boolean' ? stdin.isRaw : false;
    return await new Promise((resolve, reject) => {
      let buffer = '';
      let done = false;
      stdout.write(question);
      const cleanup = () => {
        stdin.removeListener('data', onData);
        try { stdin.setRawMode(wasRaw); } catch { /* не TTY */ }
        stdin.pause();
      };
      const finish = (value) => {
        if (done) return;
        done = true;
        cleanup();
        stdout.write('\n');
        resolve(value);
      };
      const onData = (chunk) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (const ch of text) {
          if (done) return;
          if (ch === '\u0003') { // Ctrl+C
            done = true;
            cleanup();
            stdout.write('\n');
            reject(new SetupError('Отменено пользователем.'));
            return;
          }
          if (ch === '\r' || ch === '\n') { finish(buffer.trim()); return; }
          if (ch === '\u007f' || ch === '\b') {
            if (buffer.length) {
              buffer = buffer.slice(0, -1);
              stdout.write('\b \b');
            }
            continue;
          }
          if (ch < ' ') continue; // прочие управляющие символы игнорируем
          buffer += ch;
          stdout.write('*');
        }
      };
      try {
        stdin.setRawMode(true);
      } catch (e) {
        reject(new SetupError('Не удалось включить скрытый ввод: ' + e.message));
        return;
      }
      stdin.resume();
      stdin.setEncoding('utf8');
      stdin.on('data', onData);
    });
  }
}

function openBrowser(url) {
  try {
    const platform = process.platform;
    const cmd = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open';
    const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* браузер не обязателен */ }
}

/* ------------------------- GitHub CLI ------------------------- */

function runGh(args, { input, timeout = 120000 } = {}) {
  const res = spawnSync('gh', args, {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    if (res.error.code === 'ENOENT') {
      throw new SetupError('Не найден GitHub CLI (gh).', [
        'Установите GitHub CLI: https://cli.github.com/ (Windows: winget install --id GitHub.cli).',
        'Затем выполните: gh auth login — и повторите настройку.',
      ]);
    }
    throw new SetupError('Не удалось запустить gh: ' + res.error.message);
  }
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function ghFailureText(res) {
  return res.stderr || res.stdout || (res.status !== null ? `код выхода ${res.status}` : 'неизвестная ошибка');
}

function resolveRepo(opts, ui) {
  const fromEnv = normalizeRepo(process.env.GITHUB_REPOSITORY || '');
  const explicit = normalizeRepo(opts.repo || '') || fromEnv;
  if (opts.repo && !normalizeRepo(opts.repo)) {
    throw new SetupError(`Неверный формат репозитория: ${opts.repo}`, ['Ожидается owner/name, например mlotov/kadr.']);
  }
  if (explicit) return explicit;
  const auth = runGh(['auth', 'status']);
  if (!auth.ok) {
    throw new SetupError('GitHub CLI (gh) не авторизован.', [
      'Выполните: gh auth login',
      'Нужны права на запись секретов и переменных репозитория (у администратора репозитория они есть).',
    ]);
  }
  const view = runGh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
  const detected = view.ok ? normalizeRepo(view.stdout) : '';
  return detected || DEFAULT_REPO;
}

function ghSetSecret(repo, name, value) {
  const res = runGh(['secret', 'set', name, '--repo', repo], { input: String(value) });
  if (!res.ok) {
    throw new SetupError(`Не удалось записать секрет ${name} в GitHub: ${ghFailureText(res)}`, [
      `Проверьте, что вы администратор репозитория ${repo} и что gh авторизован.`,
    ]);
  }
}

function ghSetVariable(repo, name, value) {
  const res = runGh(['variable', 'set', name, '--repo', repo, '--body', String(value)]);
  if (!res.ok) {
    throw new SetupError(`Не удалось записать переменную ${name} в GitHub: ${ghFailureText(res)}`, [
      `Проверьте, что вы администратор репозитория ${repo} и что gh авторизован.`,
    ]);
  }
}

function ghDispatchWorkflow(repo, workflowFile, inputs = {}) {
  const args = ['workflow', 'run', workflowFile, '--repo', repo, '--ref', 'main'];
  for (const [key, value] of Object.entries(inputs || {})) args.push('-f', `${key}=${value}`);
  const res = runGh(args, { timeout: 60000 });
  if (!res.ok) {
    throw new SetupError(`Не удалось запустить workflow ${workflowFile}: ${ghFailureText(res)}`, [
      `Проверьте, что workflow есть в ветке main репозитория ${repo}.`,
      'Если ошибка связана с правами, переавторизуйте gh: gh auth refresh -s repo,workflow',
    ]);
  }
}

function ghListWorkflowRuns(repo, workflowFile) {
  const res = runGh([
    'run', 'list',
    '--repo', repo,
    '--workflow', workflowFile,
    '--event', 'workflow_dispatch',
    '--limit', '10',
    '--json', 'databaseId,status,conclusion,url',
  ]);
  if (!res.ok) return [];
  try {
    const list = JSON.parse(res.stdout || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function ghRunIds(repo, workflowFile) {
  return new Set(ghListWorkflowRuns(repo, workflowFile).map((r) => r.databaseId));
}

async function waitForWorkflowRun(repo, workflowFile, knownIds, { timeoutMs = 20 * 60 * 1000, pollMs = 6000, label = workflowFile } = {}) {
  let run = null;
  for (let i = 0; i < 25 && !run; i++) {
    const list = ghListWorkflowRuns(repo, workflowFile);
    // Новый запуск — тот, которого не было до dispatch (не зависим от часов компьютера).
    run = list.find((r) => !knownIds.has(r.databaseId)) || null;
    if (!run) await sleep(2500);
  }
  if (!run) {
    throw new SetupError(`Запуск ${label} не появился в GitHub Actions.`, [
      `Откройте https://github.com/${repo}/actions и проверьте вкладку Actions.`,
    ]);
  }

  let lastKey = '';
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const res = runGh(['run', 'view', String(run.databaseId), '--repo', repo, '--json', 'status,conclusion,url']);
    let info = null;
    if (res.ok) {
      try { info = JSON.parse(res.stdout); } catch { info = null; }
    }
    if (info) {
      const key = `${info.status}/${info.conclusion || ''}`;
      if (key !== lastKey) {
        lastKey = key;
        const text = info.status === 'completed'
          ? (info.conclusion === 'success' ? 'завершён успешно' : `завершён: ${info.conclusion}`)
          : (info.status === 'in_progress' ? 'выполняется…' : 'в очереди…');
        process.stdout.write(`  ${label}: ${text}\n`);
      }
      if (info.status === 'completed') {
        if (info.conclusion === 'success') return { ...run, url: info.url || run.url };
        const logs = runGh(['run', 'view', String(run.databaseId), '--repo', repo, '--log-failed'], { timeout: 60000 });
        const tail = logs.ok ? logs.stdout.split(/\r?\n/).filter(Boolean).slice(-12) : [];
        throw new SetupError(`Workflow ${label} завершился с ошибкой (${info.conclusion}).`, [
          ...(tail.length ? ['Последние строки лога:', ...tail] : []),
          `Полный лог: https://github.com/${repo}/actions/runs/${run.databaseId}`,
        ]);
      }
    }
    if (Date.now() > deadline) {
      throw new SetupError(`Не дождались окончания ${label} за ${Math.round(timeoutMs / 60000)} мин.`, [
        `Проверьте статус: https://github.com/${repo}/actions/runs/${run.databaseId}`,
      ]);
    }
    await sleep(pollMs);
  }
}

/* ------------------------- Cloudflare API ------------------------- */

async function cfRequest(token, path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(CF_API + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new SetupError('Нет связи с Cloudflare API (api.cloudflare.com).', [
      'Проверьте подключение к интернету и повторите запуск.',
    ]);
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const ok = Boolean(res.ok && data && data.success !== false);
  return { ok, status: res.status, data, errors: (data && data.errors) || [] };
}

async function verifyToken(token) {
  const res = await cfRequest(token, '/user/tokens/verify');
  if (!res.ok) {
    const text = cloudflareErrorText(res);
    throw new SetupError(`Cloudflare отклонил API-токен: ${text}`, [
      'Проверьте, что скопировали токен целиком и что он ещё активен.',
      `Создать новый токен: ${TOKEN_PAGE_URL}`,
    ]);
  }
  const status = res.data && res.data.result && res.data.result.status;
  if (status && status !== 'active') {
    throw new SetupError(`API-токен не активен (статус: ${status}).`, [`Создайте новый токен: ${TOKEN_PAGE_URL}`]);
  }
}

async function resolveAccount(token, opts, ui) {
  const res = await cfRequest(token, '/accounts');
  const accounts = res.ok && res.data && Array.isArray(res.data.result)
    ? res.data.result.filter((a) => a && isAccountId(String(a.id || '')))
    : [];

  if (accounts.length) {
    const wanted = String(opts.account || '').trim().toLowerCase();
    if (wanted) {
      const found = accounts.find((a) => String(a.id).toLowerCase() === wanted);
      if (found) return found;
      ui.warn('Указанный Account ID не найден среди доступных токену аккаунтов — использую его как есть.');
      return { id: wanted, name: '' };
    }
    if (accounts.length === 1) return accounts[0];
    if (!ui.interactive || opts.yes) return accounts[0];
    ui.info('Найдено несколько аккаунтов Cloudflare:');
    accounts.forEach((a, i) => ui.info(`  ${i + 1}. ${a.name || 'Без названия'} — ${a.id}`));
    const answer = await ui.ask('Выберите номер аккаунта [1]: ');
    const index = answer ? parseInt(answer, 10) - 1 : 0;
    if (!(index >= 0 && index < accounts.length)) throw new SetupError('Неверный номер аккаунта.');
    return accounts[index];
  }

  if (isAccountId(opts.account || '')) {
    ui.warn('Список аккаунтов через API недоступен — использую Account ID из параметра --account.');
    return { id: String(opts.account).trim().toLowerCase(), name: '' };
  }

  ui.warn('Не удалось автоматически определить Account ID: ' + cloudflareErrorText(res));
  ui.info('Обычно это значит, что у токена нет права Account → Account Settings → Read.');
  ui.info('Account ID виден в Cloudflare: Workers & Pages → справа внизу «Account ID».');
  ui.info('Страница: ' + WORKERS_PAGE_URL);
  if (!ui.interactive) {
    throw new SetupError('Не удалось определить Account ID.', [
      'Укажите его параметром --account (32 шестнадцатеричных символа).',
    ]);
  }
  const manual = await ui.ask('Вставьте Account ID (32 hex-символа): ');
  if (!isAccountId(manual)) throw new SetupError('Account ID должен состоять из 32 шестнадцатеричных символов.');
  return { id: manual.toLowerCase(), name: '' };
}

async function ensurePagesProject(token, accountId, projectName) {
  const base = `/accounts/${accountId}/pages/projects`;
  let res = await cfRequest(token, `${base}/${projectName}`);
  let created = false;
  const isNotFound = !res.ok && (res.status === 404 || /not found|does not exist|no such/i.test(cloudflareErrorText(res)));
  if (isNotFound) {
    res = await cfRequest(token, base, {
      method: 'POST',
      body: { name: projectName, production_branch: 'main' },
    });
    created = res.ok;
    if (!res.ok && /already exists|already have|already in use/i.test(cloudflareErrorText(res))) {
      res = await cfRequest(token, `${base}/${projectName}`);
      created = false;
    }
  }
  if (!res.ok || !res.data || !res.data.result) {
    throw new SetupError(
      `Не удалось создать или найти проект Cloudflare Pages «${projectName}»: ${cloudflareErrorText(res)}`,
      [
        'Нужно право Account → Cloudflare Pages → Edit.',
        `Проверьте права токена: ${TOKEN_PAGE_URL}`,
      ],
    );
  }
  const result = res.data.result;
  const host = normalizePagesHost(result.subdomain) || normalizePagesHost(projectName);
  return { created, host, name: result.name || projectName };
}

async function resolveWorkersSubdomain(token, accountId, ui) {
  const res = await cfRequest(token, `/accounts/${accountId}/workers/subdomain`);
  const auto = res.ok && res.data && res.data.result
    ? normalizeWorkerSubdomain(res.data.result.subdomain || '')
    : '';
  if (auto) return auto;

  ui.warn('Не удалось автоматически узнать workers.dev-поддомен аккаунта'
    + (res.ok ? ' (он ещё не задан в аккаунте)' : `: ${cloudflareErrorText(res)}`) + '.');
  ui.info('Поддомен виден в Cloudflare: Workers & Pages → «Your subdomain is …».');
  ui.info('Страница: ' + WORKERS_PAGE_URL);
  if (!ui.interactive) {
    throw new SetupError('Не удалось определить workers.dev-поддомен.', [
      'Откройте Workers & Pages в Cloudflare, при необходимости задайте поддомен и повторите запуск.',
      'Либо запустите скрипт в интерактивном терминале — он спросит поддомен.',
    ]);
  }
  while (true) {
    const manual = await ui.ask('Введите workers.dev-поддомен (например, myname): ');
    const norm = normalizeWorkerSubdomain(manual);
    if (norm) return norm;
    ui.warn('Это не похоже на поддомен. Пример: myname (без https:// и .workers.dev).');
  }
}

/* ------------------------- Проверка результата ------------------------- */

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function waitForHealth(baseUrl, ui, timeoutMs = 90000) {
  const url = baseUrl + '/health';
  const started = Date.now();
  let last = '';
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetchWithTimeout(url, { headers: { accept: 'application/json' } });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && data.ok === true && data.service === 'screen-share-signaling') return true;
        last = 'неожиданный ответ /health';
      } else {
        last = `HTTP ${res.status}`;
      }
    } catch (e) {
      last = e && e.name === 'AbortError' ? 'таймаут' : 'нет соединения';
    }
    await sleep(3000);
  }
  ui.warn(`Сервер сигнализации пока не ответил на ${url} (${last}).`);
  ui.info('Дождитесь завершения публикации (1–2 минуты) и откройте адрес в браузере.');
  return false;
}

async function waitForViewer(baseUrl, ui, timeoutMs = 60000) {
  const url = baseUrl + '/';
  const started = Date.now();
  let last = '';
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetchWithTimeout(url, { redirect: 'follow' });
      if (res.ok) {
        const html = await res.text().catch(() => '');
        if (/Screen Share/i.test(html) || /viewer/i.test(html)) return true;
        last = 'страница открылась, но не похожа на Screen Share';
      } else {
        last = `HTTP ${res.status}`;
      }
    } catch (e) {
      last = e && e.name === 'AbortError' ? 'таймаут' : 'нет соединения';
    }
    await sleep(3000);
  }
  ui.warn(`Сайт просмотра пока не ответил на ${url} (${last}).`);
  ui.info('Дождитесь завершения публикации Cloudflare Pages и откройте адрес в браузере.');
  return false;
}

/* ------------------------- Основной сценарий ------------------------- */

function readRepoFile(rel, fallback = '') {
  try { return readFileSync(join(ROOT, rel), 'utf8'); } catch { return fallback; }
}

function appVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'desktop', 'package.json'), 'utf8'));
    return String(pkg.version || '').trim();
  } catch {
    return '';
  }
}

function printHelp() {
  process.stdout.write(`Настройка Screen Share в Cloudflare и GitHub

Запуск:
  npm run setup:cloudflare
  setup-cloudflare.cmd            (Windows, двойной клик)

Параметры:
  --token <token>     API-токен Cloudflare (или переменная CLOUDFLARE_API_TOKEN)
  --account <id>      Account ID (необязательно — определится автоматически)
  --repo <owner/name> Репозиторий GitHub (по умолчанию текущий или ${DEFAULT_REPO})
  --no-browser        Не открывать браузер
  --skip-release      Не предлагать пересборку установщика
  --release           Пересобрать установщик без вопроса (для автоматизации)
  --yes, -y           Отвечать «да» на вопросы по умолчанию
  --help, -h          Эта справка

Требования:
  - Node.js 22+;
  - GitHub CLI (gh), авторизованный под администратором репозитория (gh auth login);
  - API-токен Cloudflare с правами (Account):
      Workers Scripts: Edit
      Cloudflare Pages: Edit
      Account Settings: Read
    Создать токен: ${TOKEN_PAGE_URL}
`);
}

async function chooseToken(opts, ui, totalSteps = 7) {
  let token = String(opts.token || process.env.CLOUDFLARE_API_TOKEN || '').trim();
  ui.step(1, totalSteps, 'API-токен Cloudflare');
  if (token) {
    ui.ok('Токен передан параметром или переменной окружения CLOUDFLARE_API_TOKEN');
    return token;
  }

  ui.say('  Cloudflare не позволяет создать токен без вашего входа в аккаунт, поэтому токен нужно');
  ui.say('  один раз создать в браузере. Всё остальное скрипт сделает сам.');
  ui.say('  Страница: ' + TOKEN_PAGE_URL);
  ui.say('  1) Create Token → Start from scratch (Custom token).');
  ui.say('  2) Права (Account): Workers Scripts: Edit, Cloudflare Pages: Edit, Account Settings: Read.');
  ui.say('  3) Account Resources: Include → ваш аккаунт. Нажмите Create Token и скопируйте токен.');
  if (!opts.noBrowser && ui.interactive) {
    const open = await ui.confirm('Открыть страницу создания токена в браузере?', true);
    if (open) openBrowser(TOKEN_PAGE_URL);
  }
  while (!token) {
    token = await ui.askHidden('Вставьте API-токен Cloudflare (ввод скрыт): ');
    if (!token) ui.warn('Токен не вставлен. Попробуйте ещё раз (Ctrl+C — выход).');
  }
  return token;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  const ui = new Ui(opts);
  const totalSteps = 7;

  try {
    ui.say('Screen Share — настройка Cloudflare и GitHub');

    const repo = resolveRepo(opts, ui);
    const admin = runGh(['api', `repos/${repo}`, '--jq', '.permissions.admin']);
    if (admin.ok && admin.stdout && admin.stdout !== 'true') {
      ui.warn(`У вас нет прав администратора репозитория ${repo}: запись секретов может не сработать.`);
    }
    const workerName = readWorkerName(readRepoFile('signaling-server/wrangler.toml'));
    const pagesProject = readPagesProject(readRepoFile('.github/workflows/deploy-web.yml'));
    ui.info(`Репозиторий GitHub: ${repo}`);

    // 1. Токен и аккаунт
    const token = await chooseToken(opts, ui, totalSteps);
    ui.step(2, totalSteps, 'Проверка токена и определение аккаунта');
    await verifyToken(token);
    ui.ok('Токен Cloudflare действителен');
    const account = await resolveAccount(token, opts, ui);
    ui.ok(`Account ID: ${account.id}${account.name ? ` (${account.name})` : ''}`);

    // 2. Проект Pages
    ui.step(3, totalSteps, 'Проект Cloudflare Pages');
    const pages = await ensurePagesProject(token, account.id, pagesProject);
    ui.ok(pages.created ? `Создан проект Pages «${pages.name}»` : `Проект Pages «${pages.name}» уже существует`);
    const viewerUrl = buildViewerUrl(pages.host);
    if (!viewerUrl) throw new SetupError('Не удалось определить адрес сайта просмотра (pages.dev).');

    // 3. Адрес Worker
    ui.step(4, totalSteps, 'Адрес сервера сигнализации');
    const workersSub = await resolveWorkersSubdomain(token, account.id, ui);
    const signalingUrl = buildWorkerUrl(workerName, workersSub);
    if (!signalingUrl) throw new SetupError('Не удалось собрать адрес Worker.');
    ui.ok(`Сервер сигнализации: ${signalingUrl}`);
    ui.ok(`Сайт просмотра:       ${viewerUrl}`);

    // 4. Секреты и переменные GitHub
    ui.step(5, totalSteps, 'Секреты и переменные GitHub');
    ghSetSecret(repo, 'CLOUDFLARE_API_TOKEN', token);
    ui.ok('Секрет CLOUDFLARE_API_TOKEN записан');
    ghSetSecret(repo, 'CLOUDFLARE_ACCOUNT_ID', account.id);
    ui.ok('Секрет CLOUDFLARE_ACCOUNT_ID записан');
    ghSetVariable(repo, 'SS_SIGNALING_URL', signalingUrl);
    ui.ok(`Переменная SS_SIGNALING_URL = ${signalingUrl}`);
    ghSetVariable(repo, 'SS_VIEWER_URL', viewerUrl);
    ui.ok(`Переменная SS_VIEWER_URL = ${viewerUrl}`);

    // 5. Публикация
    ui.step(6, totalSteps, 'Публикация Worker и сайта (GitHub Actions)');
    const signalingBefore = ghRunIds(repo, WORKFLOW_SIGNALING);
    ghDispatchWorkflow(repo, WORKFLOW_SIGNALING);
    ui.info('Запущен deploy-signaling.yml');
    const webBefore = ghRunIds(repo, WORKFLOW_WEB);
    ghDispatchWorkflow(repo, WORKFLOW_WEB);
    ui.info('Запущен deploy-web.yml');

    const signalingRun = await waitForWorkflowRun(repo, WORKFLOW_SIGNALING, signalingBefore, {
      label: 'Сервер сигнализации',
      timeoutMs: 15 * 60 * 1000,
    });
    ui.ok(`Worker опубликован: ${signalingRun.url || signalingUrl}`);
    const webRun = await waitForWorkflowRun(repo, WORKFLOW_WEB, webBefore, {
      label: 'Сайт просмотра',
      timeoutMs: 15 * 60 * 1000,
    });
    ui.ok(`Сайт опубликован: ${webRun.url || viewerUrl}`);

    ui.say('');
    ui.info('Проверяем доступность…');
    const [healthOk, viewerOk] = await Promise.all([
      waitForHealth(signalingUrl, ui),
      waitForViewer(viewerUrl, ui),
    ]);
    if (healthOk) ui.ok(`Сервер отвечает: ${signalingUrl}/health`);
    if (viewerOk) ui.ok(`Сайт открывается: ${viewerUrl}`);

    // 6. Пересборка установщика с адресами по умолчанию (необязательно)
    let releaseStatus = 'skipped';
    const version = appVersion();
    const tag = version ? `v${version}` : '';
    let rebuildRelease = false;
    if (opts.release) rebuildRelease = true;
    else if (!opts.skipRelease) {
      ui.step(7, totalSteps, 'Установщик с адресами по умолчанию');
      if (!tag) {
        ui.warn('Не удалось прочитать версию из desktop/package.json — пропускаю пересборку установщика.');
      } else {
        ui.info(`Можно пересобрать установщик в релизе ${tag}: адреса будут уже вписаны в приложение.`);
        rebuildRelease = await ui.confirm(`Пересобрать установщик ${tag} сейчас? (займёт несколько минут)`, true);
      }
    }
    if (rebuildRelease) {
      if (!tag) throw new SetupError('Не удалось определить версию приложения (desktop/package.json).');
      const releaseBefore = ghRunIds(repo, WORKFLOW_RELEASE);
      ghDispatchWorkflow(repo, WORKFLOW_RELEASE, { tag });
      ui.info(`Запущен release.yml (${tag}) — сборка установщика…`);
      const run = await waitForWorkflowRun(repo, WORKFLOW_RELEASE, releaseBefore, {
        label: 'Установщик',
        timeoutMs: 30 * 60 * 1000,
        pollMs: 8000,
      });
      releaseStatus = 'rebuilt';
      ui.ok(`Установщик обновлён в релизе ${tag}: ${run.url || `https://github.com/${repo}/releases/tag/${tag}`}`);
    } else {
      ui.info('Пересборка установщика пропущена — адреса можно вставить вручную в «Настройках» приложения.');
    }

    // Итог
    ui.say('');
    ui.say('================================================================');
    ui.say('Готово! Адреса для приложения:');
    ui.say(`  Сервер сигнализации: ${signalingUrl}`);
    ui.say(`  Сайт просмотра:      ${viewerUrl}`);
    ui.say('');
    if (releaseStatus === 'rebuilt') {
      ui.say(`Установщик в релизе ${tag} уже содержит эти адреса по умолчанию.`);
      ui.say(`Скачать: https://github.com/${repo}/releases/tag/${tag}`);
    } else {
      ui.say('Откройте в приложении «Настройки» (шестерёнка) и вставьте эти два адреса.');
      ui.say('Там же есть кнопки «Проверить подключение» и ссылки на нужные страницы.');
    }
    ui.say('================================================================');
    if (!healthOk || !viewerOk) {
      ui.warn('Одна из проверок доступности не прошла — откройте адреса в браузере через минуту.');
      process.exitCode = 2;
    }
  } catch (e) {
    ui.say('');
    if (e instanceof SetupError) {
      ui.say('ОШИБКА: ' + e.message);
      for (const hint of e.hints || []) ui.say('  ' + hint);
    } else {
      ui.say('ОШИБКА: ' + (e && e.stack ? e.stack : String(e)));
    }
    process.exitCode = 1;
  } finally {
    ui.closeRl();
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((e) => {
    process.stderr.write('ОШИБКА: ' + (e && e.message ? e.message : String(e)) + '\n');
    process.exitCode = 1;
  });
}

export { main };
