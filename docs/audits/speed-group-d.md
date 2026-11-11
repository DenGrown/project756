# Аудит скорости котировок: Riobet, Stake, Winline, Zenitbet

**Дата:** 2026-11-08  
**Группа:** D — Riobet, Stake, Winline, Zenitbet  
**Режим:** независимый read-only аудит. Production-код не менялся, сервисы не перезапускались, commit не делался.  
**Рабочая копия:** `C:\Project756`

---

## 1. Краткое резюме

1. **Riobet prematch сейчас фактически не обновляется.** HTTP-читатель получает 180 esports-котировок, а порог `BETBY_HTTP_MIN_QUOTES=200` применяется уже после фильтра `ENABLED_SPORTS=esports`. Каждый цикл падает с `below the 200 quote floor`; последний снимок на 19:20 UTC был старше 20 минут. При TTL 180 с prematch-снимок не участвует в сравнениях (live-контур при этом работает). Это не «медленно», это «нет свежих prematch-данных».
2. **Riobet live — быстрый:** HTTP-поллинг BetBy каждые ~0.53 с, 36–44 котировки, p50 533 мс, p90 1.7 с. Здесь менять почти нечего.
3. **Stake live — главный тормоз группы:** 3 полных `page.goto` за цикл, p50 14.4 с, p90 22.5 с, при TTL live-снимка 15 с. Котировки периодически исчезают между циклами. Три постоянные вкладки вместо трёх навигаций дают ожидаемо 1–2 с на цикл.
4. **Winline prematch — второй тормоз:** 4 прохода по вкладкам, в каждом 18 шагов скролла по 250 мс + 1.5 с + 0.4 с; p50 24.4 с. Один проход по общему списку игр и/или постоянная вкладка сокращают цикл до 6–8 с или 1–2 с. Winline live уже использует постоянную вкладку и работает за 3 с; его можно довести до ~1–1.5 с.
5. **Zenitbet REST — быстрый, но опрос редкий:** prematch 0.6 с, live 0.4–1.0 с на 78 КБ; p50 цикла live 3.0 с задаётся `LIVE_REFRESH_MS_ZENIT=3000`, а не сетью. Снижение до 1.5 с даёт ~1.5 с обновления ценой ~4.5 ГБ/сутки. WSS `wss://<host>/wss` в клиенте есть, но протокол подписок не документирован — разбирать его не рекомендую.
6. **Общий вывод:** для HTTP-площадок (Riobet, Zenit) узкое место — не соединение, а **полный снимок + интервал опроса**; для браузерных (Stake, Winline) — **полная навигация и фиксированные паузы скролла**, а не парсинг DOM. Persistent tabs, version/delta cursor, кэш описаний и event-driven чтение DOM — четыре главных рычага.

**Уточнение по «7–17 с»:** это диапазон Stake live (p50 14.4 с) и отдельных циклов Winline prematch. Winline live уже работает с cadence 3 с; его задача — не убрать 7–17 с, а убрать 400 мс fixed sleep и снизить интервал до ~1–1.5 с.

**Рейтинг по свежести (меньше — лучше):** live — Riobet 0.53 с, Winline/Zenit ~3 с, Stake 14.5 с; prematch — Zenit 15 с, Stake 17.5 с, Winline 24.4 с, Riobet «нет свежих данных».

---

## 2. Методика и окно измерений

**Источники данных:**

- production-лог `C:\Project756\logs\backend.log` за **2026-11-08 11:07–19:20 UTC** (~252 тыс. JSON-строк);
- read-only чтение `packages/backend/data/project756.db` (`PRAGMA query_only=ON`) на **19:20:42 UTC**;
- одноразовые HTTP-пробы без изменения кода: Riobet `/0`, chunks, delta; Zenit prematch/live printer; заголовки ответов; 8 последовательных live-запросов Zenit;
- проверка времени: `w32tm /stripchart /computer:time.windows.com /samples:1` → **−0.159 с**, то есть рассинхронизация часов не является bottleneck.

**Что считается «latency»:**

- `durationMs` из лога — полный цикл `adapter.fetchQuotes()`, включая навигацию, ожидания, парсинг и конвертацию;
- `gap` — интервал между принятыми снимками (start-to-start); он равен `max(configured_interval, cycle_duration)`;
- p50/p90/p99 считаны по всем accepted-событиям окна; **p90/p99 включают сетевые сбои, рестарты backend и human-wait на challenge**, поэтому tail — это не «чистая» скорость парсера.

**Ограничения:**

- production-профили браузеров не открывались, новые браузерные профили не создавались;
- браузерные тайминги взяты из production-лога, а не из отдельного synthetic-прогона;
- в момент аудита в рабочей копии другие процессы могли менять файлы; перед внедрением рекомендаций нужно повторно сверить код и снять baseline.

**Ключевые файлы, на которые опирается аудит:**

- `packages/backend/src/sources/browserSession.ts` — BetBy HTTP-транспорт и проверка floor;
- `packages/backend/src/session/betby-http.ts` — version list, chunks, delta hops, descriptions;
- `packages/backend/src/session/betby-collect.ts`, `session/betby.ts` — слияние chunks и парсинг;
- `packages/backend/src/sources/stake.ts` — браузерный prematch/live;
- `packages/backend/src/sources/winline.ts`, `sources/winline-live.ts` — DOM и вкладки;
- `packages/backend/src/sources/zenit.ts` — REST prematch/live;
- `packages/backend/src/collectors/worker.ts`, `collectors/live-worker.ts` — интервалы и циклы;
- `packages/backend/src/collectors/snapshots.ts` — TTL и запись снимков;
- `start.cmd` — фактические env-тайминги (`COLLECTOR_INTERVAL_MS_*`, `LIVE_REFRESH_MS_*`).

---

## 3. Сводная таблица

