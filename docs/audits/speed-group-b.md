# Аудит скорости котировок: Cloudbet, Duel, Fonbet, Kalshi

**Дата:** 2026-11-08, 19:09–19:25 UTC  
**Проект:** `C:\Project756` (рабочая копия, backend PID 53028, `COLLECTOR_MODE=hub`)  
**Режим:** независимый read-only аудит. Production-код не менялся, сервисы не перезапускались, commit не делался. Одноразовые запросы к площадкам — минимальные, в объёме, сравнимом с обычным циклом.  
**Отчёт:** `docs/audits/speed-group-b.md`

---

## 1. Краткое резюме

1. **Сами HTTP-вызовы в основном быстрые.** Cloudbet live отвечает за 26–135 мс, полный пакет Fonbet (6,5 МБ) — за 0,38–0,44 с, Duel live при реальном изменении — за 0,95–1,2 с. Приём снапшота в SQLite — 5–8 мс. Это не узкие места.
2. **Главный убийца свежести — CDN-кэш, а не сеть.**
   - Cloudbet public `/sports-api/c/v6/...`: `cache-control: s-maxage=20`, `cf-cache-status: HIT`, измеренный `Age` 8–16 с. Опрос каждые 2 с не делает данные свежее: CDN отдаёт один и тот же ответ до 20 с.
   - Kalshi REST: `cache-control: public, max-age=15`, `x-cache: Hit from cloudfront`, `Age: 2` на повторном запросе. REST-опрос чаще 15 с **не может** дать свежесть лучше 15 с.
3. **Duel live сейчас обновляет не цены, а heartbeat.** Версия `/api/v4/live/.../0` менялась 3 раза за 60 с (~20 с), а курсор `version` внутри чанка двигается каждую ~1,1 с. Воркер стоит на `deltaHops: 0` и версионный список использует только как «изменилось / не изменилось». Итог: 1-секундный polling создаёт видимость свежести, но реальная цена может быть старше 20 с. Курсорные дельты (27–93 КБ/с) не читаются.
4. **Duel prematch сломан порогом 200 котировок.** Книга отдаёт 180 esports-котировок, порог `BETBY_HTTP_MIN_QUOTES=200` считает это «empty or too small», снапшот не принимается, источник `degraded` уже 13+ минут. То же происходит у BC.Game (148), Roobet (148), Riobet (180), 500 Casino (180). Это P0-регрессия доступности, а не скорости.
5. **Fonbet: найден рабочий delta-endpoint.** `GET /ma/events/list?lang=en&version=<packetVersion>&scopeMarket=1600` отдаёт 80–200 КБ за 50–130 мс вместо 6,5 МБ за 0,4 с. Это в ~7 раз меньше трафика в секунду и позволяет обновляться каждые 2 с вместо 15 с. Нужен stateful merge и периодический полный resync.
6. **Kalshi: 8,4 с из 8,5 с съедает собственный 600-мс gap.** 7 esports-серий × 2 запроса = 14 запросов × 600 мс = 8,4 с. `with_nested_markets=true` даёт те же данные одним запросом (325 мс вместо 867 мс на пару). Basic-лимит Kalshi — 200 read-токенов/с при 10 токенах на запрос, то есть ~20 req/s; текущие 1,67 req/s — в 12 раз ниже лимита. Но REST всё равно ограничен CDN-кэшем 15 с; для <15 с нужен WebSocket с API-ключом.
7. **Общий pipeline съедает больше, чем fetch большинства источников.** `engine` p50 1,25 с / p95 3,22 с, API p95 2,83 с, полный цикл p50 1,44 с / p95 3,46 с. Для Cloudbet live с fetch 26 мс это >95% времени «до экрана». Пока engine не ускорен, выигрыш от source-side оптимизаций <1 с почти не виден.
8. **`snapshot age` в системе — не возраст цены.** Hub ставит `observedAt = capturedAt` снапшота, а `sourceUpdatedAt` (Cloudbet `lastModified`) и версионные/временные метки (Kalshi `updated_time`, BetBy `version`, Fonbet `packetVersion`) в `evaluateFreshness` не используются. Поэтому CDN-старая цена Cloudbet и перепубликованный Duel `lastQuotes` выглядят «свежими». Это надо исправлять вместе со скоростью, иначе ускорение будет маскировать устаревание.

---

## 2. Что и как измерялось

### 2.1. Метод

- Чтение кода, `start.cmd`, `.env.local.cmd` (без вывода секретов), `logs/backend.log`, `/api/collectors`, `/api/collectors/live`, `/api/stats`.
- 120-секундный сэмплер `/api/collectors` + `/api/collectors/live` (73 итерации): `capturedAt`, `receivedAt`, `count`, `age`, интервалы обновления, задержка API.
- Одноразовые HTTP-замеры (TTFB, total, body, JSON.parse, quote conversion) для Cloudbet live, Duel live/prematch, Fonbet full/delta, Kalshi series/nested.
- 60-секундный сэмплер Duel `/0` (60 запросов) и 26 запросов по курсору `version` — для ответа на вопрос «что реально обновляется».
- 10 последовательных Fonbet delta-запросов с шагом 2 с после полного снапшота.
- Замер `acceptSnapshot`/`acceptLiveSnapshot` на временной SQLite-БД с реальными `quotes_json` из production snapshot (production DB только read-only).
- Статистика по логам: 197–215 успешных циклов на источник, 949 pipeline-циклов.

### 2.2. Ограничения

