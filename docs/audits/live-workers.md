# Аудит постоянных live-воркеров Project756

> **Режим:** read-only. Код, конфиги, `start.cmd`, production-процессы и база не изменялись.
> **Дата:** 2026-11-08.
> **Снимок API:** `2026-11-08T20:18:46Z` (UTC).
> **Источники:** `/api/collectors`, `/api/collectors/live`, `/api/stats`, `/api/live/status`; `Win32_Process`; `logs/backend.log`; исходники `packages/backend/src`.
> Admin-токен читался из `packages/backend/data/admin-token.txt` и в отчёт не выводится.

## 1. Короткий ответ

- **Live-воркеров фактически 14**, prematch-воркеров — **17**. Все 31 процесса в состоянии `running`, у всех `restarts=0`, `lastStartedAt=2026-11-08T20:02:55Z` (uptime на снимке ≈ 15 мин 51 с).
- `/api/collectors/live`: 14 источников со свежими live-снимками. **Kalshi и Pari** не имеют live-воркера и live-снимка. **Roobet** не имеет live-воркера, но в `live_snapshots` лежит старый снимок от `2026-11-04T19:20:19Z` — он `fresh=false` и в расчёт не попадает.
- В текущем `logs/backend.log` (11:07–20:20 UTC): **140 полных стартов supervisor**, из них **138 явных `[tsx] ... Restarting...`**, **2 настоящих падения дочернего воркера** (оба — `stake:live`, exit code 1) и **5 `EADDRINUSE` + 1 `SQLITE_ERROR: database is locked`** при hot-reload. Текущий запуск после 20:02:55Z — без падений и рестартов.
- **«Перезапуск» при `tsx watch` — это не цикл live-воркера.** Watcher убивает и заново поднимает весь backend-процесс: API, supervisor, все 31 воркера, сокеты, Chromium-профили и состояние. Это холодный старт дерева, а не перечитывание одного модуля.
- **Транспорты:** 1win — долгоживущий Socket.IO; BetBoom — долгоживущий protobuf WebSocket; Polymarket — CLOB WebSocket + canonical status; Winline — постоянно открытая вкладка; Stake — постоянный Chromium-контекст, но **3 навигации `page.goto` за цикл**; BetBy-книги и Olimpbet/Cloudbet/Melbet/Zenit/Fonbet — обычный HTTP-опрос без страницы и сокета.
- **Главные риски:** `tsx watch` в роли production; несовпадение `LIVE_SNAPSHOT_MAX_AGE_MS=15s` и `MAX_LIVE_QUOTE_AGE_MS=10s` (у Stake/Fonbet до ~5 с каждого 15-секундного цикла котировки уже непригодны); `observedAt=now` у Winline/BetBoom/Stake может «освежать» устаревший DOM/фид; сетевые таймауты Melbet; отсутствие в API телеметрии сокета/страницы.
- **Production без hot reload:** собирать backend в `dist` и запускать `node packages/backend/dist/index.js` (или `npm run start --workspace backend`) в пользовательской сессии через Task Scheduler/обёртку с рестартом, без `tsx watch`. `start.cmd` не менялся и остаётся dev-запуском.

## 2. Фактическое состояние воркеров

### 2.1. Live-воркеры, снимок 20:18:46Z

Все записи ниже имеют `state=running`, `restarts=0`, `lastStartedAt=2026-11-08T20:02:55Z`.
`age` — возраст снимка (`now - capturedAt`), `fresh` — API-флаг `age <= 15 000 ms`.

| Площадка | PID | Кол-во котировок | Возраст | Fresh |
|---|---:|---:|---:|:---:|
| 1win | 27412 | 14 | 0.4 s | да |
| Polymarket | 72948 | 50 | 1.2 s | да |
| Riobet | 73256 | 24 | 0.6 s | да |
| Duel | 57148 | 22 | 1.3 s | да |
| BC.Game | 32180 | 18 | 0.3 s | да |
| BetBoom | 65120 | 20 | 1.8 s | да |
| 500 Casino | 63224 | 24 | 0.5 s | да |
| Cloudbet | 69092 | 2 | 0.4 s | да |
| Melbet | 71280 | 38 | 5.5 s | да |
| Olimpbet | 27344 | 21 | 1.3 s | да |
| Fonbet | 66684 | 16 | 2.1 s | да |
| Stake | 58556 | 8 | 10.5 s | да |
| Winline | 56844 | 12 | 1.8 s | да |
| Zenit | 69228 | 20 | 2.1 s | да |