| Площадка | Транспорт / endpoint | Измеренная latency / частота | Главный bottleneck | Top-3 ускорения | Ожидаемый выигрыш | Risk |
|---|---|---|---|---|---|---|
| **Riobet** | BetBy HTTP: `GET /api/v4/prematch/brand/2446333828839645188/en/0`, chunks `<version>`, descriptions; live `GET /api/v4/live/...`; UK proxy | Prematch: p50 **8.72 с**, p90 13.68 с, p99 17.24 с; cadence 15 с; venue-снимок **раз в 60.2 с**; 180 котировок; live: p50 gap **533 мс**, p90 1.72 с, 36–44 котировки; снимок prematch на 19:20 был старше **20 мин** | Полный снимок 1.88 МБ + descriptions 0.65 МБ + 3 delta hops (в замере первый ~1.98 МБ, далее 43–66 КБ) **каждые 15 с**; парсинг всех 2939 котировок ради 180 esports; порог 200 после фильтра убивает источник | 1) Floor до sport-фильтра + отдельный esports-min (≥50) или порог 100–150; 2) cursor-first delta + periodic snapshot; 3) version-gated snapshot + один delta из кэшированного cursor (безопасный промежуточный) | #1: 0 → 180 котировок постоянно; #2: обновление 2–6 с, трафик ~1.5–2 ГБ/сутки; #3: 1–2 с на быстрых циклах, ~4–5 с на полном чтении, трафик ~3–5 ГБ/сутки | #1 низкий; #2 средне-высокий (deletion semantics); #3 средний; DDoS-Guard/ToS |
| **Stake** | Browser Chromium (Playwright persistent profile, Kasada/Cloudflare); prematch 3 страницы `/ru/sports/<sport>`; live 3 страницы `/ru/sports/live/<sport>` | Prematch: p50 **17.45 с**, p90 24.12 с, p99 66.4 с; cadence 17.5 с; 10 котировок. Live: p50 gap **14.52 с**, p90 22.53 с, p99 112 с; 4–8 котировок; TTL live 15 с | 3 последовательных полных `page.goto` за цикл + проверка gate по всем фреймам + 8 скроллов ×350 мс (prematch) + 1.2 с settle на страницу (live); интервал 15 с; DNS/network и Kasada challenge | 1) 3 постоянные вкладки, гидратация один раз, чтение in-place; 2) параллельная первая загрузка и `Promise.all`; 3) `MutationObserver` + `textContent`, убрать fixed settle; после этого снизить интервал до 2 с | Live: 14.4 с → **1–2 с** на цикл, обновление 15 → 2 с, исчезновения из-за TTL прекращаются; prematch: 17.5 → 1–2 с на чтение | Высокий: Kasada, 3 вкладки, память; средняя сложность; ToS |
| **Winline** | Browser Chromium DOM; prematch `/stavki/sport/kibersport` (4 вкладки-кнопки), live `/stavki/sport/kibersport/live` (постоянная вкладка); линия приходит приватным бинарным WSS, но читается DOM | Prematch: p50 **24.36 с**, p90 70.3 с, p99 82.2 с; 4 × 18 шагов скролла; 20–96 котировок. Live: regular cadence **3.0 с**, gap p50 1.7 с, 16–20 котировок; чтение DOM ~0.5–1.5 с (оценка) | 4 прохода × (1.5 с + 18×250 мс + 0.4 с) + полная навигация; проверка challenge; возможная виртуализация списка | 1) Один проход по общему списку игр вместо 4 вкладок; 2) постоянная вкладка / 4 постоянные вкладки; 3) убрать fixed waits, читать по MutationObserver; live — 1–1.5 с | Prematch: 24.4 → **6–8 с** одним проходом, 1–2 с постоянной вкладкой; live: 3.0 → **~1–1.5 с**; меньше challenge-триггеров | Средний: challenge, покрытие игр при одном проходе, виртуализация; ToS |
| **Zenitbet** | REST JSON без браузера: `GET /ajax/line/printer/react?sport=7...`; live `GET /ajax/live/printer/react/<epoch>?sport=556...` | Prematch: p50 **0.60 с**, p90 2.15 с; cadence 15 с; 130 котировок; live: p50 gap **3.01 с**, p90 3.83 с; запрос 0.4–1.0 с, 78 КБ, 26 котировок | Не сеть, а **интервал 3 с**; полный снимок 78 КБ каждый раз; нет ETag/304 (`no-store`); WSS не документирован | 1) `LIVE_REFRESH_MS_ZENIT` 3000 → 1500 мс с контролем трафика; 2) кэш словарей/left_menu, один imprint; 3) WSS только при появлении официальной схемы | Live: 3.0 → **1.5 с** (2×), трафик ~2.2 → ~4.5 ГБ/сутки; WSS потенциально <1 с, но R&D | Низкий для интервала (но трафик/ToS), высокий для WSS |

---

## 4. Riobet

### 4.1. Текущий транспорт и endpoint

- Prematch: `GET https://rbt-sprt-400.com/api/v4/prematch/brand/2446333828839645188/en/0` — версии; затем `.../<version>` — chunks; `GET /api/v3/descriptions/brand/2446333828839645188/markets/en` — descriptions.
- Live: `GET /api/v4/live/brand/2446333828839645188/en/0` и chunks; транспорт `betby-http`, без Chromium.
- `BETBY_TRANSPORT=auto`, `BETBY_BROWSER_FALLBACK=false`; при неудаче HTTP браузер не поднимается, источник просто не обновляет снимок.
- Proxy: production-запросы идут через отдельный UK-выход (`SOURCE_PROXY_RIOBET`); в отчёте он не раскрывается.

### 4.2. Измерения

| Параметр | Prematch | Live |
|---|---:|---:|
| accepted-событий за 8 ч | 1428 | 27 548 |
| duration p50 / p90 / p99 | **8.72 / 13.68 / 17.24 с** | нет `durationMs` в логе |
| gap p50 / p90 | 14.99 / 20.75 с | **0.533 / 1.72 с** |
| котировок в снимке | 180–212 (esports) | 36–44 |
| TTL | 180 с (`MAX_QUOTE_AGE_MS` default) | 15 с (`LIVE_SNAPSHOT_MAX_AGE_MS`) |
| текущий возраст на 19:20:42 UTC | **1235 с (20.6 мин)** | 2 с |

Разбор одного полного HTTP-цикла (one-off, без descriptions и без 3 delta hops): `/0` 0.25–0.95 с, 4 chunks 1.69 с / 1.88 МБ, descriptions 0.42 с / 0.65 МБ. С delta hops полный цикл — **≈4.0 МБ / 4.1 с** (4 hops; production делает 3), плюс ~0.75 с politeness-пауз и ~1.8 с на `captureToQuotes`. Это объясняет большую часть production p50 8.7 с; остальное — jitter proxy и CPU.

### 4.3. Bottlenecks

1. **P0: порог 200 применяется после sport-фильтра.** `browserSession.ts` сначала фильтрует `sportEnabled` (только esports), затем проверяет `quotes.length >= 200`. Полная книга — 2939 котировок, но esports — 180. Итог: `HTTP book was empty or too small ... (below the 200 quote floor)` каждые 15 с. Это ошибка семантики порога: нужен отдельный порог для transport health (сырой capture) и отдельный минимум для esports (например, ≥50), либо просто порог 100–150 для esports-only.
2. **Полный snapshot каждые 15 с, хотя venue публикует новый prematch-батч раз в 60 с.** В измеренном окне две последовательные публикации: `19:11:09.757` → `19:12:09.912`, интервал **60.155 с** (проверить на 24-часовом окне перед внедрением). Версии — это timestamp-ids одной публикации (4 chunks с разницей 1 мс). 3 из 4 циклов заново скачивают те же snapshot-chunks; delta hops при этом могут нести изменения, поэтому просто «пропустить цикл» нельзя — нужно читать cursor.
3. **Delta hops дорогие.** После snapshot chunk `version` указывает на delta-cursor. В нашем замере первый delta — **1.98 МБ / 562 events / 16 sports**, далее deltas по **43–66 КБ** каждые ~5 с (17–27 events); размер первого delta зависит от возраста snapshot и полноты chunks. `deltaHops=3` каждый цикл заново стартует с одного и того же snapshot-cursor, поэтому большой catch-up повторяется, хотя после первого применения достаточно маленьких дельт.
4. **Descriptions 651 КБ каждый цикл.** В live они кэшируются один раз на процесс, в prematch — нет.
5. **Парсинг всей книги ради esports.** `captureToQuotes` строит 2939 котировок, затем фильтр оставляет 180; это ~1–1.5 с CPU на цикл.
6. **Snapshot freshness считается по времени чтения, а не по `generated`.** В chunk есть `generated` (epoch ms); `capturedAt` ставится локально. Для prematch с публикацией раз в 60 с это завышает свежесть до 60 с. Для честного TTL лучше хранить `sourceUpdatedAt = generated`.