- Duel и Kalshi в production идут через общий HTTP-прокси из `.env.local.cmd`; адрес и креды здесь не раскрываются. Прокси добавляет ~40–150 мс на запрос, иногда больше.
- Cloudbet и Fonbet — напрямую.
- Cloudbet private `/sports-api/v6` с `X-API-Key` **не проверялся** (ключа нет). Вывод основан на официальной документации Cloudbet.
- Kalshi WebSocket **не проверялся** (нужен API-ключ и подпись). Вывод основан на официальной документации.
- Одноразовые замеры не заменяют суточный мониторинг; p50/p95 по логам — более устойчивая часть отчёта.
- `capturedAt` пишется после завершения fetch; `snapshot age` не включает duration fetch. Итоговое время «цена изменилась → появилась в UI» = fetch + parse + accept + ожидание + engine + API/SSE.

---

## 3. Текущий транспорт, код и интервалы

| Площадка / контур | Endpoint / транспорт | Интервал | Код / конфиг |
|---|---|---|---|
| **Cloudbet prematch** | `GET https://www.cloudbet.com/sports-api/c/v6/sports/<sport>?entities=all&locale=en`, затем `/sports/competitions/<key>/events?...`; до 4 sports × 6 competitions, concurrency 4 | 15 с (`COLLECTOR_INTERVAL_MS_CLOUDBET=15000`) | `sources/cloudbet.ts`; `start.cmd` |
| **Cloudbet live** | Один `GET /sports-api/c/v6/sports/events?live=true&sports=...&markets=...` | 2 с (`LIVE_REFRESH_MS_CLOUDBET=2000`) | `sources/cloudbet-live.ts`; `collectors/live-worker.ts` (`runJsonLive`) |
| **Duel prematch** | BetBy: `/api/v4/prematch/brand/<brand>/<lang>/0`, затем все чанки + `/api/v3/descriptions/...` | 15 с (базовый `COLLECTOR_INTERVAL_MS=15000`) | `session/betby-http.ts`, `sources/browserSession.ts` |
| **Duel live** | BetBy: `/api/v4/live/brand/<brand>/<lang>/0` + чанки; descriptions кэшируются на 10 мин; `deltaHops: 0` | 1 с (`LIVE_REFRESH_MS_DUEL=1000`) | `sources/duel-live.ts`; `collectors/live-worker.ts` (`runHttpLive`) |
| **Fonbet prematch** | Полный `GET https://line-lb54-w.bk6bba-resources.com/ma/events/listBase?lang=en&scopeMarket=1600` | 15 с (`COLLECTOR_INTERVAL_MS_FONBET=15000`) | `sources/fonbet.ts` |
| **Fonbet live** | Тот же полный пакет `listBase`; парсится только `place=live`, level 1, 1X2 | 15 с (`LIVE_REFRESH_MS_FONBET=15000`) | `sources/fonbet-live.ts` |
| **Kalshi** | REST `api.elections.kalshi.com/trade-api/v2`: `/events?series_ticker=...` + `/markets?series_ticker=...` для 7 esports-серий; concurrency 3, глобальный gap 600 мс | 15 с (`COLLECTOR_INTERVAL_MS_KALSHI=15000`) | `sources/kalshi.ts`; `start.cmd` |

Дополнительно:

- `http.ts` уже использует undici `Agent`/`ProxyAgent` с keep-alive: idle 120 с, max 600 с, 12 соединений, `pipelining: 1`. Тёплый Cloudbet live 24–29 мс против 128 мс холодного — keep-alive уже работает.
- `fetchJson` таймауты: Cloudbet 20–30 с, Kalshi 8 с, Duel 15–20 с, Fonbet 90 с.
- Browser fallback для этих четырёх **не используется**: Cloudbet/Fonbet/Kalshi — HTTP; у Duel `BETBY_BROWSER_FALLBACK=false`. Это правильно: браузер добавил бы 7–20 с и память.
- Все ответы уже сжаты: Cloudbet gzip 1,5–1,9 КБ при 7–10 КБ JSON; Fonbet gzip 728 КБ при 6,5 МБ JSON; Duel chunks gzip. Дополнительное сжатие не даст заметного выигрыша.

---

## 4. Измеренные тайминги

### 4.1. Fetch / parse / accept

| Контур | TTFB / total | Размер | Parse | Accept | Котировок |
|---|---|---|---|---|---|
| **Cloudbet live** | 127 мс cold, 24–29 мс warm / 26–135 мс | 7–10 КБ JSON (1,5–1,9 КБ gzip) | JSON 0,1–0,2 мс; conversion <1 мс | 6,7 мс | 2–4 |
| **Cloudbet prematch** | duration p50 **2193 мс**, p95 **3464 мс**, max 5623 мс | ~28 запросов: 4 каталога + до 24 events | в основном сеть/JSON, не CPU | 6,4 мс | 22 |
| **Duel live, version list** | 87 мс p50 через прокси (54–94 мс direct) | ~2 КБ | — | — | — |
| **Duel live, changed** | **0,95–1,2 с** (descriptions cached) | 275 + 132 КБ chunks | **147 мс** на 412 all-sport / 42 esports | 6,1 мс | 42 esports |
| **Duel live, unchanged** | ~90–100 мс | ~2 КБ `/0` | — | heartbeat persist | lastQuotes |
| **Duel prematch** | **1,8–6,9 с** (сеть через прокси нестабильна) | 7 chunks ≈ 3,5 МБ + descriptions 651 КБ | **606 мс** на 2828 all-sport / 180 esports | 8,0 мс | 180 |
| **Fonbet full packet** | 205–252 мс TTFB / **376–437 мс** total | **6,5 МБ JSON** / 728 КБ gzip | JSON 76 мс + `parseFonbetLive` 35 мс | 5,2 мс | 124 prematch / 18–20 live |
| **Fonbet delta** | **50–131 мс** | **80–200 КБ** | 5–45 events, 300–460 misc/factors | — | delta |
| **Kalshi one series** | events 632 мс cold / markets 132 мс warm | 25 КБ + 222 КБ | — | 5,5 мс | 44 events / 88 markets |
| **Kalshi nested** | **325 мс**, 1 запрос | 248 КБ | — | — | 44 events / 88 markets |
| **Kalshi full sweep** | duration p50 **8135 мс**, p95 **15225 мс**, max 16845 мс | 14 запросов, ~1,7 МБ | — | 5,5 мс | 58–62 |

