import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildViewerUrl,
  buildWorkerUrl,
  cloudflareErrorText,
  isAccountId,
  isValidRepo,
  normalizePagesHost,
  normalizeRepo,
  normalizeWorkerSubdomain,
  parseArgs,
  readPagesProject,
  readWorkerName,
} from '../scripts/setup-cloudflare.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = join(here, '..');

test('настройка: параметры командной строки', () => {
  const opts = parseArgs([
    '--token', 'cfut_abc', '--account=0123456789abcdef0123456789abcdef',
    '--repo', 'owner/name', '--no-browser', '--skip-release', '-y',
  ]);
  assert.equal(opts.token, 'cfut_abc');
  assert.equal(opts.account, '0123456789abcdef0123456789abcdef');
  assert.equal(opts.repo, 'owner/name');
  assert.equal(opts.noBrowser, true);
  assert.equal(opts.skipRelease, true);
  assert.equal(opts.yes, true);
  assert.equal(opts.help, false);

  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['--release']).release, true);
  assert.equal(parseArgs(['--token=x']).token, 'x');
});

test('настройка: Account ID и репозиторий', () => {
  assert.equal(isAccountId('0123456789abcdef0123456789abcdef'), true);
  assert.equal(isAccountId('0123456789ABCDEF0123456789ABCDEF'), true);
  assert.equal(isAccountId('123'), false);
  assert.equal(isAccountId('zzzz456789abcdef0123456789abcdef'), false);

  assert.equal(isValidRepo('mlotov/kadr'), true);
  assert.equal(isValidRepo('mlotov'), false);
  assert.equal(normalizeRepo('https://github.com/mlotov/kadr.git'), 'mlotov/kadr');
  assert.equal(normalizeRepo('git@github.com:mlotov/kadr.git'), '');
});

test('настройка: workers.dev-поддомен и адрес Worker', () => {
  assert.equal(normalizeWorkerSubdomain('myname'), 'myname');
  assert.equal(normalizeWorkerSubdomain('https://MyName.workers.dev/'), 'myname');
  assert.equal(normalizeWorkerSubdomain('myname.workers.dev'), 'myname');
  assert.equal(normalizeWorkerSubdomain(''), '');
  assert.equal(normalizeWorkerSubdomain('bad subdomain'), '');
  assert.equal(buildWorkerUrl('screen-share-signaling', 'MyName'), 'https://screen-share-signaling.myname.workers.dev');
  assert.equal(buildWorkerUrl('screen-share-signaling', ''), '');
});

test('настройка: pages.dev-адрес сайта', () => {
  assert.equal(normalizePagesHost('screen-share.pages.dev'), 'screen-share.pages.dev');
  assert.equal(normalizePagesHost('https://Screen-Share.pages.dev/'), 'screen-share.pages.dev');
  assert.equal(normalizePagesHost('screen-share'), 'screen-share.pages.dev');
  assert.equal(normalizePagesHost(''), '');
  assert.equal(buildViewerUrl('screen-share'), 'https://screen-share.pages.dev');
  assert.equal(buildViewerUrl(''), '');
});

test('настройка: имена из wrangler.toml и deploy-web.yml', () => {
  const toml = readFileSync(join(root, 'signaling-server', 'wrangler.toml'), 'utf8');
  assert.equal(readWorkerName(toml), 'screen-share-signaling');
  assert.equal(readWorkerName('name = "other-worker"'), 'other-worker');
  assert.equal(readWorkerName(''), 'screen-share-signaling');

  const yml = readFileSync(join(root, '.github', 'workflows', 'deploy-web.yml'), 'utf8');
  assert.equal(readPagesProject(yml), 'screen-share');
  assert.equal(readPagesProject('command: pages deploy dist --project-name=my-site'), 'my-site');
  assert.equal(readPagesProject(''), 'screen-share');
});

test('настройка: текст ошибки Cloudflare', () => {
  assert.equal(cloudflareErrorText({ errors: [{ code: 1000, message: 'Invalid API Token' }] }), 'Invalid API Token (код 1000)');
  assert.equal(cloudflareErrorText({ status: 403, errors: [] }), 'HTTP 403');
  assert.equal(cloudflareErrorText({}), 'неизвестная ошибка');
});
