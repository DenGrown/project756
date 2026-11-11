# Аудит скорости котировок: 1win, 500 Casino, BC.Game, BetBoom

**Дата:** 2026-11-08, окно измерений 19:00–19:25 UTC (20:00–20:25 local).
**Режим:** read-only аудит. Production-код не изменялся, сервисы не перезапускались, commit не делался. One-off пробы выполнялись вне репозитория, без браузера и без записи в БД.
**Важно:** во время аудита другой процесс менял `packages/backend/src/sources/betboom.ts` и `betboom-protobuf.ts` (tsx-watcher, 20:14–20:15 local). Отчёт фиксирует состояние на 20:25 local; эти изменения сделаны не мной.

---

## 1. Краткое резюме

1. **Для live-контура главный тормоз — не площадки, а общий pipeline.** Один прогон `pipeline.run()` занимает **2.6–3.2 с**, из них `runEngine` — **2.4–3.2 с**; фактический интервал между прогонами **~3.6–4.1 с**, хотя `COLLECTOR_HUB_INTERVAL_MS=1000`. Поэтому свежая live-котировка доходит до API в среднем через **3–4 с** (p95 5.5–6.6 с), а не через 0.5 с.
2. **500 Casino и BC.Game в прематче сейчас не появляются вообще** — не из-за сети, а из-за порога `BETBY_HTTP_MIN_QUOTES=200`: HTTP-чтение успешно отдаёт **180** (500) и **148** (BC) esports-котировок, после чего `BrowserSessionAdapter` выбрасывает результат. Оба источника в статусе `degraded`, `quotesLastRun=0`.
3. **У 1win прематч тратит 2.6 с из 3.4 с на «тихое» ожидание.** Каталог — 0.50 с, WebSocket — 2.90 с, первый кадр через 0.28 с, но `readPushedOdds` ждёт 2.5 с тишины после последнего кадра. Это самый дешёвый и безопасный выигрыш: ~2 с на цикл.
4. **У BetBoom прематч-чтение возвращается через 5.0 с, хотя все данные пришли за 1.9 с**, и затем ещё 3.1 с ждёт тишины; котировка на момент снимка уже старая на 3.4 с. Плюс каждые 10 минут — браузерная переразведка каталога на **16–24 с** (иногда 44.7 с), причём два процесса (prematch и live) делают её дублируя.
5. **BetBoom live не нуждается в браузерном каталоге.** Одна проба с пустым каталогом дала **12 котировок за 1.62 с** и **24 за 4.6 с** только за счёт sport-tree (root 7). Текущий `BetBoomLiveFeed.quotes()` всё равно сначала ждёт `getCatalog()`, то есть браузер и 10-минутный TTL, — это чистая добавленная задержка и риск.
6. **Свежесть местами «нарисованная».** BetBy-котировки не имеют `sourceUpdatedAt`; при неизменном version-list live-worker перепубликует старые цены с новым `capturedAt`, и движок считает их свежими. Версии BetBy — это epoch-ms, а в `/0` есть `generated`; их можно использовать для честного возраста. У 1win `ONEWIN_LONG_MAX_PRICE_AGE_MS=0`, поэтому цена, не менявшаяся 70+ секунд, тоже выглядит свежей.

---

## 2. Методика