### 4.4. Delta/version: что именно можно ускорить

Измеренная структура:

- `/0` — 1.7 КБ, `top_events_versions` + `rest_events_versions`, 4 версии;
- chunks: 4 шт., 1.88 МБ, `snapshot_complete=false/true`;
- первый delta после snapshot: 1.98 МБ, 562 events, 16 sports;
- следующие delta: 43–66 КБ, 17–27 events, `generated` каждые ~5 с;
- в delta есть **93 `null` events** (удаления), **375 events без `desc`** (только цены) и **51 event без `markets`**. Это не «просто merge markets»: нужна state-machine с удалением событий и рынков.

Текущий `parsePrematch` — snapshot-merger: он сливает markets по event id, но **не удаляет** события, которых нет в новом чанке, и не понимает `null`. Поэтому stateful cursor нельзя включать как drop-in: нужен отдельный слой состояния (event store) с явными правилами deletion/update и периодическим full snapshot для recovery.

### 4.5. Рекомендации

**Top-3:**

1. **P0, немедленно: исправить floor.** Проверять floor на сыром capture для transport health **и** отдельный минимум для esports (например, ≥50), либо просто снизить порог для esports-only до 100–150. Ожидаемо: Riobet снова публикует 180 prematch-котировок каждые 15 с; это не ускорит чтение, но вернёт prematch-снимок в сравнения. Сложность — одна строка/небольшой guard, риск низкий.
2. **Cursor-first delta + периодический snapshot.** Хранить последний применённый `version`/cursor; каждые 2–5 с запрашивать только следующий delta (43–66 КБ) и применять к event store; полный snapshot (4 chunks, 1.88 МБ) — раз в 10–15 мин для rebase/recovery, а не на каждую 60-секундную публикацию. Version list проверять как sanity check (не как обязательный триггер полного чтения). Descriptions кэшировать на 6 ч. Ожидаемо: обновление цен 2–6 с, трафик ~1.5–2 ГБ/сутки, отсутствие повторного 1.98 МБ catch-up на каждом цикле. Риск средне-высокий: нужна state-machine с `null`-удалениями, `desc`-less updates и рынками; включать в shadow-режиме.
3. **Безопасный промежуточный вариант: version-gated snapshot + один delta из кэшированного cursor.** Если version list не изменился — не качать 4 snapshot-chunks, но всё равно запросить следующий delta из последнего cursor (43–66 КБ), чтобы не отдавать цены 60-секундной давности. При смене version list — полный чтение с 3 hops. Ожидаемо: 8.7 → **1–2 с на быстрых циклах**, ~4–5 с на полном чтении раз в 60 с; трафик ~3–5 ГБ/сутки, риск средний. Это компромисс, если stateful event store ещё не готов.

**Дополнительно:**

- **Esports-only conversion:** не строить 2939 котировок, если нужны 180; фильтровать события по sport до `eventsToQuotes`. Экономия ~1–1.5 с на полном чтении, риск низкий.
- **Параллельные chunks:** 4 chunk-запроса независимы; concurrency 2–3 с jitter и соблюдением 429. Экономия ~1 с на полном чтении, риск низкий.
- **HTTP/2/HTTP/3:** CloudFront отдаёт `alt-svc: h3`, но Node fetch/undici идёт по HTTP/1.1; keep-alive уже настроен (120 с). Мультиплексирование даст меньше, чем cursor/delta; не приоритет.
- **`x-version` header:** `/0` отдаёт `x-version`; можно сравнивать его без парсинга тела, но тело всего 1.7 КБ — выгода минимальна.
- **BetBy WSS:** `wss://rbt-sprt-400.com/api/v1/ws_new?brand_id=...` документирован в `docs/SOURCES.md`; теоретически может быть триггером/deльта-каналом. Но REST cursor уже даёт дельты без браузера и без разбора сокета; WSS — отдельный R&D, не первый шаг.

### 4.6. Метрики и приёмка

- `snapshot_age_ms` и `source_generated_age_ms` (по `generated`, не по локальному времени);
- `versions_available`, `versions_read`, `delta_hops`, `delta_bytes`, `unchanged_cycles`;
- `cycle_duration_ms` p50/p95, `parse_ms`, `http_bytes`;
- `quotes_total` и `quotes_esports`;
- `floor_rejections` (должно стать 0);
- `bandwidth_bytes_per_min`;
- acceptance: Riobet fresh ≥95% времени, p95 update latency ≤3 с (cursor-first) или ≤6 с (промежуточный), отсутствие `below floor`, сравнение котировок с полным снимком ≥99% совпадения.

### 4.7. Anti-bot / ToS

- BetBy endpoints — публичный JSON, который запрашивает сама страница; cookie/токен не нужны, но это не официальный API. ToS площадки может запрещать автоматизированный сбор — нужна юридическая проверка.
- DDoS-Guard/CloudFront: соблюдать `cache-control: max-age=1`, backoff на 429/5xx, не параллелить сверх 2–3 запросов, не менять imprint без причины.
- Не использовать CAPTCHA/челлендж-обход; при challenge — только ручное прохождение.

---

## 5. Stake

### 5.1. Текущий транспорт и endpoint

- Browser-only: Kasada/Cloudflare привязывает clearance к TLS/браузеру; plain HTTP/GraphQL из Node получает 403.
- Prematch: `https://stake.com/ru/sports/counter-strike`, `.../dota-2`, `.../league-of-legends`; селекторы `.fixture-wrapper`, `[data-testid="fixture-preview"]`, `[data-testid="fixture-odds"]`.
- Live: `https://stake.com/ru/sports/live/<sport>`; те же preview-ноды, `readLiveRows`.
- Профили: prematch `stake-en`, live `stake-live-en2` (отдельный, чтобы не блокировать profile lock); headed Chromium, minimized.

