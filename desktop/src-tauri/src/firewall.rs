// Брандмауэр Windows: входящие подключения для WebView2.
//
// Windows Firewall по умолчанию блокирует входящие UDP/TCP-подключения к
// msedgewebview2.exe. Именно в этом процессе работает WebRTC-движок
// приложения: без разрешающего правила зритель в той же Wi-Fi сети (и по
// мобильному интернету) не может достучаться до отправителя — сигнализация
// работает, зритель виден в списке, а P2P-соединение не устанавливается.
//
// Правило можно добавить только с правами администратора, поэтому по кнопке
// приложение запускает PowerShell с запросом UAC (Start-Process -Verb RunAs).
// Правило создаётся только для msedgewebview2.exe текущего WebView2 и только
// для входящих UDP/TCP. При обновлении WebView2 путь к exe меняется — статус
// это замечает и снова предлагает добавить правило.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const RULE_PREFIX: &str = "Кадр WebRTC";
const RULE_UDP: &str = "Кадр WebRTC (UDP)";
const RULE_TCP: &str = "Кадр WebRTC (TCP)";
const STATUS_TIMEOUT: Duration = Duration::from_secs(25);
const ELEVATE_TIMEOUT: Duration = Duration::from_secs(240);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FirewallStatus {
    supported: bool,
    allowed: bool,
    exe_path: String,
    rules: Vec<String>,
    detail: String,
}

impl FirewallStatus {
    fn unsupported(detail: impl Into<String>) -> Self {
        Self {
            supported: false,
            allowed: false,
            exe_path: String::new(),
            rules: Vec::new(),
            detail: detail.into(),
        }
    }
}

/* ------------------------- PowerShell и кодирование ------------------------- */

fn ps_quote(value: &str) -> String {
    value.replace('\'', "''")
}

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

/* PowerShell -EncodedCommand принимает Base64 от UTF-16LE. */
fn encode_ps(script: &str) -> String {
    let bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|u| u.to_le_bytes())
        .collect();
    base64_encode(&bytes)
}

fn first_line(text: &str) -> String {
    let line = text
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("");
    line.chars().take(240).collect()
}

/* Запускает PowerShell без окна, читает stdout/stderr и ограничивает время. */
fn run_powershell(script: &str, timeout: Duration) -> Result<(i32, String, String), String> {
    let encoded = encode_ps(script);
    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        &encoded,
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Не удалось запустить PowerShell: {e}"))?;

    let mut out_pipe = child.stdout.take();
    let mut err_pipe = child.stderr.take();
    let out_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(p) = out_pipe.as_mut() {
            let _ = std::io::Read::read_to_end(p, &mut buf);
        }
        buf
    });
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(p) = err_pipe.as_mut() {
            let _ = std::io::Read::read_to_end(p, &mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() > deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => break None,
        }
    };
    let stdout = String::from_utf8_lossy(&out_thread.join().unwrap_or_default())
        .trim()
        .to_string();
    let stderr = String::from_utf8_lossy(&err_thread.join().unwrap_or_default())
        .trim()
        .to_string();
    match status {
        Some(st) => Ok((st.code().unwrap_or(-1), stdout, stderr)),
        None => Err("PowerShell не ответил вовремя".to_string()),
    }
}

/* ------------------------- Поиск WebView2 ------------------------- */

/* Путь должен быть именно к msedgewebview2.exe из Edge WebView2 Runtime. */
fn is_webview2_target_path(path: &Path) -> bool {
    let name_ok = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("msedgewebview2.exe"))
        .unwrap_or(false);
    if !name_ok {
        return false;
    }
    let text = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    text.contains("\\microsoft\\edgewebview\\application\\")
}

fn is_valid_target(path: &Path) -> bool {
    is_webview2_target_path(path) && path.is_file()
}

fn version_key(name: &str) -> Vec<u64> {
    name.split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<u64>().ok())
        .collect()
}

/* Запасной вариант: самая новая версия в EdgeWebView\Application. */
fn find_installed_webview2() -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for var in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Ok(dir) = std::env::var(var) {
            if !dir.trim().is_empty() {
                roots.push(
                    PathBuf::from(dir)
                        .join("Microsoft")
                        .join("EdgeWebView")
                        .join("Application"),
                );
            }
        }
    }
    roots.push(PathBuf::from(
        r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application",
    ));
    roots.push(PathBuf::from(
        r"C:\Program Files\Microsoft\EdgeWebView\Application",
    ));
    let mut best: Option<(Vec<u64>, PathBuf)> = None;
    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            let exe = dir.join("msedgewebview2.exe");
            if !exe.is_file() {
                continue;
            }
            let key = version_key(&entry.file_name().to_string_lossy());
            let better = match &best {
                Some((best_key, _)) => key > *best_key,
                None => true,
            };
            if better {
                best = Some((key, exe));
            }
        }
    }
    best.map(|(_, path)| path)
}