- Смотрел код, `backend.log` (39 МБ), таблицы `collector_snapshots` / `live_snapshots`, `/api/sources`, `/api/collectors`, `/api/odds`.
- One-off пробы (все — те же endpoint'ы и заголовки, что у production; без cookie/аккаунта/браузера):
  - 1win: 4 × `POST /matches/get-many` + `readPushedOdds()` на 33 матча.
  - 500/BC: `fetchBetbyBookHttp()` полного прематч-книги, 7 чанков (4 версии + 3 delta hop).
  - BetBoom: `readBetBoomTree()` на 12 турниров; `BetBoomLiveFeed` с полным, пустым и расширенным каталогом; отдельный probe sport-tree (root 7).
  - 60-секундный read-only опрос SQLite: фиксировал каждое новое `captured_at` и `received_at` для 1win/500/BC/BetBoom.
  - 30-секундный опрос `/api/odds`: считал `now − observedAt` для самой свежей котировки источника.
- Нагрузка: несколько десятков HTTP-запросов и менее 10 коротких WebSocket-сессий, суммарно примерно 3–5 production-циклов. Браузеры не запускались, CAPTCHA/QRATOR не решались, гео не подменялось.
- Ограничение: один временной срез, esports-only, 17 включённых источников; цифры зависят от текущей линии и сетевого плеча. Для решений — повторить A/B на одном и том же рынке.

---

## 3. Сводная таблица

| Площадка | Транспорт / endpoint | Текущая задержка и частота | Узкое место | Топ-3 ускорения | Ожидаемый эффект | Риск |
|---|---|---|---|---|---|---|
| **1win** | HTTP `POST api-gateway.top-parser.com/matches/get-many` + Socket.IO `wss://…/push-server-v2` (`onewin.ts`); live — long-lived socket (`onewin-long-socket.ts`) | Прематч p50 **3.67 с**, p95 **6.07 с**; каталог 0.50 с + WS 2.90 с; каденция 15 с; live 18–20 котировок, каденция p50 **505 мс**, p95 **2.17 с** | «Тихий» таймер **2.5 с** после последнего кадра; новый сокет каждый прематч-цикл; pipeline 2.6–3.2 с; запись снапшота p95 1.8 с | 1) Переиспользовать long-lived socket и для прематча; 2) снизить quiet timer 2500→500 мс; 3) параллелить 4 запроса каталога / убрать пустой sportId 99 | p50 3.7→**<1 с**, p95 6.1→**~2 с**; без long socket — p50 ~1.7 с | Средний: неполный снимок/пропуск поздних кадров; reconnect/state |
| **500 Casino** | BetBy HTTP `api-h-c7818b61-608.sptpub.com/api/v4/{prematch,live}/brand/2195256717934206976/en/...` (`betby-http.ts`, `browserSession.ts`) | Прематч fetch **2.08 с**, convert **0.62 с**, **180** котировок — **отклонено порогом 200**; live 38–44 котировки, каденция p50 **518 мс**, p95 **2.40 с** | Порог **200**; descriptions **0.46 с/651 КБ каждый цикл**; 7 последовательных запросов; pipeline; SQLite p95 1.8 с | 1) Порог 100 или per-source; 2) кэш descriptions; 3) diff по version-list + параллельные чанки | Прематч появится за ~2.1 с + запись; live p95 2.4→**~1 с** при развязке записи снапшотов | Низкий/средний: принять неполную книгу; 429 при параллелизме |
| **BC.Game** | Тот же BetBy HTTP, но через `SOURCE_PROXY_BCGAME` (`cocoesports.com`, brand `2103509236163162112`) | Прематч fetch **4.86 с**, convert **0.49 с**, **148** котировок — **отклонено**; live 36 котировок, каденция p50 **513 мс**, p95 **2.31 с** | Порог 200; разница с 500 ~2.8 с (в основном прокси/бренд); descriptions **1.26 с**; pipeline; SQLite | 1) Порог 100/per-source; 2) кэш descriptions; 3) более близкий exit/параллельные чанки | Прематч ~4.9→**~3.0–3.6 с** и появится; live p95→**~1–1.5 с** | Средний: гео/прокси, 429, стабильность |
| **BetBoom** | Sporthub protobuf WS `wss://ru-ws.sporthub.bet/api/tree_ws/v1` (`betboom.ts`, `betboom-ws.ts`, `betboom-protobuf.ts`); каталог — видимый Chromium | Прематч **5.01 с** (connect 0.40, первый кадр 0.42, последний 1.92, хвост **3.10**); p50 **5.61 с**, p95 **9.06 с**, max **44.7 с**; live 24 котировки, обновление 3 с; API age p50 **3.6 с** (только прематч — **10.7 с**), p95 **6.6 с** | 3-секундный idle; браузерный каталог с TTL **10 мин** и дублированием в двух процессах; live ждёт каталог; pipeline; SQLite p95 2.8 с | 1) Убрать `getCatalog()` из live и жить на sport-tree; 2) idle 3000→500 мс; 3) persistent prematch feed + фоновый каталог | Live: 12 котировок за **1.62 с** (уже проверено); прематч p50 5.6→**~2.0 с**, p95 9.1→**~3 с**; исчезают 20–45-с провалы | Средний/высокий: schema WS, QRATOR, неполный каталог |

---

## 4. 1win

### 4.1. Транспорт и код

- Прематч-каталог: `POST https://api-gateway.top-parser.com/matches/get-many`, заголовки `x-external-partner-id`, `x-user-location: RU`, `referer: https://1win.com/` — `packages/backend/src/sources/onewin.ts:28–59`, `fetchQuotes()` `:388–448`.
- Ставки: Socket.IO `wss://api-gateway.top-parser.com/push-server-v2/…&EIO=4&transport=websocket`, подписка `subscribe-match-odds` с `isBaseOddsGroups: true` — `onewin.ts:264–343`.
- Live: один долгоживущий сокет, stateful-merge дельт — `packages/backend/src/sources/onewin-long-socket.ts`, `onewin-state.ts`; включён в `start.cmd:120–122`.
- Каденция: прематч `COLLECTOR_INTERVAL_MS=15000` (`start.cmd:57`), live `LIVE_REFRESH_MS=500` (`:92`).

### 4.2. Измерения

**One-off прематч-цикл (33 матча, 19:1x UTC):**

| Этап | Время |
|---|---:|
| 4 запроса каталога (142/47/37/99), последовательно | **504 мс** (156 + 73 + 195 + 80) |
| WebSocket: connect + подписка + кадры | **2898 мс** |
| — первый кадр после подписки | **276 мс** |
| — хвост тишины после последнего кадра | **2622 мс** |
| 33 кадра / 33 матча / 56 котировок | — |
| `oneWinQuotes()` (parse/convert) | **3 мс** |

**Логи, последние 500 успешных прематч-циклов:** min 3220 мс, p50 **3667 мс**, p95 **6074 мс**, max **24 340 мс**, avg 4095 мс.
**Каденция прематча (60-с опрос БД):** gap p50 **14 944 мс**, p95 **15 178 мс**; accept-lag p50 **91 мс**, p95 **637 мс**.

**Live (60-с опрос БД):** 79 обновлений за 60 с; gap p50 **505 мс**, p95 **2167 мс**, max **3144 мс**; accept-lag p50 **16 мс**, p95 **1819 мс**, max **2886 мс**. В снимке 18–20 котировок; `sourceUpdatedAt` у части котировок был старше **70 с** — цена просто не менялась, но `ONEWIN_LONG_MAX_PRICE_AGE_MS=0` публикует её как свежую.
**Long-socket stats:** 55 кадров/мин, 11 snapshots, 43 delta, 1 ignored delta, 12 active / 11 ready, 0 reconnects.
**End-to-end `/api/odds`:** `now − observedAt` p50 **4.20 с**, p95 **5.97 с** (15 замеров за 30 с).

### 4.3. Узкое место

