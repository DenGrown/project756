# Project756: auth и локальная админка

## Что уже есть

- Пользовательский frontend требует входа.
- Пароли хранятся как `scrypt`-хеши (N=16384, r=8, p=1), а не в открытом виде.
- Сессии — случайный 256-битный токен; в SQLite лежит только SHA-256 хеш.
- Cookie: `HttpOnly`, `SameSite=Lax`, при `AUTH_COOKIE_SECURE=true` ещё и `Secure`.
- У изменяющих запросов обязателен `x-csrf-token` из `/api/auth/me` или `/api/auth/login`.
- Пользователь (`role=user`) может только читать вилки, события, котировки и SSE.
- Администратор дополнительно видит источники, статистику, историю, воркеры и может
  подтверждать/отклонять сопоставления.
- Опасные операции (`/api/run`, restart воркера, maintenance) требуют admin-сессию
  или локальный machine token.

## Первый вход

Первый запуск backend создаёт `admin` и пишет одноразовый пароль:

```
packages/backend/data/initial-admin-password.txt
```

Там же backend создаёт локальный machine token для `status.cmd` и аварийных
скриптов:

```
packages/backend/data/admin-token.txt
```

Этот файл не отдаётся ни одним публичным маршрутом и не должен попадать в git.

Логин по умолчанию — `admin`. После входа смени пароль через админку
(«Пользователи» → «Пароль») и удали файл.

Если файл потерян:

```
npm run auth:admin --workspace backend -- reset admin
```

Команда напечатает новый пароль. Список аккаунтов:

```
npm run auth:admin --workspace backend -- list
```

## Реферальные ссылки и первый вход

Страница «Выберите свои площадки» показывается пользователю после первого входа.
Кнопки «Регистрация» берут ссылки из:

```
config/referrals.json
```

Формат — обычный JSON `{"venueId": "https://..."}`. Пустое значение означает
«ссылка не настроена»; страница не подставляет выдуманный адрес. Настоящие
партнёрские ссылки нужно вписать в этот файл и перезапустить backend.

## Локальная панель

Запускается отдельно от публичного приложения:

```
admin.cmd
```

Открыть: **http://127.0.0.1:4001**

Панель слушает только loopback. **Не публикуй 4001 через Cloudflare Tunnel и не
меняй `ADMIN_HOST` на 0.0.0.0.**

В панели:

- статус backend/frontend/панели;
- start/stop/restart backend/frontend;
- пользователи: создание, роли, бан/разбан, сброс пароля, отзыв сессий;
- активные сессии;
- источники, воркеры и их снимки;
- логи backend/frontend/admin;
- история котировок;
- аудит входов и административных действий;
- диагностика `/api/stats` и `/api/collectors`.

Кнопки процессов по умолчанию запускают локальные `start.cmd`/`stop.cmd` и
`tools/backend.cmd`/`tools/frontend.cmd`. Если backend/frontend установлены как
службы Windows, задай в `start.cmd`/`.env.local.cmd`:

```
set "P756_BACKEND_SERVICE=Project756Backend"
set "P756_FRONTEND_SERVICE=Project756Frontend"
```

Тогда панель использует `sc.exe start|stop <service>`.

## Windows services (NSSM)

Пример для боевого запуска. Пути и имя Node подставь свои.

```bat
nssm install Project756Backend "C:\Program Files\nodejs\node.exe" "C:\Project756\packages\backend\dist\index.js"
nssm set Project756Backend AppDirectory "C:\Project756\packages\backend"
nssm set Project756Backend AppEnvironmentExtra ^
  NODE_ENV=production ^
  COLLECTOR_MODE=hub ^
  ENABLED_SPORTS=esports ^
  ENABLED_SOURCES=1win,polymarket,kalshi,duel,bcgame,roobet,riobet,500casino,cloudbet,olimpbet,pari,fonbet,stake,winline ^
  AUTH_COOKIE_SECURE=true
nssm start Project756Backend
```

Frontend как служба — это отдельный статический сервер (`vite preview` или
nginx/caddy), который раздаёт `packages/frontend/dist` и проксирует `/api` на
`127.0.0.1:4000`. Не запускай `vite dev` как production-службу.

Секреты (`TELEGRAM_BOT_TOKEN`, `ADMIN_PASSWORD`, прокси) держи в переменных
службы или в `.env.local.cmd`, не в git.

## API

Публичный контур после входа:

```
GET /api/arbitrage
GET /api/arbitrage/:id
GET /api/odds
GET /api/events
GET /api/matches
GET /api/rates
GET /api/stream
GET /api/health
```

Auth:

```
POST /api/auth/login
GET  /api/auth/me
POST /api/auth/logout
```

Только admin:

```
GET  /api/sources
GET  /api/collectors
GET  /api/collectors/live
GET  /api/stats
GET  /api/history
POST /api/matches/:id/review
POST /api/collectors/:source/restart
POST /api/run
POST /api/maintenance/prune
```

## Cookie Secure и туннель

Для локального HTTP:

```
AUTH_COOKIE_SECURE=false
```

Для HTTPS-туннеля:

```
AUTH_COOKIE_SECURE=true
```

Если туннель терминирует TLS, backend всё равно должен считать cookie Secure;
`SameSite=Lax` оставлен для нормальной работы SSE и обычных GET-переходов.