Accept-замеры (временная БД, реальные снапшоты): `acceptLiveSnapshot` 6,1–6,7 мс; `acceptSnapshot` 5,2–8,0 мс; `JSON.stringify` 0,03–1,39 мс. **Приём не является bottleneck.**

### 4.2. Частота обновления и возраст снапшота

По 120-секундному сэмплеру (73 итерации), `age = время чтения − capturedAt`:

| Контур | Интервал между accepted-снапшотами, p50 / p95 | `snapshot age`, p50 / p95 | Комментарий |
|---|---|---|---|
| Cloudbet prematch | 15,2 с / 23,6 с | 7,2 с / 14,5 с | плюс CDN `Age` 0–20 с на public `/c/v6` |
| Cloudbet live | 2,0 с / 3,5 с | 1,35 с / 3,5 с | **но CDN `Age` 8–16 с**; реальный возраст цены ~10–20 с |
| Duel prematch | попытки каждые 15 с | **750–870 с** (13–14,5 мин) | снапшот не принимается из-за порога 200 |
| Duel live | 1,0 с / 2,6 с | 0,79 с / 3,17 с | это heartbeat; version list меняется ~20 с |
| Fonbet prematch | 15,0 с / 20,8 с | 7,5 с / 14,9 с | полный пакет, CDN нет |
| Fonbet live | 15,0 с / 23,8 с | 7,7 с / 14,9 с | полный пакет каждые 15 с |
| Kalshi | 15,0 с / **34,6 с** | 9,8 с / 17,3 с | sweep p95 15,2 с > интервала 15 с; CDN `max-age=15` |

По логам (197–215 циклов на источник):

- Cloudbet prematch duration p50 **2193 мс**, p95 **3464 мс**.
- Fonbet prematch duration p50 **446 мс**, p95 **2699 мс**, max 10902 мс.
- Kalshi duration p50 **8135 мс**, p95 **15225 мс**, max 16845 мс.
- Cloudbet live accepted p50 2,0 с / p95 3,5 с.
- Duel live accepted p50 1,0 с / p95 2,6 с.
- Fonbet live accepted p50 15,0 с / p95 23,8 с.

### 4.3. Pipeline / API

По 949 циклам:

| Фаза | p50 | p95 | max |
|---|---|---|---|
| normalize | 5 мс | 13 мс | 46 мс |
| match | 51 мс | 139 мс | 669 мс |
| **engine** | **1251 мс** | **3221 мс** | **10877 мс** |
| persist (раз в 120 с) | 447 мс | 777 мс | 1052 мс |
| **run duration** | **1442 мс** | **3456 мс** | **11163 мс** |

Локальный API при этом отвечает p50 116 мс, p95 **2830 мс**, max 2949 мс — event loop блокируется pipeline. Для источника с fetch 26 мс (Cloudbet live) это значит, что **почти всё время до экрана — не источник, а engine/API**.

---

## 5. Bottleneck по площадкам

### 5.1. Cloudbet

**Live:**

1. **CDN-кэш 20 с — главный bottleneck.** Публичные `/sports-api/c/v6/...` отдают `s-maxage=20`; измерены `cf-cache-status: HIT` и `Age` 8–16 с. Запросы с `Cache-Control: no-cache`/`Pragma` CDN игнорирует; неизвестные query-параметры (`&_=`, `&limit=`, `&offset=`) API отвергает `400 MALFORMED_REQUEST`, поэтому простого cache-buster нет.
2. Интервал 2 с. После снятия кэша его можно уменьшить до 1 с; сейчас учащение только увеличивает долю cache HIT.
3. `lastModified` приходит в `metadata`, но `Age`/`lastModified` не участвуют в freshness-проверке; цена из 20-секундного кэша выглядит свежей.

**Prematch:**

1. 28 запросов: 4 каталога последовательно + до 24 events при concurrency 4; duration p50 2,2 с. Каталоги тоже public `/c/v6` с `s-maxage=20` (измерен `HIT`, `Age: 3`).
2. Каталоги можно кэшировать на 5–10 минут: ключи соревнований меняются редко.
3. 22 котировки с 28 запросов — неэффективное покрытие, но это уже вопрос полноты, не скорости.

**Geo/proxy:** Cloudbet доступен напрямую; прокси не нужен. Это преимущество перед Kalshi/Duel.

### 5.2. Duel (BetBy)

**Live:**

1. **Не читается cursor-цепочка.** `readStream(..., 'live')` при `deltaHops: 0` делает только `/0` и, если набор версий совпал, возвращает `unchanged`. Version list менялся 3 раза за 60 с (~20 с), а `version` внутри чанка — каждую ~1,1 с. Значит, страница получает дельты каждую секунду, а наш воркер — только когда меняется version list. Это главный разрыв.
2. При изменении version list воркер заново качает **все** чанки: 275 + 132 КБ, 0,95–1,2 с. Полный stateful merge не делается.
3. `gapMs=150` между чанками: 2 чанка live = ~0,3 с чистого сна; prematch 7 чанков = ~1,05 с сна.
4. `captureToQuotes` обрабатывает все виды спорта (412 котировок), потом фильтрует esports (42): parse 147 мс. Для prematch — 2828 → 180, parse 606 мс.
5. Прокси добавляет 40–150 мс на запрос; Duel live и prematch делят один прокси с другими BetBy-книгами.

