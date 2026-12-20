// Захват системного звука без самого Kadr.
//
// WASAPI process loopback в режиме PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
// исключает из захвата указанный процесс и его непосредственные дочерние
// процессы, но НЕ внуков. Звук WebView2 рендерит utility-процесс AudioService,
// который является внуком screen-share.exe (screen-share.exe → msedgewebview2.exe
// → AudioService). Поэтому целью исключения должен быть процесс браузера
// WebView2: тогда AudioService и остальные процессы WebView2 исключаются.
// Так голос зрителя и любой звук окна Kadr не попадает в трансляцию, а звук
// остальных программ передаётся.
//
// Формат задаётся явно: PCM 16 бит, 48 кГц, стерео. GetMixFormat не используется.
// Поток event-driven (AUDCLNT_STREAMFLAGS_EVENTCALLBACK), при тишине отправляются
// нулевые блоки, чтобы звук не рвался. При смене устройства вывода
// (AUDCLNT_E_DEVICE_INVALIDATED) клиент переактивируется автоматически.
//
// Модуль не зависит от Tauri: его же использует консольный PoC.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use windows::core::{implement, ComObject, Interface, Ref, HRESULT};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::Media::Audio::{
    ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
    IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
    IAudioCaptureClient, IAudioClient, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
    AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    WAVEFORMATEX, WAVE_FORMAT_PCM,
};
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, BLOB, COINIT_MULTITHREADED};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;

pub const SAMPLE_RATE: u32 = 48_000;
pub const CHANNELS: u16 = 2;
pub const BITS_PER_SAMPLE: u16 = 16;
pub const FRAME_BYTES: usize = CHANNELS as usize * (BITS_PER_SAMPLE / 8) as usize; // 4
/// Длина одного PCM-блока для WebView: 20 мс.
pub const CHUNK_FRAMES: usize = (SAMPLE_RATE as usize) / 50; // 960
pub const CHUNK_BYTES: usize = CHUNK_FRAMES * FRAME_BYTES; // 3840

/// Минимальная сборка Windows: 10 версии 2004 (19041).
pub const MIN_BUILD: u32 = 19_041;

const ACTIVATION_TIMEOUT: Duration = Duration::from_millis(5000);
const RECONNECT_DELAY: Duration = Duration::from_millis(250);
const MAX_RECONNECTS: u32 = 100;
const AUDCLNT_E_DEVICE_INVALIDATED: i32 = 0x8889_0004u32 as i32;

pub fn format_description() -> &'static str {
    "PCM 16 бит, 48 кГц, стерео"
}

/* ---------- Версия Windows ---------- */

#[repr(C)]
struct OsVersionInfoW {
    size: u32,
    major: u32,
    minor: u32,
    build: u32,
    platform_id: u32,
    csd: [u16; 128],
}

/// Номер сборки Windows через RtlGetVersion (не зависит от манифеста).
pub fn os_build_number() -> u32 {
    // SAFETY: ntdll.dll всегда загружен; сигнатура RtlGetVersion совпадает с
    // RTL_OSVERSIONINFOW (первое поле — размер структуры).
    unsafe {
        let module = match GetModuleHandleW(windows::core::w!("ntdll.dll")) {
            Ok(m) => m,
            Err(_) => return 0,
        };
        let proc = GetProcAddress(module, windows::core::s!("RtlGetVersion"));
        let Some(func) = proc else { return 0 };
        let func: unsafe extern "system" fn(*mut OsVersionInfoW) -> i32 = std::mem::transmute(func);
        let mut info = OsVersionInfoW {
            size: std::mem::size_of::<OsVersionInfoW>() as u32,
            major: 0,
            minor: 0,
            build: 0,
            platform_id: 0,
            csd: [0; 128],
        };
        if func(&mut info) == 0 {
            info.build
        } else {
            0
        }
    }
}

pub fn is_supported() -> bool {
    let build = os_build_number();
    build >= MIN_BUILD
}

/* ---------- Асинхронная активация ---------- */

