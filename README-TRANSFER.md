# Project756 — перенос на другой ПК

Комплект собран: **2026-11-03**.

Целевой путь на новом компьютере:

```text
C:\Project756
```

Не запускай проект прямо с USB-флешки или сетевой папки — сначала скопируй папку `Project756` на локальный SSD.

## Что внутри

```text
C:\Project756-transfer\
  Project756\                  ← копировать на новый ПК
  README-TRANSFER.md           ← этот файл
  AGENT_PROMPT.md              ← промт для агента на новом ПК
```

В папке `Project756` (итого ~5,48 ГБ):

- исходники backend/frontend;
- `package.json`, `package-lock.json`;
- `start.cmd`, `stop.cmd`, `status.cmd`, `admin.cmd`;
- `config/referrals.json`;
- документация `docs/`, `AGENTS.md`, `README.md`;
- `.env.local.cmd` с локальными секретами;
- `packages/backend/data/project756.db` — консистентная копия базы;
- `packages/backend/data/admin-token.txt`;
- `packages/backend/data/initial-admin-password.txt`;
- `packages/backend/data/profiles/` — профили Playwright (~5,46 ГБ);
- собранный `dist` frontend/backend.

## Что не включено

- `node_modules` — устанавливается заново через `npm ci`;
- `.git` — история репозитория не нужна для запуска и не содержит текущих незакоммиченных изменений;
- `logs`, `backups` — старые служебные файлы;
- исходные `project756.db-wal` / `project756.db-shm` — вместо них сделан компактный снимок через `VACUUM INTO`.

Проверка базы: `PRAGMA integrity_check = ok`. Количество строк во всех таблицах совпадает с исходной базой. Контрольные суммы базы, lock-файла, `.env.local.cmd` и admin-токена лежат в `MANIFEST-SHA256.txt`.

## Первый запуск на новом ПК

Нужны Windows и Node.js **24.x** (минимум 22.5).

```bat
cd /d C:\Project756
npm ci
npx playwright install chromium
npm run typecheck
npm test
npm run build
```

Проверить, что `.env.local.cmd` лежит в корне проекта. Если его нет:

```bat
copy .env.example .env.local.cmd
```

Затем заполнить значения по образцу. В текущем комплекте `.env.local.cmd` уже есть.

Запуск:

```bat
start.cmd
admin.cmd
```

Адреса:

- API: `http://127.0.0.1:4000`
- frontend: `http://127.0.0.1:5173`
- админка: `http://127.0.0.1:4001` — только локально.

Проверка:

```bat
status.cmd
```

Ожидаемо: `385 passed`, `typecheck` и `build` без ошибок.

## Профили браузеров

`packages/backend/data/profiles` содержит cookies и сессии площадок. Это позволяет не логиниться заново, но после переноса часть сессий может стать недействительной из-за смены IP/устройства. Если источник перестал авторизовываться — открой его профиль Playwright и войди заново.

Если профили не нужны, папку `profiles` можно удалить, чтобы уменьшить размер переноса с ~5,5 ГБ до нескольких сотен мегабайт. Тогда все нужные аккаунты придётся авторизовать заново.

## Секреты

В комплекте есть:

- `.env.local.cmd`;
- `admin-token.txt`;
- `initial-admin-password.txt`;
- cookies в профилях браузеров.

Не отправляй эту папку в облако/репозиторий и не передавай третьим лицам. После переноса желательно:

1. Сменить пароль администратора.
2. Перевыпустить `admin-token.txt`.
3. При необходимости заменить Telegram-токен и прокси-пароли.

## Текущее состояние домена

Домен: `756arb.xyz`.

- регистрация: NameSilo;
- DNS-зона: Cloudflare;
- назначенные Cloudflare NS: `dax.ns.cloudflare.com`, `gigi.ns.cloudflare.com`;
- на момент сборки RDAP уже показывал Cloudflare NS, но родительская зона `.xyz` всё ещё отдавала `ns1–ns4.jino.ru`; то есть смена NS в регистраторе требует проверки/завершения;
- DNS-записей в Cloudflare пока нет;
- сайт ещё не опубликован.

После того как `nslookup -type=NS 756arb.xyz 1.1.1.1` начнёт возвращать Cloudflare NS, можно настраивать Cloudflare Tunnel. Не добавляй A-запись на домашний IP.

## Публикация (после активации NS)

Схема:

```text
756arb.xyz
  → Cloudflare Tunnel
  → Caddy 127.0.0.1:8080
  → frontend dist
  → /api/* → backend 127.0.0.1:4000
```

Админку `4001` наружу не публиковать. Frontend `vite dev` на публичный домен не выставлять — только собранный `dist`.

Необходимые настройки:

```text
AUTH_COOKIE_SECURE=true
CORS_ORIGIN=https://756arb.xyz
```

Проверить после публикации:

- `https://756arb.xyz` открывается;
- `/api/health` — 200;
- `/api/arbitrage` без входа — 401;
- вход, onboarding, SSE, смена пароля, logout;
- `4001` недоступен из интернета.

## Важно

- Проект сейчас **не закоммичен**; не выполнять `git reset`, `git checkout`, `git clean` без разрешения.
- База SQLite должна обслуживаться только одним процессом backend.
- Не копировать `project756.db` на лету при работающем backend — для переноса уже сделан корректный снимок.
- Если на новом ПК другой пользователь Windows, пути в профилях Playwright и службах нужно поправить.