Важно: `fresh=true` у Stake при возрасте 10.5 s означает «снимок ещё моложе 15 s», но движок использует более строгий `MAX_LIVE_QUOTE_AGE_MS=10 000`, поэтому такие котировки уже на границе исключения из live-расчёта.

### 2.2. Источники без live-воркера

| Источник | Live-воркер | Live-снимок | Причина |
|---|---|---|---|
| Kalshi | нет | 0, `fresh=false` | В live-контуре не реализован; есть только prematch-воркер. |
| Pari | нет | 0, `fresh=false` | В live-контуре не реализован; `pari.ts` фильтрует `event.place === 'line'`. |
| Roobet | нет | 12, `fresh=false`, снимок от `2026-11-04T19:20:19Z` | `VENUE_PROFILES.roobet.live=false`: in-play ранее уходил в stale/fail. Env-флагом это не включается — нужен код/профиль. |
| Shuffle | нет | — | Не входит в `ENABLED_SOURCES`; по комментарию `start.cmd` у неё soccer/baseball, а не esports; live-кода нет. |
| Pinnacle | нет | — | Не подключена: API только для партнёров/аффилиатов. |
| VBet | нет | — | Не подключена: нет публичного документированного API. |

`Gamdom` удалён 08.11.2026 и в текущем списке отсутствует.

### 2.3. Prematch-воркеры

Все 17 prematch-воркеров `running`, `restarts=0`, `lastStartedAt=20:02:55Z`, снимки на 20:18:46Z свежие:
`1win 54`, `polymarket 138`, `kalshi 56`, `riobet 180`, `duel 180`, `bcgame 148`, `betboom 62`, `roobet 148`, `500casino 180`, `cloudbet 20`, `melbet 124`, `olimpbet 122`, `pari 122`, `fonbet 122`, `stake 10`, `winline 94`, `zenit 126`.

Отдельно: у Melbet в 20:04–20:17 UTC был период stale из-за `ETIMEDOUT` к `178.253.29.189:443`; к 20:18 снимок восстановился. Но это повторяющаяся проблема: в 20:26Z Melbet снова был `fresh=false` с возрастом 46.8 s при `state=running`. То есть `state=running` не означает «транспорт здоров» — это только «процесс жив».

## 3. Процессы, родители, uptime

Фактическое дерево (упрощённо):

```text
cmd.exe 54204  (tools\backend.cmd)
└─ node 45164  tools\log-host.mjs backend npm.cmd run dev:backend
   └─ npm 56932  run dev:backend
      └─ npm 63160  run dev --workspace backend
         └─ node 27208  tsx watch src/index.ts
            └─ node 59016  hub: src/index.ts (API 127.0.0.1:4000)
               ├─ worker.ts       × 17  (prematch)
               └─ live-worker.ts  × 14  (live)
```

- Hub — PID **59016**, запущен после последнего hot-reload в `20:02:53Z`; live-воркеры — с `20:02:55Z`.
- Все live/prematch-воркеры — прямые дети hub **59016**. Supervisor запускает их как `node --import tsx <collector>.ts <source>` с `COLLECTOR_MODE=local`.
- `tsx watch` — PID **27208**, его родитель — npm-цепочка; это dev-обёртка, а не production-менеджер.
- В dev-режиме у каждого `tsx`-процесса есть дочерний `esbuild.exe` (на снимке 35 процессов esbuild). В production-сборке их не будет.
- Резидентные Chromium-профили (4 дерева, запущены ~20:02:59Z):
  - `stake-live-en2` — родитель live-воркера Stake 58556;
  - `winline-live-en2` — родитель live-воркера Winline 56844;
  - `stake-en` — родитель prematch-воркера Stake 34972;
  - `winline-en` — родитель prematch-воркера Winline 14784.

Остальные live-площадки в штатном режиме **не держат Chromium**: BetBy-книги, Olimpbet, Cloudbet, Melbet, Zenit, Fonbet работают по HTTP; 1win, BetBoom и Polymarket — по сокетам. BetBoom может временно открыть отдельный браузер для обновления каталога турниров (см. ниже), но резидентно он не висит.

По процессам на момент снимка: ~40 `node.exe` (hub, 31 воркер, admin/frontend/log-host/npm), 43 `chrome.exe` (4 профиля), 35 `esbuild.exe`. Суммарные working set (с двойным учётом общих страниц) — около 7.9 ГБ node, 4.4 ГБ Chromium, 0.5 ГБ esbuild. Это цена dev-режима и браузерных площадок, а не только live.

## 4. Рестарты: startup / reload / crash

Лог `logs/backend.log` покрывает `2026-11-08T11:07:23Z`–`20:20:43Z` (около 297 тыс. JSON-строк).