**Сеть/гео:** `SOURCE_PROXY_STAKE` в текущем конфиге не задан — используется прямой выход. Ошибки `ERR_NAME_NOT_RESOLVED`/`ERR_NETWORK_ACCESS_DENIED` в логе — это нестабильность DNS/выхода, а не Kasada. Гео-блокировки не обходить; нужен стабильный разрешённый выход.

### 5.2. Измерения

| Параметр | Prematch | Live |
|---|---:|---:|
| accepted за 8 ч | 334 | 249 |
| duration p50 / p90 / p99 | **17.45 / 24.12 / 66.37 с** | нет `durationMs` |
| gap p50 / p90 / p99 | 17.47 / 39.68 / 166.3 с | **14.52 / 22.53 / 112.0 с** |
| котировок | 10 | 4–8 |
| конфиг interval | 15 000 мс | 15 000 мс |
| TTL | 180 с | 15 с |

Типичный live-цикл (оценка по коду и логу): 3 × (`page.goto` + `waitForStakeGate` по всем фреймам + `waitForFunction` до 20 с + settle 1.2 с) ≈ 4.8 с на страницу → **14.4 с**. Prematch: 3 × (`goto` + `waitForSelector('.fixture-wrapper')` + 8 × 350 мс скролла) ≈ 5.8 с на страницу → **17.5 с**.

В 18:02 UTC был всплеск: **39 последовательных `read failed` за 57 с** с `ERR_NAME_NOT_RESOLVED` / `ERR_NETWORK_ACCESS_DENIED`; в 18:15–18:23 — серия сетевых ошибок и DNS. Это не Kasada, а нестабильный прямой выход/DNS. В 17:59 и 18:11 worker падал с code 1 и рестартовал. Tail p90/p99 в таблице включает эти события.

### 5.3. Bottlenecks

1. **Три полных навигации за цикл.** Каждый `page.goto` — новый документ, повторная гидратация SPA, повторный Kasada-clearance-check. Это 80–90% времени live-цикла.
2. **`waitForStakeGate` по всем фреймам на каждой странице.** При большом числе iframe это заметный оверхед; при появлении челленджа — до 120 с human-wait.
3. **`settleMs=1200` на каждую live-страницу** — 3.6 с фиксированной задержки за цикл.
4. **Prematch: 8 × `mouse.wheel` + `waitForTimeout(350)`** = 2.8 с на страницу, плюс ожидание `.fixture-wrapper`; это больше, чем сам парсинг.
5. **Интервал 15 с при цикле 14.4 с** — worker работает back-to-back; TTL live 15 с оказывается на границе, поэтому часть времени снимок уже stale.
6. **`readLiveRows` использует `innerText` на каждом preview и родителе** — `innerText` учитывает layout и может стоить дороже `textContent`; при 6–10 строках это не главное, но на prematch с десятками строк заметно.

**Важно:** запуск BrowserContext/профиля амортизирован на весь worker — это не per-cycle bottleneck. 14–17 с — это именно три навигации и ожидания внутри уже открытого контекста.

### 5.4. Можно ли читать live быстрее без потери DOM hydration?

**Да.** Гидратация нужна только один раз на вкладку. После неё страница живёт на собственном WebSocket/Socket.IO и сама обновляет DOM. Полная навигация каждый цикл не даёт «свежести», она только заново строит документ и повышает риск Kasada.

Рекомендуемая схема:

1. Один BrowserContext, **3 постоянные Page** — по одной на `counter-strike`, `dota-2`, `league-of-legends`. Первый цикл: `Promise.all` из трёх `goto` + `waitForSelector('[data-testid="fixture-preview"]')` + один раз дождаться `fixture-odds`. Дальше — **никаких `goto`**.
2. Каждый цикл: `Promise.all` из трёх `page.evaluate(readLiveRows)`; перед чтением — короткое условие `waitForFunction` на наличие odds (не fixed 1.2 с). Если вкладка пустая/закрыта — пересоздать только её.
3. **MutationObserver** внутри страницы на `[data-testid="fixture-odds"]` + `page.exposeBinding` (или `window.__oddsVersion++`) — Node читает DOM только когда версия изменилась. Это даёт detection ~50–200 мс и убирает лишние `evaluate`.
4. Заменить `innerText` на `textContent`/`aria-label` там, где не нужен rendered text; кэшировать `readLiveRows`-функцию.
5. После того как цикл стал 1–2 с, снизить `LIVE_REFRESH_MS_STAKE` с 15 000 до **2 000 мс** (поэтапно: 5 с → 3 с → 2 с), наблюдая за challenge/403. При 3 вкладках рост запросов к DOM не создаёт сетевой нагрузки; нагружается только страница.
6. При challenge — остановить вкладку, показать окно человеку, не кликать CAPTCHA автоматически. После ручного прохождения — продолжить с той же вкладки, не перезагружая все три.

Ожидаемо: **14.4 с → 1–2 с** на цикл; при интервале 2 с — обновление каждые ~2 с вместо 15 с; live-снимок перестаёт выпадать из TTL 15 с. Риск: Kasada может не любить 3 одновременные вкладки; стартовать их с задержкой 200–500 мс и следить за 403. Память: ~3 renderer-процесса вместо одного, но это дешевле, чем 3 навигации в минуту.

### 5.5. Prematch

- Тот же приём: 3 постоянные вкладки, гидратация один раз, чтение in-place. Если список виртуализирован и после ухода из viewport строки исчезают — делать быстрый scroll-pass (`window.scrollTo` в `evaluate`, шаг 50 мс) перед чтением, а не `mouse.wheel` с 350 мс.
- Начальную загрузку трёх вкладок делать параллельно (`Promise.all`) — первый снимок будет ~5–6 с вместо 17.5 с.
- Периодический полный reload раз в 5–10 мин (или при изменении числа событий) — чтобы подхватить новые/завершившиеся матчи и не жить со старым списком.
- `COLLECTOR_INTERVAL_MS_STAKE` после сокращения цикла можно поднять/опустить отдельно; для prematch достаточно 5–10 с.
- Ожидаемо: чтение 17.5 → 1–2 с; cadence 5–10 с; риск средний (Kasada, память).

### 5.6. Метрики и приёмка

- `cycle_duration_ms`, `navigation_count` (должен стать 0 в steady state), `dom_read_ms`, `settle_ms`, `gate_checks`, `challenge_count`, `human_wait_ms`;
- `quotes` и `fixtures` на каждой вкладке; сравнение набора с текущим полным проходом (diff ≤1%);
- `snapshot_age_ms` p50/p95; доля времени > TTL 15 с;
- acceptance: live p95 cycle ≤2.5 с, p95 snapshot age ≤5 с, нет роста 403/challenge за 24 ч.

### 5.7. Anti-bot / ToS

- Kasada/Cloudflare — не обходить, не решать CAPTCHA, не spoof-ить fingerprint. Persistent tabs и меньше навигаций — это снижение нагрузки, а не обход.
- 3 вкладки могут выглядеть для антибота агрессивнее одной; включать поэтапно, с задержкой, и иметь fallback на одну вкладку + последовательные чтения.
- Проверить ToS Stake на автоматизированный доступ; при запрете — только ручной/полуручной режим.