type ActivateTx = mpsc::Sender<Result<IAudioClient, String>>;

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct ActivationHandler {
    tx: Mutex<Option<ActivateTx>>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationHandler_Impl {
    fn ActivateCompleted(
        &self,
        activateoperation: Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let result: Result<IAudioClient, String> = (|| {
            let op = activateoperation
                .ok()
                .map_err(|e| format!("активация вернула ошибку: {e}"))?;
            let mut hr = HRESULT(0);
            let mut unknown: Option<windows::core::IUnknown> = None;
            // SAFETY: указатели валидны на время вызова.
            unsafe { op.GetActivateResult(&mut hr, &mut unknown) }
                .map_err(|e| format!("не удалось получить результат активации: {e}"))?;
            if hr.is_err() {
                return Err(format_hr("активация process loopback", hr));
            }
            let unknown =
                unknown.ok_or_else(|| "активация вернула пустой интерфейс".to_string())?;
            let client: IAudioClient = unknown
                .cast()
                .map_err(|e| format!("не удалось получить IAudioClient: {e}"))?;
            Ok(client)
        })();
        if let Some(tx) = self.tx.lock().ok().and_then(|mut g| g.take()) {
            let _ = tx.send(result);
        }
        Ok(())
    }
}

fn format_hr(context: &str, hr: HRESULT) -> String {
    format!("{context}: ошибка 0x{:08X}", hr.0 as u32)
}

fn make_activation_propvariant(params: &mut AUDIOCLIENT_ACTIVATION_PARAMS) -> PROPVARIANT {
    let mut pv: PROPVARIANT = unsafe { std::mem::zeroed() };
    // VT_BLOB + указатель на params, которые живут до конца вызова
    // ActivateAudioInterfaceAsync (он копирует данные синхронно).
    let inner = windows::Win32::System::Com::StructuredStorage::PROPVARIANT_0_0 {
        vt: VT_BLOB,
        wReserved1: 0,
        wReserved2: 0,
        wReserved3: 0,
        Anonymous: windows::Win32::System::Com::StructuredStorage::PROPVARIANT_0_0_0 {
            blob: BLOB {
                cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                pBlobData: params as *mut _ as *mut u8,
            },
        },
    };
    pv.Anonymous = windows::Win32::System::Com::StructuredStorage::PROPVARIANT_0 {
        Anonymous: std::mem::ManuallyDrop::new(inner),
    };
    pv
}

fn activate_client(target_pid: u32, exclude_tree: bool) -> Result<IAudioClient, String> {
    let mode = if exclude_tree {
        PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
    } else {
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
    };
    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: target_pid,
                ProcessLoopbackMode: mode,
            },
        },
    };
    // PROPVARIANT с VT_BLOB нельзя освобождать через PropVariantClear:
    // pBlobData указывает на стек (params), а не на память COM. Поэтому
    // оборачиваем в ManuallyDrop — очищать нечего.
    let pv = std::mem::ManuallyDrop::new(make_activation_propvariant(&mut params));
    let (tx, rx) = mpsc::channel::<Result<IAudioClient, String>>();
    let handler: IActivateAudioInterfaceCompletionHandler = ComObject::new(ActivationHandler {
        tx: Mutex::new(Some(tx)),
    })
    .into_interface();

    // SAFETY: интерфейсы и PROPVARIANT валидны на время вызова.
    let op = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*pv),
            &handler,
        )
    }
    .map_err(|e| format!("не удалось запустить активацию process loopback: {e}"))?;

    match rx.recv_timeout(ACTIVATION_TIMEOUT) {
        Ok(result) => {
            drop(op);
            drop(handler);
            result
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            drop(op);
            Err(format!(
                "активация process loopback не завершилась за {} с",
                ACTIVATION_TIMEOUT.as_secs()
            ))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            drop(op);
            Err("активация process loopback прервана".to_string())
        }
    }
}

/* ---------- Открытая сессия захвата ---------- */

struct Session {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    event: HANDLE,
}

impl Drop for Session {
    fn drop(&mut self) {
        // SAFETY: освобождаем объекты на том же потоке, где создали.
        unsafe {
            let _ = self.client.Stop();
            if !self.event.is_invalid() {
                let _ = CloseHandle(self.event);
            }
        }
    }
}