| Событие | Как выглядит в логе | Кол-во | Что означает |
|---|---|---:|---|
| Startup | `collector supervisor started` + первые PID | 1 начальный + текущий запуск | Холодный старт hub и всех воркеров. |
| Hot reload | `[tsx] change in ... Restarting...`, затем новый `API listening` и все новые PID | **138** явных `Restarting...`; всего **140** `supervisor started` | `tsx watch` заменил весь backend-процесс. Это не рестарт одного воркера. |
| Crash воркера | `collector stopped unexpectedly` | **2**: `stake:live`, code 1, в `17:59:04Z` и `18:11:32Z` | Дочерний процесс упал; supervisor применил backoff 5 s. |
| Ошибка старта | `fatal startup error` | **5 × EADDRINUSE**, **1 × SQLITE_ERROR database is locked** | Гонки при hot-reload: новый child стартует, пока старый ещё держит порт/БД. |
| Штатное завершение | `received SIGTERM/SIGINT`, `collector supervisor stopped` | **0** | На 140 перезапусков в логе нет штатного shutdown — похоже на жёсткую замену дерева. |
| Текущий запуск | с 20:02:55Z | 0 рестартов у всех 31 воркеров | `restarts=0` в API относится только к этому supervisor-инстансу. |

Последний hot-reload был вызван изменением `./src/config.ts` в `20:02:52Z` (локальная метка `21:02:52`); новый hub и воркеры поднялись в `20:02:55Z`. После этого дерево стабильно.

Ключевой вывод: **`restarts` в `/api/collectors` — это не число рестартов за сутки.** Оно:
- увеличивается только при crash/backoff;
- сбрасывается в 0 при ручном `restartWorker`;
- сбрасывается при каждом новом supervisor, то есть при любом `tsx watch` reload.

Поэтому `restarts=0` сейчас не противоречит 140 полным перезапускам в логе.

## 5. Что именно означает «перезапуск» при `tsx watch`

`tsx watch` — dev-раннер. Он следит за импортированными файлами и при изменении любого `src/**/*.ts`:

1. завершает текущий дочерний процесс `src/index.ts`;
2. запускает новый `src/index.ts`;
3. новый процесс заново выполняет миграции, поднимает Fastify, Polymarket status service, создаёт **новый** `CollectorSupervisor`;
4. supervisor заново спавнит **все** prematch- и live-воркеры;
5. live-воркеры заново открывают сокеты/страницы, теряют накопленное state (1win state, BetBoom tree, CLOB-подписки, DOM-состояние Winline/Stake);
6. Chromium-профили перезапускаются, возможны `EADDRINUSE` и `database is locked`.

Это **холодный старт дерева**, а не hot module replacement и не перезапуск отдельного live-воркера.

Цикл live-воркера — совсем другое:

- тот же PID и тот же процесс;
- тот же сокет/страница/HTTP-клиент;
- одна итерация: прочитать → записать `live_snapshots` → подождать `LIVE_REFRESH_MS`;
- `restarts` не меняется, `lastStartedAt` не меняется;
- исключение внутри цикла ловится и логируется, процесс обычно продолжает работу.

Рестарт supervisor — третий, отдельный механизм: только при неожиданном выходе child. Backoff `5s → 15s → 30s → 60s`, для ручного рестарта — задержка 500 ms. На Windows дерево убивается через `taskkill /PID <pid> /T /F`; при штатном `SIGINT/SIGTERM` вызывается `supervisor.stopAll()`.

Практический вывод: для production нельзя использовать `npm run dev:backend`/`tsx watch`. Любое сохранение файла — это внеплановый полный простой сбора и перезапуск браузеров, а не «горячая» перезагрузка.

## 6. Где live-воркер реально держит страницу/сокет

### 1win — постоянный Socket.IO, без страницы

`runOneWinLongLive()`:

- каталог live-матчей `fetchOneWinLiveMatches(60)` обновляется раз в 10 s;
- один `OneWinLongSocket` (Socket.IO/Engine.IO) остаётся открытым, подписка обновляется без переподключения;
- heartbeat timeout по умолчанию 60 s, reconnect delay 5 s;
- цикл каждые 500 ms забирает накопленное состояние и пишет снимок;
- `ONEWIN_LONG_MAX_PRICE_AGE_MS=0` отключает только worker-side отбрасывание старых цен; движок всё равно применяет `MAX_LIVE_QUOTE_AGE_MS=10 000`.

Текущая статистика (20:20:09Z): `connected=true`, `connects=1`, `disconnects=0`, `reconnects=0`, `frames=318`, `snapshots=12`, `deltas=306`, `activeMatches=9`, `readyMatches=8`.

