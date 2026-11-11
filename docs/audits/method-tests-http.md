# Независимые замеры методов ускорения HTTP-источников

**Дата:** 2026-11-08, 20:20–20:31 UTC (локальное время 21:20–21:31, UTC+1).
**Среда:** `C:\Project756`, Node `v24.20.0`, backend работает в `COLLECTOR_MODE=hub`.
**Граница работ:** только чтение публичных endpoint'ов и пассивный просмотр `/api/sources`/логов. Production-код, SQLite, профили Chromium и сервисы не менялись; commit/reset/clean не выполнялись. CAPTCHA не решались, production-профили не использовались. Созданы только `tools/bench/*` и этот отчёт.

**Единицы:** байты — decoded body (то, что получает Node после gzip/br), если не указано иное; latency — полный ответ (TTFB → конец body) в миллисекундах. Для n=1 «p50» равен единственному замеру; это не распределение. Для многозапросных протоколов (полное чтение BetBy, 5 страниц Gamma, пара Kalshi) выполнен **один прогон метода**, а не серия повторов; внутри такого прогона неизбежно несколько HTTP-запросов. Production-воркеры во время замеров продолжали работать, поэтому абсолютные latency включают конкуренцию за CPU/сеть/прокси; сравнения внутри одного метода (full vs delta, 3 с vs 1,5 с) от этого не зависят.