fn open_session(target_pid: u32, exclude_tree: bool) -> Result<Session, String> {
    let client = activate_client(target_pid, exclude_tree)?;
    let format = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_PCM as u16,
        nChannels: CHANNELS,
        nSamplesPerSec: SAMPLE_RATE,
        nAvgBytesPerSec: SAMPLE_RATE * FRAME_BYTES as u32,
        nBlockAlign: FRAME_BYTES as u16,
        wBitsPerSample: BITS_PER_SAMPLE,
        cbSize: 0,
    };
    // Формат задаём явно (48 кГц, 16 бит, стерео). AUTOCONVERTPCM просит
    // движок сам привести звук к этому формату, если устройство работает иначе.
    let base_flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
    let attempts = [
        base_flags | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        base_flags | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
    ];
    let mut last_err = String::new();
    let mut initialized = false;
    for flags in attempts {
        // SAFETY: формат валиден, сессия — наша.
        match unsafe { client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &format, None) } {
            Ok(()) => {
                initialized = true;
                break;
            }
            Err(e) => {
                last_err = format!(
                    "не удалось открыть поток захвата (0x{:08X}): {e}",
                    e.code().0 as u32
                );
                if e.code().0 == windows::Win32::Foundation::E_INVALIDARG.0 {
                    continue;
                }
                break;
            }
        }
    }
    if !initialized {
        return Err(last_err);
    }

    let capture: IAudioCaptureClient = unsafe { client.GetService() }
        .map_err(|e| format!("не удалось получить IAudioCaptureClient: {e}"))?;
    // SAFETY: auto-reset событие, имя не нужно.
    let event = unsafe { CreateEventW(None, false, false, None) }
        .map_err(|e| format!("не удалось создать событие захвата: {e}"))?;
    // SAFETY: дескриптор события валиден.
    if let Err(e) = unsafe { client.SetEventHandle(event) } {
        unsafe {
            let _ = CloseHandle(event);
        }
        return Err(format!("не удалось привязать событие захвата: {e}"));
    }
    let session = Session {
        client,
        capture,
        event,
    };
    // SAFETY: клиент инициализирован.
    unsafe { session.client.Start() }.map_err(|e| format!("не удалось запустить захват: {e}"))?;
    Ok(session)
}

/* ---------- Выбор цели исключения (процесс WebView2) ---------- */

/// Запись таблицы процессов (нужна только для выбора цели исключения).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcEntry {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
}

/// Выбирает корневой процесс WebView2 среди потомков текущего процесса Kadr.
///
/// Целью EXCLUDE_TARGET_PROCESS_TREE должен быть именно процесс браузера
/// WebView2 (прямой или ближайший потомок screen-share.exe), а не сам
/// screen-share.exe: иначе AudioService — внук screen-share.exe — остаётся
/// в захвате, и голос зрителя, воспроизводимый в окне Kadr, возвращается
/// в системный звук трансляции.
pub fn select_webview2_root(current_pid: u32, procs: &[ProcEntry]) -> Option<u32> {
    use std::collections::{HashMap, HashSet, VecDeque};

    let mut children: HashMap<u32, Vec<usize>> = HashMap::new();
    for (i, p) in procs.iter().enumerate() {
        children.entry(p.ppid).or_default().push(i);
    }

    // Обход в ширину от процесса Kadr: ищем msedgewebview2.exe, не заходя
    // в чужие деревья процессов, и берём ближайший к Kadr уровень.
    let mut visited: HashSet<u32> = HashSet::new();
    visited.insert(current_pid);
    let mut queue: VecDeque<(u32, usize)> = VecDeque::new();
    queue.push_back((current_pid, 0));
    let mut candidates: Vec<(usize, u32)> = Vec::new();
    while let Some((pid, depth)) = queue.pop_front() {
        let Some(list) = children.get(&pid) else {
            continue;
        };
        for &idx in list {
            let p = &procs[idx];
            if p.pid == current_pid || !visited.insert(p.pid) {
                continue;
            }
            let child_depth = depth + 1;
            if p.name.eq_ignore_ascii_case("msedgewebview2.exe") {
                candidates.push((child_depth, p.pid));
            }
            queue.push_back((p.pid, child_depth));
        }
    }
    let min_depth = candidates.iter().map(|(d, _)| *d).min()?;
    let top: Vec<u32> = candidates
        .into_iter()
        .filter(|(d, _)| *d == min_depth)
        .map(|(_, pid)| pid)
        .collect();
    if top.len() == 1 {
        return Some(top[0]);
    }
    // Если на одном уровне несколько процессов WebView2 (например, браузер
    // и вспомогательный процесс), выбираем тот, у которого больше потомков.
    let mut best = top[0];
    let mut best_score = 0usize;
    for pid in top {
        let mut seen: HashSet<u32> = HashSet::new();
        let mut q: VecDeque<u32> = VecDeque::new();
        q.push_back(pid);
        let mut count = 0usize;
        while let Some(cur) = q.pop_front() {
            let Some(list) = children.get(&cur) else {
                continue;
            };
            for &idx in list {
                let child = procs[idx].pid;
                if seen.insert(child) {
                    count += 1;
                    q.push_back(child);
                }
            }
        }
        if count > best_score {
            best_score = count;
            best = pid;
        }
    }
    Some(best)
}