**Prematch:**

1. **P0: порог `BETBY_HTTP_MIN_QUOTES=200`.** Книга отдаёт 180 esports-котировок, порог 200 → `HTTP book failed`, снапшот не обновляется. Это затрагивает Duel, BC.Game (148), Roobet (148), Riobet (180), 500 Casino (180) — все BetBy-книги сейчас `degraded`.
2. Descriptions 651 КБ скачиваются **каждый** prematch-цикл (в live они кэшируются на 10 мин). Это ~0,29 с и 43 КБ/с на площадку.
3. 7 чанков + 3 delta hop = 3,5 МБ и ~0,9–1,05 с сна на цикл; parse 606 мс. Итого 1,8–6,9 с в зависимости от прокси.
4. 15-секундный интервал при такой длительности оставляет мало запаса; при 6,9 с цикл ещё успевает, но p95 растёт.

### 5.3. Fonbet (full package)

1. **Полный пакет 6,5 МБ каждые 15 с, дважды.** Prematch-воркер и live-воркер независимо качают один и тот же `listBase`; это ~52 МБ/мин decompressed (3,1 ГБ/ч) и ~350 МБ/ч gzip. Парсинг 76 + 35 мс на каждый.
2. **Нет compact live endpoint.** `?place=live` на `listBase`/`list` даёт 404; `listLight?place=live` — 404. Единственный полный live-срез — весь пакет (573–630 live events, из них 233 level-1, но только 18–20 esports 1X2).
3. **Delta-endpoint существует, но не используется:** `/ma/events/list?lang=en&version=<packetVersion>&scopeMarket=1600` — 200, 80–200 КБ, 50–131 мс, 5–45 events за 2 с. Без `scopeMarket=1600` — 404 (именно поэтому комментарий в коде с «голым» `/ma/events/list?...` не работает).
4. Merge дельт сложнее, чем кажется: нужно аккуратно применять `events`, `eventBlocks`, `eventMiscs`, `customFactors`, `liveEventInfos`, удаления/блокировки и периодически сверяться полным снапшотом. Но выигрыш огромный: 15 с → 2 с при меньшем трафике.

### 5.4. Kalshi

1. **600-мс глобальный gap.** 7 esports-серий × 2 запроса = 14 запросов × 600 мс = 8,4 с; p50 8,1 с, p95 15,2 с. Это не сеть и не Kalshi: это самодельный throttle. Basic-лимит — 200 read-токенов/с, 10 токенов на запрос → ~20 req/s; текущие 1,67 req/s.
2. **Два запроса на серию.** `with_nested_markets=true` отдаёт events + markets одним запросом: 325 мс / 248 КБ против 867 мс / 247 КБ двумя запросами (без 600-мс gap; в production gap добавляет ещё 600 мс). Экономия ровно вдвое по числу запросов.
3. **CDN 15 с.** `cache-control: public, max-age=15`; повторный запрос — `x-cache: Hit from cloudfront`, `Age: 2`; `Cache-Control: no-cache` игнорируется. REST-свежесть не может быть лучше 15 с. Текущий интервал 15 с с этим хотя бы согласован; уменьшать его без WS/снятия кэша бессмысленно.
4. **p95 sweep 15,2 с > интервала 15 с.** Часть циклов стартует, когда предыдущий ещё не закончился; отсюда p95 интервала 34,6 с и «рваная» свежесть.
5. **WS не используется.** Официальный `wss://external-api-ws.kalshi.com/trade-api/ws/v2` даёт `ticker`/`orderbook_delta`, но требует API-ключ и подпись уже на handshake. Публичные каналы не требуют дополнительной авторизации, но соединение аутентифицируется.

### 5.5. Общие bottleneck

1. **Engine p50 1,25 с / p95 3,22 с.** Для Cloudbet live (fetch 26 мс) это 95%+ времени до экрана; для Duel live (fetch ~1 с) — половина. Любая оптимизация источников ниже ~1 с не видна в UI, пока engine не ускорен.
2. **Нет инкрементального состояния.** BetBy и Fonbet каждый цикл строят книгу с нуля; Cloudbet/Kalshi каждый цикл заново опрашивают каталог/серии. Нет «версия → дельта → merge» с быстрым recovery.
3. **Freshness-модель считает возраст по `capturedAt`, а не по возрасту цены.** `sourceUpdatedAt` хранится, но `evaluateFreshness` его не читает. Это позволяет CDN-старой цене Cloudbet и перепубликованному Duel `lastQuotes` выглядеть свежими.
4. **Нет per-source метрик.** В hub `latencyMs` у большинства источников `null`; `/api/collectors` отдаёт только `capturedAt/count/fresh`. Для аудита и алертов нужны `fetch/parse/accept/age/versionAge`.

---

## 6. Методы ускорения: применимость, эффект, риск