1. **`quietTimer = 2500`** (`onewin.ts:290–293`). После последнего кадра код ждёт 2.5 с тишины, затем закрывает сокет и только потом собирает котировки. На one-off это **2.62 с из 3.4 с (77%)**. Цена на момент снимка уже минимум на 2.5 с старая.
2. **Новый TLS/WebSocket на каждый прематч-цикл.** Даже при 15-с каденции это лишний handshake и потеря дельт между циклами; live-контур уже доказал, что long-lived socket работает.
3. **Последовательный каталог.** 4 POST'а идут один за другим; 142-й спорт — 156 мс, остальные 73–195 мс; пустой sportId 99 всё равно запрашивается.
4. **Pipeline и SQLite.** Прематч p50 3.7 с — это ещё до pipeline. Live accept-lag p95 1.8 с и общий engine 2.6–3.2 с добавляют к end-to-end.

### 4.4. Топ-3 ускорения

| # | Что сделать | Ожидаемый эффект | Риск/сложность | Метрики |
|---|---|---|---|---|
| 1 | Переиспользовать `OneWinLongSocket` для прематча: одна подписка, обновление каталога раз в 10–15 с, снятие котировок по таймеру | p50 3.7→**<1 с**, p95 6.1→**~2 с**; дельты между циклами не теряются | Средняя: reconnect, stateful merge, дубликаты; live-код уже есть | `durationMs`, `frames`, `snapshots/deltas`, `sourceUpdatedAt`, quote count |
| 2 | Сделать quiet timer настраиваемым и снизить 2500→500 мс (сначала 1000, потом 500) | Экономия **~2 с** на цикл; p50 3.7→**~1.7 с** | Низкая/средняя: можно недобрать поздние кадры; сравнить 56 котировок до/после | `quotes`, `matches`, `pushedMatches`, p50/p95 |
| 3 | Параллелить 4 запроса каталога; убрать заведомо пустой sportId 99; кэшировать каталог матчей на 30–60 с | Экономия **0.2–0.4 с**; меньше запросов | Низкая: 4 запроса к одному endpoint; следить за 429 | catalogue ms, HTTP 429, items |

**Дополнительно:** для live задать `ONEWIN_LONG_MAX_PRICE_AGE_MS` (например, 10 000–30 000) или считать возраст по `sourceUpdatedAt`, иначе «свежесть» определяется только `capturedAt`. Это не ускорит появление, но сделает freshness честной.

---

## 5. 500 Casino

### 5.1. Транспорт и код

- BetBy HTTP, без браузера по умолчанию: `GET /api/v4/prematch/brand/2195256717934206976/en/0` → список версий, затем `/api/v4/prematch/.../<version>` — `packages/backend/src/session/betby-http.ts:41–77`, `:222–368`.
- Adapter: `packages/backend/src/sources/browserSession.ts:58–118`; порог `config.betby.httpMinQuotes` — `:79–102`.
- Live: тот же протокол `/api/v4/live/...`, воркер `packages/backend/src/collectors/live-worker.ts:133–196`, каденция `LIVE_REFRESH_MS=500`.
- Endpoint: `https://api-h-c7818b61-608.sptpub.com`, brand `2195256717934206976`, origin/referer `https://500.casino`.

### 5.2. Измерения

**Прематч one-off (полная книга, 7 чанков):**

| Этап | Время / объём |
|---|---:|
| `fetchBetbyBookHttp`, весь цикл | **2076 мс** |
| — descriptions `/api/v3/descriptions/...` | **462 мс**, **651 289 байт** |
| — 4 version-чанка + 3 delta hop | остальное |
| `captureToQuotes` (parse/convert) | **619 мс** |
| Версий / прочитано / чанков | 4 / 4 / 7 |
| Esports-котировок | **180** |
| `partial` | false |
| Итог | **отклонено порогом 200** |

**Live one-off:** version-list **58 мс** (cold) / 107 мс (warm); первый chunk **58 мс**, **279 347 байт**, parse **6 мс**; 2 версии; 225 events; в снимке 38–44 котировки.
**Live version-list:** за 12 с версия **не изменилась ни разу**; `generated` age 215–1945 мс, p50 **1113 мс**. То есть 500-мс polling — это потолок обнаружения, а не частота обновления площадки.
**Live cadence (60 с):** gap p50 **518 мс**, p95 **2402 мс**, max **2856 мс**; accept-lag p50 **27 мс**, p95 **1829 мс**, max **2349 мс**.
**End-to-end API:** age p50 **3516 мс**, p95 **5527 мс**.
**Статус:** `degraded`, `quotesLastRun=0`, последний успешный прематч-снимок 19:00:48; в БД лежит старый снимок 180 котировок.

### 5.3. Узкое место

1. **Порог 200** — не «медленно», а «вообще не принимается». При esports-only книга содержит 180 котировок; `readOverHttp` возвращает их, `fetchQuotes` видит `< floor` и бросает ошибку. Каждые 15 с тратится 2.1 с и 7 запросов впустую.
2. **Descriptions 651 КБ каждый цикл** — 0.46 с и ~43 КБ/с постоянного трафика. Live-воркер уже кэширует descriptions, прематч — нет (`betby-http.ts:344–355`).
3. **7 последовательных запросов** с `gapMs=150`: 4 версии + 3 delta hop. Это ~1 с только на паузы, не считая RTT.
4. **SQLite/pipeline**: live accept-lag p95 1.8 с; engine 2.6–3.2 с; API age p95 4.4 с.

### 5.4. Топ-3 ускорения

| # | Что сделать | Ожидаемый эффект | Риск/сложность | Метрики |
|---|---|---|---|---|
| 1 | Снизить `BETBY_HTTP_MIN_QUOTES` до 80–100 **или** сделать per-source/esports-aware floor; принимать только `partial=false` | Прематч снова появится: 180 котировок за ~2.1 с + запись; сейчас — 0 | Низкая: это конфиг; не принимать частичную книгу | `quotesLastRun`, `partial`, `versionsRead`, status |
| 2 | Кэшировать descriptions (сырые и/или распарсенные) на 30–60 мин, как в live | −**0.46 с** и −651 КБ на цикл; 500 fetch 2.08→**~1.6 с** | Низкая: descriptions меняются редко; TTL + fallback | fetch ms, bytes, 429 |
| 3 | True version diff: тянуть только новые версии и мержить состояние по event id; опционально параллелить чанки с concurrency 2 | −**0.5–1.0 с** на цикл; меньше запросов | Средняя: нужно доказать, что чанк — полный/дельта; 429 | versionsRead, chunks, partial, 429, quote count |