**R&D, не для production без проверки:** same-origin `fetch`/GraphQL из контекста уже загруженной страницы может нести Kasada-clearance и вернуть JSON быстрее DOM. Но endpoint/схема не документированы, Kasada может привязывать clearance не только к cookie, а выигрыш по времени мал на фоне 14-секундной навигации. Это не входит в top-3; DOM остаётся безопасным путём.

---

## 6. Winline

### 6.1. Текущий транспорт и endpoint

- Browser-only DOM: `https://winline.ru/stavki/sport/kibersport` (prematch), `https://winline.ru/stavki/sport/kibersport/live` (live).
- Линия приходит приватным бинарным WSS `wss://wss.winline.ru/data_ng`; проектное правило запрещает разбирать закрытый формат, поэтому используется отрендеренный DOM.
- Prematch: 4 вкладки-кнопки (DOTA 2, Counter-Strike, League of Legends, Valorant), в каждой — клик «Все», 18 шагов `mouse.wheel`, затем `extractWinlineCards`.
- Live: один постоянный `Page`, `loaded=true` после первого `goto`; дальше только `waitForTimeout(400)` + `extractWinlineCards`.

**Сеть/гео:** Winline требует российский выход; `SOURCE_PROXY_WINLINE` не задан, используется прямой выход. Не менять гео для обхода блокировок; нестабильный выход — одна из причин challenge/пустых страниц.

### 6.2. Измерения

| Параметр | Prematch | Live |
|---|---:|---:|
| accepted за 8 ч | 781 | 1990 |
| duration p50 / p90 / p99 | **24.36 / 70.34 / 82.23 с** | нет `durationMs` |
| gap p50 / p90 / p99 | 24.36 / 73.63 / 114.5 с | 1.69 / 3.22 / 15.26 с; **regular p50 3.01 с** |
| котировок | 20–96 | 16–20 |
| конфиг interval | 15 000 мс | 3 000 мс |
| TTL | 180 с | 15 с |

Расчёт prematch из кода: 4 × (клик + 1.5 с + 18 × 250 мс + 0.4 с) ≈ 4 × 6.4 с ≈ **25.6 с**; измеренные 24.4 с совпадают. Live: 3 с интервал, чтение ~1.4 с, остальное — sleep.

### 6.3. Bottlenecks

1. **4 прохода по вкладкам × 18 шагов скролла.** 72 шага по 250 мс = **18 с** только на паузы; плюс 4 × 1.5 с = 6 с и 4 × 0.4 с = 1.6 с. Это почти весь цикл.
2. **Полная навигация `page.goto` на prematch каждый цикл** — повторная гидратация SPA, проверка challenge, заново раскрытие списка.
3. **p90 70 с** — это challenge/human-wait или медленная загрузка; при challenge окно показывается человеку, воркер ждёт.
4. **Live уже использует постоянную вкладку**, но тратит 400 мс fixed sleep и читает весь DOM; при 20 карточках это ~1.4 с. Интервал 3 с — основной ограничитель.
5. **Возможная виртуализация:** если DOM хранит только видимые карточки, чтение без scroll-pass потеряет часть событий; это нужно проверить A/B.

**Важно:** браузер и контекст запускаются один раз на worker; 24 с — это не старт Chromium, а 4 полных прохода по вкладкам и 72 шага скролла.

### 6.4. Можно ли читать live быстрее без потери hydration?

**Да, и здесь это проще, чем у Stake:** live-вкладка уже постоянная, hydration не теряется. Нужно:

1. Убрать `waitForTimeout(400)`; заменить на `waitForFunction`/`MutationObserver` по изменению `[data-testid]`/текста коэффициентов. Если страница обновляется через свой WSS, DOM-мутация — лучший триггер.
2. Читать только изменившиеся карточки: `MutationObserver` на `.event-card` + `page.exposeBinding` с массивом изменённых id; полный `extractWinlineCards` — раз в 10–30 с для сверки.
3. Снизить `LIVE_REFRESH_MS_WINLINE` с 3000 до 1000–1500 мс, но не чаще: DOM-чтение 20 карточек ~0.5–1 с, запас нужен. При 1 с — ~20 карточек/с чтения, это допустимо; при challenge — вернуть 3 с.
4. Ожидаемо: detection <0.5 с после изменения DOM, публикация раз в 1 с; текущие 3 с → **~1–1.5 с**. Риск средний: чаще чтение — больше нагрузка на renderer, но не на сеть.

### 6.5. Prematch: как убрать 24 с

**Вариант A (низкий риск, быстрый): один проход вместо четырёх.**

- `page.goto(ESPORTS_URL)` один раз, `waitForSelector('.event-card')`.
- Не кликать 4 вкладки; нажать «Все» один раз (если кнопка есть на общем списке) и сделать **один** scroll-pass до стабилизации числа карточек (например, 18 шагов по 100–150 мс, а не 250 мс).
- `extractWinlineCards` уже читает `section` («Counter-Strike | Ranked»); определить игру из `section` и проставить `game`, чтобы не потерять `esportsGame`. Сейчас при `forcedGame=null` `game` может быть null, но `sport` остаётся `esports`; для матчинга это допустимо, для UI — лучше восстановить из section.
- Ожидаемо: 24.4 → **6–8 с** (один scroll-pass 2–3 с + загрузка 2–3 с + парсинг).
- Обязательный A/B: сравнить набор `externalEventId` и число котировок по каждой игре с текущими 4 проходами; если потеря >1–2%, вариант A не принимать.

**Вариант B (средний риск, максимальный эффект): постоянная вкладка / 4 вкладки.**

- Один `Page` на игру (4 вкладки в одном контексте), каждая один раз гидратируется и остаётся на своей вкладке; чтение in-place каждые 5–10 с. Либо одна вкладка с «Все» и чтением in-place.
- Периодический reload раз в 5–10 мин для подхвата новых событий; при виртуализации — быстрый scroll-pass 50 мс.
- Ожидаемо: 24.4 → **1–2 с** на чтение; cadence 5–10 с.
- Риск: 4 вкладки и challenge; память; потеря событий при виртуализации. Начинать с одной вкладки «Все», затем A/B 4 вкладок.

**Вариант C (параллельные 4 вкладки на текущей логике):** 4 × 6.4 с последовательно → ~7 с параллельно; это компромисс, если вариант A не проходит по покрытию.

### 6.6. Метрики и приёмка

- `tab_passes`, `scroll_steps`, `scroll_wait_ms`, `dom_read_ms`, `cards_total`, `quotes_total`, `per_game_quotes`;
- `challenge_count`, `human_wait_ms`, `cycle_duration_ms` p50/p95;
- `snapshot_age_ms`;
- acceptance: prematch p95 ≤8 с (вариант A) или ≤2.5 с (вариант B), покрытие игр/событий ≥99% от текущего, нет роста challenge.