Ограничение: `observedAt` хранится **на каждый odd** и обновляется только при изменении цены. Если матч «затих» более чем на 10 s, его котировки перестают проходить engine-gate, хотя сокет жив. Это осознанный компромисс, но он уменьшает полноту live-линии в спокойных матчах.

### BetBoom — постоянный protobuf WebSocket, браузер только для каталога

`BetBoomLiveFeed`:

- держит один `BetBoomWebSocket` к `wss://ru-ws.sporthub.bet/api/tree_ws/v1?uuid=...`;
- подписывается на турниры и каждые 3 s повторно запрашивает sport-tree (root 7, mode 1), чтобы появлялись новые live-матчи;
- сокет переподключается только при close/ошибке; при `lastMatchAt` старше `maxStaleMs=20 s` фид закрывает сокет и очищает state;
- **live-цены не требуют страницы**. Отдельный браузер (`BETBOOM_LIVE_PROFILE_DIR=betboom-live-en`) может открываться для обновления каталога турниров: `BETBOOM_CATALOG_TTL_MS` по умолчанию 600 000 ms (10 min). В логе видны `betboom: catalog discovered` в 20:13–20:14, после чего браузер закрывается; это может давать короткую паузу (в текущем логе максимальный разрыв accepted ≈ 38 s).

Ограничение: `observedAt` в `betBoomMatchQuotes()` = `now` на каждом чтении, а не время последнего фрейма. Для диагностики есть `sourceUpdatedAt` (`stake.updatedAt`/`match.updatedAt`), но engine-gate использует именно `observedAt`. Если сокет жив, но конкретный матч давно не обновлялся, его цена может выглядеть свежей. Это риск ложной freshness.

### Polymarket — постоянный CLOB WebSocket + canonical status

`runPolymarketLive()`:

- `PolymarketBookFeed` держит WebSocket `wss://ws-subscriptions-clob.polymarket.com/ws/market`, подписки на assets, ping/pong, reconnect;
- `PolymarketLiveStatusReader` читает canonical status из SQLite; live-гейт включается только по подтверждённому provider-статусу, не по расписанию;
- страницы нет;
- текущий health (20:20:15Z): `connected=true`, `reconnects=0`, `subscribedAssets=62`, `cachedBooks=20`, `freshBooks=16`, `parseErrors=73` (накопленные), `lastError=null`.

Ограничение: при отсутствии provider-confirmed live-рынков воркер честно отдаёт 0 котировок; это не сбой, а гейт. `parseErrors` стоит держать под наблюдением.

### Stake — постоянный Chromium-контекст, но не постоянная страница

`fetchStakeLiveQuotes()`:

- `ensureLivePage()` один раз запускает headed Chromium с профилем `stake-live-en2` и переиспользует контекст;
- **каждый цикл** делает `page.goto()` на три live-страницы: `counter-strike`, `dota-2`, `league-of-legends`;
- ждёт DOM, читает `.fixture-preview`/`data-testid`, конвертирует в котировки;
- `LIVE_REFRESH_MS_STAKE=15000`: 3 навигации за 15 s ≈ **12 навигаций/мин ≈ 720/час**;
- текущий снимок — 8 котировок, возраст 10.5 s, медианный интервал accepted ≈ 15.05 s.

То есть браузер постоянный, Cloudflare/Kasada-clearance сохраняется, но **страница каждый раз переоткрывается**. Это главный источник anti-bot-риска и navigation-латентности у Stake.

### Winline — действительно постоянная вкладка

`WinlineLiveReader`:

- один headed Chromium с профилем `winline-live-en2`;
- `load()` делает `page.goto()` только при первом запуске (или после ошибки/редиректа);
- дальше `fetchQuotes()` каждые 3 s: `waitForTimeout(400)` и чтение DOM; навигации нет;
- страница обновляется собственным WebSocket сайта;
- текущий снимок — 12–14 котировок, медианный интервал accepted ≈ 3.0 s, за 15 мин около 293 accepted-снимков.

Ограничение: код проверяет только URL (`/stavki/sport/kibersport`) и наличие карточек. Отдельной проверки «страница действительно обновляется» нет; `observedAt` выставляется как `now` при каждом чтении DOM. Если WebSocket страницы тихо умрёт, старые карточки будут выглядеть свежими.

### HTTP-источники — без страницы и без постоянного сокета