**Дополнительно:** 500-мс polling можно сделать адаптивным: 500 мс после изменения, 1–2 с при неизменной версии. Это снимет нагрузку без потери обнаружения (версия и так меняется реже 12 с в наблюдении).

---

## 6. BC.Game

### 6.1. Транспорт и код

- Тот же BetBy HTTP, но `apiOrigin: https://cocoesports.com`, brand `2103509236163162112`, `pageOrigin: https://bc.game` — `betby-http.ts:56–62`.
- Весь HTTP-трафик идёт через `SOURCE_PROXY_BCGAME` (UK exit), потому что прямой путь геоблокирован; прокси-плечо задаётся в `.env.local.cmd`, код — `betby-http.ts:243–250`.
- Live — `live-worker.ts:133–196`; каденция 500 мс.

### 6.2. Измерения

| Этап | Время / объём |
|---|---:|
| `fetchBetbyBookHttp`, весь цикл | **4863 мс** |
| — descriptions | **1262 мс**, 651 309 байт |
| — version-list, cold / warm | **537 / 224 мс** |
| — первый chunk | **378 мс**, 468 361 байт |
| `captureToQuotes` | **494 мс** |
| Версий / чанков | 4 / 7 |
| Esports-котировок | **148** |
| Итог | **отклонено порогом 200** |

**Live:** version-list 203 мс cold / 188 мс warm; chunk 237 мс, 282 817 байт, parse 4 мс; 2 версии; 225 events; 36 котировок.
**Live version-list:** за 12 с без изменений; `generated` age 330–2030 мс, p50 **1424 мс**.
**Live cadence (60 с):** gap p50 **513 мс**, p95 **2307 мс**, max **2775 мс**; accept-lag p50 **4 мс**, p95 **1928 мс**, max **2439 мс**.
**End-to-end API:** age p50 **3333 мс**, p95 **5455 мс**.
**HTTP:** `HTTP/1.1` и напрямую, и через прокси; gzip на чанках включён.
**Статус:** `degraded`, `quotesLastRun=0`; последний успешный прематч-снимок 17:49.

### 6.3. Узкое место

1. **Тот же порог 200**: 148 котировок отклоняются, хотя чтение полное (`partial=false`).
2. **Прокси/бренд**: полная книга 4.86 с против 2.08 с у 500; descriptions 1.26 с против 0.46 с; version-list 0.2–0.9 с против 0.05–0.25 с. Часть разницы — бренд, но основной вклад даёт разрешённый exit, а не гео-обход.
3. **7 последовательных запросов** + descriptions каждый цикл.
4. **SQLite/pipeline** — те же p95 1.9 с и engine 2.6–3.2 с.

### 6.4. Топ-3 ускорения

| # | Что сделать | Ожидаемый эффект | Риск/сложность | Метрики |
|---|---|---|---|---|
| 1 | Порог 80–100 / per-source; принимать `partial=false` | Прематч появится: 148 котировок за ~4.9 с + запись | Низкая | `quotesLastRun`, `partial`, status |
| 2 | Кэш descriptions (1.26 с/цикл) | 4.86→**~3.6 с** | Низкая | fetch ms, bytes |
| 3 | Параллельные чанки (concurrency 2) и/или более близкий разрешённый exit; проверить HTTP/2/ALPN | 4.86→**~3.0–3.6 с**; p95 ↓ | Средняя: 429, гео, стабильность | 429 rate, fetch ms, versionsRead |

**Не делать:** менять гео-выход на «любой ценой», обходить геоблок, поднимать параллелизм без 429-контроля. Это и риск бана, и нарушение ToS.

---

## 7. BetBoom

### 7.1. Транспорт и код

- Один protobuf WebSocket: `wss://ru-ws.sporthub.bet/api/tree_ws/v1?uuid=...`, обязательный `Origin: https://betboom.ru` — `packages/backend/src/sources/betboom.ts:48–53`, `betboom-ws.ts`.
- Прематч: одноразовый `readBetBoomTree()` — `betboom.ts:292–367`; подписки: `all`, catalog, затем по каждому tournament id с шагом 90 мс (`:333–346`). Ждёт **3 с тишины** (`idleMs=3000`, `:297`, `:351`).
- Live: `BetBoomLiveFeed` — `betboom.ts:450–679`; `quotes()` сначала `getCatalog()` (`:510–512`), затем сокет, sport-tree, tournament-подписки; refresh раз в 3 с.
- Каталог турниров — видимый Chromium (`discoverBetBoomCatalog`, `:186–242`), TTL **600 000 мс** (`:380–400`), отдельные профили prematch/live (`start.cmd:74`).
- Live-воркер: `live-worker.ts:568` → `runJsonLive('betboom', fetchBetBoomLiveQuotes)`.

### 7.2. Измерения

**Прематч one-off (12 турниров, 32 матча, 64 котировки):**

| Этап | Время |
|---|---:|
| `connect()` | **403 мс** |
| Первый кадр | **419 мс** |
| 15 подписок (90 мс каждая) | ~1.35 с |
| Последний кадр | **1915 мс** |
| Хвост тишины после последнего кадра | **3099 мс** |
| Итого `readBetBoomTree` | **5012 мс** |
| `state.quotes()` (convert) | **2 мс** |

