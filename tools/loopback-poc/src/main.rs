// PoC: WASAPI process loopback (EXCLUDE/INCLUDE) → WAV.
// Запуск: loopback-poc <PID> <exclude|include> <out.wav> <seconds>
// Использует тот же модуль, что и приложение Kadr.

#[path = "../../../desktop/src-tauri/src/audio_loopback.rs"]
#[allow(dead_code)]
mod audio_loopback;

use std::fs::File;
use std::io::{Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 5 {
        eprintln!("Использование: loopback-poc <PID> <exclude|include> <out.wav> <seconds>");
        std::process::exit(2);
    }
    let pid: u32 = args[1].parse().expect("PID");
    let exclude = match args[2].as_str() {
        "exclude" => true,
        "include" => false,
        _ => {
            eprintln!("Режим: exclude или include");
            std::process::exit(2);
        }
    };
    let out = &args[3];
    let seconds: u64 = args[4].parse().expect("секунды");

    println!(
        "Windows build {} (поддержка: {})",
        audio_loopback::os_build_number(),
        audio_loopback::is_supported()
    );
    println!(
        "Захват: PID {pid}, режим {}, формат {}",
        if exclude { "EXCLUDE (всё, кроме дерева PID)" } else { "INCLUDE (только дерево PID)" },
        audio_loopback::format_description()
    );

    let mut file = File::create(out).expect("создать WAV");
    file.write_all(&[0u8; 44]).expect("заголовок");

    let stop = AtomicBool::new(false);
    let done = AtomicBool::new(false);
    let started = Instant::now();
    let deadline = started + Duration::from_secs(seconds);

    let mut final_chunks: u64 = 0;
    let mut final_bytes: u64 = 0;
    let mut final_reconnects: u32 = 0;
    let mut final_error: Option<String> = None;

    std::thread::scope(|scope| {
        scope.spawn(|| {
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
                if done.load(Ordering::Relaxed) {
                    return;
                }
            }
            stop.store(true, Ordering::Relaxed);
        });

        let mut chunks: u64 = 0;
        let mut bytes_total: u64 = 0;
        let mut sec_sum_sq: f64 = 0.0;
        let mut sec_samples: u64 = 0;
        let mut sec_start = 0u64;
        let mut file_w = file.try_clone().expect("clone");
        let mut on_chunk = |data: &[u8]| -> bool {
            file_w.write_all(data).expect("запись PCM");
            chunks += 1;
            bytes_total += data.len() as u64;
            for s in data.chunks_exact(2) {
                let v = i16::from_le_bytes([s[0], s[1]]) as f64;
                sec_sum_sq += v * v;
                sec_samples += 1;
            }
            let elapsed = started.elapsed().as_secs();
            if elapsed > sec_start {
                let rms = if sec_samples > 0 { (sec_sum_sq / sec_samples as f64).sqrt() } else { 0.0 };
                let dbfs = if rms > 0.0 { 20.0 * (rms / 32768.0).log10() } else { -120.0 };
                println!("  {sec_start}–{elapsed} с: RMS {dbfs:.1} dBFS, блоков {chunks}");
                sec_start = elapsed;
                sec_sum_sq = 0.0;
                sec_samples = 0;
            }
            !stop.load(Ordering::Relaxed)
        };

        let mut ready_ok: Option<bool> = None;
        let mut ready_err: Option<String> = None;
        let mut reconnects: u32 = 0;
        let mut ready = |res: Result<(), String>| match res {
            Ok(()) => ready_ok = Some(true),
            Err(e) => {
                ready_ok = Some(false);
                ready_err = Some(e);
            }
        };
        let mut on_rec = |count: u32, reason: &str| {
            reconnects = count;
            println!("  переактивация #{count}: {reason}");
        };
        audio_loopback::run_loopback(&stop, pid, exclude, &mut ready, &mut on_chunk, &mut on_rec);
        done.store(true, Ordering::Relaxed);
        final_chunks = chunks;
        final_bytes = bytes_total;
        final_reconnects = reconnects;
        if ready_ok == Some(false) {
            final_error = Some(ready_err.unwrap_or_default());
        }
    });

    let data_size = final_bytes.min(u32::MAX as u64) as u32;
    file.seek(SeekFrom::Start(0)).expect("seek");
    let mut h = Vec::with_capacity(44);
    h.extend_from_slice(b"RIFF");
    h.extend_from_slice(&(36 + data_size).to_le_bytes());
    h.extend_from_slice(b"WAVEfmt ");
    h.extend_from_slice(&16u32.to_le_bytes());
    h.extend_from_slice(&1u16.to_le_bytes());
    h.extend_from_slice(&audio_loopback::CHANNELS.to_le_bytes());
    h.extend_from_slice(&audio_loopback::SAMPLE_RATE.to_le_bytes());
    let block_align = audio_loopback::CHANNELS * audio_loopback::BITS_PER_SAMPLE / 8;
    h.extend_from_slice(&(audio_loopback::SAMPLE_RATE * block_align as u32).to_le_bytes());
    h.extend_from_slice(&block_align.to_le_bytes());
    h.extend_from_slice(&audio_loopback::BITS_PER_SAMPLE.to_le_bytes());
    h.extend_from_slice(b"data");
    h.extend_from_slice(&data_size.to_le_bytes());
    file.write_all(&h).expect("заголовок");

    if let Some(err) = final_error {
        eprintln!("Ошибка активации: {err}");
        std::process::exit(1);
    }
    println!(
        "Готово: блоков {final_chunks}, байт {final_bytes}, переактиваций {final_reconnects}"
    );
}