**Артефакты:** `tools/bench/*.mts`, `tools/bench/README.md`; сырые JSON — `%TEMP%\opencode\method-tests-http\*.json` (у автора `C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\`).

## Краткая сводка

| # | Метод | Ключевой замер | Verdict |
|---:|---|---|---|
| 1 | BetBy floor 80 vs 200 | 500 Casino — 180 котировок, BC.Game — 148; floor 80 принимает обе, floor 200 — 0/2 | **GO** (уже включено) |
| 2 | BetBy cursor/delta | warm heartbeat 2 083 Б / 164 мс; cursor 40 556 Б / 70 мс и новая версия через 1,2 с | **GO** с stateful merge |
| 3 | Fonbet delta | 102 294 Б / 43,3 мс против 6 282 282 Б / 390,7 мс (61× байт, 9× latency) | **GO** в shadow |
| 4 | PARI delta | 83 348 Б / 75,2 мс; no-change 648 Б / 48 мс; full 5 987 701 Б / 445,1 мс | **GO** в shadow |
| 5 | Olimpbet `If-Modified-Since` | 304 / 0 Б / 63,1 мс против 200 / 147 367 Б / 212,7 мс | **GO** |
| 6 | Polymarket Gamma date filter | full 25,4 МБ / 1,325 с (CDN HIT); filtered 0,80–2,22 МБ / 206–222 мс | **GO** |
| 7 | Cloudbet public CDN / private | public 8 086 Б, `Age` 7–8, `cf-cache-status: HIT`; private — ключа нет | public **GO**, private **NO-GO** |
| 8 | Kalshi nested vs sweep | nested 237 КБ / 0,68–0,71 с; production sweep 8,0–8,3 с; WS без ключа | nested **GO**, WS **BLOCKED** |
| 9 | Melbet direct/proxy/timeouts | direct 3 с и 8 с — timeout; 32 с — 200 за 20,56 с; proxy — 451 мс | proxy **GO**, direct-only **NO-GO**, env < 15 с **NO-GO** |
| 10 | Zenit 3 с vs 1,5 с | 3 запроса 631–897 мс; секция `games` идентична, меняется только `league.*.date` | **NO-GO** для 1,5 с |

---

## 0. Что именно измерялось

Для каждого пункта использовался отдельный скрипт из `tools/bench/`, запускаемый через `npx tsx`. Скрипты импортируют production-парсеры/адаптеры, но не вызывают запись в БД и не запускают браузер. Заголовки origin/referer/user-agent — те же, что у страниц площадок; никаких cookie, токенов и обхода защиты.

Прокси берутся только из `SOURCE_PROXY_*` в `.env.local.cmd`; значения не выводятся. Это те же туннели, которые уже использует production для соответствующих источников. Melbet-специфичного прокси в конфигурации сейчас нет — для одного сравнительного запроса был явно применён общий локальный HTTP-прокси (тот же, что у Kalshi/BC.Game/Duel), это отмечено в разделе 9.

Для контекста использованы пассивные данные работающего сервиса:

```powershell
$tf='C:\Project756\packages\backend\data\admin-token.txt'
$token=(Get-Content $tf -Raw).Trim()
$h=@{'x-admin-token'=$token}
(Invoke-RestMethod 'http://127.0.0.1:4000/api/sources' -Headers $h).data |
  Where-Object { $_.sourceId -in @('500casino','bcgame','duel','riobet','kalshi','polymarket','cloudbet','olimpbet','pari','fonbet','melbet','zenit') } |
  Select-Object sourceId,status,quotesLastRun,lastSuccessAt
```

Снимок 20:25 UTC: `500casino=180`, `bcgame=148`, `duel=180`, `riobet=180`, `melbet=124`, `kalshi=60`, `polymarket=140`; все перечисленные были `connected`, включая Melbet, который в 20:16 ещё показывал `degraded` после ETIMEDOUT.

---

## 1. BetBy floor: 80 против старого 200

### Методика

`packages/backend/src/sources/browserSession.ts:58-102` читает книгу через `fetchBetbyBookHttp()`, конвертирует `captureToQuotes()`, фильтрует по `sportEnabled(..., ['esports'])` и сравнивает длину с `config.betby.httpMinQuotes`. Сейчас в `config.ts` и `start.cmd` стоит **80** (`BETBY_HTTP_MIN_QUOTES=80`); старый порог — 200.

Скрипт `tools/bench/betby-floor.mts` делает одно полное прематч-чтение для 500 Casino и BC.Game: version list, 4 chunk, 3 delta hop, descriptions. Затем считает `esportsQuotes` и проверяет оба порога. Это не запись в source health, а независимая проверка той же логики.

```bat
npx tsx tools/bench/betby-floor.mts
```

### Измерения

| Площадка | status | fetch, мс | convert, мс | запросов | bytes | esports-котировок | partial | floor 80 | floor 200 |
|---|---|---:|---:|---:|---:|---:|---|---|---|
| 500 Casino | 200 | 2 162,8 | 580,7 | 9 | 4 175 243 | **180** | false | **да** | нет |
| BC.Game | 200 | 5 085,3 | 435,4 | 9 | 4 082 201 | **148** | false | **да** | нет |

Обе книги прочитаны полностью: `versionsAvailable=4`, `versionsRead=4`, `notes=["followed 3 delta hop(s)"]`, `partial=false`. В bytes входят descriptions (651 289 Б у 500, 651 309 Б у BC) и первый крупный delta catch-up (1,6 МБ у 500, 1,69 МБ у BC) — это не «дешёвый» цикл, но он даёт полный снимок.

Пассивное подтверждение приёма в production (лог, 20:25 UTC):

```text
20:25:46 500casino: accepted { quotes: 180, durationMs: 2291 }
20:25:48 bcgame: accepted  { quotes: 148, durationMs: 4840 }
20:25:47 duel: accepted     { quotes: 180, durationMs: 4300 }
20:25:50 riobet: accepted   { quotes: 180, durationMs: 5981 }
```

### Verdict

**GO** — floor 80 (или 100) корректен для esports-only книги. **NO-GO** для возврата к 200: он отбрасывает и 180, и 148, то есть 100% проверенных BetBy-книг. Порог 150 тоже рискован: BC.Game даёт 148.

### Что внедрять и риск

- Оставить `BETBY_HTTP_MIN_QUOTES=80`; при желании сделать per-source 80/100. Не поднимать глобально до 150+.
- Принимать только `partial=false`; иначе неполная книга может выглядеть как «здоровая».
- Риск низкий (конфигурация). Отдельно остаётся стоимость полного чтения: descriptions 651 КБ и delta catch-up 1,6 МБ; их надо кэшировать/дельтать, иначе 500/BC остаются медленными (2–8,5 с на цикл).

---

## 2. BetBy cursor/delta: `knownVersions` и `deltaHops`

### Методика

`packages/backend/src/sources/duel-live.ts` вызывает `fetchBetbyLiveHttp()` с `deltaHops` (по умолчанию 0) и `knownVersions` (если поллер их передал). Live-worker сейчас использует `deltaHops: 0` и хранит `knownVersions`; при совпадении version list он перепубликует `lastQuotes` без скачивания чанков.

Скрипт `tools/bench/betby-cursor.mts`:
1. холодное чтение `readDuelLive` с `deltaHops=0` (скачиваются descriptions, version list и 2 chunk);
2. холодное чтение с `deltaHops=3` (descriptions уже в кэше);
3. тёплое чтение с `knownVersions` из п. 2 — должен быть только heartbeat `/0`;
4. через 1,2 с — прямой GET по курсору, который рекламировал последний chunk.

```bat
npx tsx tools/bench/betby-cursor.mts
```

### Измерения

| Режим | запросов | bytes | latency, мс | котировок | что видно |
|---|---:|---:|---:|---:|---|
| cold, `deltaHops=0` | 4 | 976 683 | 1 193,1 | 22 | descriptions 651 308 Б + 2 chunk (251 582 + 71 707 Б) |
| cold, `deltaHops=3` | 6 | 839 654 | 1 942,8 | 26 | + 3 delta hop: 40 540 + 434 354 + 39 385 Б; `notes=["followed 3 delta hop(s)"]` |
| warm, `knownVersions` | **1** | **2 083** | **164,0** | 0 (reuse) | `unchanged=true`, version list тот же: `1794169328538`, `1794169328539` |
| cursor GET через 1,2 с | 1 | **40 556** | **70,2** | — | версия `3588338660582` → `3588338662582`, `changed=true`; `Age: 5`, `x-cache: Hit from cloudfront` |

Ключевое наблюдение: **version-list heartbeat не видит изменения**. В 20:22:11 warm-read сказал «version list unchanged» (2 КБ, 164 мс), а через 1,2 с курсор отдал 40,5 КБ новой дельты и новую версию. То есть текущий `deltaHops: 0` + `knownVersions` даёт свежесть только по моменту публикации version list (~20 с в прошлых замерах), а не по курсору (в этом замере — новое изменение за 1,2 с).

`deltaHops=3` на холодном чтении добавил 4 котировки (22 → 26), но и ~0,75 с wall-clock. Разница складывается из ~0,45 с трёх `gapMs=150` пауз и ~0,28 с на сами delta-запросы; cold0 включал 651 КБ descriptions, cold3 брал их из кэша. Первая дельта была 434 КБ (catch-up), следующие — 39–40 КБ.

### Verdict

**GO** для cursor-follow, но только со stateful merge. **NO-GO** считать `knownVersions` достаточным триггером свежести: это heartbeat, а не цена.

### Что внедрять и риск

- Хранить последний `version` каждого live-чанка; каждый тик (1 с) запрашивать `/api/v4/live/brand/<brand>/<lang>/<cursor>`; применять keyed-дельты (`events`, `status`, `sports`, `categories`, `tournaments` и т.п.); полный resync раз в 60 с.
- Для live поставить `gapMs=0` (или один запрос без паузы): 150-мс паузы на каждый delta hop заметны на фоне 1-с тика.
- Риск **средний/высокий**: недокументированная семантика удалений/блокировок; ошибка merge даёт фантомные цены. Нужен shadow-режим, сравнение с полным снимком, метрики `cursor lag`, `merge errors`, `full resyncs`, `p95 price age`.
- Текущий warm heartbeat (2 КБ / 164 мс) можно оставить как sanity-check, но не как единственный источник обновлений.

---

## 3. Fonbet delta

### Методика

Один полный `GET /ma/events/listBase?lang=en&scopeMarket=1600`, затем один `GET /ma/events/list?lang=en&version=<packetVersion>&scopeMarket=1600` — ровно тот URL, который использует страница Fonbet. Скрипт `tools/bench/fonbet-delta.mts` записывает bytes, TTFB/total, статус, top-level shape и поля, важные для merge/delete. Полный state не строился.

```bat
npx tsx tools/bench/fonbet-delta.mts
```

### Измерения

| Запрос | status | TTFB, мс | total, мс | bytes | encoding | packetVersion | fromVersion |
|---|---:|---:|---:|---:|---|---:|---:|
| full `listBase` | 200 | 241,2 | 390,7 | **6 282 282** | gzip | 88 261 905 374 | 0 |
| delta `list?version=...` | 200 | 41,6 | **43,3** | **102 294** | gzip | 88 261 906 703 | 88 261 904 310 |

Delta в 61,4× меньше по bytes и в 9× быстрее. `fromVersion` в ответе **старше** запрошенного (`versionLag=1064`), то есть сервер отдал дельту от более старой базы; клиент обязан применить всё, что пришло, и поставить курсор в **ответный** `packetVersion`.

Состав дельты (counts): `events=25`, `eventBlocks=9`, `eventMiscs=123`, `liveEventInfos=57`, `customFactors=89`, `sports=25`, `publicPromos=1`; `tournamentInfos=0`. Полный пакет: `events=7185`, `customFactors=7108`, `eventBlocks=36`, `eventMiscs=445`, `liveEventInfos=172`.

Формат — тот же конверт, что у полного пакета, но массивы содержат только изменённые объекты. Ключи: `events[].id`, `customFactors[].e`, `eventBlocks[].eventId` (+ `state`), `eventMiscs[].id`, `liveEventInfos[].eventId`, `sports[].id`.

### Что нужно для merge/delete

1. Держать baseline в состоянии, keyed by id, а не «последний JSON».
2. Применять дельту как patch по id: `events`, `customFactors`, `eventMiscs`, `liveEventInfos`, `sports`, `tournamentInfos`, `publicPromos`. Нельзя просто конкатенировать массивы.
3. `eventBlocks` содержит явные состояния (`blocked`, `partial` и т.п.) — их надо применять к event store; `customFactors` для события лучше трактовать как новое состояние факторов (replace per `e`), иначе удалённые/обнулённые факторы останутся; поле `countAll` помогает сверить полноту. Это надо проверить в shadow на полном снимке.
4. `fromVersion` может отставать; курсор двигать на `packetVersion` ответа, а не на запрошенный. Разрыв/gap — повод для полного resync.
5. Удаления: явно видны только блокировки в `eventBlocks`; событие, просто исчезнувшее из дельты, нельзя считать удалённым. Нужен периодический полный `listBase` (например, 60 с) и diff по id, иначе в state останутся завершённые события.
6. Не смешивать `place=live` и `place=line`; для 1X2 использовать существующий `parseFonbetLive()`/`parsePari()` и фильтры level/place.

### Verdict

**GO** в shadow-режиме; **NO-GO** для прямого drop-in без stateful merge. Риск **высокий**: недокументированная семантика, удаления, `fromVersion`, возможные фантомные цены.

### Что внедрять и риск

- Сначала shadow: full baseline + delta merge параллельно с текущим полным чтением; сравнение набора котировок/факторов ≥99,5%, 0 merge errors.
- После этого — delta каждые 2–5 с + полный resync 60 с; метрики `delta bytes`, `events/delta`, `versionLag`, `full resyncs`, `state drift`.
- Риск оправдан: 6,28 МБ / 391 мс → 102 КБ / 43 мс на типичном цикле; это главный сетевой выигрыш Fonbet.

---

## 4. PARI delta

### Методика

Полный `GET /events/listBase?lang=en&scopeMarket=2300`, затем `GET /events/list?lang=en&version=<packetVersion>&scopeMarket=2300`, затем сразу ещё один запрос от `packetVersion` дельты — baseline / no-change. Скрипт `tools/bench/pari-delta.mts`; один хост ответил с первой попытки.

```bat
npx tsx tools/bench/pari-delta.mts
```

### Измерения

| Запрос | status | TTFB, мс | total, мс | bytes | encoding | packetVersion | fromVersion |
|---|---:|---:|---:|---:|---|---:|---:|
| full `listBase` | 200 | 277,7 | 445,1 | **5 987 701** | gzip | 88 261 900 207 | 0 |
| delta `list?version=...` | 200 | 74,0 | **75,2** | **83 348** | gzip | 88 261 901 911 | 88 261 899 309 |
| immediate no-change | 200 | 47,7 | **48,0** | **648** | none | 88 261 901 911 | 88 261 901 911 |

Delta в 71,8× меньше полного пакета. `versionLag=898`; no-change — ровно 648 Б, все массивы пустые, `packetVersion=fromVersion`, `versionLag=0`. Это подтверждает, что 648 Б — фиксированный конверт, а не «пустой ответ ошибки». Полученные 83 КБ / 75 мс — тот же порядок, что прежние 113 КБ / 67 мс; размер дельты зависит от момента и объёма изменений.

Состав delta: `events=15`, `customFactors=64`, `eventBlocks=11`, `eventMiscs=119`, `liveEventInfos=50`, `sports=16`. Полный пакет: `events=6846`, `customFactors=6769`, `eventBlocks=37`, `eventMiscs=434`, `liveEventInfos=169`, `sports=556`; parse полного JSON — 67,8 мс, delta — 1 мс.

### Формат и merge/delete

Формат идентичен Fonbet-family: тот же конверт, массивы изменённых объектов, ключи `events[].id`, `customFactors[].e`, `eventBlocks[].eventId`, `eventMiscs[].id`, `liveEventInfos[].eventId`. `topEvents` в delta отсутствует, но текущий `parsePari()` его и не читает — ему нужны `events`, `customFactors`, `eventBlocks`.

Для merge/delete нужно то же, что в п. 3:
- baseline по id; patch по id; `eventBlocks` состояния; `customFactors` replace per event; курсор в ответный `packetVersion`; допускать `fromVersion` старше запроса;
- удаления из delta недоказуемы; периодический full baseline + diff; full resync после gap/ошибки;
- проверять, что после merge `parsePari()` даёт тот же набор котировок, что полный снимок (shadow).

### Verdict

**GO** в shadow; риск **средний/высокий** (недокументированная семантика, merge, удаления). Ожидаемый эффект: 15 с → 2–3 с по обновлению, 5,99 МБ → 83 КБ на типичном цикле, no-change 648 Б.

### Что внедрять и риск

- Baseline + cursor + merge, полный resync каждые 5–10 мин; включать только после shadow-сравнения.
- Заодно уменьшить текущие таймауты: `PariAdapter` использует 3 хоста × 90 с последовательно; для delta-режима достаточно 10–15 с и hedge. Это отдельный низкорисковый шаг.
- Не включать PARI live (`place=live`) в тот же 1X2 без проверки period/status/settlement.

---

## 5. Olimpbet `If-Modified-Since`

### Методика

Первый `GET` esports-line (`/api/v4/0/line/sports-with-competitions-with-events?vids[]=112:`) получает `Last-Modified`; второй — тот же URL с `If-Modified-Since`. Скрипт `tools/bench/olimpbet-conditional.mts`.

```bat
npx tsx tools/bench/olimpbet-conditional.mts
```

### Измерения

| Запрос | status | TTFB, мс | total, мс | bytes | `Last-Modified` | примечание |
|---|---:|---:|---:|---:|---|---|
| первый | 200 | 207,2 | **212,7** | **147 367** | `Sun, 08 Nov 2026 16:56:14 GMT` | gzip, server QRATOR, 66 events |
| с `If-Modified-Since` | **304** | 63,1 | **63,1** | **0** | тот же | body пустой, `Content-Type` отсутствует |

Экономия 147 367 Б на каждом неизменном цикле; latency 212,7 → 63,1 мс (3,4×). `Last-Modified` был старым на момент 20:21 UTC (16:56 UTC), то есть линия не менялась ~3,5 часа — именно такой случай и должен покрываться conditional GET.

### Verdict

**GO**, риск **низкий**. Сервер честно поддерживает 304; это «вежливый» режим, не обход защиты.

### Что внедрять и риск

- Отправлять `If-Modified-Since`, когда сохранён `Last-Modified`; на 304 не публиковать новый `observedAt` как свежую цену. Нужно сохранять `sourceUpdatedAt`/`Last-Modified` и корректно помечать снапшот как «не изменялся», иначе stale-цена станет выглядеть свежей.
- Уменьшить prematch cadence 15 с → 5 с; conditional GET делает это дешёвым. При 304 — не парсить 147 КБ JSON.
- Риск: неизвестный rate limit; после 200 с изменением снова скачивается полный payload. Добавить backoff по 429/5xx. Если ingestion ожидает непустой ответ, 304 надо обработать явно, иначе источник станет `degraded`.

---

## 6. Polymarket Gamma: date-filter и cache

### Методика

Полный путь, который сейчас читает prematch-адаптер для esports-only: 5 страниц `tag_id=64`, `limit=100`, `offset=0..400`, `order=startDate`, `ascending=false`. Затем один запрос с официальными `start_date_min`/`start_date_max` для окон −12 ч…+48 ч и −24 ч…+72 ч; затем немедленный повтор широкого окна для проверки CDN-кэша. Скрипт `tools/bench/polymarket-gamma.mts`.

```bat
npx tsx tools/bench/polymarket-gamma.mts
```

### Измерения

| Вариант | status | events | bytes | latency | cache |
|---|---:|---:|---:|---:|---|
| full, 5 страниц | 200 | 500 | **25 407 759** | **1 325 мс** (wall) | `x-cache: Hit from cloudfront`, `Age` 5–13, `max-age=300` |
| filtered −12 ч…+48 ч | 200 | 19 | **798 091** | **205,5 мс** | `Miss from cloudfront` |
| filtered −24 ч…+72 ч | 200 | 43 | **2 219 469** | **221,7 мс** | `Miss from cloudfront` |
| повтор −24 ч…+72 ч сразу | 200 | 43 | 2 219 469 | **107,0 мс** | `Hit from cloudfront` |

Страницы full: 5,92 / 4,42 / 5,47 / 4,76 / 4,83 МБ; p50 страницы ~125 мс, но общий wall 1 325 мс. Полный каталог в этом прогоне был уже в CDN-кэше; на MISS он может быть ближе к прежним 3,46 с, поэтому 1,325 с нельзя считать гарантией. Фильтр даёт **11,4×** меньше байт для −24 ч…+72 ч и **31,8×** для −12 ч…+48 ч; latency 0,21–0,22 с на MISS, 0,107 с на HIT.

### Verdict

**GO** для date filter + кэш. **WS уже включён** в `start.cmd` (`POLYMARKET_CLOB_WS_ENABLED=true`, `POLYMARKET_SPORTS_WS_ENABLED=true`) и отдельно в этой задаче не перепроверялся; live-воркер в 20:16–20:25 публиковал 59 котировок. Для live ставка остаётся на CLOB WS, не на Gamma.

### Что внедрять и риск

- Prematch: `start_date_min = now−24h`, `start_date_max = now+72h`, `order=startDate`, `ascending=false`, `limit=100`; при >100 events — пагинация. Для более узкого окна −12…+48 ч будет ещё дешевле, но можно потерять часть линии.
- Оставить один редкий (5–15 мин) нефильтрованный проход для futures/outright и событий вне окна, иначе date filter их вырежет.
- Локальный кэш 30–60 с: CDN всё равно отдаёт `max-age=300`, поэтому более частый Gamma-запрос не даст более свежих данных; WS отвечает за live.
- Риск: семантика `start_date_*` и потеря рынков вне окна; фильтр не должен влиять на live-гейтинг. Пейлоад full остаётся 25 МБ decoded даже при HIT — его parse/GC дорогой.

---

## 7. Cloudbet: public CDN и private `/sports-api/v6`

### Методика

Два GET'а точного live-esports URL (`cloudbetLiveUrl()`), с интервалом 1,5 с, с заголовками адаптера. Записывались `Age`, `cf-cache-status`, `cache-control`, `Last-Modified`, bytes/latency. Private-route не вызывался без ключа; проверено наличие `CLOUDBET_API_KEY`/`CLOUDBET_KEY`/`CLOUDBET_AFFILIATE_KEY`/`CLOUDBET_TRADING_KEY` в процессе и `.env.local.cmd`. Скрипт `tools/bench/cloudbet-cache.mts`.

```bat
npx tsx tools/bench/cloudbet-cache.mts
```

### Измерения

| Замер | status | bytes | latency | `Age` | `cf-cache-status` | `cache-control` |
|---|---:|---:|---:|---:|---|---|
| 1 | 200 | 8 086 | 125,2 мс | 7 | HIT | `no-transform, public, s-maxage=20, max-age=0` |
| 2 (через 1,5 с) | 200 | 8 086 | 26,3 мс | 8 | HIT | то же |

`Last-Modified: Sun, 08 Nov 2026 20:21:35 GMT`, `server: cloudflare`. `Age` вырос ровно на 1 с за 1,5 с; это подтверждает, что ответ — CDN-копия, а не origin.

### Verdict

- Public CDN: **GO** для cache-aware опроса. `s-maxage=20` означает, что опрос чаще 20 с бессмысленен: CDN отдаст тот же `Age`, а origin не дёргается. Текущий live cadence 2 с не улучшает свежесть; эффективный пол — ~10–20 с.
- Private `/sports-api/v6` с `X-API-Key`: **NO-GO** — ключа нет ни в env, ни в `.env.local.cmd`; данные private-route не выдумывались и не измерялись. Нужен официальный ключ Cloudbet (affiliate/trading) и отдельное соглашение.

### Что внедрять и риск

- Для public: поставить refresh 20–25 с, использовать `Age`/`Last-Modified` для freshness, не добавлять cache-buster (API отвергает лишние query-параметры `MALFORMED_REQUEST`). Если нужна свежесть <20 с — только private feed/WS, public CDN этого не даст.
- Риск: `Age` уже 7–8 с, плюс 20-секундный TTL; цена может быть старше 20 с, и `observedAt=now` это замаскирует. Нужен `sourceUpdatedAt` из `lastModified`/`Age`.
- Private: **BLOCKED/NO-GO** до появления ключа; не подменять public-заголовками и не выдавать public за private.

---

## 8. Kalshi: nested markets vs sweep, WebSocket

### Методика

Один `GET /trade-api/v2/events?series_ticker=KXCS2GAME&status=open&limit=200&with_nested_markets=true`, затем классическая пара `events` + `markets` для той же серии. Полный sweep 7 esports-серий не воспроизводился 14 запросами: его стоимость рассчитана по измеренной паре + явный `KALSHI_REQUEST_GAP_MS=600` и сверена с последней записью production-лога. Отдельно — одна попытка WebSocket без ключа. Скрипт `tools/bench/kalshi-nested.mts`.

```bat
npx tsx tools/bench/kalshi-nested.mts
```

### Измерения

| Вариант | status | requests | bytes | latency | events / markets |
|---|---:|---:|---:|---:|---|
| nested `with_nested_markets=true` | 200 | 1 | **237 206–237 210** | **676,5–711 мс** | 42 / 84 |
| пара events+markets | 200 | 2 | 236 733–236 738 | 281–531 мс (два прогона) | 42 / 84 |
| production sweep (логи 20:22/20:30) | — | 14 | — | **8 035–8 257 мс** | 52–56 quotes |
| проекция sweep | — | 14 | — | 9 767–11 515 мс | 7 серий × 2 + 13×600 мс |

Проекция консервативнее фактического лога (8,0–8,3 с), потому что часть задержек и gap'ов перекрывается concurrency 3. Для решения важен сам порядок: 14 запросов / 600-мс gap против одного nested-запроса.

Nested-ответ был `x-cache: Miss from cloudfront`, `cache-control: public, max-age=15`. Это важно: REST не может обновляться чаще 15 с, даже если nested быстрый.

WebSocket: `wss://external-api-ws.kalshi.com/trade-api/ws/v2`, без API-ключа. Результат — **BLOCKED**: `error` + `close`, `authKeyConfigured=false`. Публичный `ticker` без авторизации не подтверждён; для WS нужен Kalshi API key/подпись.

### Verdict

- Nested: **GO**. По фактическому логу 8,0–8,3 с → 0,68–0,71 с, то есть ~11,3–12,2×; консервативная проекция с 600-мс gap даёт до 14,4×. Объём данных тот же (42 events / 84 markets). Это самый дешёвый структурный выигрыш Kalshi.
- REST cadence: **GO** с оговоркой — не чаще 15 с из-за CDN; после nested можно снизить gap 600 → 100–150 мс и держать concurrency 3, но только с мониторингом 429. Basic-лимит ~20 req/s, текущие 1,67 req/s далеки от него, однако общий прокси уже используется другими источниками.
- WebSocket: **BLOCKED** (нет ключа). **NO-GO** для внедрения WS без официального auth/ключа; нельзя считать публичным.

### Что внедрять и риск

- Заменить пару `/events` + `/markets` на один `/events?with_nested_markets=true` для каждой серии; gap 100–150 мс, concurrency 3, adaptive backoff на 429. Ожидаемо sweep 8,3 → 1,5–2 с.
- Риск: 429/общий прокси, nested payload 237 КБ, CDN 15 с. Не повышать частоту REST ниже 15 с без WS.
- WS — отдельный проект: ключ, Ed25519/RSA-подпись, reconnect/sequence gaps, лицензия. Пока **blocker**, не «ускорение».

---

## 9. Melbet: direct timeout 3/8/32 с, proxy vs direct

### Методика

Сырой `node:https` GET левого меню line (`/cyber-api/mainfeedline/web/cyber/v3/leftmenu/real?...`) с бюджетами 3 000 / 8 000 / 32 000 мс, по одному запросу. Затем один GET через общий локальный HTTP-прокси (тот же `SOURCE_PROXY_*` туннель, что у Kalshi/BC.Game/Duel; Melbet-специфичного прокси в конфигурации нет). Дополнительно прочитан production-лог и проверено, как код использует `MELBET_DIRECT_TIMEOUT_MS`. Скрипт `tools/bench/melbet-transport.mts`.

```bat
npx tsx tools/bench/melbet-transport.mts
```

### Измерения

| Маршрут | timeout | status | TTFB | total | bytes | результат |
|---|---:|---:|---:|---:|---:|---|
| direct | 3 000 мс | — | — | 3 010 мс | 0 | abort |
| direct | 8 000 мс | — | — | 8 013 мс | 0 | abort |
| direct | 32 000 мс | **200** | **20 555,6 мс** | **20 556,7 мс** | 768 | успех, но 20,6 с |
| shared proxy | 8 000 мс | **200** | **446,2 мс** | **450,8 мс** | 768 | успех, br |

Production-лог:

```text
20:16:05 melbet: fetch failed; snapshot not refreshed — connect ETIMEDOUT 178.253.29.189:443
20:22:24 melbet: accepted { quotes: 124, durationMs: 21056 }
20:22:45 melbet: accepted { quotes: 124, durationMs: 21020 }
20:23:06 melbet: accepted { quotes: 124, durationMs: 20714 }
20:23:27 melbet: accepted { quotes: 124, durationMs: 21140 }
20:25:34 melbet: accepted { quotes: 124, durationMs: 20968 }
```

То есть direct не всегда мёртв: он периодически проходит, но занимает **20,7–21,6 с**. При live cadence 3 с это 7 циклов; фактически Melbet живёт с задержкой ~21 с и блокирует свой worker.

`MELBET_DIRECT_TIMEOUT_MS` в коде:

```ts
const DIRECT_REQUEST_TIMEOUT_MS = Math.max(15_000, Number.isFinite(Number(process.env.MELBET_DIRECT_TIMEOUT_MS))
  ? Number(process.env.MELBET_DIRECT_TIMEOUT_MS) : 32_000);
```

То есть env **поддерживается, но значения ниже 15 000 мс игнорируются**. `MELBET_DIRECT_TIMEOUT_MS=3000/8000` не даст 3/8 с; даже 15 с меньше observed 20,6 с direct. Для direct нужен бюджет ≥25–32 с; для live — proxy.

### Verdict

- Proxy primary / direct fallback: **GO** по одному замеру (450 мс vs 20,6 с). Требуется soak 10–15 мин, потому что это один sample.
- Direct-only: **NO-GO** для live; допустим только как аварийный fallback с бюджетом 25–32 с.
- `MELBET_DIRECT_TIMEOUT_MS` <15 с: **NO-GO** без изменения кода (clamp); менять clamp — только вместе с proxy.
- Текущая production-конфигурация (без `SOURCE_PROXY_MELBET`) объясняет периодический `degraded` и 21-с циклы; в 20:25 источник уже успел принять 124 котировки после очередного ~21-с direct-запроса.

### Что внедрять и риск

- Добавить `SOURCE_PROXY_MELBET` (общий локальный HTTP-прокси) и оставить direct как fallback; `MELBET_PROXY_TIMEOUT_MS` 6 с, `MELBET_PROXY_FAILURE_LIMIT=2`, cooldown 10 мин уже есть.
- Проверить 10–15 мин: success rate >95%, p95 prematch <2 с, live p95 gap <6 с, 0 `fetch failed`. Один proxy-запрос этого не доказывает.
- Риск **средний**: общий прокси/geo/anti-bot, ротация exit, 429; не повышать concurrency, не агрессивничать. Если direct начнёт стабильно отвечать <1 с — proxy можно оставить fallback’ом.
- Не ставить `MELBET_DIRECT_TIMEOUT_MS=3000` в надежде ускорить: код всё равно использует 15 000, а 15 с < 20,6 с direct.

---

## 10. Zenit: интервал 3 с vs 1,5 с

### Методика

Три GET'а одного и того же live-endpoint (`/ajax/live/printer/react/<epoch>?sport=556...`) в t=0, +1,5 с, +3,0 с, с одинаковым imprint. Для каждого сэмпла считались latency, bytes, количество `games` и SHA-256 секции `games` (цены). Дополнительно локально сравнены сохранённые payload'ы. Скрипт `tools/bench/zenit-interval.mts`.

```bat
npx tsx tools/bench/zenit-interval.mts
```

### Измерения

| t, мс | status | latency | bytes | games | SHA-256 `games` |
|---:|---:|---:|---:|---:|---|
| 0 | 200 | 896,7 | 55 644 | 11 | `d51fd3c9…4980d` |
| 1 500 | 200 | 630,9 | 55 644 | 11 | `d51fd3c9…4980d` |
| 3 000 | 200 | 764,6 | 55 644 | 11 | `d51fd3c9…4980d` |

p50 latency = 764,6 мс (n=3; диапазон 630,9–896,7). Секция `games` (сами цены) **идентична** во всех трёх сэмплах. Различается только `league.<id>.date`, которое уменьшается на 1 за секунду (счётчик/таймер лиги), поэтому raw SHA-256 payload'а и `league`-хэш меняются, а цены — нет.

Кэш/ETag у Zenit не проверялся в этом скрипте; ответы 200, 55,6 КБ каждый. Смысл замера — не latency запроса, а **отсутствие изменения данных** за 3 с.

### Verdict

**NO-GO** для снижения интервала 3 с → 1,5 с. Более частый опрос не даёт новых цен, но удваивает запросы и нагрузку; latency 0,63–0,90 с на запрос при 1,5-с интервале — это ~40–60% duty cycle. Оставить 3 с (или даже 5 с), оптимизировать не частоту, а parse/keep-alive.

### Что внедрять и риск

- Не менять `LIVE_REFRESH_MS_ZENIT=3000` на 1500 без доказанного изменения `games` в течение 3 с. При необходимости сначала включить метрику «изменилась ли секция games», а не «пришёл ли ответ».
- Риск от снижения: 2× запросов без выигрыша, лишний CPU/сеть; риск от сохранения 3 с — минимальный.
- Если Zenit начнёт отдавать цены чаще (например, in-play счёт), пересмотреть на отдельном окне и только для live, не для prematch.

---

## Сводные рекомендации

### P0 — низкий риск, можно внедрять сразу

1. **BetBy floor 80** — оставить; не возвращать 200. Проверка: 500=180, BC=148, `partial=false`, оба `connected`.
2. **Olimpbet `If-Modified-Since`** — 304/0 Б/63 мс; обязательно сохранять `sourceUpdatedAt`, иначе 304 создаст ложную свежесть.
3. **Cloudbet public cache-aware cadence** — не чаще 20 с; использовать `Age`/`Last-Modified`. Private `/v6` — только после получения ключа (NO-GO сейчас).
4. **Kalshi nested** — один запрос вместо пары; gap 100–150 мс + concurrency 3; REST не чаще 15 с.
5. **Melbet proxy primary + direct fallback** — после 10–15-мин soak; один proxy sample 451 мс против direct 20,6 с.
6. **Polymarket Gamma date filter** — `start_date_min/max` ±окно; редкий нефильтрованный проход для futures; WS не трогать.

### P1 — shadow, stateful merge

7. **PARI delta** — 83 КБ/75 мс, no-change 648 Б/48 мс; baseline + cursor + merge + full resync.
8. **Fonbet delta** — 102 КБ/43 мс против 6,28 МБ/391 мс; merge/delete сложнее, чем у PARI из-за `events/eventBlocks/eventMiscs/liveEventInfos/customFactors`, высокий риск.
9. **BetBy live cursor** — warm heartbeat 2 КБ/164 мс, cursor 40,6 КБ/70 мс; без cursor-follow версия может быть старше 20 с. Нужен stateful merge и `gapMs=0` для live.

### P2 / BLOCKED / NO-GO

10. **Kalshi WebSocket** — BLOCKED: нет API-ключа, authless handshake завершился error/close. Отдельный проект с официальным ключом.
11. **Cloudbet private `/sports-api/v6`** — NO-GO: ключа нет; не выдумывать данные.
12. **Zenit 1,5 с** — NO-GO: `games` не меняется за 3 с, только `league.date`; чаще опрашивать бессмысленно.
13. **Melbet `MELBET_DIRECT_TIMEOUT_MS` <15 с** — NO-GO без изменения clamp; direct observed 20,6 с, поэтому даже 15 с не спасает.

### Что важно не переоценить

- Эти выигрыши — **source-side**. Пока pipeline/engine тратит ~2–4 с на полный пересчёт, пользовательская свежесть может остаться в том же диапазоне. Для live нужен отдельный fast path; иначе delta-источники ускорят fetch, но не время до экрана.
- Все замеры — короткие сэмплы (n=1–3), кроме пассивных production-логов. Перед внедрением каждого P1 нужен shadow/soak на 10–60 мин и метрики: bytes/s, p50/p95 latency, `versionLag`, merge errors, full resyncs, 429 rate, p95 price age.
- Нельзя считать `Age`/`lastModified` «свежестью» без сохранения `sourceUpdatedAt`: иначе 304/20-с CDN-копия будет выглядеть как новая цена. Это отдельный, но обязательный пункт.

---

## Проверка запуска и артефакты

**Версия:** Node `v24.20.0`, `npx tsx` из workspace `backend` (tsx 4.19.2). Все 10 скриптов запущены вручную; ни один не завершился ошибкой парсинга/импорта. Ожидаемые не-200: Olimpbet 304; Melbet 3/8 с timeout; Kalshi WS BLOCKED (нет ключа). На этой машине команды запускались как `npx.cmd tsx ...`; в cmd.exe это эквивалент `npx tsx ...`.

Команды (из `C:\Project756`):

```bat
npx tsx tools/bench/betby-floor.mts
npx tsx tools/bench/betby-cursor.mts
npx tsx tools/bench/fonbet-delta.mts
npx tsx tools/bench/pari-delta.mts
npx tsx tools/bench/olimpbet-conditional.mts
npx tsx tools/bench/polymarket-gamma.mts
npx tsx tools/bench/cloudbet-cache.mts
npx tsx tools/bench/kalshi-nested.mts
npx tsx tools/bench/melbet-transport.mts
npx tsx tools/bench/zenit-interval.mts
```

Сырые результаты:

```text
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\betby-floor.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\betby-cursor.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\fonbet-delta.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\pari-delta.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\olimpbet-conditional.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\polymarket-gamma.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\cloudbet-cache.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\kalshi-nested.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\melbet-transport.json
C:\Users\Den\AppData\Local\Temp\opencode\method-tests-http\zenit-interval.json
```

Production-файлы не изменялись; сервисы не перезапускались; БД не писалась. Скрипты не пишут production-состояние и не сохраняют его между запусками (кроме `readDuelLive`-кэша descriptions внутри одного процесса); каждый запуск — новый срез сети.

