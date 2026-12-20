# Сборка КАДР 4.0.0

## Требования

- Windows 10/11 x64
- Node.js 20 или новее
- Rust 1.77.2 или новее
- WebView2 Runtime (в Windows 11 уже есть)

## Внимание: GNU-таргет Rust

Если `rustc -vV` показывает `x86_64-pc-windows-gnu`, нужны binutils
(dlltool). В этом проекте проверено с MSYS2:

```
PATH="/c/msys64/mingw64/bin:$PATH" cargo check --locked
```

Без этого сборка падает с `error calling dlltool 'dlltool.exe': program not found`.

## Фронтенд

```
npm run build:web      # web-viewer/dist
npm run build:desktop  # desktop/dist
```

Адреса по умолчанию задаются переменными:

- `SS_SIGNALING_URL` — сервер сигнализации;
- `SS_VIEWER_URL` — сайт просмотра;
- `SS_REPO` — репозиторий (по умолчанию `mlotov/kadr2`).

## Установщик Windows

```
cd desktop
npx tauri build --bundles nsis
```

Результат: `desktop/src-tauri/target/release/bundle/nsis/`.

## Тесты

```
node --test "tests/*.test.mjs"
cd desktop/src-tauri && cargo test --locked
```
