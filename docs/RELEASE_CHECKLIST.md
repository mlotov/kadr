# Чек-лист релиза КАДР 4.0.5

## Перед сборкой

- [x] Версия 4.0.5 в `package.json`, `desktop/package.json`,
      `desktop/src-tauri/Cargo.toml`, `desktop/src-tauri/Cargo.lock`,
      `desktop/src-tauri/tauri.conf.json`
- [x] Идентификатор `dev.kadr.desktop` (параллельно со старым KADR)
- [x] Ссылки на репозиторий ведут в `mlotov/kadr2`
- [x] Секретов в репозитории и в установщике нет
- [x] `node --test "tests/*.test.mjs"` — 185/185
- [x] `cargo test --locked` — 12 passed, 1 ignored
- [x] `node scripts/build-web.mjs` — 41 файл, 360.4 КБ
- [x] `node scripts/build-desktop.mjs` — 47 файлов, 655.9 КБ
- [x] `node --check` изменённых JS — OK

## Сборка

- [x] `npx --no-install tauri build --bundles nsis` (Tauri CLI 2.13.0,
      Rust 1.100.1 GNU, MSYS2 binutils в PATH) — OK, 4 мин 14 с
- [x] Установщик `KADR_4.0.5_x64-setup.exe` (NSIS, currentUser) —
      1 570 854 байта
- [x] SHA-256:
      `fe01a70bde1de0c0b09146fd194d67e5672f1c9fb589eb4b391a9955fd94b1a9`
- [x] `SHA256SUMS-4.0.5.txt` подготовлен в формате `hash *filename`
- [x] Копия установщика с ASCII-именем совпадает по размеру и SHA-256
      с оригиналом из `bundle/nsis`
- [x] Authenticode: `NotSigned` (сертификат не предоставлен)

## Проверка установщика

- [ ] Установка на чистую систему
- [ ] Первый запуск, WebView2 присутствует
- [ ] Создание комнаты
- [ ] Подключение Web Viewer в браузере
- [ ] Передача видео и системного звука
- [ ] Новые разрешения 540p/900p, FPS 25/50, кодеки
- [ ] Остановка трансляции
- [ ] Повторный запуск
- [ ] Удаление приложения

Проверка установки не выполнялась: она меняет систему пользователя,
а второго устройства для сквозной проверки трансляции не было.
Установщик проверен как корректный NSIS-архив PE32 с версией 4.0.5;
размер и SHA-256 совпадают; запуск приложения не проверялся.

## Публикация

- [x] Commit документации `cd4eb37` и тег `v4.0.5` (на `cd4eb37`)
- [x] Push в `mlotov/kadr2` (ветка main и тег `v4.0.5`)
- [x] GitHub Release v4.0.5 (не draft, не prerelease, latest):
      https://github.com/mlotov/kadr2/releases/tag/v4.0.5
      с установщиком, `SHA256SUMS-4.0.5.txt` и `CHANGELOG.md`
- [x] Скачанный с GitHub установщик совпадает по SHA-256 с исходным:
      `fe01a70bde1de0c0b09146fd194d67e5672f1c9fb589eb4b391a9955fd94b1a9`,
      1 570 854 байта
- [x] Ссылка на скачивание проверена:
      https://github.com/mlotov/kadr2/releases/download/v4.0.5/KADR_4.0.5_x64-setup.exe
- [x] Старый репозиторий `mlotov/kadr` не изменён

## Известные ограничения релиза

- Установщик не подписан сертификатом Authenticode: SmartScreen может
  показать предупреждение.
- Адрес сервера сигнализации по умолчанию не задан: его нужно указать
  в настройках приложения либо собрать с `SS_SIGNALING_URL`.
- Новая инфраструктура Cloudflare (`kadr2-signaling`, `kadr2-viewer`) не
  создана: нет авторизации Cloudflare у владельца.
- Portable-версия и MSI не собирались: в проекте настроен только NSIS.
- Реальная передача между двумя устройствами, 90/120 Гц, кодеки
  VP9/AV1/HEVC и голос зрителей не проверялись вживую (NOT TESTED).