**Логи, последние 100 успешных прематч-циклов:** min 5082 мс, p50 **5608 мс**, p95 **9061 мс**, max **40 777 мс**, avg 6726 мс. Текущие циклы 5.1–8.1 с; в 19:18 был **44.7 с**.
**Каденция прематча (60 с):** gap p50 **14 972 мс**, p95 **16 078 мс**; accept-lag p50 **185 мс**, p95 **2796 мс**.
**Возраст данных на снимке:** `sourceUpdatedAt` p50 **3410 мс**, max **4184 мс** — то есть снимок сделан, когда данным уже 3–4 с.
**End-to-end API:** в steady-state с live-снимком age p50 **3632 мс**, p95 **6558 мс**; в окне, когда live-снимка ещё не было и учитывался только прематч, p50 было **10 670 мс**, p95 **17 720 мс** (15 замеров за 30 с).
**Live:** в 19:18:52 пошли 24 котировки (`ws-protobuf`), `sourceUpdatedAt` p50 ~2.8 с, accept-lag 91 мс. До этого live-снимка в БД не было.
**Live с пустым каталогом (one-off, 19:21):** 12 котировок за **1.62 с**, 24 за **4.6 с**, 12 матчей, 0 ошибок. Это доказывает, что для live браузерный каталог не нужен.
**Sport-tree one-off:** 381 мс connect, 7 кадров, **12 live-матчей**, **9 турниров**, 3.2 с с учётом 2.2 с ожидания; без браузера.
**Каталог:** в 19:15:59 и 19:15:59.7 — две одинаковые CS2-разведки; 19:16:15.16/.31 — две Dota; 19:18:23.0/.6 — снова две CS2; 19:18:38.27/39.33 — две Dota. Два процесса (prematch + live) дублируют работу, каждая разведка ~8–16 с.

### 7.3. Почему BetBoom может не появляться быстро

1. **Прематч-чтение ждёт тишину 3 с после того, как все данные уже пришли.** One-off: данные готовы к 1.9 с, возврат в 5.0 с; `sourceUpdatedAt` на снимке 3.4 с. Это прямая потеря 3 с на каждом цикле.
2. **Каталог турниров — браузерный и с TTL 10 минут.** Новый турнир/матч не будет подписан до следующей разведки, то есть **до 10 минут**; сама разведка занимает 16–24 с и блокирует `fetchQuotes`. В логах есть 44.7-с цикл.
3. **Два процесса дублируют разведку.** Prematch и live имеют separate `sharedCatalog` и separate profiles; каждые 10 минут запускаются два Chromium-прохода по CS2 и Dota2. Это не только RAM, но и окно, в котором котировки не обновляются.
4. **Live-контур зря зависит от каталога.** `quotes()` начинается с `await this.getCatalog()`; если каталог истёк/QRATOR/профиль занят, live не подключается, хотя sport-tree mode 1 сам отдаёт live-матчи. С пустым каталогом live дал 12 котировок за 1.62 с.
5. **Нет лога «live даёт 0».** `persist()` молча выходит при пустом списке; `BetBoomLiveFeed` не warn'ит. Со стороны это выглядит как «BetBoom пропал», хотя сокет может быть жив.
6. **Pipeline + SQLite.** Даже после устранения 3-с хвоста p50 5.6 с остаётся: 15-с каденция, pipeline 3.6–4.1 с, accept-lag p95 2.8 с. Если live-снимка нет и учитывается только прематч, end-to-end p50 10.7 с; с live-снимком — 3.6 с, но прематч-цена всё равно проходит через 15-с каденцию и pipeline.
7. **QRATOR/профиль/сеть.** В логах есть `could not open profile ... betboom-en` и `ERR_NAME_NOT_RESOLVED`; при неудаче каталога старый снимок живёт до 180-с TTL, затем источник `degraded`. Это не «медленно», а полное исчезновение.
8. **Sport-tree только page 1.** `sendSportTrees()` отправляет только `page: 1`; если live-блок разрастётся на несколько страниц, часть турниров не попадёт в подписку. Сейчас 9 турниров поместились на page 1, но это надо проверять.

### 7.4. Топ-3 ускорения

| # | Что сделать | Ожидаемый эффект | Риск/сложность | Метрики |
|---|---|---|---|---|
| 1 | **Убрать `getCatalog()` из live-пути** (или сделать его необязательным/асинхронным) и жить на sport-tree mode 1; подписываться на найденные турниры | Live: **12 котировок за 1.62 с**, 24 за 4.6 с (измерено); исчезают 16–45-с паузы каталога | Средняя: покрытие page 1, schema WS; проверить 2–3 часа | time-to-first-quote, live quotes, frames, tournaments |
| 2 | **Снизить `idleMs` 3000→500 мс** в `readBetBoomTree` (или останавливаться по признаку полного snapshot, а не по тишине) | Прематч 5.0→**~2.4 с**; возраст данных 3.1→**~0.5 с** | Средняя: можно недобрать поздние турниры; сравнить 64 котировки | durationMs, quotes, matches, sourceUpdatedAt |
| 3 | **Persistent prematch feed + фоновый каталог**: один сокет, refresh турниров 1–3 с, публикация state 1 Гц; каталог обновлять в отдельном процессе/по диску, не блокируя `quotes()` | p50 5.6→**~2.0 с**, p95 9.1→**~3 с**; исчезают 20–45-с провалы; steady-state <1 с | Высокая: state/delta, reconnect, schema, QRATOR | p50/p95, time-to-first, gaps>5s, catalog refresh duration |

**Дополнительно:** `sendSubscriptions` шлёт 15 кадров с шагом 90 мс; можно уменьшить gap до 20–30 мс или слать только новые id (экономия ~1 с на первом снимке, риск 429/слияния подписок — средний). Для live `refresh()` шлёт sport-tree + все tournament id без паузы каждые 3 с; стоит оставить только sport-tree, пока нет новых id.

