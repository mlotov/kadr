/* Автоматическая настройка Cloudflare и GitHub из приложения.
 *
 * Пользователь вставляет API-токен Cloudflare, а приложение:
 *   1. проверяет токен и определяет Account ID;
 *   2. создаёт проект Cloudflare Pages (если его ещё нет);
 *   3. вычисляет адреса Worker и сайта просмотра;
 *   4. записывает секреты и переменные GitHub через локальный `gh`;
 *   5. запускает deploy-signaling.yml и deploy-web.yml, ждёт окончания;
 *   6. проверяет доступность сервера и сайта.
 *
 * Токен хранится только в памяти и передаётся в GitHub Secrets.
 * Сетевые вызовы передаются адаптерами (cf, gh, checkSignaling, checkViewer),
 * поэтому модуль не зависит от Tauri и покрывается тестами с заглушками. */

import {
  DEFAULT_PAGES_PROJECT, DEFAULT_REPO, DEFAULT_WORKER_NAME, TOKEN_PAGE_URL, WORKERS_PAGE_URL,
  WORKFLOW_SIGNALING, WORKFLOW_WEB, buildViewerUrl, buildWorkerUrl, cloudflareErrorText,
  isAccountId, isWorkersSubdomainTaken, normalizePagesHost, normalizeWorkerSubdomain,
  workersSubdomainCandidates,
} from './cloudflare.js';

export class SetupError extends Error {
  constructor(message, hints = []) {
    super(message);
    this.name = 'SetupError';
    this.hints = hints.filter(Boolean);
  }
}

