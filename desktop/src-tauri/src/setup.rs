// Сетевые помощники автоматической настройки Cloudflare и GitHub.
//
// Запросы к Cloudflare API идут из Rust (у api.cloudflare.com нет CORS-заголовков,
// поэтому fetch из WebView недоступен). GitHub-секреты и переменные записываются
// через локальный `gh` CLI, авторизованный на компьютере пользователя.
// API-токен Cloudflare не сохраняется на диск и не пишется в логи.

use serde::Serialize;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CfResponse {
    status: u16,
    ok: bool,
    data: Option<serde_json::Value>,
    network_error: Option<String>,
}

const CF_BASE: &str = "https://api.cloudflare.com/client/v4";

fn validate_cf_method(method: &str) -> Result<String, String> {
    let m = method.trim().to_ascii_uppercase();
    if matches!(m.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
        Ok(m)
    } else {
        Err("Недопустимый метод запроса к Cloudflare API".to_string())
    }
}

fn validate_cf_path(path: &str) -> Result<&str, String> {
    if !path.starts_with('/')
        || path.len() > 512
        || path.contains("..")
        || path.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Недопустимый путь запроса к Cloudflare API".to_string());
    }
    Ok(path)
}

fn cloudflare_request_sync(
    token: String,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<CfResponse, String> {
    let method = validate_cf_method(&method)?;
    let path = validate_cf_path(&path)?;
    if token.is_empty()
        || token.len() > 512
        || token.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Некорректный API-токен Cloudflare".to_string());
    }
    let url = format!("{CF_BASE}{path}");
    // В ureq 2.x native-tls не включается по умолчанию — TLS-коннектор
    // (на Windows это SChannel) нужно передать агенту явно.
    let tls = ureq::native_tls::TlsConnector::new()
        .map_err(|e| format!("Не удалось инициализировать TLS: {e}"))?;
    let agent = ureq::AgentBuilder::new()
        .tls_connector(std::sync::Arc::new(tls))
        .timeout_connect(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .build();
    let req = agent
        .request(&method, &url)
        .set("authorization", &format!("Bearer {token}"))
        .set("accept", "application/json");
    let payload = match body {
        Some(value) => {
            let text = serde_json::to_string(&value)
                .map_err(|e| format!("Не удалось собрать запрос: {e}"))?;
            Some(text)
        }
        None => None,
    };
    let result = match payload {
        Some(ref text) => req
            .set("content-type", "application/json")
            .send_string(text),
        None => req.call(),
    };
    let (status, text) = match result {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.into_string().unwrap_or_default();
            (status, text)
        }
        Err(ureq::Error::Status(code, resp)) => {
            let text = resp.into_string().unwrap_or_default();
            (code, text)
        }
        Err(ureq::Error::Transport(err)) => {
            return Ok(CfResponse {
                status: 0,
                ok: false,
                data: None,
                network_error: Some(err.to_string()),
            });
        }
    };
    let data: Option<serde_json::Value> = serde_json::from_str(&text).ok();
    let ok = (200..300).contains(&status)
        && data
            .as_ref()
            .map(|d| d.get("success").and_then(|v| v.as_bool()) != Some(false))
            .unwrap_or(false);
    Ok(CfResponse {
        status,
        ok,
        data,
        network_error: None,
    })
}

#[tauri::command]
pub async fn cloudflare_request(
    token: String,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<CfResponse, String> {
    tauri::async_runtime::spawn_blocking(move || cloudflare_request_sync(token, method, path, body))
        .await
        .map_err(|e| format!("Ошибка выполнения запроса: {e}"))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhResult {
    ok: bool,
    status: i32,
    stdout: String,
    stderr: String,
}

const GH_ALLOWED_GROUPS: &[&str] = &[
    "auth", "repo", "secret", "variable", "workflow", "run", "api",
];

fn validate_gh_args(args: &[String]) -> Result<(), String> {
    let first = args
        .first()
        .ok_or_else(|| "Не указана команда gh".to_string())?
        .as_str();
    if !GH_ALLOWED_GROUPS.contains(&first) {
        return Err(format!("Команда gh «{first}» не разрешена"));
    }
    if args
        .iter()
        .any(|a| a.len() > 4096 || a.chars().any(|c| c.is_control()))
    {
        return Err("Недопустимые аргументы команды gh".to_string());
    }
    Ok(())
}

fn gh_run_sync(args: Vec<String>, input: Option<String>) -> Result<GhResult, String> {
    validate_gh_args(&args)?;
    if let Some(text) = input.as_ref() {
        if text.len() > 256 * 1024 {
            return Err("Слишком большой объём данных для gh".to_string());
        }
    }

    let mut cmd = Command::new("gh");
    cmd.args(&args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(
                "Не найден GitHub CLI (gh). Установите его: https://cli.github.com/".to_string(),
            );
        }
        Err(err) => return Err(format!("Не удалось запустить gh: {err}")),
    };

    if let (Some(mut stdin), Some(text)) = (child.stdin.take(), input) {
        let _ = stdin.write_all(text.as_bytes());
        // stdin закрывается здесь — gh получает EOF.
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = stdout_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = stderr_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_secs(120);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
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
        Some(st) => Ok(GhResult {
            ok: st.success(),
            status: st.code().unwrap_or(-1),
            stdout,
            stderr,
        }),
        None => Ok(GhResult {
            ok: false,
            status: -1,
            stdout,
            stderr: if stderr.is_empty() {
                "gh не ответил за 120 секунд".to_string()
            } else {
                stderr
            },
        }),
    }
}

#[tauri::command]
pub async fn gh_run(args: Vec<String>, input: Option<String>) -> Result<GhResult, String> {
    tauri::async_runtime::spawn_blocking(move || gh_run_sync(args, input))
        .await
        .map_err(|e| format!("Ошибка выполнения gh: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn methods_and_paths_are_validated() {
        assert_eq!(validate_cf_method("get").unwrap(), "GET");
        assert!(validate_cf_method("TRACE").is_err());
        assert!(validate_cf_path("/user/tokens/verify").is_ok());
        assert!(validate_cf_path("user/tokens/verify").is_err());
        assert!(validate_cf_path("/accounts/../x").is_err());
        assert!(validate_cf_path("/accounts/x y").is_err());
    }

    #[test]
    fn gh_args_are_restricted() {
        assert!(validate_gh_args(&["auth".into(), "status".into()]).is_ok());
        assert!(validate_gh_args(&["secret".into(), "set".into()]).is_ok());
        assert!(validate_gh_args(&["extension".into(), "install".into()]).is_err());
        assert!(validate_gh_args(&[]).is_err());
        assert!(validate_gh_args(&["api".into(), "repos/x\ny".into()]).is_err());
    }
}