---

## 8. Сквозные узкие места

### 8.1. Pipeline: engine 2.6–3.2 с на цикл

Логи `phase timings`:

| Время | normalize | match | engine | duration | quotes | events |
|---|---:|---:|---:|---:|---:|---:|
| 19:24:29 | 5 мс | 53 мс | **3068 мс** | 3185 мс | 1305 | 155 |
| 19:24:34 | 6 мс | 44 мс | **3166 мс** | 3285 мс | 1307 | 155 |
| 19:24:38 | 5 мс | 44 мс | **2656 мс** | 2841 мс | 1307 | 156 |

При `COLLECTOR_HUB_INTERVAL_MS=1000` фактический gap между `run complete` — **3.6–4.1 с**, потому что `pipeline.run()` не перекрывается (`inFlight`), а engine занимает почти всё время. Следствия:
- live-котировка, пришедшая в середине прогона, ждёт следующий прогон: +0–3.8 с;
- API `observedAt` для live p50 **3.3–4.2 с**, p95 **5.5–6.6 с**, хотя источник отдаёт данные за 0.5–1.6 с;
- любые улучшения транспорта 500/BC/1win/BetBoom видны в UI только после pipeline.

**Что делать:** профилировать `runEngine` (`--cpu-prof`), сгруппировать котировки по `canonicalEventId + market` один раз, не пересчитывать все пары на каждый цикл, добавить инкрементальный кэш по `(event, market, outcome, source, price)`, вынести matching из engine. Цель — engine <500 мс, цикл <1 с. Риск высокий (ядро арбитража), нужны regression-тесты на текущие 1.3k котировок/155 событий.

### 8.2. SQLite: accept-lag p95 1.8–2.8 с

`acceptSnapshotInto()` делает `BEGIN IMMEDIATE` + `INSERT ... ON CONFLICT` + `JSON.stringify` на каждый снапшот (`collectors/snapshots.ts:40–76`). При 17 воркерах и live-записи каждые 0.5 с один writer; при `database is locked` `withBusyRetry` блокирует процесс через `Atomics.wait` до 4 попыток (`:133–150`). Измерено:

| Поток | updates/60 с | gap p50 | gap p95 | accept-lag p50 | accept-lag p95 |
|---|---:|---:|---:|---:|---:|
| 1win live | 79 | 505 мс | 2167 мс | 16 мс | **1819 мс** |
| 500 live | 76 | 518 мс | 2402 мс | 27 мс | **1829 мс** |
| BC live | 75 | 513 мс | 2307 мс | 4 мс | **1928 мс** |
| 1win prematch | 5 | 14 944 мс | 15 178 мс | 91 мс | 637 мс |
| BetBoom prematch | 5 | 14 972 мс | 16 078 мс | 185 мс | **2796 мс** |

**Что делать:** один выделенный writer-процесс или очередь; хранить последний снапшот в памяти/файле, а в SQLite писать асинхронно; не блокировать live-loop на `Atomics.wait`; батчить записи. Цель — accept-lag p95 <100 мс. Риск средний: потеря снапшота при падении, нужен журнал/retry.

### 8.3. Freshness: `observedAt` ≠ возраст цены

`normalizeQuote()` ставит `observedAt = capturedAt` снапшота (`pipeline.ts:464–469`), а `evaluateFreshness()` считает возраст только по `observedAt` (`engine/freshness.ts:19–43`). `sourceUpdatedAt` сохраняется, но нигде не используется для freshness.

Следствия:
- 500/BC live при неизменном version-list перепубликуют старые котировки с новым `capturedAt` — выглядят свежими, даже если версия не менялась 12+ с;
- 1win live с `ONEWIN_LONG_MAX_PRICE_AGE_MS=0` публикует цену, не менявшуюся 70+ с, как свежую;
- BetBoom прематч имеет `sourceUpdatedAt` 3–4 с, но движок смотрит на `capturedAt`.

**Что делать:** для источников, где есть доверенное время цены, считать `quoteAgeSeconds` по `max(sourceUpdatedAt, observedAt)` или по `sourceUpdatedAt` с fallback; для BetBy использовать `generated`/`version` (epoch-ms), для 1win — `observedAt` конкретного odd. Ввести per-source `maxPriceAgeMs`. Это не ускорит появление, но уберёт ложную свежесть и повысит качество вилок.

### 8.4. Часы