### 6.7. Anti-bot / ToS

- Winline показывает challenge; текущий код уже не перезагружает live-вкладку, потому что «re-navigating triggers security check». Это правильное направление: меньше навигаций, одна сессия, ручное прохождение.
- Не разбирать приватный бинарный WSS: проектный запрет и риск ToS. Если нужен push — только официальный/documented канал.
- 4 вкладки могут увеличить подозрительность; включать постепенно, с задержкой, и иметь fallback на одну.

---

## 7. Zenitbet

### 7.1. Текущий транспорт и endpoint

- REST JSON, без браузера.
- Prematch: `GET https://zenitbet.com/ajax/line/printer/react?sport=7&lang_id=1&timezone=1&tournaments_mode=1&sort_mode=2&length=1000`.
- Live: `GET https://zenitbet.com/ajax/live/printer/react/<epoch-seconds>?lang_id=1&timezone=1&sort_mode=2&onlyview=0&all=1&print_mode=react&client_v=&show_from_main=0&sport=556`.
- Требуется произвольный 32-hex `imprintHash` в заголовке **и** `imprint` cookie; логин/токен не нужны.
- `left_menu` (2.1 МБ) кэшируется на 6 ч; live использует `sport=556`, fallback без sport.

**Сеть/гео:** Zenitbet идёт direct; `SOURCE_PROXY_ZENIT` не задан. В ответах виден CloudFront-pop (в замере HEL51-P8), то есть латентность зависит от текущего выхода. Прокси не добавлять без необходимости; гео-блокировки не обходить.

### 7.2. Измерения

| Параметр | Prematch | Live |
|---|---:|---:|
| accepted за 8 ч | 187 | 889 |
| duration p50 / p90 / p99 | **0.597 / 2.153 / 4.051 с** | нет `durationMs` |
| gap p50 / p90 / p99 | 15.01 / 16.50 / 65.99 с | **3.01 / 3.83 / 19.69 с** |
| котировок | 130 | 26–30 |
| payload | 168 КБ | **78 КБ** |
| конфиг interval | 15 000 мс | **3 000 мс** (`LIVE_REFRESH_MS_ZENIT`) |

One-off: prematch 561 мс / 168 674 Б; live 8 запросов — 371–1039 мс, p50 ~740 мс, 78 474 Б, 15 events; тела различаются даже при одинаковом epoch (7 разных SHA-1 из 8), `cache-control: no-store`, ETag нет.

### 7.3. Bottlenecks

1. **Интервал 3 с, а не сеть.** Запрос 0.4–1.0 с; оставшиеся 2–2.6 с — `wait(refreshMs - duration)`. Хотите быстрее — уменьшайте интервал, пока трафик/ToS позволяют.
2. **Полный снимок 78 КБ каждый раз.** Нет ETag/304, `no-store`; нельзя сэкономить conditional request. 3 с → ~2.2 ГБ/сутки; 1.5 с → ~4.5 ГБ/сутки; 1 с → ~6.7 ГБ/сутки.
3. **PHP/CloudFront-origin.** TTFB 0.3–0.9 с; p90 prematch 2.15 с — выбросы. Keep-alive уже есть, но сервер может закрывать соединения; HTTP/2 не используется Node-клиентом.
4. **Epoch в URL** — это не «since cursor», а параметр запроса; каждый poll генерирует новый URL, поэтому CDN-кэш не помогает (`x-cache: Miss`). Часы машины влияют на epoch; здесь offset −0.16 с, не проблема.
5. **`left_menu` 2.1 МБ** кэшируется, это хорошо; не сбрасывать кэш без причины.

### 7.4. REST vs WSS

| Критерий | REST (текущий) | WSS |
|---|---|---|
| Latency | 0.4–1.0 с на запрос + интервал | push, потенциально <1 с |
| Traffic | 78 КБ × 20 запросов/мин ≈ **2.2 ГБ/сутки** при 3 с; ≈4.5 ГБ/сутки при 1.5 с | только дельты, ожидаемо меньше |
| Сложность | низкая, уже работает | высокая: подписки, reconnect, парсинг |
| Документация | endpoint подтверждён | **нет**; в бандле есть `wss://<host>/wss`, но протокол подписок не документирован |
| Риск | низкий/средний | высокий: reverse-engineering, ToS, хрупкость |
| Вывод | **рекомендуется** | только R&D при появлении официальной схемы |

В клиентском JS есть same-origin `wss://<host>/wss` и логика подписок, но это закрытый протокол. Проектное правило «не разбирать закрытые форматы» и риск ToS делают WSS непригодным для production без официальной документации. Практический путь — REST с 1.5 с и мониторингом трафика; WSS — отдельный research-трек, не в этом спринте.

### 7.5. Рекомендации

**Top-3:**

1. **`LIVE_REFRESH_MS_ZENIT=1500`** (поэтапно 3000 → 2000 → 1500). Ожидаемо: gap 3.0 → ~1.5 с, обновление цен ~1.5 с; трафик ~4.5 ГБ/сутки. Риск низкий, но следить за 429/403/латентностью и ToS.
2. **Кэш статики и один imprint.** `left_menu` уже кэшируется; не пересоздавать imprint на каждый запрос; использовать keep-alive (уже есть). Это не даёт секунд, но снижает jitter.
3. **WSS только как R&D** — не включать в production без официальной схемы; если появится documented JSON/WSS, сделать shadow-reader и сравнить с REST по latency/полноте.

**Дополнительно:**

- Для prematch 15 с достаточно: цена меняется медленно, 130 котировок, 0.6 с чтение. Снижать интервал нет смысла.
- HTTP/2: CloudFront поддерживает, но Node fetch/undici — HTTP/1.1; keep-alive уже есть. Мультиплексирование не даст заметного выигрыша при одном последовательном запросе.
- Если включать 1 с, сначала измерить реальный трафик и число запросов за сутки; 6.7 ГБ/сутки на один источник может быть неприемлемо для прокси/лимитов.

### 7.6. Метрики и приёмка

- `cycle_duration_ms`, `request_ms`, `payload_bytes`, `http_status`, `x-cache`, `requests_per_minute`, `bandwidth_bytes_per_day`;
- `quotes`, `events`, `snapshot_age_ms`;
- `429/403/challenge_count`;
- acceptance: live p95 ≤2 с при интервале 1.5 с, доля успешных ≥99%, трафик в бюджете, нет роста ошибок.

### 7.7. Anti-bot / ToS

- Zenitbet отдаёт JSON без авторизации, но это не официальный API; ToS может запрещать автоматизацию.
- `no-store` означает «не кэшировать ответ»; не пытаться обойти это клиентским кэшем.
- Не увеличивать частоту до 1 с без оценки нагрузки; 78 КБ × 1/с — это 6.7 ГБ/сутки.
- WSS не разбирать без документации; никакого CAPTCHA-обхода.

