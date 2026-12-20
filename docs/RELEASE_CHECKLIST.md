# Чек-лист релиза КАДР 4.0.7

## Перед сборкой

- [x] Версия 4.0.7 в `package.json`, `desktop/package.json`,
      `desktop/src-tauri/Cargo.toml`, `desktop/src-tauri/Cargo.lock`,
      `desktop/src-tauri/tauri.conf.json`
- [x] Идентификатор `dev.kadr.desktop` (параллельно со старым KADR)
- [x] Ссылки на репозиторий ведут в `mlotov/kadr2`
- [x] Секретов в репозитории и в установщике нет
- [x] `node --test --test-reporter=tap "tests/*.test.mjs"` — 207/207
- [x] `node tests/playback-mixer.browser.mjs` (Chromium + WebRTC, RMS) — OK
- [x] `cargo test --locked` — 12 passed, 1 ignored
- [x] `rustfmt --check` по `desktop/src-tauri/src/*.rs` — OK
- [x] `node scripts/build-web.mjs` — 45 файлов, 412.4 КБ
- [x] `node scripts/build-desktop.mjs` — 48 файлов, 665.8 КБ
- [x] `node --check` изменённых JS — OK

## Сборка

- [x] `npx --no-install tauri build --bundles nsis` (Tauri CLI 2.13.0,
      Rust 1.100.1 GNU, MSYS2 binutils в PATH) — OK, ~1.3 мин
      (инкрементальная сборка)
- [x] Установщик `KADR_4.0.7_x64-setup.exe` (NSIS, currentUser) —
      1 574 208 байт
- [x] SHA-256:
      `8e6efafbb7c39e8fc048783283f3178b4b2898b2cc8b79abb72817d15b89fc02`
- [x] `SHA256SUMS-4.0.7.txt` подготовлен в формате `hash *filename`
- [x] Копия установщика с ASCII-именем совпадает по размеру и SHA-256
      с оригиналом из `bundle/nsis`
- [x] Authenticode: `NotSigned` (сертификат не предоставлен)
- [x] VersionInfo файла: 4.0.7; PE-заголовок `MZ`

## Проверка установщика

- [ ] Установка на чистую систему
- [ ] Первый запуск, WebView2 присутствует
- [ ] Создание комнаты
- [ ] Подключение Web Viewer в браузере
- [ ] Передача видео и системного звука
- [ ] Включение микрофона зрителя на Android/iOS и сравнение звука
      трансляции до/после (4.0.6)
- [ ] Web Viewer на телефоне: два ползунка «Звук экрана» / «Голос
      ведущего», мастер-выключатель, сохранение настроек (4.0.7)
- [ ] Остановка трансляции
- [ ] Повторный запуск
- [ ] Удаление приложения

Проверка установки не выполнялась: она меняет систему пользователя,
а второго устройства и телефона для сквозной проверки не было.
Установщик проверен как корректный NSIS-архив PE с версией 4.0.7;
размер и SHA-256 совпадают; запуск приложения не проверялся.

## Публикация

- [x] Коммит кода и документации 4.0.7 в `main`
- [x] Тег `v4.0.7`
- [x] Push в `mlotov/kadr2` (ветка `main` и тег `v4.0.7`)
- [x] GitHub Release `v4.0.7` (не draft, не prerelease, latest) с
      установщиком, `SHA256SUMS-4.0.7.txt` и `CHANGELOG.md`
- [x] Скачанный с GitHub установщик совпадает по SHA-256 с исходным
- [x] Ссылка на скачивание проверена:
      https://github.com/mlotov/kadr2/releases/download/v4.0.7/KADR_4.0.7_x64-setup.exe
- [x] Старый репозиторий `mlotov/kadr` не изменён (push выполнялся только
      в `mlotov/kadr2`)

Фактические результаты на 20.12.2026:

- коммиты: `975a401` (код и тесты 4.0.7), `c4120ec` (документация 4.0.7);
  тег `v4.0.7` на `c4120ec`;