`generated` BetBy и `version` — серверное время; сравнение с локальным `Date.now()` требует синхронизации. Проверить w32time/NTP; для измерения задержек использовать `process.hrtime.bigint()` (монотонные), а не `Date.now()`. Ссылка: [NTP docs](https://www.ntp.org/documentation/4.2.8-series/).

---

## 9. Методы индустрии и применимость

| Метод | Что даёт | Применимость здесь | Риск/ограничение | Источник |
|---|---|---|---|---|
| Persistent connections / keep-alive | Убирает DNS/TCP/TLS на каждый цикл | **Уже есть** в `undici.Agent` (120 с); измерено: 500 version-list 249→49 мс, BC 537→224 мс, 1win catalogue 169→103 мс | Сервер/CDN может закрыть idle; не строить новый dispatcher на запрос | [undici Agent](https://undici.nodejs.org/#/docs/api/Agent), [RFC 9112 §9.3](https://www.rfc-editor.org/rfc/rfc9112#name-persistent-connections) |
| WebSocket / event-driven | Данные приходят сразу при изменении, без polling | **1win live** и **BetBoom** уже так; расширить на 1win prematch и BetBoom prematch | Reconnect, backpressure, schema; не отменяет rate limit | [MDN WebSockets](https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API), [RFC 6455](https://datatracker.ietf.org/doc/html/rfc6455) |
| SSE | Server→client push без polling | Внутренний UI уже использует `/api/stream`; для площадок не применимо | Только для нашего API | [MDN SSE](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events) |
| Delta/version cursor | Тянуть только изменения, а не всю книгу | **BetBy**: `knownVersions` уже определяет «не изменилось», но при изменении качает все версии; нужен true diff/merge. **1win/BetBoom**: дельты уже есть | Нужно доказать семантику чанков; ошибка merge = потеря/дубль цены | Внутренний протокол; общий подход — incremental updates |
| HTTP/2 multiplexing | Параллельные чанки в одном соединении без head-of-line | Сейчас **HTTP/1.1** у 500/BC/1win (проверено curl); без апгрейда origin/прокси недоступно | Прокси может не поддерживать h2; не тратить время до проверки ALPN | [RFC 9113](https://www.rfc-editor.org/rfc/rfc9113), [web.dev HTTP/2](https://web.dev/articles/performance-http2) |
| Compression (gzip/br) | Меньше байт на книгу | **Уже включено** на BetBy-чанках (`Content-Encoding: gzip`); Node fetch распаковывает | Не двойное сжатие; проверять `content-encoding` | [MDN Compression](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Compression) |
| Connection pooling | Переиспользование сокетов между запросами | **Уже есть** (`connections: 12`, keep-alive) | Не создавать `ProxyAgent` на каждый запрос | [undici Agent](https://undici.nodejs.org/#/docs/api/Agent) |
| Parallel chunk fetch | Сократить wall-time 4–7 запросов | Применимо к BetBy (concurrency 2), 1win (4 каталога) | 429/anti-bot; нужен cap и jitter | [AWS backoff](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) |
| Prefetch | Начать следующий запрос, пока парсится текущий | BetBy: следующий chunk; 1win: WS handshake параллельно каталогу; BetBoom: connect параллельно каталогу | Лишние запросы, если данные не нужны | — |
| Local cache | Убрать повторную загрузку неизменного | **BetBy descriptions** (651 КБ/цикл), BetBoom catalog, 1win match metadata | TTL/инвалидация; stale cache | — |
| Backoff + jitter | Не долбить упавший источник | Сейчас 1 retry через 500 мс; live на ошибке повторяет каждые 500 мс. Нужен exponential + jitter | Замедление восстановления; не нарушать max freshness | [AWS backoff](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) |
| Clock/time sync | Корректный возраст и skew | `generated`/`version` BetBy — серверное время; нужен NTP | Ошибка часов = ложная свежесть/старость | [NTP](https://www.ntp.org/documentation/4.2.8-series/) |
| Avoid redundant browser navigation | Убрать 16–24-с разведки | **BetBoom**: каталог в фоне, один процесс; live — sport-tree без браузера | QRATOR; не обходить challenge | [Playwright best practices](https://playwright.dev/docs/best-practices) |
| DOM extraction optimization | Меньше времени в браузере | BetBoom: `waitForTournamentList` + фиксированные 7 с; ждать конкретный селектор/response, а не sleep | Хрупкость селекторов; QRATOR | [Playwright best practices](https://playwright.dev/docs/best-practices) |
| Batching / single writer | Убрать lock-контеншн SQLite | **Критично** для live: p95 accept-lag 1.8–2.8 с | Потеря записи, нужен журнал | [SQLite WAL](https://www.sqlite.org/wal.html), [Node SQLite](https://nodejs.org/api/sqlite.html) |
| Adaptive polling | 500 мс после изменения, 1–2 с при неизменной версии | BetBy live: версия не менялась 12 с; можно снизить нагрузку | +0–1 с к обнаружению; не для 1win push | — |
| Incremental engine | Убрать полный пересчёт 1.3k котировок | **Главный сквозной тормоз**: engine 2.6–3.2 с | Высокая сложность/риск корректности | — |

---

## 10. Приоритетный план

### P0 — дешёвые и обратимые (дни)

1. **BetBy floor**: `BETBY_HTTP_MIN_QUOTES=100` (или per-source 80/100) + принимать только `partial=false`. Это вернёт 500/BC в прематч.
2. **1win quiet timer**: вынести 2500 мс в env, поставить 500–1000 мс, сравнить 56 котировок и 33 матча до/после. Ожидаемо −2 с.
3. **BetBoom live без каталога**: не вызывать `getCatalog()` в live-пути; использовать sport-tree mode 1; если каталог нужен для метаданных, брать их из sport-tree. Ожидаемо 1.6 с до первых 12 котировок.
4. **BetBoom idle 500 мс** в `readBetBoomTree`; проверить, что 64 котировки не падают.

### P1 — 1–2 недели

5. **1win persistent prematch socket** на базе `OneWinLongSocket`; каталог обновлять раз в 10–15 с.
6. **BetBoom persistent prematch feed** + вынос каталога в фоновый процесс/файл; один Chromium вместо двух.
7. **BetBy descriptions cache** (prematch) + true version diff; параллельные чанки с concurrency 2.
8. **SQLite single writer / decoupled live snapshots**; цель accept-lag p95 <100 мс.

### P2 — архитектурное

9. **Инкрементальный engine** (group/index/incremental) — цель <500 мс.
10. **Freshness по `sourceUpdatedAt`** и per-source max price age; убрать ложную свежесть.
11. **Прокси/HTTP2**: измерить ALPN, подобрать разрешённый exit с меньшим RTT; не менять гео.
12. **Адаптивный polling** для BetBy live; jitter/backoff на ошибках.

---

## 11. Метрики и приёмка

Для каждой площадки и каждого изменения снимать **до/после** на одном и том же рынке (30–60 минут):

| Метрика | Как получить | Цель |
|---|---|---|
| `fetch_ms`, `parse_ms`, `convert_ms`, `accept_lag_ms` | логи воркера + one-off probe | p50/p95; accept p95 <100 мс |
| `snapshot_age_ms` | `captured_at − sourceUpdatedAt` / `generated` | p50 <1 с, p95 <3 с |
| `api_age_ms` | `now − observedAt` в `/api/odds` | p50 <1 с (live), p95 <2 с |
| update cadence | разница `captured_at` / version changes | live p50 ~0.5 с, p95 <1 с |
| `quotes`, `matches`, `partial`, `versionsRead` | логи/БД | не ниже baseline; partial=false |
| `429_rate`, `errors`, `reconnects` | логи | 0 в стабильном окне |
| `engine_ms`, `run_gap_ms` | `phase timings` | engine <500 мс, gap <1 с |
| correctness | `npm test`, `npm run typecheck`, smoke | без регрессий; arb count sanity |

**Обязательные guardrails:** после каждого изменения проверить, что число котировок не упало, нет дублей `externalOutcomeId`, нет stale-leg в вилках, `partial=false`, и что 500/BC действительно появились в `/api/sources` с `quotesLastRun>0`.

---

## 12. Anti-bot / ToS

- **Не предлагается и не делалось:** обход CAPTCHA/QRATOR, автоматическое решение challenge, подмена гео, replay чужих cookie/токенов, скрытый headless-stealth, превышение rate limit, параллельный флуд.
- BetBoom QRATOR: каталог открывается видимым Chromium, человек при необходимости проходит проверку; это существующий режим, не автоматизируется.
- 1win/500/BC: используются те же endpoint'ы и заголовки, что у страницы; без аккаунта и cookie. Это не «официальный API», поэтому к данным/частоте надо относиться как к гостевому трафику.
- Все ускорения должны сохранять текущие интервалы (15 с прематч, 0.5–3 с live) и уважать 429/`Retry-After`; при ошибках — backoff + jitter, а не увеличение параллелизма.
- Перед включением любого нового режима — проверить ToS площадки и не перераспространять данные. Аудит не меняет условия доступа.

---

## 13. Приложение: сырые измерения

### 13.1. One-off HTTP

```
1win catalogue: 156 + 73 + 195 + 80 = 504 ms; warm 103 ms
500 prematch: versions 249 ms cold / 49 ms warm; chunk 101 ms, 482 552 B, parse 11 ms
500 descriptions: 462 ms, 651 289 B
500 live: versions 58 ms; chunk 58 ms, 279 347 B, parse 6 ms
BC prematch: versions 537 ms cold / 224 ms warm; chunk 378 ms, 468 361 B
BC descriptions: 1262 ms, 651 309 B
BC live: versions 203 ms; chunk 237 ms, 282 817 B, parse 4 ms
```

### 13.2. One-off WS

```
1win: catalogue 504 ms; WS 2898 ms; first frame 276 ms; quiet tail 2622 ms;
      33 frames / 33 matches / 56 quotes; convert 3 ms
BetBoom prematch: connect 403 ms; first frame 419 ms; last frame 1915 ms;
      tail 3099 ms; total 5012 ms; 15 sends; 32 matches / 64 quotes; convert 2 ms
BetBoom live empty catalog: 12 quotes 1623 ms; 24 quotes 4.6 s; 12 matches
BetBoom sport-tree: connect 381 ms; 7 frames; 12 live matches; 9 tournaments; 3.2 s
```

### 13.3. Логи (цитаты)

```
19:18:33 500casino: HTTP book was empty or too small - 4/4 chunks, 180 quotes, followed 3 delta hop(s) (below the 200 quote floor)
19:18:50 bcgame: HTTP book was empty or too small - 4/4 chunks, 148 quotes, followed 3 delta hop(s) (below the 200 quote floor)
19:18:44 betboom: accepted { quotes: 64, durationMs: 44665 }
19:15:59 betboom: catalog discovered { sport: counter-strike-2, tournaments: 10 }
19:15:59 betboom: catalog discovered { sport: counter-strike-2, tournaments: 10 }  // второй процесс
19:18:52 betboom live: accepted { quotes: 24, transport: ws-protobuf }
19:24:34 pipeline: engine 3166 ms, duration 3285 ms, quotes 1307, events 155
```

### 13.4. Точка статуса

```
sourceId   status      quotesLastRun
1win       connected   56
betboom    connected   64
500casino  degraded     0
bcgame     degraded     0
```

---

## 14. Источники

1. MDN, WebSocket API — https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API
2. MDN, Using server-sent events — https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events
3. RFC 9113, HTTP/2 — https://www.rfc-editor.org/rfc/rfc9113
4. web.dev, HTTP/2 performance — https://web.dev/articles/performance-http2
5. RFC 9112, persistent connections — https://www.rfc-editor.org/rfc/rfc9112#name-persistent-connections
6. undici Agent (keep-alive, connections) — https://undici.nodejs.org/#/docs/api/Agent
7. MDN, HTTP compression — https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Compression
8. AWS Architecture Blog, Exponential Backoff and Jitter — https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/
9. SQLite WAL — https://www.sqlite.org/wal.html
10. Node.js SQLite — https://nodejs.org/api/sqlite.html
11. NTP documentation — https://www.ntp.org/documentation/4.2.8-series/
12. Playwright best practices — https://playwright.dev/docs/best-practices
13. RFC 6455, The WebSocket Protocol — https://datatracker.ietf.org/doc/html/rfc6455

---

**Итог:** самые быстрые и безопасные улучшения — (1) вернуть 500/BC в прематч, снизив порог 200; (2) убрать 2.5–3-с «тишину» у 1win/BetBoom; (3) перестать ждать браузерный каталог в BetBoom live. Они дают секунды без изменения логики ставок. Самый большой сквозной выигрыш — разгрузить `runEngine` и SQLite-writer: без этого даже идеальный транспорт будет показываться с задержкой 3–4 с.