#[cfg(windows)]
fn read_process_table() -> Result<Vec<ProcEntry>, String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut out = Vec::new();
    // SAFETY: снимок закрывается до выхода; entry принадлежит текущей функции.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).map_err(|e| {
            format!("Не удалось получить список процессов для исключения звука Kadr: {e}")
        })?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                out.push(ProcEntry {
                    pid: entry.th32ProcessID,
                    ppid: entry.th32ParentProcessID,
                    name: String::from_utf16_lossy(&entry.szExeFile[..end]),
                });
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
    }
    Ok(out)
}

/// PID процесса WebView2, который нужно исключить из захвата системного звука.
/// Ошибка вместо тихого отката на PID Kadr: иначе голос зрителя снова попадёт
/// в трансляцию, и лучше честно выключить системный звук с сообщением.
#[cfg(windows)]
pub fn resolve_kadr_exclude_target(current_pid: u32) -> Result<u32, String> {
    let procs = read_process_table()?;
    select_webview2_root(current_pid, &procs).ok_or_else(|| {
        "Не найден процесс WebView2 для исключения звука Kadr из системного звука.".to_string()
    })
}

#[cfg(not(windows))]
pub fn resolve_kadr_exclude_target(current_pid: u32) -> Result<u32, String> {
    Ok(current_pid)
}

/* ---------- Чтение PCM ---------- */

struct Chunker<'a> {
    buf: Vec<u8>,
    stop: &'a AtomicBool,
    on_chunk: &'a mut dyn FnMut(&[u8]) -> bool,
}

impl<'a> Chunker<'a> {
    fn new(stop: &'a AtomicBool, on_chunk: &'a mut dyn FnMut(&[u8]) -> bool) -> Self {
        Self {
            buf: Vec::with_capacity(CHUNK_BYTES * 2),
            stop,
            on_chunk,
        }
    }

    /// Добавляет кадры PCM. Возвращает false, если получатель попросил остановиться.
    /// Неполный хвост остаётся в буфере до следующего пакета: нули сюда не
    /// подмешиваются, иначе реальный звук чередовался бы с вставками тишины
    /// (щелчки и «дёрганый» звук на приёме).
    fn push(&mut self, data: &[u8]) -> bool {
        self.buf.extend_from_slice(data);
        while self.buf.len() >= CHUNK_BYTES {
            let chunk: Vec<u8> = self.buf.drain(..CHUNK_BYTES).collect();
            if !(self.on_chunk)(&chunk) {
                return false;
            }
        }
        true
    }

    fn stop(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }
}