- Release: https://github.com/mlotov/kadr2/releases/tag/v4.0.7 —
  `KADR_4.0.7_x64-setup.exe` 1 574 208 байт, `SHA256SUMS-4.0.7.txt`,
  `CHANGELOG.md`; `isDraft: false`, `isPrerelease: false`, latest; название
  «КАДР 4.0.7 — Web Audio-микшер и раздельные громкости в Web Viewer»;
- скачанный через `releases/download` установщик: 1 574 208 байт,
  SHA-256 `8e6efafbb7c39e8fc048783283f3178b4b2898b2cc8b79abb72817d15b89fc02`
  — совпадает с локальным; PE-заголовок `MZ`;
- CI (run 50640739923, коммит `c4120ec`): success — JS-тесты 207/207 и
  сборки фронтендов, аудиоинтеграционный тест, проверка Worker, `cargo check`,
  `cargo test` (12 passed, 1 ignored), `cargo fmt --check`.

## Публикация Web Viewer и сигнализации

Публикация выполняется автоматически workflow `Deploy Web Viewer` и
`Deploy Signaling Server` при push в `main` (секреты Cloudflare настроены
в репозитории). Адреса: https://screen-share-bax.pages.dev и
https://screen-share-signaling.daglydagly.workers.dev.

- [x] Workflow `Deploy Web Viewer` завершился успешно после push 4.0.7
- [x] Workflow `Deploy Signaling Server` завершился успешно
- [x] Опубликованный `player.js`/`playback-mixer.js`/`viewer.js` содержат
      код 4.0.7 (`PlaybackMixer`, `volumeVoice`, `createIosMicSessionGuard`),
      а не прежнюю сборку

Фактические результаты:

- `Deploy Web Viewer` (run 50640739885) и `Deploy Signaling Server`
  (run 50640739949) для push `c4120ec` — success;
- живой https://screen-share-bax.pages.dev: HTML (HTTP 200) содержит два
  ползунка `#volume` и `#volumeVoice`, подписи «Звук экрана»/«Голос
  ведущего», `mixNote` и не содержит старого обещания «звук трансляции не
  меняется»; `/src/player.js` (17 690 байт) — `PlaybackMixer`;
  `/src/playback-mixer.js` (HTTP 200, 11 227 байт) — `PlaybackMixer`;
  `/src/audio-session.js` (HTTP 200) — `audioSession`;
  `/shared/webrtc/audio-routing.js` (HTTP 200) — `classifyRemoteAudioTrack`;
  `/src/viewer.js` (HTTP 200, 43 385 байт) — `setSystemVolume`, `volumeVoice`,
  импорт `playback-mixer`, `createIosMicSessionGuard`;
- `GET https://screen-share-signaling.daglydagly.workers.dev/health` —
  HTTP 200, `{"ok":true,"service":"screen-share-signaling","protocol":2}`.

## Известные ограничения релиза

- Установщик не подписан сертификатом Authenticode: SmartScreen может
  показать предупреждение.
- Локальный установщик не содержит адресов сервера по умолчанию: их нужно
  указать в настройках приложения либо собрать с `SS_SIGNALING_URL` /
  `SS_VIEWER_URL`.
- Cloudflare-инфраструктура развёрнута под именами `screen-share` и
  `screen-share-signaling` (не `kadr2-*`).
- Portable-версия и MSI не собирались: в проекте настроен только NSIS.
- На iOS Safari активный микрофон зрителя по-прежнему может ухудшать
  воспроизведение (ограничение WebKit 311451); обход
  `navigator.audioSession` (`play-and-record` → `playback`) по отчётам
  помогает не на всех версиях и на устройстве NOT TESTED.
- На Android Chrome при включённом микрофоне браузер может переключать
  аудиорежим в communication mode (ограничение Chromium): звук вывода может
  меняться независимо от Web Audio-микшера; помогают раздельные ползунки и
  наушники, полного обхода на стороне страницы нет.
- Без Web Audio (резервный режим) доступна только общая громкость «Звук
  экрана», отдельная громкость «Голос ведущего» не работает.
- Реальная передача между двумя устройствами, 90/120 Гц, кодеки
  VP9/AV1/HEVC, голос зрителей, микрофон зрителя и ползунки громкости на
  реальных телефонах Android/iOS не проверялись вживую (NOT TESTED).
