/* Мост к командам Rust (Tauri 2). Если страница открыта в обычном
   браузере (отладка интерфейса), команды недоступны — возвращаем
   безопасные заглушки. */

function core() {
  if (typeof window === 'undefined') return null;
  if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function') {
    return window.__TAURI__.core;
  }
  if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
    return window.__TAURI_INTERNALS__;
  }
  return null;
}

export function isTauri() {
  return !!core();
}

export async function invoke(cmd, args) {
  const c = core();
  if (!c) throw new Error('Tauri API недоступен');
  return c.invoke(cmd, args || {});
}

/* Версия приложения: из Rust (единый источник — Cargo.toml) либо из
   сборочной конфигурации, если команда недоступна. */
export async function appVersion(fallback) {
  try {
    const v = await invoke('app_version');
    if (typeof v === 'string' && v) return v;
  } catch { /* не в Tauri */ }
  return fallback || '';
}

/* Список мониторов и окон. В браузере вернёт пустой массив. */
export async function listCaptureSources() {
  try {
    const list = await invoke('list_capture_sources');
    if (!Array.isArray(list)) return [];
    return list.filter((x) => x && typeof x.id === 'string' && (x.kind === 'monitor' || x.kind === 'window'))
      .map((x) => ({
        id: x.id,
        kind: x.kind,
        title: String(x.title || ''),
        width: Number(x.width) || 0,
        height: Number(x.height) || 0,
        primary: !!x.primary,
        app: String(x.app || ''),
      }));
  } catch {
    return [];
  }
}

/* Запрос к Cloudflare API через Rust (у api.cloudflare.com нет CORS-заголовков).
   Возвращает { status, ok, data, networkError }. Токен передаётся только в памяти. */
export async function cloudflareRequest({ token, method, path, body }) {
  return invoke('cloudflare_request', {
    token: String(token || ''),
    method: String(method || 'GET'),
    path: String(path || ''),
    body: body === undefined ? null : body,
  });
}

/* Запуск локального GitHub CLI (gh) через Rust. Никогда не бросает:
   ошибка запуска возвращается как { ok: false, spawnError: true, stderr }. */
export async function ghRun(args, input) {
  try {
    return await invoke('gh_run', {
      args: Array.isArray(args) ? args.map(String) : [],
      input: input === undefined || input === null ? null : String(input),
    });
  } catch (e) {
    return {
      ok: false,
      status: -1,
      stdout: '',
      stderr: String((e && e.message) || e || 'не удалось запустить gh'),
      spawnError: true,
    };
  }
}

/* Брандмауэр Windows: состояние правила для входящих WebRTC-подключений
   к msedgewebview2.exe и его добавление (с запросом UAC). В браузере —
   заглушка «не поддерживается». */
export async function firewallStatus() {
  try {
    const st = await invoke('firewall_status');
    if (!st || typeof st !== 'object') return { supported: false, allowed: false, exePath: '', rules: [], detail: '' };
    return {
      supported: !!st.supported,
      allowed: !!st.allowed,
      exePath: String(st.exePath || ''),
      rules: Array.isArray(st.rules) ? st.rules.map(String) : [],
      detail: String(st.detail || ''),
    };
  } catch (e) {
    return { supported: false, allowed: false, exePath: '', rules: [], detail: String((e && e.message) || e || '') };
  }
}

/* Добавляет правила брандмауэра (UDP и TCP, профили Private/Public).
   Никогда не бросает: возвращает { ok, status?, error? }. */
export async function firewallAllow() {
  try {
    const st = await invoke('firewall_allow');
    return { ok: true, status: st };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e || 'Не удалось добавить правило брандмауэра') };
  }
}

/* Открыть ссылку в системном браузере. В обычном браузере — новая вкладка. */
export async function openUrl(url) {
  const lower = String(url || '').toLowerCase();
  if (!lower.startsWith('https://') && !lower.startsWith('http://')) return false;
  try {
    await invoke('open_url', { url });
    return true;
  } catch {
    if (!isTauri()) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    }
    return false;
  }
}