| Метод | Что даёт | Где применим | Ожидаемый эффект | Risk / complexity | Метрики | Anti-bot / ToS |
|---|---|---|---|---|---|---|
| **Официальный private feed / API-key** | Убирает CDN-кэш и даёт sanctioned-доступ | Cloudbet `/sports-api/v6` + `X-API-Key`; Kalshi WS | Cloudbet live 20 с → 1–3 с; Kalshi <1 с | Low–medium; нужен ключ, у Cloudbet affiliate-ключ может быть до 1 мин behind, trading — real-time | `Age`, `lastModified`, p95 price age | Официальная документация; не публиковать ключ |
| **Persistent connections / keep-alive** | Убирает DNS/TCP/TLS на каждом цикле | Уже сделано в `http.ts` (undici Agent 120 с, 12 connections) | Уже реализовано; warm 25 мс vs cold 128 мс | Low | handshake count, connect ms | Нейтрально |
| **HTTP/2 multiplexing** | Один connection на пачку запросов | Cloudbet prematch (28 запросов), Kalshi 7–14, Duel bursts | 100–300 мс на burst; меньше handshake | Low–medium; undici `allowH2` экспериментальный, прокси может не поддерживать | connect ms, requests/connection | Нейтрально |
| **Delta/version cursor** | Читать только изменения | BetBy `version`; Fonbet `list?version=...`; Kalshi WS | Duel 20 с → 1–2 с; Fonbet 15 с → 2 с | Medium–high; merge, gap recovery, periodic full resync | deltas applied, bytes/s, version lag | Те же запросы, что у страницы; не увеличивать rate |
| **Incremental merge** | Не строить книгу с нуля | BetBy keyed-object deltas; Fonbet arrays; Kalshi orderbook | CPU parse 147/606 мс → десятки мс; меньше GC | High; удаления/blocked events, duplicate ids | merge errors, state size, resync count | Нейтрально |
| **Compression** | Меньше байт | Уже gzip/br | Уже используется; экономия 8–9× на Fonbet | Low | bytes/request, encoding | Нейтрально |
| **Conditional requests / ETag** | 304 вместо тела | Cloudbet/Kalshi CDN, Duel | Не применимо: ETag нет, `no-cache` игнорируется, Cloudbet `s-maxage`, Kalshi `max-age=15` | Low; ожидаемый эффект ~0 | 304 rate | Нейтрально |
| **Parallel calls** | Меньше wall-clock | Cloudbet 4 каталога; Duel 2–7 chunks; Kalshi nested | Cloudbet 2,2 → 0,8–1,2 с; Duel −0,3–1,0 с; Kalshi 8,4 → 4,2 с (nested) | Low–medium; politeness, 429 | wall-clock, 429 rate | Не превышать поведение страницы |
| **Prefetch / warm-up** | Убрать холодные TLS/DNS | Старт воркера, descriptions, catalogs | 50–300 мс на первый цикл; малый постоянный эффект | Low | first-byte ms | Нейтрально |
| **SSE / WS (official)** | Push вместо polling | Kalshi WS; внутренний SSE уже есть | Kalshi <1 с; SSE не влияет на источник | Medium–high; auth, reconnect, sequence gaps | lag, gap count, reconnect | Kalshi official; BetBy/Fonbet WS нет |
| **Avoid full snapshot** | Не качать 6,5 МБ / 3,5 МБ | Fonbet delta; BetBy cursor; Kalshi nested | Fonbet 7× меньше байт/с; Duel +3,5× байт, но 10–20× свежее | Medium–high; state merge | bytes/s, full resync rate | Снижает нагрузку у Fonbet; у Duel остаётся в пределах поведения страницы |
| **Cache reference data** | Не качать descriptions/catalogs | BetBy descriptions 651 КБ; Cloudbet catalogs; Kalshi events | 0,2–0,6 с/цикл; меньше трафика | Low | cache hit, bytes saved | Нейтрально |
| **Time sync / event-time freshness** | Правильный возраст цены | Все; особенно Cloudbet `Age`, BetBy version, Fonbet packetVersion | Убирает ложную свежесть; не ускоряет fetch | Low–medium; нужна модель sequence/time | price age p95, stale rejects | Нейтрально |
| **Cadence aligned with cache TTL** | Не тратить запросы на cache HIT | Cloudbet public 20 с; Kalshi REST 15 с | Экономия запросов; без private/WS свежесть не улучшается | Low | cache hit ratio, Age | Снижает нагрузку |
| **Browser fallback** | Обход challenge | Не нужен для этих 4 | Хуже: +7–20 с и ~1,3 ГБ | High | — | Не использовать без необходимости |

---

## 7. Top-3 по площадкам

### 7.1. Cloudbet

**Top-1. Официальный private Feed `/sports-api/v6` + `X-API-Key`.**
- Что: заменить public `/sports-api/c/v6/...` на private `/sports-api/v6/...` и добавить `X-API-Key`.
- Ожидаемый эффект: убрать `s-maxage=20`/`Age` 8–16 с; live-цена 20 с → 1–3 с при опросе 1–2 с. Origin может добавить ~100–300 мс, но это несравнимо с 20 с кэша.
- Risk/complexity: low–medium. Нужен ключ. **Affiliate-ключ может быть до 1 мин behind; для real-time нужен trading/player key** (документация Cloudbet). Ключ хранить только на сервере.
- Метрики: `Age` (должен исчезнуть/быть ≤2 с), `lastModified` lag, p95 price age.

**Top-2. Live cadence 2 с → 1 с (после private route) + `lastModified`/`Age` gate.**
- Ожидаемый эффект: p95 3,5 с → 1,5–2 с; не тратить запросы на ответы, где `lastModified` не изменился.
- Risk: low–medium; 2× запросов, но 7–10 КБ на запрос и CDN/origin. Не делать на public route — там это бессмысленно.
- Метрики: requests/min, cache hit, p95 age.

