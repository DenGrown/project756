# Project756 — перенос на другой компьютер и публичный хостинг

Дата среза: **2026-11-02**. Это не инструкция «в идеале», а состояние текущего
рабочего дерева, включая незакоммиченные изменения.

> **Важно:** в проекте много незакоммиченных изменений. Не делай `git checkout`,
> `git reset`, `git clean` и не коммить без отдельного разрешения владельца.
> Переносить нужно **рабочее дерево**, а не только последний коммит.

## 1. Что сейчас запущено

- backend/API: `http://127.0.0.1:4000`
- frontend: `http://127.0.0.1:5173` (Vite dev; для продакшена нужен build + static server)
- локальная админка: `http://127.0.0.1:4001` (только loopback)
- режим сбора: `COLLECTOR_MODE=hub` + дочерние воркеры источников
- продукт сейчас: **только киберспорт** (`ENABLED_SPORTS=esports`)
- публичный режим: только положительные вилки; вход по аккаунту
- live: BetBy-источники Riobet / BC.Game / 500 Casino; Roobet live сломан
- прематч: интервалы 15 секунд у воркеров; hub пересчитывает раз в секунду
- первый вход: страница выбора площадок, выбор сохраняется в `users.selected_sources_json`
- реферальные ссылки: `config/referrals.json` (пустые = «ссылка не настроена»)
- UI: звук новых вилок, светлая/тёмная тема, общий банк (минимум $100, локально)
- таймер карточки: «Проверено» по `lastSeenAt`, а не по времени изменения кэфа
- тесты на срезе: **385 passed**, `npm run typecheck` и `npm run build` проходят

## 2. Железо и ОС

Текущая машина: Windows, Node **v24.20.0**. Проект завязан на:

- Windows batch-файлы `start.cmd`, `stop.cmd`, `status.cmd`, `admin.cmd`;
- Playwright/Chromium и постоянные профили браузеров;
- Windows-пути и профили в `packages/backend/data/profiles`;
- NSSM/`sc.exe` как опциональный способ запуска служб.

**Рекомендуемый перенос — на Windows-машину.** Linux-перенос возможен, но требует
переписать batch-скрипты на systemd/docker, проверить Playwright и заново решить
проблемы геоблоков площадок.

Минимально удобно: 8–16 ГБ RAM, 4+ CPU, SSD, стабильный интернет. Для 16
источников с браузерными профилями лучше 16 ГБ: Chromium-контексты дорогие по
памяти, даже если backend сам по себе небольшой.

## 3. Что копировать

Обязательно:

```text
Project756/
  package.json
  package-lock.json
  start.cmd
  stop.cmd
  status.cmd
  admin.cmd
  .env.example
  config/referrals.json
  packages/backend/src/
  packages/frontend/src/
  packages/frontend/public/
  packages/backend/data/project756.db
  packages/backend/data/project756.db-wal
  packages/backend/data/project756.db-shm
  .env.local.cmd                 ← секреты, только защищённой передачей
  packages/backend/data/admin-token.txt
  packages/backend/data/initial-admin-password.txt
```

Не копировать как «исходники»:

```text
node_modules/
dist/
logs/
*.log
```

Их нужно пересобрать/пересоздать на новой машине.

### Профили браузеров

`packages/backend/data/profiles/` — около **6,1 ГБ**, десятки тысяч файлов.
В них cookies, сессии и прохождения проверок. Варианты:

1. **Перенести профили** защищённой передачей. Быстрее для продолжения работы,
   но это чувствительные данные: на новой машине смени пароли/сессии, если есть
   сомнения.
2. **Не переносить** и заново пройти логины/капчи на площадках. Чище с точки
   зрения безопасности, но дольше.

### Размер БД

На срезе:

- `project756.db` — ~440 МБ;
- `project756.db-wal` — ~304 МБ;
- `project756.db-shm` — ~0,6 МБ.

Перед копированием **останови все процессы** и сделай WAL checkpoint. Не копируй
WAL отдельно от основной БД, иначе получишь несогласованный снимок. Предпочтительно
сделать backup через SQLite, а не `copy` на живой базе.

