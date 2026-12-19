import test from 'node:test';
import assert from 'node:assert/strict';

import { SetupError, runCloudflareSetup, validateSetupInput } from '../shared/setup/app-setup.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const SIGNALING_URL = 'https://screen-share-signaling.myname.workers.dev';
const VIEWER_URL = 'https://screen-share.pages.dev';

function makeFakes(over = {}) {
  const calls = { cf: [], gh: [], secrets: {}, variables: {}, logs: [], onUrls: [] };
  const dispatched = new Set();
  const projects = { exists: over.projectExists ?? false };

  const cf = async ({ method, path, token }) => {
    calls.cf.push({ method, path });
    if (over.cf) {
      const custom = await over.cf({ method, path, token });
      if (custom) return custom;
    }
    if (path === '/user/tokens/verify') {
      return { status: 200, ok: true, data: { success: true, result: { status: 'active' } } };
    }
    if (path === '/accounts') {
      const accounts = over.accounts || [{ id: ACCOUNT, name: 'Test Account' }];
      return { status: 200, ok: true, data: { success: true, result: accounts } };
    }
    if (path === `/accounts/${ACCOUNT}/pages/projects/screen-share` && method === 'GET') {
      if (!projects.exists) {
        return { status: 404, ok: false, data: { success: false, errors: [{ code: 1000, message: 'Project not found' }] } };
      }
      return { status: 200, ok: true, data: { success: true, result: { name: 'screen-share', subdomain: 'screen-share.pages.dev' } } };
    }
    if (path === `/accounts/${ACCOUNT}/pages/projects` && method === 'POST') {
      projects.exists = true;
      return { status: 200, ok: true, data: { success: true, result: { name: 'screen-share', subdomain: 'screen-share.pages.dev' } } };
    }
    if (path === `/accounts/${ACCOUNT}/workers/subdomain`) {
      return { status: 200, ok: true, data: { success: true, result: { subdomain: over.workersSubdomain ?? 'myname' } } };
    }
    return { status: 404, ok: false, data: { success: false, errors: [{ code: 9999, message: 'unexpected ' + method + ' ' + path }] } };
  };

  const gh = async (args, input) => {
    calls.gh.push({ args, input });
    if (over.gh) {
      const custom = await over.gh(args, input);
      if (custom !== undefined) return custom;
    }
    const [group, sub] = args;
    if (group === 'auth' && sub === 'status') return { ok: true, status: 0, stdout: 'Logged in', stderr: '' };
    if (group === 'api') return { ok: true, status: 0, stdout: 'true', stderr: '' };
    if (group === 'secret' && sub === 'set') {
      if (over.failSecret === args[2]) return { ok: false, status: 1, stdout: '', stderr: 'HTTP 403: Resource not accessible' };
      calls.secrets[args[2]] = input;
      return { ok: true, status: 0, stdout: '', stderr: '' };
    }
    if (group === 'variable' && sub === 'set') {
      const idx = args.indexOf('--body');
      calls.variables[args[2]] = idx >= 0 ? args[idx + 1] : '';
      return { ok: true, status: 0, stdout: '', stderr: '' };
    }
    if (group === 'workflow' && sub === 'run') {
      dispatched.add(args[2]);
      return { ok: true, status: 0, stdout: '', stderr: '' };
    }
    if (group === 'run' && sub === 'list') {
      const workflow = args[args.indexOf('--workflow') + 1];
      if (!dispatched.has(workflow)) return { ok: true, status: 0, stdout: '[]', stderr: '' };
      const id = workflow === 'deploy-signaling.yml' ? 101 : 102;
      return { ok: true, status: 0, stdout: JSON.stringify([{ databaseId: id, status: 'completed', conclusion: 'success', url: '' }]), stderr: '' };
    }
    if (group === 'run' && sub === 'view') {
      const id = Number(args[2]);
      if (args.includes('--log-failed')) {
        return { ok: true, status: 0, stdout: 'line 1\nline 2\nError: deploy failed', stderr: '' };
      }
      const workflow = id === 101 ? 'deploy-signaling.yml' : 'deploy-web.yml';
      const conclusion = over.workflowConclusion && over.workflowConclusion[workflow];
      const status = conclusion === 'in_progress' ? 'in_progress' : 'completed';
      return {
        ok: true,
        status: 0,
        stdout: JSON.stringify({
          status,
          conclusion: status === 'completed' ? (conclusion || 'success') : null,
          url: `https://github.com/mlotov/kadr/actions/runs/${id}`,
        }),
        stderr: '',
      };
    }
    return { ok: false, status: 1, stdout: '', stderr: 'unexpected gh ' + args.join(' ') };
  };

  return {
    calls,
    opts: {
      token: 'cfut_test_token_123',
      repo: 'mlotov/kadr',
      cf,
      gh,
      sleep: async () => {},
      log: (text, kind) => calls.logs.push({ text, kind }),
      onUrls: (urls) => calls.onUrls.push(urls),
      checkSignaling: async () => ({ ok: true, text: 'Сервер сигнализации отвечает ✓' }),
      checkViewer: async () => ({ ok: true, text: 'Сайт просмотра доступен ✓' }),
      ...over.runOpts,
    },
  };
}