export function validateSetupInput(token, accountId) {
  const t = String(token || '').trim();
  if (!t) return 'Вставьте API-токен Cloudflare.';
  if (/[\s\u0000-\u001f\u007f]/.test(t)) return 'Токен содержит пробелы или переносы строк — скопируйте его целиком без лишних символов.';
  if (t.length > 512) return 'API-токен слишком длинный — проверьте, что скопировали только токен.';
  const acc = String(accountId || '').trim();
  if (acc && !isAccountId(acc)) return 'Account ID должен состоять из 32 шестнадцатеричных символов (или оставьте поле пустым).';
  return '';
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ghText(res) {
  if (res && res.stderr) return res.stderr;
  if (res && res.stdout) return res.stdout.split(/\r?\n/).slice(0, 3).join(' ');
  if (res && Number.isFinite(res.status) && res.status >= 0) return `код выхода ${res.status}`;
  return 'неизвестная ошибка';
}

async function callGh(gh, args, input) {
  let res;
  try {
    res = await gh(args, input);
  } catch (e) {
    res = { ok: false, status: -1, stdout: '', stderr: String((e && e.message) || e || ''), spawnError: true };
  }
  if (!res || typeof res !== 'object') {
    throw new SetupError('GitHub CLI (gh) вернул неожиданный ответ.');
  }
  if (res.spawnError) {
    if (/не найден|not found|ENOENT/i.test(res.stderr || '')) {
      throw new SetupError('Не найден GitHub CLI (gh).', [
        'Установите GitHub CLI: https://cli.github.com/ (Windows: winget install --id GitHub.cli).',
        'Затем выполните в терминале: gh auth login — и повторите настройку.',
      ]);
    }
    throw new SetupError('Не удалось запустить GitHub CLI (gh): ' + (res.stderr || 'неизвестная ошибка'));
  }
  return res;
}

async function cfCall(cf, token, method, path, body) {
  let res;
  try {
    res = await cf({ token, method, path, body });
  } catch {
    throw new SetupError('Нет связи с Cloudflare API (api.cloudflare.com).', [
      'Проверьте подключение к интернету и повторите настройку.',
    ]);
  }
  if (res && res.networkError) {
    const detail = String(res.networkError).replace(/\s+/g, ' ').trim().slice(0, 240);
    throw new SetupError('Нет связи с Cloudflare API (api.cloudflare.com).', [
      'Проверьте подключение к интернету и повторите настройку.',
      detail ? `Подробности: ${detail}` : '',
    ]);
  }
  const data = res && res.data && typeof res.data === 'object' ? res.data : null;
  const status = Number(res && res.status) || 0;
  const ok = Boolean(res && res.ok && data && data.success !== false);
  return { ok, status, data, errors: (data && Array.isArray(data.errors) && data.errors) || [] };
}

export async function runCloudflareSetup(options) {
  const opts = options || {};
  const cf = opts.cf;
  const gh = opts.gh;
  if (typeof cf !== 'function' || typeof gh !== 'function') {
    throw new SetupError('Автоматическая настройка доступна только в приложении Screen Share Desktop.');
  }
  const token = String(opts.token || '').trim();
  const accountInput = String(opts.accountId || '').trim().toLowerCase();
  const inputError = validateSetupInput(token, accountInput);
  if (inputError) throw new SetupError(inputError);

  const repo = String(opts.repo || DEFAULT_REPO);
  const workerName = String(opts.workerName || DEFAULT_WORKER_NAME);
  const pagesProject = String(opts.pagesProject || DEFAULT_PAGES_PROJECT);
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const appearPollMs = opts.appearPollMs ?? 2500;
  const appearTimeoutMs = opts.appearTimeoutMs ?? 2500 * 25;
  const pollMs = opts.pollMs ?? 5000;
  const workflowTimeoutMs = opts.workflowTimeoutMs ?? 15 * 60 * 1000;
  const healthPollMs = opts.healthPollMs ?? 3000;
  const healthTimeoutMs = opts.healthTimeoutMs ?? 60000;
  const checkSignaling = typeof opts.checkSignaling === 'function'
    ? opts.checkSignaling
    : async () => ({ ok: false, text: 'проверка не выполнялась' });
  const checkViewer = typeof opts.checkViewer === 'function'
    ? opts.checkViewer
    : async () => ({ ok: false, text: 'проверка не выполнялась' });

  const log = (text, kind = '') => {
    try { if (typeof opts.log === 'function') opts.log(String(text), kind); } catch { /* лог не обязателен */ }
  };
  const step = (text) => log(text, 'step');
  const warnings = [];

  // 1. Токен Cloudflare.
  step('Проверяем API-токен Cloudflare…');
  const verify = await cfCall(cf, token, 'GET', '/user/tokens/verify');
  if (!verify.ok) {
    throw new SetupError(`Cloudflare отклонил API-токен: ${cloudflareErrorText(verify)}`, [
      'Проверьте, что скопировали токен целиком и что он ещё активен.',
      `Создать новый токен: ${TOKEN_PAGE_URL}`,
    ]);
  }
  const tokenStatus = verify.data && verify.data.result && verify.data.result.status;
  if (tokenStatus && tokenStatus !== 'active') {
    throw new SetupError(`API-токен не активен (статус: ${tokenStatus}).`, [`Создайте новый токен: ${TOKEN_PAGE_URL}`]);
  }
  log('Токен Cloudflare действителен', 'ok');

  // 2. Аккаунт.
  step('Определяем аккаунт Cloudflare…');
  const accountsRes = await cfCall(cf, token, 'GET', '/accounts');
  const accounts = accountsRes.ok && accountsRes.data && Array.isArray(accountsRes.data.result)
    ? accountsRes.data.result.filter((a) => a && isAccountId(String(a.id || '')))
    : [];
  let account;
  if (accounts.length) {
    if (accountInput) {
      const found = accounts.find((a) => String(a.id).toLowerCase() === accountInput);
      if (found) account = found;
      else {
        log('Указанный Account ID не найден среди доступных токену — использую его как есть.', 'warn');
        account = { id: accountInput, name: '' };
      }
    } else if (accounts.length === 1) {
      account = accounts[0];
    } else {
      throw new SetupError('Токену доступно несколько аккаунтов Cloudflare — укажите нужный Account ID в поле «Account ID».', [
        'Доступные аккаунты: ' + accounts.map((a) => `${a.name || 'Без названия'} — ${a.id}`).join('; '),
      ]);
    }
  } else if (accountInput) {
    log('Список аккаунтов через API недоступен — использую Account ID из поля.', 'warn');
    account = { id: accountInput, name: '' };
  } else {
    throw new SetupError('Не удалось автоматически определить Account ID: ' + cloudflareErrorText(accountsRes), [
      'Обычно это значит, что у токена нет права Account → Account Settings → Read.',
      `Вставьте Account ID в поле «Account ID» (Workers & Pages → справа внизу «Account ID»): ${WORKERS_PAGE_URL}`,
    ]);
  }
  log(`Аккаунт: ${account.name ? `${account.name} — ` : ''}${account.id}`, 'ok');

  // 3. Проект Pages.
  step('Проект Cloudflare Pages…');
  const pagesBase = `/accounts/${account.id}/pages/projects`;
  let pagesRes = await cfCall(cf, token, 'GET', `${pagesBase}/${pagesProject}`);
  let pagesCreated = false;
  const pagesNotFound = !pagesRes.ok && (pagesRes.status === 404 || /not found|does not exist|no such/i.test(cloudflareErrorText(pagesRes)));
  if (pagesNotFound) {
    pagesRes = await cfCall(cf, token, 'POST', pagesBase, { name: pagesProject, production_branch: 'main' });
    pagesCreated = pagesRes.ok;
    if (!pagesRes.ok && /already exists|already have|already in use/i.test(cloudflareErrorText(pagesRes))) {
      pagesRes = await cfCall(cf, token, 'GET', `${pagesBase}/${pagesProject}`);
      pagesCreated = false;
    }
  }
  if (!pagesRes.ok || !pagesRes.data || !pagesRes.data.result) {
    throw new SetupError(`Не удалось создать или найти проект Cloudflare Pages «${pagesProject}»: ${cloudflareErrorText(pagesRes)}`, [
      'Нужно право Account → Cloudflare Pages → Edit.',
      `Проверьте права токена: ${TOKEN_PAGE_URL}`,
    ]);
  }
  const pagesResult = pagesRes.data.result;
  const pagesHost = normalizePagesHost(pagesResult.subdomain) || normalizePagesHost(pagesProject);
  const viewerUrl = buildViewerUrl(pagesHost);
  if (!viewerUrl) throw new SetupError('Не удалось определить адрес сайта просмотра (pages.dev).');
  log(pagesCreated ? `Создан проект Pages «${pagesResult.name || pagesProject}»` : `Проект Pages «${pagesResult.name || pagesProject}» уже существует`, 'ok');

  // 4. Адрес Worker.
  step('Адрес сервера сигнализации…');
  const subRes = await cfCall(cf, token, 'GET', `/accounts/${account.id}/workers/subdomain`);
  let workersSub = subRes.ok && subRes.data && subRes.data.result
    ? normalizeWorkerSubdomain(subRes.data.result.subdomain || '')
    : '';
  if (!workersSub) {
    // В новом аккаунте workers.dev-поддомен ещё не создан (Cloudflare отдаёт код 10007).
    // Создаём его через API; при занятом имени пробуем вариант со случайным суффиксом.
    step('Создаём workers.dev-поддомен…');
    const candidates = workersSubdomainCandidates(
      account,
      5,
      typeof opts.randomHex === 'function' ? opts.randomHex : undefined,
    );
    let lastCreate = null;
    for (const candidate of candidates) {
      const createRes = await cfCall(cf, token, 'PUT', `/accounts/${account.id}/workers/subdomain`, { subdomain: candidate });
      lastCreate = createRes;
      const created = createRes.ok && createRes.data && createRes.data.result
        ? normalizeWorkerSubdomain(createRes.data.result.subdomain || candidate)
        : '';
      if (created) {
        workersSub = created;
        break;
      }
      if (!isWorkersSubdomainTaken(createRes)) break;
      log(`Поддомен «${candidate}» уже занят, пробуем другой…`, 'info');
    }
    if (!workersSub) {
      const reason = cloudflareErrorText(lastCreate || subRes);
      const permission = lastCreate && (lastCreate.status === 403
        || /permission|not authorized|unauthorized|authentication|forbidden/i.test(cloudflareErrorText(lastCreate)));
      throw new SetupError(`Не удалось определить или создать workers.dev-поддомен (${reason}).`, [
        permission
          ? 'Нужно право Account → Workers Scripts → Edit (Workers Scripts: Write).'
          : `Можно создать поддомен вручную: откройте Workers & Pages в Cloudflare (${WORKERS_PAGE_URL}) — при первом открытии поддомен создаётся сам, — затем повторите настройку.`,
        `Проверьте права токена: ${TOKEN_PAGE_URL}`,
      ]);
    }
    log(`Создан workers.dev-поддомен: ${workersSub}`, 'ok');
  }
  const signalingUrl = buildWorkerUrl(workerName, workersSub);
  if (!signalingUrl) throw new SetupError('Не удалось собрать адрес Worker.');
  log(`Сервер сигнализации: ${signalingUrl}`, 'ok');
  log(`Сайт просмотра: ${viewerUrl}`, 'ok');
  if (typeof opts.onUrls === 'function') {
    try { opts.onUrls({ signalingUrl, viewerUrl }); } catch { /* необязательно */ }
  }

  // 5. GitHub: секреты и переменные.
  step('Проверяем GitHub CLI…');
  const auth = await callGh(gh, ['auth', 'status']);
  if (!auth.ok) {
    throw new SetupError('GitHub CLI (gh) не авторизован.', [
      'Выполните в терминале: gh auth login',
      'Нужны права на запись секретов и переменных репозитория (у администратора репозитория они есть).',
    ]);
  }
  const admin = await callGh(gh, ['api', `repos/${repo}`, '--jq', '.permissions.admin']);
  if (admin.ok && admin.stdout && admin.stdout !== 'true') {
    const text = `У вас нет прав администратора репозитория ${repo}: запись секретов может не сработать.`;
    warnings.push(text);
    log(text, 'warn');
  }

  step('Записываем секреты и переменные в GitHub…');
  const setSecret = async (name, value) => {
    const res = await callGh(gh, ['secret', 'set', name, '--repo', repo], String(value));
    if (!res.ok) {
      throw new SetupError(`Не удалось записать секрет ${name} в GitHub: ${ghText(res)}`, [
        `Проверьте, что вы администратор репозитория ${repo} и что gh авторизован.`,
      ]);
    }
    log(`Секрет ${name} записан`, 'ok');
  };
  const setVariable = async (name, value) => {
    const res = await callGh(gh, ['variable', 'set', name, '--repo', repo, '--body', String(value)]);
    if (!res.ok) {
      throw new SetupError(`Не удалось записать переменную ${name} в GitHub: ${ghText(res)}`, [
        `Проверьте, что вы администратор репозитория ${repo} и что gh авторизован.`,
      ]);
    }
    log(`Переменная ${name} = ${value}`, 'ok');
  };
  await setSecret('CLOUDFLARE_API_TOKEN', token);
  await setSecret('CLOUDFLARE_ACCOUNT_ID', account.id);
  await setVariable('SS_SIGNALING_URL', signalingUrl);
  await setVariable('SS_VIEWER_URL', viewerUrl);

  // 6. Публикация.
  step('Запускаем публикацию Worker и сайта (GitHub Actions)…');
  const listRuns = async (workflowFile) => {
    const res = await callGh(gh, [
      'run', 'list', '--repo', repo, '--workflow', workflowFile, '--event', 'workflow_dispatch',
      '--limit', '10', '--json', 'databaseId,status,conclusion,url',
    ]);
    if (!res.ok) return [];
    try {
      const list = JSON.parse(res.stdout || '[]');
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  const runIds = async (workflowFile) => new Set((await listRuns(workflowFile)).map((r) => r.databaseId));
  const dispatch = async (workflowFile) => {
    const res = await callGh(gh, ['workflow', 'run', workflowFile, '--repo', repo, '--ref', 'main']);
    if (!res.ok) {
      throw new SetupError(`Не удалось запустить workflow ${workflowFile}: ${ghText(res)}`, [
        `Проверьте, что workflow есть в ветке main репозитория ${repo}.`,
        'Если ошибка связана с правами, выполните: gh auth refresh -s repo,workflow',
      ]);
    }
  };

  const signalingBefore = await runIds(WORKFLOW_SIGNALING);
  await dispatch(WORKFLOW_SIGNALING);
  log('Запущен deploy-signaling.yml', 'info');
  const webBefore = await runIds(WORKFLOW_WEB);
  await dispatch(WORKFLOW_WEB);
  log('Запущен deploy-web.yml', 'info');

  const waitRun = async (workflowFile, knownIds, label) => {
    let run = null;
    const appearDeadline = now() + appearTimeoutMs;
    while (!run) {
      const list = await listRuns(workflowFile);
      run = list.find((r) => !knownIds.has(r.databaseId)) || null;
      if (!run) {
        if (now() > appearDeadline) {
          throw new SetupError(`Запуск «${label}» не появился в GitHub Actions.`, [
            `Откройте https://github.com/${repo}/actions и проверьте вкладку Actions.`,
          ]);
        }
        await sleep(appearPollMs);
      }
    }
    let lastKey = '';
    const deadline = now() + workflowTimeoutMs;
    while (true) {
      const res = await callGh(gh, ['run', 'view', String(run.databaseId), '--repo', repo, '--json', 'status,conclusion,url']);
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
          log(`${label}: ${text}`, info.status === 'completed' && info.conclusion === 'success' ? 'ok' : 'info');
        }
        if (info.status === 'completed') {
          if (info.conclusion === 'success') return { ...run, url: info.url || run.url };
          const logs = await callGh(gh, ['run', 'view', String(run.databaseId), '--repo', repo, '--log-failed']);
          const tail = logs.ok ? logs.stdout.split(/\r?\n/).filter(Boolean).slice(-8) : [];
          throw new SetupError(`Workflow «${label}» завершился с ошибкой (${info.conclusion}).`, [
            ...(tail.length ? ['Последние строки лога:', ...tail] : []),
            `Полный лог: https://github.com/${repo}/actions/runs/${run.databaseId}`,
          ]);
        }
      }
      if (now() > deadline) {
        throw new SetupError(`Не дождались окончания «${label}» за ${Math.round(workflowTimeoutMs / 60000)} мин.`, [
          `Проверьте статус: https://github.com/${repo}/actions/runs/${run.databaseId}`,
        ]);
      }
      await sleep(pollMs);
    }
  };

  const signalingRun = await waitRun(WORKFLOW_SIGNALING, signalingBefore, 'Сервер сигнализации');
  log(`Worker опубликован: ${signalingRun.url || signalingUrl}`, 'ok');
  const webRun = await waitRun(WORKFLOW_WEB, webBefore, 'Сайт просмотра');
  log(`Сайт опубликован: ${webRun.url || viewerUrl}`, 'ok');

  // 7. Проверка доступности.
  step('Проверяем доступность сервера и сайта…');
  const waitCheck = async (check) => {
    const deadline = now() + healthTimeoutMs;
    let last = { ok: false, text: 'нет соединения' };
    while (true) {
      try { last = await check(); } catch { last = { ok: false, text: 'нет соединения' }; }
      if (last && last.ok) return last;
      if (now() > deadline) return last || { ok: false, text: 'нет соединения' };
      await sleep(healthPollMs);
    }
  };
  const [sigCheck, viewerCheck] = await Promise.all([
    waitCheck(() => checkSignaling(signalingUrl)),
    waitCheck(() => checkViewer(viewerUrl)),
  ]);
  const healthOk = Boolean(sigCheck && sigCheck.ok);
  const viewerOk = Boolean(viewerCheck && viewerCheck.ok);
  if (healthOk) log(sigCheck.text || 'Сервер сигнализации отвечает ✓', 'ok');
  else {
    const text = (sigCheck && sigCheck.text) || 'Сервер сигнализации пока не отвечает';
    warnings.push(text);
    log(text + ' — откройте адрес в браузере через минуту.', 'warn');
  }
  if (viewerOk) log(viewerCheck.text || 'Сайт просмотра доступен ✓', 'ok');
  else {
    const text = (viewerCheck && viewerCheck.text) || 'Сайт просмотра пока не отвечает';
    warnings.push(text);
    log(text + ' — откройте адрес в браузере через минуту.', 'warn');
  }

  return {
    signalingUrl,
    viewerUrl,
    signalingRunUrl: signalingRun.url || '',
    webRunUrl: webRun.url || '',
    healthOk,
    viewerOk,
    warnings,
  };
}