- **BetBy-книги** (`duel`, `bcgame`, `riobet`, `500casino`): `runHttpLive()` → `fetchBetbyLiveHttp()` каждые 0.5–1 s (duel — 1 s, остальные — 0.5 s). Это version-list + чанки по HTTP; страницы и сокета нет.
- **Olimpbet**: `fetchOlimpLiveQuotes()` — маленький live JSON, 0.5 s.
- **Cloudbet**: native v6 live events endpoint, 2 s.
- **Melbet**: native `mainfeedlive` endpoint, 3 s.
- **Zenit**: REST live printer snapshot, 3 s.
- **Fonbet**: полный публичный live JSON, 15 s.

`LIVE_TRANSPORT=browser` — старый fallback. В текущем конфиге он не активен; для BetBy он мог бы открыть вкладку и читать её через `drain()` без повторной навигации, но сейчас все BetBy-площадки идут по HTTP.

## 7. Сводная таблица площадок

`Restarts*` — только текущий supervisor (с 20:02:55Z). `Freshness` — снимок 20:18:46Z.

| Площадка | Live-воркер | Постоянный транспорт | Restarts* | Freshness | Узкое место |
|---|---|---|---:|---|---|
| 1win | 27412, running | Socket.IO long-lived, без страницы | 0 | 0.4 s / 14 | per-odd `observedAt` + engine-gate 10 s; каталог раз в 10 s |
| Polymarket | 72948, running | CLOB WebSocket + status | 0 | 1.2 s / 50 | provider-gating; `parseErrors`; 0 без подтверждённого live |
| Duel | 57148, running | BetBy HTTP 1 s | 0 | 1.3 s / 22 | HTTP version-list, задержка ответа |
| BC.Game | 32180, running | BetBy HTTP 0.5 s | 0 | 0.3 s / 18 | HTTP/timeout; редкие длинные циклы |
| BetBoom | 65120, running | protobuf WS, без страницы | 0 | 1.8 s / 20 | каталог-браузер раз в 10 min; `observedAt=now`; паузы до ~38–88 s в логе |
| Riobet | 73256, running | BetBy HTTP 0.5 s | 0 | 0.6 s / 24 | HTTP/гео-сеть |
| 500 Casino | 63224, running | BetBy HTTP 0.5 s | 0 | 0.5 s / 24 | HTTP |
| Cloudbet | 69092, running | native HTTP 2 s | 0 | 0.4 s / 2 | тонкая live-линия; редкие паузы до ~47 s |
| Melbet | 71280, running | native HTTP 3 s | 0 | 5.5 s / 38 | `ETIMEDOUT`; был stale ~11 мин, затем восстановился |
| Olimpbet | 27344, running | native HTTP 0.5 s | 0 | 1.3 s / 21 | маленький live-срез |
| Fonbet | 66684, running | native HTTP 15 s | 0 | 2.1 s / 16 | 15 s cadence > 10 s engine-gate: ~5 s/цикл котировки непригодны |
| Stake | 58556, running | Chromium + 3 `page.goto`/цикл | 0 | 10.5 s / 8 | Kasada/Cloudflare, 15 s cadence > 10 s gate, стоимость навигаций |
| Winline | 56844, running | постоянная вкладка + DOM 3 s | 0 | 1.8 s / 12 | anti-bot challenge; `observedAt=now`; нет heartbeat DOM |
| Zenit | 69228, running | native HTTP 3 s | 0 | 2.1 s / 20 | HTTP |
| Kalshi | нет | — | — | 0, stale | live-контур не реализован; только prematch |
| Pari | нет | — | — | 0, stale | live-контур не реализован; `place='line'` |
| Roobet | нет | — | — | 12, stale (2026-11-04) | `VENUE_PROFILES.roobet.live=false`; prematch работает |
| Shuffle | нет | — | — | — | не включена; нет esports-линии и live-кода |
| Pinnacle | нет | — | — | — | не подключена; партнёрский API |
| VBet | нет | — | — | — | не подключена; нет публичного API |

## 8. Почему у Roobet/Shuffle/Pinnacle/VBet и других нет live