/// Читает доступные пакеты из захвата. Err — клиент нужно переактивировать.
/// Если пакетов нет (на устройстве тишина, WASAPI loopback их не отдаёт),
/// просто ждём следующий пакет: WebView сам добивает тишину в аудиобуфере.
fn pump(session: &Session, chunker: &mut Chunker<'_>) -> Result<(), String> {
    loop {
        if chunker.stop() {
            return Ok(());
        }
        let wait = unsafe { WaitForSingleObject(session.event, 10) };
        if wait != WAIT_OBJECT_0 && wait != WAIT_TIMEOUT {
            return Err(format!(
                "ожидание события захвата завершилось с кодом {}",
                wait.0
            ));
        }
        loop {
            if chunker.stop() {
                return Ok(());
            }
            // SAFETY: методы IAudioCaptureClient вызываются на потоке сессии.
            let next = unsafe { session.capture.GetNextPacketSize() };
            let frames = match next {
                Ok(n) => n,
                Err(e) => return Err(hr_error("GetNextPacketSize", e)),
            };
            if frames == 0 {
                break;
            }
            let mut data: *mut u8 = std::ptr::null_mut();
            let mut got: u32 = 0;
            let mut flags: u32 = 0;
            // SAFETY: указатели валидны до ReleaseBuffer.
            if let Err(e) = unsafe {
                session
                    .capture
                    .GetBuffer(&mut data, &mut got, &mut flags, None, None)
            } {
                return Err(hr_error("GetBuffer", e));
            }
            let bytes = got as usize * FRAME_BYTES;
            let ok = if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                // Тихий буфер: это настоящие нулевые сэмплы за интервал.
                let zeros = vec![0u8; bytes];
                chunker.push(&zeros)
            } else {
                // SAFETY: движок гарантирует bytes валидных данных до ReleaseBuffer.
                let slice = unsafe { std::slice::from_raw_parts(data, bytes) };
                chunker.push(slice)
            };
            if let Err(e) = unsafe { session.capture.ReleaseBuffer(got) } {
                return Err(hr_error("ReleaseBuffer", e));
            }
            if !ok {
                return Ok(());
            }
        }
    }
}

fn hr_error(context: &str, e: windows::core::Error) -> String {
    let code = e.code();
    if code.0 == AUDCLNT_E_DEVICE_INVALIDATED {
        return format!(
            "{context}: устройство вывода изменилось (0x{:08X})",
            code.0 as u32
        );
    }
    format!("{context}: ошибка 0x{:08X} ({e})", code.0 as u32)
}

/* ---------- Публичный запуск ---------- */

/// Запускает захват на текущем потоке и работает до `stop`.
/// `ready` вызывается один раз после первой попытки активации.
/// `on_chunk` получает PCM 48 кГц/16 бит/стерео блоками по 20 мс; верните
/// false, чтобы остановить захват. `on_reconnect` сообщает о переактивации.
#[allow(dead_code)]
pub fn run_loopback(
    stop: &AtomicBool,
    target_pid: u32,
    exclude_tree: bool,
    ready: &mut dyn FnMut(Result<(), String>),
    on_chunk: &mut dyn FnMut(&[u8]) -> bool,
    on_reconnect: &mut dyn FnMut(u32, &str),
) {
    let mut resolve = move || Ok(target_pid);
    run_loopback_resolved(
        stop,
        exclude_tree,
        &mut resolve,
        ready,
        on_chunk,
        on_reconnect,
    );
}