**Top-3. Prematch: параллельные каталоги + кэш каталогов 5–10 мин + concurrency 8.**
- Ожидаемый эффект: duration 2,2 с → 0,8–1,2 с; при осторожном снижении интервала 15 с → 5 с p50 snapshot age 7,2 с → 2,5–3 с.
- Risk: medium; 28 запросов/5 с = 336 req/min, anti-bot. Безопаснее оставить 15 с и использовать private route/sequence.
- Метрики: duration, requests/cycle, 429/challenge.

### 7.2. Duel live (BetBy)

**Top-1. Читать cursor-дельты каждую секунду, а не только version list.**
- Что: после `/0` и чанков сохранять `version`; каждый цикл запрашивать `/api/v4/live/brand/<brand>/<lang>/<cursor>`; применять keyed-object дельты (`events`, `status`, `sports`, `categories`, `tournaments`); периодически (60 с) делать полный resync.
- Ожидаемый эффект: реальное обновление цены ~20 с → 1–2 с; трафик ~70 КБ/с вместо 410 КБ/20 с (~20 КБ/с), то есть в 3,5× больше байт, но в 10–20× свежее. 1 запрос/с — как у страницы, не выше.
- Risk/complexity: medium–high. Нужен merge, обработка удалений/blocked events, gap recovery. BetBy — неофициальный page API; не увеличивать rate, не параллелить агрессивно.
- Метрики: cursor lag, deltas applied, merge errors, full resyncs, p95 price age.

**Top-2. Убрать 150-мс сон между live-чанками и качать 2 чанка параллельно.**
- Ожидаемый эффект: −0,2–0,3 с на changed-цикл; prematch — до −0,9 с (7 чанков).
- Risk: low–medium; 2 запроса одновременно — как страница; следить за 429/challenge.
- Метрики: fetch ms, 429 rate.

**Top-3. Фильтровать esports до `captureToQuotes`.**
- Ожидаемый эффект: parse 147 мс → ~20 мс live; 606 мс → ~50–80 мс prematch; меньше GC/CPU.
- Risk: low; не менять формат `RawQuote`.
- Метрики: parse ms, event count before/after filter.

**P0 отдельно (не live, но критично):** снизить `BETBY_HTTP_MIN_QUOTES` до ~50 или сделать per-venue. 180 котировок Duel должны приниматься. Это вернёт prematch Duel/BC.Game/Roobet/Riobet/500 Casino и уберёт `degraded`.

### 7.3. Fonbet (full package)

**Top-1. Delta-following `list?version=...&scopeMarket=1600` + merge + periodic full resync.**
- Что: после полного `listBase` сохранять `packetVersion`; каждые 2 с запрашивать `/ma/events/list?lang=en&version=<v>&scopeMarket=1600`; применять дельты; раз в 60 с — полный снапшот для сверки.
- Ожидаемый эффект: live 15 с → 2 с; 433 КБ/с decompressed → ~60 КБ/с (7× меньше); p95 14,9 с → ~3 с. Это самый большой выигрыш по соотношению «свежесть/трафик».
- Risk/complexity: high. Нужен stateful merge `events/eventBlocks/eventMiscs/customFactors/liveEventInfos`, удаления и blocked; ошибка merge может дать фантомные цены. Неофициальный протокол; держать 2 с и jitter.
- Метрики: delta bytes, events/delta, full resyncs, state drift, p95 price age.

**Top-2. Один полный пакет на prematch + live (общий downloader/один worker).**
- Ожидаемый эффект: убрать дублирующиеся 6,5 МБ/15 с; −50% трафика; при одном общем парсере — ещё и CPU. Появится запас, чтобы держать live 5 с даже без дельт.
- Risk/complexity: medium; нужно аккуратно разделить prematch/live snapshots и не смешать `isLive`.
- Метрики: bytes/min, duplicate fetches, CPU.

**Top-3. Interim без merge: live full snapshot каждые 5 с.**
- Ожидаемый эффект: p50 7,7 с → 2,5–3 с; p95 14,9 с → ~5–6 с. Но 6,5 МБ/5 с = 1,3 МБ/с decompressed (~10 Мбит/с), 78 МБ/мин ≈ 4,7 ГБ/ч; это дорого и рискованно.
- Risk: high по bandwidth/anti-bot; использовать только как временный пилот с мониторингом.
- Метрики: bytes/s, CPU, 429/block.

### 7.4. Kalshi (prediction)

**Top-1. Официальный WebSocket `ticker` (при необходимости `orderbook_delta`).**
- Что: `wss://external-api-ws.kalshi.com/trade-api/ws/v2`, handshake с `KALSHI-ACCESS-KEY/SIGNATURE/TIMESTAMP`, подписка на 7 esports-серий/маркетов; `ticker` даёт top-of-book, `orderbook_delta` — глубину.
- Ожидаемый эффект: <1 с вместо p50 9,8 с; обходит CDN 15 с. Это единственный способ реально получить <15 с по Kalshi.
- Risk/complexity: medium–high; API-ключ, Ed25519/RSA-подпись, reconnect/sequence gaps, лимит соединений (Basic 200). Официально; не спамить подписками.
- Метрики: WS lag, sequence gaps, reconnects, ticker→quote ms.

**Top-2. REST: `with_nested_markets=true` + gap 600 → 100–150 мс + concurrency 3.**
- Ожидаемый эффект: 14 запросов → 7; sweep 8,1 с → 1,5–2 с; внутриснапшотный skew 8 с → 1,5 с; p95 цикла перестанет превышать 15 с. REST-возраст данных всё равно ≤15 с из-за CDN.
- Risk: low–medium; Basic ~20 req/s, текущие 6,7 req/s при gap 150 мс — с запасом; но общий прокси может давать 429. Нужен adaptive backoff.
- Метрики: requests/s, 429, sweep ms, skew.