Пример остановки:

```bat
stop.cmd
```

Админка на 4001 не входит в `stop.cmd`; её нужно закрыть отдельно.

Проверка checkpoint (после остановки backend):

```bat
node -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync('packages/backend/data/project756.db'); console.log(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all()); db.close();"
```

После переноса смени:

- пароль администратора (`npm run auth:admin --workspace backend -- reset admin`);
- локальный `admin-token.txt`;
- секреты Telegram/прокси, если они были скомпрометированы.

## 4. Установка на новом компьютере

1. Установить Node.js **22.5+** (лучше 24.x, как на текущей машине).
2. Установить Git (если переносишь через репозиторий) и 7-Zip для архива.
3. Скопировать рабочее дерево.
4. Установить зависимости:

```bat
npm ci
```

5. Установить Chromium для Playwright:

```bat
npx playwright install chromium
```

6. Проверить переменные:

```bat
copy .env.example .env.local.cmd
```

В `.env.local.cmd` перенести реальные ключи из старого файла. Не коммитить его.

7. Заполнить `config/referrals.json` реальными реферальными ссылками. Пустые
   значения — это нормальное состояние: страница покажет «ссылка не настроена»,
   а не поведёт пользователя на выдуманный адрес.

8. Собрать и проверить:

```bat
npm run build
npm test
npm run typecheck
```

9. Запустить:

```bat
start.cmd
admin.cmd
```

10. Проверить:

```bat
status.cmd
```

Ожидаемо: API `4000`, frontend `5173`, admin `4001`; логи не содержат
`EADDRINUSE`, `SQLITE_BUSY` или ошибок авторизации.

## 5. Варианты хостинга

### Вариант A — домашний Windows-ПК + Cloudflare Tunnel (рекомендуется на старте)

Плюсы:

- сохраняются текущие браузерные профили, прокси и геолокация;
- не нужно переписывать сборщики;
- не открываются входящие порты;
- Cloudflare даёт HTTPS и скрывает IP.

Минусы:

- ПК должен быть включён, лучше с UPS;
- домашний интернет и электричество — единая точка отказа;
- нельзя sleep/hibernate;
- публичный трафик идёт через домашний канал.

Схема:

```text
Пользователь → Cloudflare (TLS/DNS) → Tunnel → 127.0.0.1:5173
                                      → 127.0.0.1:4000/api
```

Админка `4001` **не** публикуется.

### Вариант B — Windows VPS

Плюсы: стабильность, автозапуск, независимость от домашнего ПК.

Минусы: букмекеры часто блокируют datacenter IP; нужны резидентные прокси;
Chromium на VPS дорогой по RAM; геоблоки и CAPTCHA никуда не исчезают.

Если выбирать VPS, сначала сделать тестовый прогон всех источников с этого IP
до оплаты долгого тарифа.

### Вариант C — Linux VPS

Возможно, но это отдельный проект миграции:

- переписать `.cmd` на systemd;
- проверить Playwright/шрифты/пути;
- перенести SQLite и профили;
- заново проверить прокси и геоблоки.

Не начинать с Linux «просто потому, что VPS дешевле», если нет отдельного
времени на отладку сборщиков.

### Вариант D — гибрид

Локальный Windows-ПК собирает данные и хранит SQLite; наружу отдаётся только
frontend/API через Tunnel. Это тот же вариант A; отдельный VPS для frontend не
даёт пользы, пока API и БД остаются дома.

## 6. Домен

Для локальной работы домен не нужен.

Для публичного доступа:

- **быстрый Cloudflare Quick Tunnel** — без домена, но URL случайный и меняется
  после перезапуска. Для теста годится, для пользователей — нет;
- **именованный Cloudflare Tunnel** — нужен домен, делегированный в Cloudflare;
- голый `IP:4000` — плохо: нет нормального HTTPS/cookie, неудобно и небезопасно.

Рекомендация: купить **.com** или **.app**:

- `project756.com`
- `project756.app`
- `project756.io` (дороже)
- `project756.xyz` (дешёвый, но выглядит менее солидно)