#[cfg(windows)]
fn find_child_webview2() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let own_pid = std::process::id();
    // SAFETY: снимок процессов закрывается сразу после перебора; буферы
    // принадлежат текущей функции и живут до конца вызовов Win32.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found: Option<PathBuf> = None;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                if entry.th32ParentProcessID == own_pid {
                    let end = entry
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExeFile.len());
                    let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                    if name.eq_ignore_ascii_case("msedgewebview2.exe") {
                        let handle =
                            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, entry.th32ProcessID);
                        if !handle.is_null() {
                            let mut buf = vec![0u16; 1024];
                            let mut len = buf.len() as u32;
                            if QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len)
                                != 0
                                && len > 0
                            {
                                let path = PathBuf::from(OsString::from_wide(&buf[..len as usize]));
                                if is_valid_target(&path) {
                                    found = Some(path);
                                }
                            }
                            CloseHandle(handle);
                        }
                        if found.is_some() {
                            break;
                        }
                    }
                }
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
        if found.is_some() {
            return found;
        }
    }
    None
}

#[cfg(not(windows))]
fn find_child_webview2() -> Option<PathBuf> {
    None
}

fn find_webview2_exe() -> Option<PathBuf> {
    find_child_webview2()
        .filter(|p| is_valid_target(p))
        .or_else(find_installed_webview2)
        .filter(|p| is_valid_target(p))
}

/* ------------------------- Проверка правил ------------------------- */

const STATUS_PS: &str = r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$exe = '__EXE__'
try {
  $rules = @(Get-NetFirewallRule -DisplayName '__PREFIX__*' -ErrorAction SilentlyContinue)
} catch {
  Write-Output ('QUERY_ERROR: ' + $_.Exception.Message)
  exit 3
}
$found = @()
foreach ($r in $rules) {
  try {
    if ([string]$r.Enabled -ne 'True' -or [string]$r.Direction -ne 'Inbound' -or [string]$r.Action -ne 'Allow') { continue }
    $app = [string](($r | Get-NetFirewallApplicationFilter).Program)
    if ($app -and ($app -ieq $exe)) { $found += [string]$r.DisplayName }
  } catch { }
}
Write-Output ('RULES:' + ($found -join '|'))
exit 0
"#;

fn status_script(exe: &Path) -> String {
    STATUS_PS
        .replace("__EXE__", &ps_quote(&exe.to_string_lossy()))
        .replace("__PREFIX__", RULE_PREFIX)
}

fn query_rules(exe: &Path) -> Result<Vec<String>, String> {
    let script = status_script(exe);
    let (code, stdout, stderr) = run_powershell(&script, STATUS_TIMEOUT)?;
    let line = stdout
        .lines()
        .map(|l| l.trim())
        .find(|l| l.starts_with("RULES:"));
    if let Some(line) = line {
        return Ok(line["RULES:".len()..]
            .split('|')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect());
    }
    let error_line = stdout
        .lines()
        .map(|l| l.trim())
        .find(|l| l.starts_with("QUERY_ERROR:"));
    if let Some(line) = error_line {
        return Err(line["QUERY_ERROR:".len()..].trim().to_string());
    }
    let detail = if !stderr.is_empty() {
        first_line(&stderr)
    } else {
        first_line(&stdout)
    };
    if detail.is_empty() {
        Err(format!(
            "Не удалось проверить правила брандмауэра Windows (код {code})"
        ))
    } else {
        Err(format!(
            "Не удалось проверить правила брандмауэра Windows: {detail}"
        ))
    }
}

pub fn firewall_status_sync() -> FirewallStatus {
    let Some(exe) = find_webview2_exe() else {
        return FirewallStatus::unsupported("Не найден процесс WebView2");
    };
    let exe_path = exe.display().to_string();
    match query_rules(&exe) {
        Ok(rules) => {
            let allowed =
                rules.iter().any(|r| r == RULE_UDP) && rules.iter().any(|r| r == RULE_TCP);
            FirewallStatus {
                supported: true,
                allowed,
                exe_path,
                rules,
                detail: String::new(),
            }
        }
        Err(detail) => FirewallStatus {
            supported: true,
            allowed: false,
            exe_path,
            rules: Vec::new(),
            detail,
        },
    }
}

/* ------------------------- Добавление правил (UAC) ------------------------- */

const INNER_PS: &str = r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$exe = '__EXE__'
Get-NetFirewallRule -DisplayName '__PREFIX__*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName '__UDP__' -Direction Inbound -Action Allow -Program $exe -Protocol UDP -Profile Private,Public -Enabled True -Description 'Кадр: входящие WebRTC-подключения зрителей (UDP)' | Out-Null
New-NetFirewallRule -DisplayName '__TCP__' -Direction Inbound -Action Allow -Program $exe -Protocol TCP -Profile Private,Public -Enabled True -Description 'Кадр: входящие WebRTC-подключения зрителей (TCP)' | Out-Null
Write-Output 'OK'
exit 0
"#;