- **Roobet.** Prematch-воркер работает (148 котировок, fresh). Live выключен на уровне профиля: в `session/venues.ts` стоит `live: false` с комментарием, что in-play наблюдался stale/fail, пока prematch был здоров. `venueSupportsLive()` для обычной BetBy-площадки требует `VENUE_PROFILES[venue].live === true`; `SCRAPE_LIVE_ROOBET=true` этого не включает. Сейчас в `live_snapshots` остался старый тестовый снимок от 04.11 — он не свежий и не используется.
- **Shuffle.** Не входит в `ENABLED_SOURCES`; в `start.cmd` прямо указано, что её настроенные лиги — soccer/baseball, а не esports. Даже при включении у неё нет `VENUE_PROFILES` и live-ветки, поэтому live-воркер не поднимется.
- **Pinnacle.** В `DISCONNECTED_SOURCES`: API только для approved partners/affiliates, публичной регистрации и неаутентифицированного odds endpoint нет.
- **VBet.** В `DISCONNECTED_SOURCES`: нет публичного документированного API для третьих сторон.
- **Kalshi.** Live-воркера и native live-reader в `live-worker.ts` нет; source остаётся prematch-only. Это не геоблок, а незавершённая интеграция.
- **Pari.** `pari.ts` явно фильтрует `event.place !== 'line'`; live-путь не реализован, `SCRAPE_LIVE_PARI` отсутствует.
- **Duel — важный нюанс.** В `VENUE_PROFILES.duel` стоит `live:false`, потому что браузерный live раньше ловил security check. Но supervisor имеет отдельное исключение: `SCRAPE_LIVE_DUEL=true` включает BetBy HTTP live, где браузер не нужен. Поэтому Duel live есть, несмотря на `live:false` в профиле.
- **Riobet/BC.Game/500 Casino.** Наоборот, у них `live:true` в профиле, и supervisor поднимает live-воркеры без отдельных `SCRAPE_LIVE_*`.

## 9. Что даст «постоянно держать страницы открытыми» для Stake/Winline

### Winline

Winline **уже** держит одну вкладку открытой. Это даёт:

- отсутствие повторных `page.goto` и связанного anti-bot-риска;
- чтение обновлённого DOM каждые 3 s;
- меньшую нагрузку, чем полная перезагрузка страницы.

Риски текущей реализации:

- нет проверки, что WebSocket страницы жив и DOM реально меняется;
- `observedAt=now` при каждом чтении: если страница «замёрзла», старые коэффициенты будут выглядеть свежими;
- при challenge `load()` бросает ошибку, `fetchWinlineLiveQuotes()` закрывает браузер, а `runJsonLive()` повторяет попытку каждые 3 s без backoff — можно усилить challenge;
- долгоживущая вкладка может накапливать память и требовать периодического controlled reload.

### Stake

Stake сейчас держит **браузер**, но не страницу: 3 навигации за 15-секундный цикл. Если перейти на 3 постоянные вкладки (CS2/Dota2/LoL):

**Что даст:**

- уберёт ~720 полных навигаций в час;
- снизит вероятность Kasada/Cloudflare challenge;
- уменьшит latency и CPU/сетевую нагрузку;
- позволит снизить `LIVE_REFRESH_MS_STAKE` ниже 10 s и убрать текущий разрыв, когда котировки старше 10 s уже не проходят engine-gate;
- сохранит один browser context и clearance-профиль.

**Риски:**

- **главный:** DOM может не обновляться, а `observedAt` всё равно будет `now`; появятся ложные «свежие» цены и ложные вилки;
- три вкладки — больше памяти/рендереров, выше риск tab throttling и падения одной из них;
- SPA может уйти на другой route/показать modal/challenge; без навигации это не всегда заметно;
- истечение сессии/гео-переключение VPN; профиль нельзя открывать двумя процессами;
- anti-bot может реагировать не только на навигацию, но и на постоянные WS-соединения;
- при зависании страницы нет автоматического восстановления, пока не сработает внешний таймаут.

**Правильный способ, если делать:** не просто «держать DOM и читать», а добавить:
1. heartbeat/last-mutation timestamp страницы (MutationObserver или счётчик изменений строк);
2. `observedAt` из фактического времени изменения DOM/WS-сообщения, а не `new Date()` на чтении;
3. сравнение хэша котировок: если не менялись > 10 s — не публиковать с новым временем, а отдавать старый `observedAt` (движок сам отбросит) или помечать stale;
4. fail-closed при challenge/пустом DOM;
5. периодический controlled reload (например, раз в 15–30 мин или после N неизменных циклов);
6. по возможности перехватывать WS/JSON-ответы страницы вместо DOM — это даёт authoritative timestamps;
7. отдельный профиль и измерение памяти на 3 вкладки.

Итог: постоянные страницы дают **операционный** выигрыш (меньше навигаций, ниже anti-bot-риск, потенциально <10 s cadence), но **не гарантируют свежесть**. Без heartbeat/честного `observedAt` они могут ухудшить корректность по сравнению с текущей навигацией Stake.

## 10. Оценка архитектуры

### Сильные стороны

