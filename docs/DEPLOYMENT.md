# Развёртывание КАДР 4.0.0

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

## Состояние для этой версии

Ресурсы `kadr2-signaling` и `kadr2-viewer` **не созданы**: в сессии не
было авторизации Cloudflare. Старая инфраструктура `mlotov/kadr` не
изменялась. Установщик по умолчанию не содержит адресов.

## Совместимость

Новая версия использует тот же протокол сигнализации, что и 3.1.x
(совместимость по SDP/ICE и управляющим сообщениям DataChannel).
Изменения 4.0.0 касаются расчётов на клиенте, формат сообщений не ломался.