**Top-3. Кэшировать events-метаданные и опрашивать только markets; не poll'ить чаще 15 с без WS.**
- Ожидаемый эффект: меньше payload/запросов; убирает бессмысленные cache HIT; не улучшает 15-с floor, но снижает нагрузку и p95.
- Risk: low; проверить, что `product_metadata`/`title` не меняются чаще 5 мин.
- Метрики: cache hit, requests/cycle, Age.

---

## 8. Сводная таблица

| Площадка | Транспорт | Измеренная latency / частота | Bottleneck | Top-3 | Ожидаемый gain | Risk |
|---|---|---|---|---|---|---|
| **Cloudbet** | Public REST `/sports-api/c/v6`; live 1 запрос, prematch 28 запросов; direct | live 26–135 мс, cadence 2,0/3,5 с, snapshot age 1,35/3,5 с, **CDN Age 8–16 с**; prematch duration 2,2/3,5 с, age 7,2/14,5 с | CDN `s-maxage=20`; 2-с cadence; 28 запросов prematch; engine 1,25 с | 1) private `/v6` + API key; 2) live 1 с + `lastModified`/`Age` gate; 3) параллельные каталоги + кэш + concurrency 8 | live 20 с → 1–3 с (10×); prematch 2,2 → 0,8–1,2 с | Low–medium: ключ; affiliate key до 1 мин behind; anti-bot при 28 запросах/5 с |
| **Duel (BetBy)** | BetBy HTTP `/api/v4/{prematch,live}/brand/...`; proxy; live 1 с, prematch 15 с | live version list 87 мс, changed 0,95–1,2 с, parse 147 мс, heartbeat age 0,79/3,17 с; **version list ~20 с**; prematch 1,8–6,9 с, parse 606 мс, **0 accepted из-за floor 200** | Нет cursor-follow (`deltaHops: 0`); full chunks; 150-мс sleeps; parse all sports; floor 200; proxy | 1) cursor deltas каждую 1 с + merge; 2) убрать sleeps/параллелить 2 чанка; 3) esports-фильтр до parse; **P0 floor 200→50** | live 20 с → 1–2 с (10×); parse 147 → 20 мс; prematch 180 котировок вместо 0 | Medium–high: неофициальный API; merge; не повышать rate |
| **Fonbet** | Public Fonbet-family `listBase`; full 6,5 МБ; direct; prematch+live separate 15 с | full 376–437 мс, JSON 76 мс + parse 35 мс; live cadence 15,0/23,8 с, age 7,7/14,9 с; delta 50–131 мс/80–200 КБ | Full snapshot ×2; нет delta merge; нет compact live; 15 с cadence; parse 111 мс | 1) delta `list?version=...&scopeMarket=1600` каждые 2 с + resync; 2) один пакет на prematch+live; 3) interim full 5 с (дорого) | live 15 с → 2 с (7×); трафик 433 → 60 КБ/с (7× меньше) | High: state merge; неофициальный протокол; bandwidth при interim |
| **Kalshi** | Official REST `trade-api/v2`; 7 series × 2 запроса; 600-мс gap; proxy | one series 632/132 мс; nested 325 мс/1 запрос; sweep 8,1/15,2 с; cadence 15,0/34,6 с; age 9,8/17,3 с; **CDN max-age=15** | 600-мс gap; 2 запроса/серия; CDN 15 с; p95 sweep > interval; no WS | 1) official WS `ticker`/`orderbook_delta`; 2) nested + gap 100–150 мс + conc 3; 3) cache events / не poll'ить <15 с без WS | WS <1 с (10×); REST sweep 8,1→1,5–2 с, skew 8→1,5 с; REST floor 15 с | Medium: WS auth/ключ; 429 на общем прокси; REST CDN не обойти |
| **Все** | Hub pipeline | engine 1,25/3,22 с; run 1,44/3,46 с; API p95 2,83 с; accept 5–8 мс | Engine + full recompute; freshness по capturedAt | 1) engine <300–500 мс; 2) freshness по sourceUpdatedAt/Age/sequence; 3) per-source метрики | −1–3 с к time-to-screen у всех; убирает ложную свежесть | Low–medium: не ломать расчёт/публичный фильтр |

---

## 9. Приоритетный план

### P0 — без новых ключей и без изменения бизнес-логики

1. **Починить BetBy quote floor.** `BETBY_HTTP_MIN_QUOTES` сделать per-venue или снизить до 50–80. Проверка: Duel/BC.Game/Roobet/Riobet/500 Casino снова `connected`, ≥150 котировок, снапшот обновляется каждые 15 с.
2. **Ввести честный возраст цены.** Использовать `sourceUpdatedAt` (Cloudbet `lastModified`), `Age` header, BetBy `version`, Fonbet `packetVersion`; если возраст цены > порога — не считать котировку свежей. Проверка: Cloudbet live с `Age=15` не попадает в «свежие»; Duel `lastQuotes` после 20 с без версии не выглядит свежим.
3. **Добавить per-source метрики** в `/api/collectors`: `fetchMs`, `parseMs`, `acceptMs`, `snapshotAgeMs`, `priceAgeMs`, `versionAgeMs`, `bytes`, `429`, `cacheAge`. Без них нельзя доказать улучшение.
4. **Не увеличивать polling на public Cloudbet/Kalshi REST.** Это не даст свежести из-за `s-maxage=20`/`max-age=15`, только нагрузку.

### P1 — 1–2 недели, максимальный эффект