- Один процесс на площадку и роль: падение одной книги не блокирует остальные.
- Supervisor с backoff и `taskkill /T` на Windows; по коду при штатном `SIGINT/SIGTERM` вызывает `stopAll()` и убивает дерево.
- Раздельные `collector_snapshots` и `live_snapshots`; live TTL короткий, движок отдельно проверяет `MAX_LIVE_QUOTE_AGE_MS` и `MAX_LIVE_LEG_SKEW_MS`.
- HTTP-first для BetBy и большинства RU-книг: в штатном режиме нет лишних Chromium, кроме Stake/Winline.
- 1win, BetBoom и Polymarket используют push-транспорты, а не polling страницы.
- Явные профили/флаги (`VENUE_PROFILES[].live`, `SCRAPE_LIVE_*`) и честный отказ Roobet от live после наблюдённого stale.
- API отдаёт `state`, `pid`, `restarts`, `lastStartedAt`, `fresh`, count — базовую наблюдаемость.

### Слабые стороны

- **Dev-режим в роли production.** `tsx watch` даёт 140 полных рестартов за 9 ч, `EADDRINUSE`, `database is locked`, потерю сокетов/вкладок и длительный холодный старт.
- **`restarts` не является историей надёжности.** Сбрасывается при reload/manual restart; `state=running` не показывает здоровье транспорта.
- **Несовпадение TTL.** `LIVE_SNAPSHOT_MAX_AGE_MS=15 s` > `MAX_LIVE_QUOTE_AGE_MS=10 s`. Для Stake/Fonbet (15 s cadence) это означает примерно 5 s непригодности из каждых 15 s; API при этом может показывать `fresh=true` (пример Stake: 10.5 s). Дополнительно `MAX_LIVE_LEG_SKEW_MS=10 s` может отбрасывать пару, если одна нога Stake/Fonbet старше другой более чем на 10 s.
- **Persistent DOM/feed freshness.** Winline/BetBoom/Stake выставляют `observedAt=now`. Для BetBoom уже есть `sourceUpdatedAt`, но engine его не использует; для Winline/Stake такого поля нет. Это позволяет старым ценам выглядеть свежими.
- **Сетевые источники.** Melbet периодически ловит `ETIMEDOUT` и выпадает на минуты; Cloudbet даёт 2–4 котировки; BetBoom иногда имеет паузы на переподписке/каталоге.
- **Наблюдаемость.** В `/api/collectors/live` нет `socketOpen`, `lastFrameAt`, `reconnects`, `lastDomMutationAt`, `pageUrl`; это есть только в логах.
- **Мусор в live-таблице.** Старый Roobet-снимок от 04.11 остаётся в `live_snapshots` и показывается в `/api/collectors/live` как `count=12` (хотя `fresh=false`). Это путает оператора.
- **Dev-накладные расходы.** 35 esbuild-процессов и 31 `node --import tsx`; production-сборка это уберёт.

### Приоритетные рекомендации (не реализовывались)

1. **Production-режим без `tsx watch`** — см. следующий раздел.
2. **Честный `observedAt` для persistent-источников.** Для BetBoom использовать `sourceUpdatedAt`; для Winline/Stake — время последнего DOM-изменения/WS-фрейма. Если его нет — не «освежать» цену каждые 3 s.
3. **Согласовать refresh и TTL.** Либо `LIVE_REFRESH_MS_STAKE/FONBET` < 10 s, либо поднять `MAX_LIVE_QUOTE_AGE_MS` до ~20 s (с сохранением `MAX_LIVE_LEG_SKEW_MS=10 s` и пониманием риска). Сейчас 15 s cadence и 10 s gate противоречат друг другу.
4. **Добавить транспортную телеметрию в API:** `lastFrameAt`, `reconnects`, `socketOpen`, `pageLoadedAt`, `lastDomMutationAt`, `transport`. Тогда `fresh` не будет единственным индикатором.
5. **Stake keep-open только с heartbeat/staleness guard.** Иначе выигрыш по навигациям обернётся ложной свежестью.
6. **Winline:** backoff на challenge (сейчас 3 s), проверка «DOM не меняется N циклов», controlled reload.
7. **Melbet:** retry/backoff на ETIMEDOUT, чтобы не терять 10+ минут; либо явно считать его менее надёжным и не использовать в strict-live.
8. **Убрать/скрывать stale live-строки** (Roobet от 04.11) или чистить `live_snapshots` при отсутствии воркера.
9. **Обновить документацию:** `docs/RUN.md` всё ещё говорит о 12 s live и «одном Chromium на площадку»; фактически `LIVE_REFRESH_MS=500`, HTTP-транспорт и 14 live-воркеров.

## 11. Безопасный production-режим без hot reload

`start.cmd` **не менялся**. Предложение — отдельный production-запуск, не затрагивающий текущий dev-сценарий.

### 11.1. Сборка

```bat
cd /d C:\Project756
npm ci
npm run build
```

