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