test('приложение: проверка ввода токена и Account ID', () => {
  assert.equal(validateSetupInput('cfut_abc', ''), '');
  assert.equal(validateSetupInput('  cfut_abc  ', ACCOUNT), '');
  assert.match(validateSetupInput('', ''), /Вставьте API-токен/);
  assert.match(validateSetupInput('cfut_a b', ''), /пробелы или переносы/);
  assert.match(validateSetupInput('cfut_abc', '123'), /32 шестнадцатеричных/);
});

test('приложение: полный сценарий настройки с заглушками', async () => {
  const { opts, calls } = makeFakes();
  const result = await runCloudflareSetup(opts);

  assert.equal(result.signalingUrl, SIGNALING_URL);
  assert.equal(result.viewerUrl, VIEWER_URL);
  assert.equal(result.healthOk, true);
  assert.equal(result.viewerOk, true);
  assert.deepEqual(result.warnings, []);
  assert.equal(calls.secrets.CLOUDFLARE_API_TOKEN, 'cfut_test_token_123');
  assert.equal(calls.secrets.CLOUDFLARE_ACCOUNT_ID, ACCOUNT);
  assert.equal(calls.variables.SS_SIGNALING_URL, SIGNALING_URL);
  assert.equal(calls.variables.SS_VIEWER_URL, VIEWER_URL);
  assert.deepEqual(calls.onUrls, [{ signalingUrl: SIGNALING_URL, viewerUrl: VIEWER_URL }]);
  // Токен не должен попадать в строки лога.
  assert.equal(calls.logs.some((l) => l.text.includes('cfut_test_token_123')), false);
  // Проект Pages создаётся только если его не было.
  assert.ok(calls.cf.some((c) => c.method === 'POST' && c.path === `/accounts/${ACCOUNT}/pages/projects`));
  assert.equal(calls.logs.some((l) => l.kind === 'error'), false);
});

test('приложение: существующий проект Pages не пересоздаётся', async () => {
  const { opts, calls } = makeFakes({ projectExists: true });
  const result = await runCloudflareSetup(opts);
  assert.equal(result.viewerUrl, VIEWER_URL);
  assert.equal(calls.cf.some((c) => c.method === 'POST'), false);
});

test('приложение: неверный токен Cloudflare', async () => {
  const { opts } = makeFakes({
    cf: async ({ path }) => {
      if (path !== '/user/tokens/verify') return null;
      return { status: 400, ok: false, data: { success: false, errors: [{ code: 6003, message: 'Invalid request headers' }] } };
    },
  });
  await assert.rejects(
    () => runCloudflareSetup(opts),
    (e) => e instanceof SetupError
      && /Cloudflare отклонил API-токен: Invalid request headers \(код 6003\)/.test(e.message)
      && e.hints.some((h) => h.includes('api-tokens')),
  );
});