Проверить, что появились:
- `packages\backend\dist\index.js`
- `packages\backend\dist\collectors\live-worker.js`
- `packages\backend\dist\collectors\worker.js`
- `packages\frontend\dist` (Caddy уже умеет отдавать статику; Vite в production не нужен).

### 11.2. Запуск скомпилированного backend

Использовать тот же блок env, что в `start.cmd` (включая `ENABLED_SPORTS=esports`, `ENABLED_SOURCES`, `COLLECTOR_MODE=hub`, `LIVE_SUPERVISOR_ENABLED=true`, все `SCRAPE_LIVE_*`, `LIVE_REFRESH_MS*`, `LIVE_TRANSPORT=http`, `DATABASE_FILE`, профили), но запускать:

```bat
cd /d C:\Project756\packages\backend
node dist\index.js
```

или из корня эквивалент, который сам выставляет cwd workspace:

```bat
npm run start --workspace backend
```

**Важно:** не запускать `node packages\backend\dist\index.js` из корня без absolute env. `DATABASE_FILE` по умолчанию — `./data/project756.db`, `SCRAPE_PROFILE_DIR` — `./data/profiles`; они разрешаются от текущего cwd. В dev `npm run dev --workspace backend` уже работает с cwd `packages/backend`, поэтому база и профили лежат там. Для запуска из корня нужно либо `cd packages\backend`, либо явно задать абсолютные `DATABASE_FILE` и `SCRAPE_PROFILE_DIR` (а также абсолютные профили Winline/Stake/BetBoom, как в `start.cmd`).

`packages/backend/package.json` определяет `start` как `node dist/index.js`. Supervisor в этом режиме ищет `dist/collectors/*.js` и запускает воркеров как `node dist/collectors/worker.js` / `live-worker.js`, **без `tsx` и esbuild**. Это важно: в `workerEntry()` сначала проверяется `.ts`, но в `dist/collectors` его нет, поэтому выбирается `.js`.

### 11.3. Где запускать

- **Рекомендуется:** Task Scheduler при входе пользователя, «Run only when user is logged on», в интерактивной пользовательской сессии. Причина — headed Chromium для Stake/Winline; `deploy/README.md` прямо предупреждает, что backend должен работать в пользовательской сессии, а не в Session 0 службы.
- **Не рекомендуется:** NSSM/WinSW под `LocalSystem` для всего стека: браузерные площадки в Session 0 могут не работать или работать нестабильно. Caddy и cloudflared уже являются службами; backend к ним не относится.
- Обёртка может использовать `tools\log-host.mjs` для ротации:
  ```bat
  node tools\log-host.mjs backend npm.cmd run start --workspace backend
  ```
  Но env должен быть установлен до запуска; `start.cmd` для этого не вызывать.
- Один экземпляр: проверить, что порт 4000 свободен; не запускать одновременно `npm run dev:backend` и production.
- Остановка: `Ctrl+C` / `SIGTERM` → `index.ts` вызывает `supervisor.stopAll()` → `taskkill /T /F` для воркеров и Chromium. Проверить, что после остановки не осталось `live-worker.ts`/`chrome.exe` с профилями Project756.
- Деплой: сборка → плановый рестарт. Hot reload не используется; короткий разрыв live-данных неизбежен, но это контролируемый простой, а не случайный при каждом сохранении.

### 11.4. Минимальный мониторинг production

- `/api/health` — API жив;
- `/api/collectors` и `/api/collectors/live` — `supervisor=active`, все `state=running`, `nextRestartAt=null`, `fresh=true`;
- алерт на `state != running`, рост `restarts`, `fresh=false` дольше 2–3 циклов, `lastStartedAt` без изменений слишком долго;
- логи: `collector stopped unexpectedly`, `fatal startup error`, `live: read failed`, `socket error`, `session failed`, `challenge`;
- для live — возраст снимка p95 и доля времени `fresh=false` по каждой площадке.

## 12. Ограничения аудита

- API-снимок один, на 20:18:46Z; freshness меняется каждые секунды (Melbet успел восстановиться между 20:15 и 20:18, но в 20:26Z снова был stale). Дополнительная проверка в 20:26:35Z подтвердила: 14 live-воркеров, все `running`, `restarts=0`; Stake — 14.3 s, Melbet — 46.8 s `fresh=false`.
- Логи проанализированы за текущий `logs/backend.log` (11:07–20:20Z); архивные файлы не использовались для исторических счётчиков.
- Не проводились нагрузочные тесты, не изменялись env, не перезапускались процессы, не делались commit.
- Токен администратора не выводился; в отчёте нет секретов.