/// То же, что `run_loopback`, но PID цели исключения определяется перед
/// каждой активацией (в том числе после переактивации): процесс WebView2
/// мог перезапуститься и получить новый PID.
pub fn run_loopback_resolved(
    stop: &AtomicBool,
    exclude_tree: bool,
    resolve_target: &mut dyn FnMut() -> Result<u32, String>,
    ready: &mut dyn FnMut(Result<(), String>),
    on_chunk: &mut dyn FnMut(&[u8]) -> bool,
    on_reconnect: &mut dyn FnMut(u32, &str),
) {
    if !is_supported() {
        ready(Err(format!(
            "нужна Windows 10 версии 2004 (сборка {MIN_BUILD}) или новее; установлена сборка {}",
            os_build_number()
        )));
        return;
    }

    // SAFETY: инициализация COM на выделенном потоке захвата.
    let com = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let com_ok = com.is_ok();

    let mut ready_called = false;
    let mut reconnects: u32 = 0;
    let mut last_error = String::new();

    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        let opened = match resolve_target() {
            Ok(target_pid) => open_session(target_pid, exclude_tree),
            Err(e) => Err(e),
        };
        match opened {
            Ok(session) => {
                if !ready_called {
                    ready_called = true;
                    ready(Ok(()));
                }
                let mut chunker = Chunker::new(stop, on_chunk);
                let res = pump(&session, &mut chunker);
                drop(session);
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                let reason = match res {
                    Ok(()) => continue,
                    Err(e) => e,
                };
                last_error = reason.clone();
                reconnects += 1;
                if reconnects > MAX_RECONNECTS {
                    if !ready_called {
                        ready(Err(last_error));
                    }
                    break;
                }
                on_reconnect(reconnects, &reason);
            }
            Err(e) => {
                if !ready_called {
                    ready(Err(e));
                    break;
                }
                last_error = e.clone();
                reconnects += 1;
                if reconnects > MAX_RECONNECTS {
                    break;
                }
                on_reconnect(reconnects, &e);
            }
        }
        // Пауза перед следующей активацией, с ранним выходом по stop.
        let pause_until = Instant::now() + RECONNECT_DELAY;
        while Instant::now() < pause_until {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    let _ = last_error;
    if com_ok {
        // SAFETY: парная к CoInitializeEx на этом же потоке.
        unsafe { CoUninitialize() };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc(pid: u32, ppid: u32, name: &str) -> ProcEntry {
        ProcEntry {
            pid,
            ppid,
            name: name.to_string(),
        }
    }

    #[test]
    fn webview2_root_prefers_browser_over_audio_service() {
        // screen-share.exe (100) → msedgewebview2.exe (200, браузер)
        //   ├─ msedgewebview2.exe (210, AudioService — рендерит голос зрителя)
        //   └─ msedgewebview2.exe (220, renderer)
        let procs = vec![
            proc(100, 1, "screen-share.exe"),
            proc(200, 100, "msedgewebview2.exe"),
            proc(210, 200, "msedgewebview2.exe"),
            proc(220, 200, "msedgewebview2.exe"),
        ];
        assert_eq!(select_webview2_root(100, &procs), Some(200));
    }

    #[test]
    fn webview2_root_ignores_foreign_process_trees() {
        let procs = vec![
            proc(100, 1, "screen-share.exe"),
            proc(300, 1, "other.exe"),
            proc(310, 300, "msedgewebview2.exe"),
            proc(320, 310, "msedgewebview2.exe"),
        ];
        assert_eq!(select_webview2_root(100, &procs), None);
    }

    #[test]
    fn webview2_root_handles_nested_and_sibling_processes() {
        let procs = vec![
            proc(100, 1, "screen-share.exe"),
            proc(150, 100, "helper.exe"),
            proc(200, 150, "msedgewebview2.exe"), // ближайший WebView2 глубже
            proc(210, 200, "msedgewebview2.exe"),
            proc(400, 1, "unrelated.exe"),
            proc(410, 400, "msedgewebview2.exe"),
        ];
        // 410 не потомок 100 и игнорируется; 200 — самый верхний WebView2
        // в дереве Kadr, поэтому целью будет он, а не его AudioService 210.
        assert_eq!(select_webview2_root(100, &procs), Some(200));
    }

    #[test]
    fn webview2_root_picks_largest_subtree_at_same_depth() {
        let procs = vec![
            proc(100, 1, "screen-share.exe"),
            proc(200, 100, "msedgewebview2.exe"), // браузер с потомками
            proc(201, 200, "msedgewebview2.exe"),
            proc(202, 200, "msedgewebview2.exe"),
            proc(203, 200, "msedgewebview2.exe"),
            proc(300, 100, "msedgewebview2.exe"), // одиночный helper
        ];
        assert_eq!(select_webview2_root(100, &procs), Some(200));
    }

    #[test]
    fn webview2_root_handles_no_children_and_ignores_self() {
        assert_eq!(select_webview2_root(100, &[]), None);
        let procs = vec![proc(100, 1, "screen-share.exe")];
        assert_eq!(select_webview2_root(100, &procs), None);
    }
}
