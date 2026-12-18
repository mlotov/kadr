// Точка входа Screen Share Desktop (Tauri 2).
// В release-сборке консольное окно не открывается.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    screen_share_lib::run();
}