Проверить доступность у регистратора (Cloudflare Registrar, Namecheap, Porkbun).
Не занимать чужой бренд и не использовать `web3betcan` без прав. Для русской
аудитории можно рассмотреть `.ru`, но уточнить требования регистратора.

Ориентир: `.com` — примерно $10–15/год, `.app` — около $15–20/год, `.io` —
дороже. HTTPS-сертификат через Cloudflare бесплатный.

## 7. Публикация через Cloudflare Tunnel

1. Домен добавить в Cloudflare, дождаться NS.
2. Установить `cloudflared` как службу Windows.
3. Создать tunnel `project756`.
4. DNS:
   - `app.example.com` → tunnel → `http://127.0.0.1:5173`
   - `api.example.com` → tunnel → `http://127.0.0.1:4000`
     (или один origin с проксированием `/api`)
5. Настроить:
   - `AUTH_COOKIE_SECURE=true`
   - `CORS_ORIGIN=https://app.example.com`
   - frontend `/api` proxy на backend
6. Не публиковать `4001`, не открывать RDP/4000/5173 в firewall.
7. Проверить вход, onboarding, SSE, смену пароля, logout, 401/403.

Для production frontend собрать `npm run build` и раздавать
`packages/frontend/dist` через Caddy/nginx/`vite preview`; **не** выставлять
`vite dev` как публичный сервер.

## 8. Windows-службы (NSSM)

NSSM — обёртка, превращающая `node dist/index.js` в службу Windows. Служба
запускается при загрузке, работает без консоли и может перезапускаться.

Пример:

```bat
nssm install Project756Backend "C:\Program Files\nodejs\node.exe" "C:\Project756\packages\backend\dist\index.js"
nssm set Project756Backend AppDirectory "C:\Project756\packages\backend"
nssm set Project756Backend AppEnvironmentExtra ^
  NODE_ENV=production ^
  COLLECTOR_MODE=hub ^
  ENABLED_SPORTS=esports ^
  AUTH_COOKIE_SECURE=true
nssm start Project756Backend
```

Frontend — отдельная служба со статическим сервером. В `start.cmd`/`.env.local.cmd`
задать `P756_BACKEND_SERVICE` и `P756_FRONTEND_SERVICE`, чтобы админка
использовала `sc.exe`.

## 9. Что проверить после переноса

1. `npm ci`, `npm run build`, `npm test`, `npm run typecheck`.
2. API `4000` и frontend `5173` отвечают.
3. `/api/health` — 200.
4. `/api/arbitrage` без сессии — 401.
5. Вход `admin`, onboarding/выбор площадок.
6. Админка `4001`, sources/logs/users/sessions.
7. Stop/start через админку; панель не должна умирать.
8. `AUTH_COOKIE_SECURE=true` при HTTPS.
9. Проверить реальные реферальные ссылки в `config/referrals.json`.
10. Проверить SSE и обновление live/премата.
11. Проверить, что `4001` не доступна из интернета.
12. Сделать резервную копию БД и `config/referrals.json`.

## 10. Известные проблемы на срезе

- Gamdom удалён из проекта 08.11.2026 вместе с адаптером и настройками.
- Roobet live отдаёт пустые/частичные ответы; прематч Roobet тоже бывает stale.
- Hokori/Xipto и подобные матчи не видны в live, потому что live не подключён
  для PARI/Fonbet/Olimpbet/Winline.
- Kalshi — огромные «вилки» на 90–100% из-за цены Kalshi 0.06–0.09 и
  **глубины 0.01**; это не исполнимая вилка, движок уже пишет предупреждение.
- Kalshi может отдавать старый `occurrence_datetime` для перенесённого матча;
  добавлен запрос спортивного milestone, но это надо тестировать на новых
  событиях.
- Роль home/away у Kalshi и книг может быть противоположной; в pipeline
  добавлена защитная коррекция по `competitorName`.
- Реферальные ссылки пока пустые.
- Проект не коммитил; рабочее дерево содержит много изменений.
