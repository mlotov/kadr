// Screen Share Desktop — оболочка Tauri 2 для Windows (WebView2).
//
// Rust отвечает только за то, что недоступно странице в WebView2:
//   * список мониторов и окон для подсказки при выборе источника;
//   * открытие ссылок (страница релиза, сайт просмотра) в системном браузере;
//   * версию приложения.
// Захват экрана, WebRTC, сигнализация и интерфейс — на стороне фронтенда.

mod firewall;
mod setup;

use serde::Serialize;
use tauri::WebviewWindow;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureSource {
    id: String,
    /// "monitor" или "window"
    kind: String,
    title: String,
    width: u32,
    height: u32,
    primary: bool,
    /// Для окон — имя процесса-владельца (подсказка в списке).
    app: String,
}

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Открывает ссылку в браузере по умолчанию. Разрешены только http/https —
/// так приложение нельзя использовать для запуска произвольных команд.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return Err("Разрешены только ссылки http:// и https://".to_string());
    }
    if url.len() > 4096 || url.chars().any(|c| c.is_control() || c == '"') {
        return Err("Ссылка слишком длинная или содержит недопустимые символы".to_string());
    }
    open_in_browser(url)
}

#[cfg(windows)]
fn open_in_browser(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = wide("open");
    let file = wide(url);
    // SAFETY: строки с нулевым терминатором живут до конца вызова,
    // остальные параметры — null, как допускает ShellExecuteW.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if (result as isize) <= 32 {
        return Err("Не удалось открыть ссылку в браузере".to_string());
    }
    Ok(())
}

#[cfg(not(windows))]
fn open_in_browser(_url: &str) -> Result<(), String> {
    Err("Открытие ссылок поддерживается только в Windows".to_string())
}

/// Список источников для захвата: мониторы и видимые окна с заголовками.
/// Сам захват выполняет getDisplayMedia() в WebView2 (системный выбор
/// источника); список помогает сориентироваться и передаёт подсказку
/// displaySurface («monitor» или «window»).
#[tauri::command]
fn list_capture_sources(window: WebviewWindow) -> Vec<CaptureSource> {
    let mut out = Vec::new();

    // --- Мониторы (через Tauri/tao) ---
    let primary = window.primary_monitor().ok().flatten();
    let primary_id = primary.as_ref().and_then(|m| m.name().cloned());
    let primary_pos = primary.as_ref().map(|m| (*m.position(), *m.size()));
    if let Ok(monitors) = window.available_monitors() {
        for (i, m) in monitors.iter().enumerate() {
            let size = m.size();
            let pos = m.position();
            let name = m.name().cloned().unwrap_or_default();
            let is_primary = match (&primary_pos, &primary_id) {
                (Some((pp, ps)), Some(pid)) if name == *pid => *pp == *pos && *ps == *size,
                (Some((pp, ps)), _) => *pp == *pos && *ps == *size,
                _ => i == 0,
            };
            let label = if name.trim().is_empty() {
                format!("Монитор {}", i + 1)
            } else {
                format!("Монитор {} — {}", i + 1, name.trim())
            };
            out.push(CaptureSource {
                id: format!("monitor:{}:{}:{}", pos.x, pos.y, i),
                kind: "monitor".to_string(),
                title: label,
                width: size.width,
                height: size.height,
                primary: is_primary,
                app: String::new(),
            });
        }
    }

    // --- Окна (Win32) ---
    #[cfg(windows)]
    {
        let mut windows = collect_windows();
        windows.truncate(60);
        out.extend(windows);
    }

    out
}

#[cfg(windows)]
fn collect_windows() -> Vec<CaptureSource> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    struct Ctx {
        own_pid: u32,
        out: Vec<CaptureSource>,
    }

    // SAFETY: колбэк вызывается Win32 для каждого окна; lparam — указатель
    // на Ctx, созданный в этой же функции и живущий до конца EnumWindows.
    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> i32 {
        let ctx = &mut *(lparam as *mut Ctx);
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return 1;
        }
        // Скрытые (cloaked) окна UWP-приложений и фоновые процессы пропускаем.
        let mut cloaked: u32 = 0;
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED as u32,
            &mut cloaked as *mut u32 as *mut std::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
        if hr >= 0 && cloaked != 0 {
            return 1;
        }
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if ex_style & WS_EX_TOOLWINDOW as u32 != 0 {
            return 1;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == ctx.own_pid {
            return 1;
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 || len > 300 {
            return 1;
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if copied <= 0 {
            return 1;
        }
        let title = OsString::from_wide(&buf[..copied as usize])
            .to_string_lossy()
            .trim()
            .to_string();
        if title.is_empty() {
            return 1;
        }
        let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return 1;
        }
        let w = (rect.right - rect.left).max(0) as u32;
        let h = (rect.bottom - rect.top).max(0) as u32;
        // Совсем маленькие окна (панели, всплывашки) не показываем.
        if w < 160 || h < 120 {
            return 1;
        }
        ctx.out.push(CaptureSource {
            id: format!("window:{:x}", hwnd as usize),
            kind: "window".to_string(),
            title,
            width: w,
            height: h,
            primary: false,
            app: process_name(pid).unwrap_or_default(),
        });
        1
    }

    // Имя процесса по PID (например, "chrome.exe"). Не критично: при ошибке — пусто.
    fn process_name(pid: u32) -> Option<String> {
        if pid == 0 {
            return None;
        }
        // SAFETY: дескриптор закрывается сразу после чтения имени.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let mut buf = vec![0u16; 512];
            let mut size = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size);
            let _ = windows_sys::Win32::Foundation::CloseHandle(handle);
            if ok == 0 || size == 0 {
                return None;
            }
            let path = OsString::from_wide(&buf[..size as usize]).to_string_lossy().to_string();
            path.rsplit(['\\', '/']).next().map(|s| s.to_string())
        }
    }

    let mut ctx = Ctx { own_pid: std::process::id(), out: Vec::new() };
    // SAFETY: указатель на ctx валиден на время вызова EnumWindows.
    unsafe {
        EnumWindows(Some(enum_proc), &mut ctx as *mut Ctx as LPARAM);
    }
    ctx.out.sort_by(|a, b| a.app.to_lowercase().cmp(&b.app.to_lowercase()).then(a.title.to_lowercase().cmp(&b.title.to_lowercase())));
    ctx.out.dedup_by(|a, b| a.title == b.title && a.app == b.app);
    ctx.out
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            app_version,
            list_capture_sources,
            open_url,
            setup::cloudflare_request,
            setup::gh_run,
            firewall::firewall_status,
            firewall::firewall_allow
        ])
        .run(tauri::generate_context!())
        .expect("Не удалось запустить Screen Share Desktop");
}