test('приложение: нет связи с Cloudflare API', async () => {
  const { opts } = makeFakes({
    cf: async ({ path }) => (path === '/user/tokens/verify' ? { status: 0, ok: false, data: null, networkError: 'dns' } : null),
  });
  await assert.rejects(() => runCloudflareSetup(opts), /Нет связи с Cloudflare API/);
});

test('приложение: несколько аккаунтов и ручной Account ID', async () => {
  const second = 'fedcba9876543210fedcba9876543210';
  const accounts = [{ id: ACCOUNT, name: 'First' }, { id: second, name: 'Second' }];

  const { opts } = makeFakes({ accounts });
  await assert.rejects(
    () => runCloudflareSetup(opts),
    (e) => e instanceof SetupError && /несколько аккаунтов/.test(e.message) && e.hints.join(' ').includes(second),
  );

  // С указанным Account ID выбирается нужный аккаунт.
  const fake = makeFakes({ accounts });
  fake.opts.accountId = second;
  // Для второго аккаунта нет заготовленных ответов Pages — ожидаем ошибку проекта,
  // но убеждаемся, что запросы пошли именно по второму ID.
  await assert.rejects(() => runCloudflareSetup(fake.opts));
  assert.ok(fake.calls.cf.some((c) => c.path.startsWith(`/accounts/${second}/`)));
});

test('приложение: workers.dev-поддомен не задан', async () => {
  const { opts } = makeFakes({ workersSubdomain: '' });
  await assert.rejects(
    () => runCloudflareSetup(opts),
    (e) => e instanceof SetupError && /workers\.dev-поддомен/.test(e.message) && e.hints.some((h) => h.includes('workers-and-pages')),
  );
});

test('приложение: gh не найден или не авторизован', async () => {
  const missing = makeFakes({
    gh: async () => ({ ok: false, status: -1, stdout: '', stderr: 'Не найден GitHub CLI (gh). Установите его: https://cli.github.com/', spawnError: true }),
  });
  await assert.rejects(
    () => runCloudflareSetup(missing.opts),
    (e) => e instanceof SetupError && /Не найден GitHub CLI \(gh\)/.test(e.message) && e.hints.some((h) => h.includes('cli.github.com')),
  );

  const notAuth = makeFakes({
    gh: async (args) => (args[0] === 'auth' ? { ok: false, status: 1, stdout: '', stderr: 'not logged in' } : undefined),
  });
  await assert.rejects(
    () => runCloudflareSetup(notAuth.opts),
    (e) => e instanceof SetupError && /не авторизован/.test(e.message) && e.hints.some((h) => h.includes('gh auth login')),
  );
});

test('приложение: ошибка записи секрета и ошибка workflow', async () => {
  const secretFail = makeFakes({ failSecret: 'CLOUDFLARE_ACCOUNT_ID' });
  await assert.rejects(
    () => runCloudflareSetup(secretFail.opts),
    (e) => e instanceof SetupError && /Не удалось записать секрет CLOUDFLARE_ACCOUNT_ID/.test(e.message),
  );

  const wfFail = makeFakes({ workflowConclusion: { 'deploy-signaling.yml': 'failure' } });
  await assert.rejects(
    () => runCloudflareSetup(wfFail.opts),
    (e) => e instanceof SetupError
      && /завершился с ошибкой \(failure\)/.test(e.message)
      && e.hints.some((h) => h.includes('actions/runs/101'))
      && e.hints.includes('Error: deploy failed'),
  );
});

test('приложение: предупреждение, если сервер/сайт ещё не отвечают', async () => {
  const { opts } = makeFakes({
    runOpts: {
      healthPollMs: 1,
      healthTimeoutMs: 0,
      checkSignaling: async () => ({ ok: false, text: 'Сервер сигнализации недоступен' }),
      checkViewer: async () => ({ ok: false, text: 'Сайт просмотра недоступен' }),
    },
  });
  const result = await runCloudflareSetup(opts);
  assert.equal(result.healthOk, false);
  assert.equal(result.viewerOk, false);
  assert.equal(result.warnings.length, 2);
  assert.equal(result.signalingUrl, SIGNALING_URL);
});