---

## 8. Кросс-платформенные методы ускорения

| Метод | Где применим | Как | Ожидаемый эффект | Сложность | Риск | Метрика |
|---|---|---|---|---|---|---|
| **Persistent browser/session** | Stake, Winline | Один контекст, постоянные вкладки; гидратация один раз | Убирает 80–90% навигации; Stake live 14.4 → 1–2 с | Средняя | Средний/высокий (anti-bot) | `navigation_count`, `cycle_ms` |
| **Prefetch / navigation elimination** | Stake prematch/live, Winline prematch | Не делать `goto` каждый цикл; SPA-переходы/постоянные вкладки | 3–10× на цикл | Средняя | Средний | `goto_count`, `dom_ready_ms` |
| **DOM parsing optimization** | Stake, Winline | `textContent` вместо `innerText`; один `evaluate`; кэш функций; не читать весь body | 100–500 мс на чтение | Низкая | Низкий | `dom_read_ms` |
| **Parallel pages** | Stake (3), Winline (4) | `Promise.all` первичных загрузок/чтений в одном контексте | Сумма → max: 14.4 → ~5–6 с (без persistent) | Средняя | Средний (нагрузка/anti-bot) | `parallel_load_ms` |
| **WebSocket/SSE (official)** | BetBy (Riobet), Zenit | Использовать только документированный канал; push как триггер, DOM/state как источник | Detection <1 с, меньше трафика | Высокая | Высокий (ToS/формат) | `push_latency_ms` |
| **HTTP/2 / HTTP/3** | Riobet, Zenit | Мультиплексирование chunk-запросов; h3 при поддержке | ~0.5–1 с на полном чтении | Средняя | Низкий | `ttfb`, `requests` |
| **Delta/version cursor** | Riobet | Хранить cursor, читать только новые дельты; periodic full snapshot | 4× меньше трафика, 2–6 с update | Высокая | Средний/высокий | `delta_bytes`, `update_ms` |
| **Caching static data** | Riobet descriptions, Zenit left_menu, browser cache | TTL 6 ч; не чистить profile cache | 0.4–1.5 с/цикл | Низкая | Низкий | `cache_hit_rate` |
| **Connection warmup / keep-alive** | Riobet, Zenit | Уже есть: undici Agent 120 с, 12 connections; не создавать agent на запрос | Убирает DNS/TCP/TLS с цикла | Уже сделано | — | `connect_ms` |
| **Staged page loads** | Stake, Winline | `waitUntil: 'commit'` + waitForSelector вместо `domcontentloaded`; lazy-load только нужные спорты | 0.3–1.5 с/страница | Низкая | Низкий | `dom_ready_ms` |
| **Reduce waitForTimeout** | Stake, Winline | Заменить fixed 1.2/1.5/0.4/0.35 с на `waitForFunction`/`MutationObserver` | 2–18 с/цикл | Низкая/средняя | Низкий | `fixed_wait_ms` |
| **Worker scheduling** | Все | Стаггерить старт browser workers; live раньше prematch; не запускать 3 навигации одновременно на старте | Быстрее первый снимок, меньше CPU spike | Низкая | Низкий | `startup_ms`, `cpu` |
| **Event-driven updates** | Stake, Winline live | MutationObserver + `exposeBinding`, публикация по изменению | Detection 50–200 мс | Средняя | Средний | `detection_ms` |
| **Time sync** | Winline, Zenit | NTP; проверять offset; epoch/`winlineStartTime` зависят от часов | Устраняет редкие сдвиги стартов | Низкая | Низкий | `clock_offset_ms` |

**Уже сделано и не является bottleneck:**

- undici keep-alive 120 с / 12 connections (`sources/http.ts`);
- кэш `left_menu` Zenit на 6 ч;
- кэш descriptions в live BetBy;
- постоянная live-вкладка Winline;
- отдельные профили live/prematch для Stake/Winline;
- hub recompute 1 с (не влияет на сбор).

---

## 9. План внедрения и приёмки (без изменения production сейчас)

### Phase 0 — P0, безопасно

1. Riobet: floor считать до sport-фильтра или снизить до 100–150. Проверить `/api/collectors` и лог: `below the 200 quote floor` исчезает, snapshot age < 180 с.
2. Добавить в лог/метрики: `cycle_duration_ms` для live, `snapshot_age_ms`, `source_generated_age_ms`, `navigation_count`, `dom_read_ms`, `delta_bytes`, `http_bytes`, `challenge_count`.
3. Не менять интервалы.

### Phase 1 — shadow-режим

- Riobet: cursor-first delta (или промежуточный version-gated snapshot + один delta) в отдельном процессе/профиле; сравнить набор котировок с текущим полным чтением (diff <1%).
- Stake: 3 постоянные вкладки в **новом временном профиле**, не в production; сравнить live-набор и p95 cycle.
- Winline: один проход «Все» в новом профиле; сравнить per-game coverage.
- Zenit: 1.5 с в отдельном worker с отдельным snapshot; измерить трафик/ошибки.

### Phase 2 — production rollout

- Включать по одной площадке, с rollback-флагом.
- Критерии: p95 update latency, stale ratio, 403/429/challenge, bandwidth, diff котировок.
- Не включать WSS Winline/Zenit без официальной схемы.

### Критерии приёмки

| Метрика | Цель |
|---|---|
| Riobet prematch fresh | ≥95% времени, 0 `below floor` |
| Riobet p95 update | ≤3 с (cursor-first), ≤6 с (промежуточный) |
| Stake live p95 cycle | ≤2.5 с; snapshot age p95 ≤5 с |
| Stake prematch p95 cycle | ≤3 с (read), cadence 5–10 с |
| Winline prematch p95 | ≤8 с (one-pass), ≤2.5 с (persistent) |
| Winline live p95 | ≤1.5 с |
| Zenit live p95 | ≤2 с при 1.5 с интервале |
| Diff котировок vs baseline | ≤1% |
| Challenge/403/429 | без роста за 24 ч |
| Трафик Riobet | ≤2 ГБ/сутки (cursor) / ≤5 ГБ/сутки (промежуточный) |
| Трафик Zenit | в согласованном бюджете |

---

## 10. Anti-bot / ToS / этика

- **Никакого обхода CAPTCHA**, решения challenge, spoof-инга fingerprint, stealth-плагинов или автоматического клика по «verify you are human». При challenge — только ручное прохождение в видимом окне.
- Persistent session и меньше навигаций — это снижение нагрузки и стабильности, но не «обход». Не добавлять маскировку под человека.
- Проверить актуальные ToS каждой площадки перед увеличением частоты. Автоматизированный сбор может быть запрещён; аудит не является юридическим заключением.
- Уважать 429/403/5xx: backoff, jitter, не параллелить сверх необходимого; не создавать «бурст» на старте.
- Не публиковать cookies/токены/профили; в отчёте нет секретов и proxy-креденшелов.