const LAUNCHER_PS: &str = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','__INNER__'
  exit $p.ExitCode
} catch {
  Write-Output ('RUNAS_ERROR: ' + $_.Exception.Message)
  exit 1223
}
"#;

fn allow_script(exe: &Path) -> String {
    let inner = INNER_PS
        .replace("__EXE__", &ps_quote(&exe.to_string_lossy()))
        .replace("__PREFIX__", RULE_PREFIX)
        .replace("__UDP__", RULE_UDP)
        .replace("__TCP__", RULE_TCP);
    LAUNCHER_PS.replace("__INNER__", &encode_ps(&inner))
}

fn is_cancel_text(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("cancel") || lower.contains("отмен") || lower.contains("1223")
}

pub fn firewall_allow_sync() -> Result<FirewallStatus, String> {
    #[cfg(not(windows))]
    {
        return Err("Брандмауэр Windows доступен только в Windows".to_string());
    }
    #[cfg(windows)]
    {
        let exe = find_webview2_exe()
            .ok_or_else(|| "Не найден процесс WebView2 — перезапустите приложение.".to_string())?;
        let script = allow_script(&exe);
        let (code, stdout, stderr) = run_powershell(&script, ELEVATE_TIMEOUT)?;
        if code != 0 {
            let text = format!("{stdout} {stderr}");
            if is_cancel_text(&text) {
                return Err(
                    "Добавление правила отменено: запрос администратора Windows не подтверждён."
                        .to_string(),
                );
            }
            let detail = first_line(&text);
            return Err(if detail.is_empty() {
                format!("Не удалось добавить правило брандмауэра Windows (код {code})")
            } else {
                format!("Не удалось добавить правило брандмауэра Windows: {detail}")
            });
        }
        let status = firewall_status_sync();
        if status.allowed {
            Ok(status)
        } else if !status.detail.is_empty() {
            Err(format!(
                "Правило добавлено, но проверка не удалась: {}",
                status.detail
            ))
        } else {
            Err("Правило добавлено, но Windows его не видит. Попробуйте ещё раз.".to_string())
        }
    }
}

/* ------------------------- Команды Tauri ------------------------- */

#[tauri::command]
pub async fn firewall_status() -> FirewallStatus {
    tauri::async_runtime::spawn_blocking(firewall_status_sync)
        .await
        .unwrap_or_else(|_| FirewallStatus::unsupported("Ошибка проверки брандмауэра"))
}

#[tauri::command]
pub async fn firewall_allow() -> Result<FirewallStatus, String> {
    tauri::async_runtime::spawn_blocking(firewall_allow_sync)
        .await
        .map_err(|e| format!("Ошибка выполнения: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ps_quotes_are_escaped() {
        assert_eq!(
            ps_quote(r"C:\Program Files\O'Brien\msedgewebview2.exe"),
            r"C:\Program Files\O''Brien\msedgewebview2.exe"
        );
        let script = allow_script(Path::new(r"C:\x'file\msedgewebview2.exe"));
        assert!(!script.is_empty());
    }

    #[test]
    fn powershell_utf16le_base64() {
        assert_eq!(encode_ps("A"), "QQA=");
        assert_eq!(base64_encode(b"abc"), "YWJj");
    }

    #[test]
    fn target_path_is_strict() {
        assert!(is_webview2_target_path(Path::new(
            r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application\159.0.4402.55\msedgewebview2.exe"
        )));
        assert!(!is_webview2_target_path(Path::new(
            r"C:\Windows\System32\msedgewebview2.exe"
        )));
        assert!(!is_webview2_target_path(Path::new(
            r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application\159.0.4402.55\evil.exe"
        )));
        assert!(!is_webview2_target_path(Path::new(
            r"C:\Temp\msedgewebview2.exe"
        )));
    }

    #[test]
    fn versions_sort_numerically() {
        assert!(version_key("159.0.4402.55") > version_key("99.0.1.1"));
        assert!(version_key("159.0.4402.55") > version_key("159.0.4402.9"));
        assert_eq!(version_key("159.0.4402.55"), vec![159, 0, 4402, 55]);
    }

    #[test]
    fn cancel_detection() {
        assert!(is_cancel_text(
            "RUNAS_ERROR: The operation was canceled by the user"
        ));
        assert!(is_cancel_text("Операция была отменена пользователем"));
        assert!(!is_cancel_text("Access is denied"));
    }

    /* Живая проверка на Windows (запускать вручную):
    cargo test --lib live_firewall_status -- --ignored --nocapture */
    #[test]
    #[ignore]
    fn live_firewall_status() {
        let st = firewall_status_sync();
        eprintln!("firewall status: {st:?}");
        assert!(
            st.supported,
            "WebView2 runtime must be found on this machine"
        );
    }
}
