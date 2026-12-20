# Развёртывание КАДР 4.0.6

## Сервер сигнализации

Проект: `signaling-server` (Cloudflare Worker + Durable Object).

```
cd signaling-server
npm install
npx wrangler deploy
```

Проверка локально:

```
npm run dev            # wrangler dev
npm run dry-run        # сборка без публикации
```

## Web Viewer

```
SS_SIGNALING_URL=https://<worker>.workers.dev npm run build:web
npx wrangler pages deploy web-viewer/dist --project-name kadr2-viewer
```

## Desktop

Адреса зашиваются в установщик при сборке:

```
SS_SIGNALING_URL=https://<worker>.workers.dev \
SS_VIEWER_URL=https://<pages>.pages.dev \
SS_REPO=mlotov/kadr2 \
cd desktop && npx tauri build --bundles nsis
```

Если адреса не заданы, пользователь указывает их в настройках.

## Автоматическая публикация (GitHub Actions)

При push в `main` запускаются два workflow:

- `Deploy Signaling Server (Cloudflare Workers)` — `signaling-server`,
  публикует Worker (deploy-signaling.yml);
- `Deploy Web Viewer (Cloudflare Pages)` — собирает `web-viewer/dist` с
  `SS_SIGNALING_URL` из переменной репозитория и публикует Pages-проект
  `screen-share` (deploy-web.yml).

Нужны секреты репозитория `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
и переменная `SS_SIGNALING_URL`. Фактические адреса на 4.0.6:
https://screen-share-signaling.daglydagly.workers.dev (Worker) и
https://screen-share-bax.pages.dev (Web Viewer). Имена проектов
`screen-share` / `screen-share-signaling` исторические (не `kadr2-*`);
старая инфраструктура `mlotov/kadr` не изменялась.

## Состояние для этой версии

Локальный установщик по умолчанию не содержит адресов: их указывают в
настройках приложения либо собирают с `SS_SIGNALING_URL` и `SS_VIEWER_URL`.
Web Viewer, опубликованный через CI, содержит адрес Worker сигнализации из
переменной репозитория.

## Совместимость

Новая версия использует тот же протокол сигнализации, что и 3.1.x
(совместимость по SDP/ICE и управляющим сообщениям DataChannel).
Изменения 4.0.0 касаются расчётов на клиенте, формат сообщений не ломался.