---

## 11. Внешние источники

### Playwright / браузер

- Playwright Page API (`goto`, `waitForSelector`, `waitForFunction`, `exposeBinding`): https://playwright.dev/docs/api/class-page
- Playwright `browserType.launchPersistentContext`: https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context
- Playwright `page.waitForTimeout` (помечен как не рекомендуемый): https://playwright.dev/docs/api/class-page#page-wait-for-timeout
- Playwright `page.waitForSelector`: https://playwright.dev/docs/api/class-page#page-wait-for-selector
- Playwright `page.waitForFunction`: https://playwright.dev/docs/api/class-page#page-wait-for-function
- Playwright `page.exposeBinding`: https://playwright.dev/docs/api/class-page#page-expose-binding
- Playwright `page.goto` / `waitUntil`: https://playwright.dev/docs/api/class-page#page-goto

### DOM / события

- MDN `MutationObserver`: https://developer.mozilla.org/en-US/docs/Web/API/MutationObserver
- MDN `HTMLElement.innerText` (rendered text, layout-aware): https://developer.mozilla.org/en-US/docs/Web/API/HTMLElement/innerText
- MDN `Node.textContent`: https://developer.mozilla.org/en-US/docs/Web/API/Node/textContent
- MDN `requestIdleCallback`: https://developer.mozilla.org/en-US/docs/Web/API/Window/requestIdleCallback
- MDN `requestAnimationFrame`: https://developer.mozilla.org/en-US/docs/Web/API/Window/requestAnimationFrame
- MDN Page Visibility API: https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API

### Сеть / протоколы

- MDN WebSocket: https://developer.mozilla.org/en-US/docs/Web/API/WebSocket
- MDN Server-Sent Events: https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events
- MDN HTTP conditional requests: https://developer.mozilla.org/en-US/docs/Web/HTTP/Conditional_requests
- RFC 9110 (conditional requests): https://www.rfc-editor.org/rfc/rfc9110#name-conditional-requests
- MDN Connection management / keep-alive: https://developer.mozilla.org/en-US/docs/Web/HTTP/Connection_management_in_HTTP_1.x
- Cloudflare HTTP/2: https://developers.cloudflare.com/speed/optimization/protocol/http2/
- MDN `Alt-Svc` (h3 advertisement): https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Alt-Svc

### Время

- Microsoft Windows Time Service: https://learn.microsoft.com/en-us/windows-server/networking/windows-time-service/windows-time-service-tools-and-settings

### Anti-bot / ToS

- Cloudflare Bot Management / bot score: https://developers.cloudflare.com/bots/concepts/bot-score/
- Kasada (client-side anti-bot): https://www.kasada.io/
- Winline rules: https://winline.ru/info/rules/
- Zenitbet rules: https://zenitbet.com/rules/
- Stake terms: https://stake.com/policies/terms (с этого IP отдаёт 403 Cloudflare; открывать вручную)

### Внутренние документы проекта

- `docs/SOURCES.md` — BetBy endpoints, версии, Winline private WSS.
- `docs/HANDOVER.md` — история HTTP-перехода BetBy, live, тайминги.
- `docs/COLLECTORS.md` — интервалы, TTL, hub.
- `docs/plans/LIVE_IMPROVEMENT.md` — P1 cursor/delta, live TTL, VILKA ~650 мс.
- `docs/TEST-METHODS.md` — правила браузерных тестов, MutationObserver, WebSocket как триггер.

---

## 12. Приложение: сырые метрики

### 12.1. Production-лог, 11:07–19:20 UTC

| Источник | Режим | accepted | duration p50 / p90 / p99, мс | gap p50 / p90 / p99, мс | quotes |
|---|---|---:|---:|---:|---:|
| Riobet | prematch | 1428 | 8724 / 13676 / 17240 | 14994 / 20745 / 35019 | 180–212 |
| Riobet | live | 27548 | — | 533 / 1718 / 3582 | 36–44 |
| Stake | prematch | 334 | 17447 / 24121 / 66367 | 17466 / 39682 / 166278 | 10 |
| Stake | live | 249 | — | 14524 / 22529 / 112013 | 4–8 |
| Winline | prematch | 781 | 24358 / 70344 / 82223 | 24359 / 73629 / 114522 | 20–96 |
| Winline | live | 1990 | — | 1685 / 3220 / 15263; regular p50 3013 | 16–20 |
| Zenitbet | prematch | 187 | 597 / 2153 / 4051 | 15009 / 16495 / 65990 | 130 |
| Zenitbet | live | 889 | — | 3013 / 3831 / 19688 | 26–30 |

### 12.2. Snapshot ages на 19:20:42 UTC

| Источник | Prematch age | Live age |
|---|---:|---:|
| Riobet | **1235 с** | 2 с |
| Stake | 89 с | 5 с |
| Winline | 80 с | 3 с |
| Zenitbet | 15 с | 3 с |

### 12.3. One-off HTTP-пробы

**Riobet:**

- `/0`: 1778 Б, 871 мс (proxy), versions `[1794165009594..597]`;
- descriptions: 651 313 Б, 417 мс;
- 4 chunks: 394–440 мс каждый, 1.88 МБ total;
- full probe с delta: 4094 мс, ≈4.0 МБ;
- delta 1: 1 975 615 Б / 735 мс / 562 events / 16 sports;
- delta 2–4: 43 611 / 65 688 / 51 291 Б, 292–306 мс, 17–27 events;
- publication interval: **60.155 с** (19:11:09.757 → 19:12:09.912).

**Zenit:**

- prematch: 561 мс, 168 674 Б;
- live: 8 запросов 371–1039 мс, p50 ~740 мс, 78 474 Б, 15 events;
- `cache-control: no-store`, ETag нет; 7 разных тел из 8 при одинаковом epoch;
- clock offset −0.159 с.

### 12.4. Команды/артефакты

Временные скрипты (не в репозитории, `C:\Users\Den\AppData\Local\Temp\opencode`):

- `audit-speed.js`, `audit-timeline.js`, `audit-reasons.js`, `final-metrics.js` — разбор `backend.log`;
- `db-freshness.js` — read-only SQLite;
- `measure-http.mjs` — Riobet/Zenit HTTP;
- `poll-riobet-versions.mjs` — 60-с cadence;
- `probe-riobet-deltas.mjs`, `probe-riobet-delta-shape.mjs`, `probe-riobet-delta-states.mjs` — delta-структура;
- `probe-zenit-live.mjs` — 8 live-запросов;
- `headers-probe.mjs` — заголовки/кэш;
- `probe-zenit-wss.mjs` — поиск WSS в клиентском бандле (только URL, без разбора протокола).

**Важно:** это read-only аудит. Никакие production-файлы, профили, база или сервисы не изменялись.