5. **Duel live cursor-follow** (главный выигрыш по live): сохранять cursor, применять дельты, periodic resync 60 с; убрать `deltaHops: 0`; esports-фильтр до parse; убрать 150-мс sleeps для live.
6. **Cloudbet private `/v6` + ключ**; live 1 с; private route для prematch; параллельные каталоги + кэш.
7. **Fonbet delta-follow** с periodic full resync; начать с 2 с, 60-с resync, shadow-режим (сравнение с полным снапшотом).
8. **Kalshi nested + gap 150 мс**; оставить 15 с или WS; метрика skew.
9. **Engine optimization** до p95 <500 мс; это самый большой общий выигрыш для Cloudbet/Duel.

### P2 — после P1

10. **Kalshi WS** с API-ключом и подписью; `ticker` для top-of-book, `orderbook_delta` при необходимости глубины.
11. **Cloudbet полный private Feed API** (Feed/Trading), если private `/v6` подтвердится; ключ и rate limits.
12. **Единый stateful слой** для BetBy/Fonbet (version → delta → merge → periodic snapshot), с метриками gap/resync.

### Критерии приёмки

- Cloudbet live: `Age` ≤2 с (private) или явно помечено stale; p95 price age <3 с.
- Duel live: cursor lag p95 <2 с; нет обновлений только по version list; p95 price age <3 с.
- Fonbet live: p95 <3 с; bytes/s <100 КБ; full resync 60 с без drift.
- Kalshi: WS p95 <2 с; либо REST sweep <2 с и честная пометка «REST CDN 15 с»; skew <2 с.
- BetBy prematch: ≥150 котировок каждые 15 с, 0 `degraded`.
- Engine p95 <500 мс; API p95 <700 мс.
- Нет роста 429/challenge; request rate не выше поведения страницы.

---

## 10. Внешние источники

### Официальная документация площадок

- Kalshi, rate limits and tiers: https://docs.kalshi.com/getting_started/rate_limits
- Kalshi, Get Events (`with_nested_markets`): https://docs.kalshi.com/api-reference/events/get-events
- Kalshi, WebSocket API: https://docs.kalshi.com/websockets
- Kalshi, WebSocket connection/auth: https://docs.kalshi.com/websockets/websocket-connection
- Kalshi, Quick Start WebSockets: https://docs.kalshi.com/getting_started/quick_start_websockets
- Cloudbet API (wiki): https://cloudbet.github.io/wiki/en/docs/sports/api/
- Cloudbet API examples (Feed endpoints): https://cloudbet.github.io/wiki/en/docs/sports/api/examples/
- Cloudbet live odds / public `/c/` cached vs private `/v6` real-time: https://cloudbet.github.io/wiki/en/docs/sports/api/live_odds_banner_ads/
- Cloudbet public docs / protobuf: https://github.com/cloudbet/docs
- Cloudbet terms: https://www.cloudbet.com/en/help/terms
- BetBy official (vendor): https://betby.com/en/sportsbook/
- Duel official: https://duel.com/
- Fonbet official: https://fon.bet/

### Индустриальные методы

- HTTP/1.x connection management / keep-alive (MDN): https://developer.mozilla.org/en-US/docs/Web/HTTP/Connection_management_in_HTTP_1.x
- HTTP/2 (MDN): https://developer.mozilla.org/en-US/docs/Web/HTTP/HTTP2
- HTTP/2 RFC 9113: https://www.rfc-editor.org/rfc/rfc9113.html
- Conditional requests (MDN): https://developer.mozilla.org/en-US/docs/Web/HTTP/Conditional_requests
- Conditional requests RFC 9110: https://www.rfc-editor.org/rfc/rfc9110.html#name-conditional-requests
- HTTP compression (MDN): https://developer.mozilla.org/en-US/docs/Web/HTTP/Compression
- Server-Sent Events (MDN): https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events
- WebSocket API (MDN): https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API
- WebSocket RFC 6455: https://www.rfc-editor.org/rfc/rfc6455.html
- NTP RFC 5905: https://www.rfc-editor.org/rfc/rfc5905.html
- undici Agent (keep-alive / `allowH2`): https://undici.nodejs.org/#/docs/api/Agent
- Prefetch (web.dev): https://web.dev/articles/prefetching

---

## 11. Приложение: что именно проверено

- `C:\Project756\packages\backend\src\sources\cloudbet.ts`, `cloudbet-live.ts`
- `C:\Project756\packages\backend\src\sources\duel-live.ts`, `browserSession.ts`
- `C:\Project756\packages\backend\src\session\betby-http.ts`, `betby-collect.ts`
- `C:\Project756\packages\backend\src\sources\fonbet.ts`, `fonbet-live.ts`
- `C:\Project756\packages\backend\src\sources\kalshi.ts`
- `C:\Project756\packages\backend\src\collectors\live-worker.ts`, `worker.ts`, `supervisor.ts`, `snapshots.ts`
- `C:\Project756\packages\backend\src\pipeline.ts`, `engine/freshness.ts`, `normalization/normalize.ts`
- `C:\Project756\packages\backend\src\api\server.ts`, `config.ts`
- `C:\Project756\start.cmd`, `.env.local.cmd` (без вывода секретов)
- `C:\Project756\logs\backend.log`

Одноразовые скрипты и сырые JSON-замеры лежали в
`C:\Users\Den\AppData\Local\Temp\opencode\speed-group-b\` (freshness2.json, endpoints.json, version-sampler, duel-cursor, accept и др.). В отчёт включены только сводные цифры; production DB не изменялась, accept-тест выполнялся на временной БД.
