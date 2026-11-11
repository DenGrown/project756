# Аудит скорости котировок — группа C: Melbet, Olimpbet, PARI, Polymarket

**Дата:** 2026-11-08, 19:20–19:25 UTC  
**Рабочая копия:** `C:\Project756`  
**Режим:** независимый read-only аудит. Production-код не менялся, сервисы не перезапускались, commit не делался.  
**Отчёт:** `docs/audits/speed-group-c.md`

---

## 0. Краткое резюме

| Площадка | Вердикт | Главная цифра |
|---|---|---|
| **Melbet** | **Критично.** Текущий путь через `SOURCE_PROXY_MELBET` практически не работает; direct с этой машины быстрый. | Direct: live‑цикл **530 мс**, line **1 042 мс**. Через UK/KZ‑прокси: **30 316 мс → timeout**. Prod: success rate prematch **30,6%**, средний период **131 с**, p95 разрыв **735 с**. |
| **Olimpbet** | **Здоровый источник.** Маленький JSON, быстрый; основной резерв — prematch 15 с → 5 с и conditional GET. | Line **147 КБ / 99 мс p50**, live **40 КБ / 89 мс p50**; полный adapter: line **235 мс**, live **83 мс**. Prod p50 line 460 мс. |
| **PARI** | **Быстрый, но крайне расточительный.** Каждый цикл — полный пакет 6,16 МБ; есть рабочий delta cursor. | Full: **6,16 МБ / 200–679 мс**. Delta `/events/list?version=`: **113 КБ / 67 мс**; без изменений — **648 Б / 62 мс**. |
| **Polymarket** | **CLOB WS — отличный; Gamma — главный тормоз.** Полный каталог 25,4 МБ каждые ~8 с. | Gamma 5 страниц: **25,4 МБ / 3,46 с**. Фильтр по датам: **0,69–2,34 МБ / 0,17–0,53 с**. WS first book: **582 мс** от старта, **82 мс** после подписки. |

**Сквозной вывод:** source‑latency уже не является главным ограничением для Olimpbet/PARI/Polymarket. Пользователь видит цену через **~4–5 с** после обновления источника: pipeline `run complete` p50 **4,04 с**, engine p50 **3,07 с**. Для live это важнее, чем 500 мс цикл worker'а. Melbet — исключение: там источник сам добавляет десятки секунд.

---

## 1. Методика

### 1.1 Логи

- Файл: `logs/backend.log`, окно **2026-11-08 11:07:31–19:13:44 UTC** (около 8 ч 06 мин).
- Разобраны JSON‑строки `collector`:
  - `accepted` + `extra.durationMs` — успешные полные циклы;
  - `fetch failed; snapshot not refreshed` / `live: read failed` — неуспешные попытки;
  - `live: accepted` — фактические моменты публикации live‑снимков.
- Для каждой площадки считались: число успехов/ошибок, p50/p95/max длительности, p50/p95/max интервалов между успешными публикациями, success rate = ok / (ok + fail).
- Melbet‑воркер появился в логе только в **18:14:58 UTC**, поэтому его статистика — окно ~63 мин, а не 8 ч.

### 1.2 One-off сетевые пробы

С той же машины, без изменения production, `undici` с keep-alive, если не указано иное:

- Melbet: direct и через `SOURCE_PROXY_MELBET`; leftmenu, `gamesBySportByChamp` CS2, полный live/line‑цикл.
- Olimpbet: line/live `vids[]=112:`, 5 замеров каждого; полный adapter.
- PARI: `listBase` 2 замера, полный adapter, delta `/events/list?version=`.
- Polymarket: Gamma 5 страниц, Gamma с `start_date_min/max`, CLOB `POST /books`, CLOB WS (1 сокет, 15 с), первый `book`/`price_change`.
- HTTP‑заголовки: `Cache-Control`, `Content-Encoding`, `Last-Modified`, `ETag`.
- Один `curl`‑замер Melbet через прокси для проверки, что прокси сам жив.

### 1.3 Ограничения

- Замеры latency — «от клиента до тела ответа», без учёта времени записи в SQLite и engine.
- `durationMs` в логах — время `adapter.fetchQuotes()`, без pipeline.
- Venue‑side timestamp не всегда доступен; `observedAt` в проекте — это время нашего наблюдения, а не время изменения цены на площадке.
- Geo/anti-bot могут меняться; результаты Melbet direct/proxy — снимок на 2026-11-08, не гарантия на завтра.

### 1.4 Production‑конфигурация, релевантная скорости

| Параметр | Значение | Где |
|---|---|---|
| `COLLECTOR_INTERVAL_MS` | 15 000 мс | `start.cmd` |
| `LIVE_REFRESH_MS` | 500 мс | `start.cmd` |
| `LIVE_REFRESH_MS_MELBET` | 3 000 мс | `start.cmd` |
| `COLLECTOR_HUB_INTERVAL_MS` | 1 000 мс | `start.cmd` |
| `LIVE_SNAPSHOT_MAX_AGE_MS` | 15 000 мс | `start.cmd` |
| `MAX_LIVE_QUOTE_AGE_MS` | 10 000 мс | `start.cmd` |
| `MAX_LIVE_LEG_SKEW_MS` | 10 000 мс | `start.cmd` |
| `MAX_QUOTE_AGE_MS` | 180 000 мс (default, в `start.cmd` не переопределён) | `config.ts` |
| `POLYMARKET_CLOB_WS_ENABLED` | `true` | `start.cmd` |
| `EVENT_STATUS_LIVE_GATING` | `true` | `start.cmd` |
| `SOURCE_PROXY_MELBET` | `http://…@91.147.117.53:2619` | `.env.local.cmd` |

---

## 2. Сводная таблица

| Площадка | Транспорт / endpoint | Измеренная latency | Фактическая частота | Главный bottleneck | Top-3 ускорения | Ожидаемый gain | Риск / сложность |
|---|---|---|---|---|---|---|---|
| **Melbet** | HTTPS JSON: `melbet.com/cyber-api/mainfeedline|mainfeedlive/web/cyber/v3/leftmenu/real`, `…/gamesBySportByChamp/real?subSport=…` | Direct: leftmenu **86 мс p50**, CS2 games **95–226 мс / 141 КБ**, full live **530 мс**, full line **1 042 мс**. Proxy: **20–30 с timeout**. Prod prematch p50 **1 471 мс**, p95 **18 921 мс**; live p50 gap **3,0 с**, p95 **32,8 с** | Номинал: prematch 15 с, live 3 с. Факт: prematch avg **131 с** (success **30,6%**), live avg **36 с** (success **57,9%**) | `SOURCE_PROXY_MELBET` + 15 с timeout ×2 retry; 11 sub‑sport запросов; CDN `max-age=5/10 с`; discovery TTL 30 с/5 мин | 1) direct primary + proxy failover; 2) live timeout 3 с, prematch 8 с, без retry; 3) discovery TTL 5–10 с live / 60 с line | 20–50× latency; availability 30%→95%+; live gap p95 33 с→3–6 с | Geo/anti‑bot — **средний**; сложность **низкая** |
| **Olimpbet** | HTTPS JSON: `/api/v4/0/line|live/sports-with-competitions-with-events?vids[]=112:` | Line **147 КБ / 99 мс p50** (60–324), live **40 КБ / 89 мс** (63–153). Full adapter: line **235 мс**, live **83 мс**. Prod p50 **460 мс**, p95 **2 846 мс** | Номинал: prematch 15 с, live 500 мс. Факт: prematch p50 **15,0 с**, p95 **28,7 с**; live p50 **509 мс**, p95 **2,12 с** | Prematch cadence 15 с; empty payload → нет публикации; нет conditional GET; p95 сервера; pipeline 4 с | 1) prematch 5 с + `If-Modified-Since`; 2) empty payload как «нет изменений»/короткий TTL; 3) live 250 мс только после live‑fast‑path | Prematch age 15 с→5 с; 304 = 0 Б; меньше stale‑провалов | Rate limit неизвестен — **средний**; сложность **низкая** |
| **PARI** | HTTPS JSON Fonbet‑family: `/events/listBase?lang=en&scopeMarket=2300` | Full **6,16 МБ / 200–679 мс**; полный adapter **559 мс**; prod p50 **537 мс**, p95 **2 433 мс**. Delta `/events/list?version=`: **113 КБ / 67 мс**, no‑change **648 Б / 62 мс** | Номинал 15 с. Факт prematch p50 **15,0 с**, p95 **17,0 с**, success **98,5%**. Live‑путь отсутствует | Полный snapshot каждые 15 с; `listBase` игнорирует `version`; 3 хоста × 90 с timeout последовательно; нет live | 1) `/events/list?version=` + baseline + merge; 2) timeout 10–15 с + hedge/параллельные хосты; 3) live `place=live` на том же пакете | 10–50× bytes/latency; cadence 15 с→2–3 с; p95 age 17 с→3 с | Delta‑семантика недокументирована — **средний/высокий**; сложность **средняя** |
| **Polymarket** | Gamma `/events`; CLOB `POST /books`; WS `wss://ws-subscriptions-clob.polymarket.com/ws/market` | Gamma 5 страниц **25,4 МБ / 3,46 с**; Gamma filtered **0,69–2,34 МБ / 0,17–0,53 с**; CLOB `/books` 2 токена **1,28 с**; WS open **500 мс**, first book **582 мс** (82 мс после subscribe) | Номинал: prematch 15 с, live 500 мс, Gamma cache 5 с. Факт: prematch p50 **15,0 с**, p95 **17,4 с**; live p50 gap **525 мс**, p95 **3,43 с** | Gamma full 25 МБ каждые ~8 с; subscription churn; HTTP fallback 1,28 с; live gating; pipeline 4 с | 1) Gamma date filter + 30–60 с cache; 2) stable WS superset + incremental subscribe/unsubscribe; 3) maxBookAge 3–5 с, ping timeout 15 с, parallel HTTP snapshot on reconnect | Prematch p50 2,65 с→~1,2–1,8 с (Gamma-часть 3,46→0,2–0,5 с, CLOB /books остаётся ~1,3 с); bandwidth ~11 ГБ/ч→0,2–0,6 ГБ/ч; fallback gap ↓ | Официальные параметры — **низкий**; WS‑семантика — **средний**; сложность **низкая/средняя** |

---

## 3. Детали по площадкам

### 3.1 Melbet

#### 3.1.1 Текущий транспорт

`packages/backend/src/sources/melbet.ts`

- API: `https://melbet.com/cyber-api`
- Prematch: `GET /mainfeedline/web/cyber/v3/leftmenu/real?fcountry=1&gr=2258&lng=en&ref=8`
- Prematch games: `GET /mainfeedline/web/cyber/v3/gamesBySportByChamp/real?cfView=3&fcountry=1&gr=2258&lng=en&ref=8&subSport=<id>`
- Live: те же пути с `/mainfeedlive/`.
- `gr=2258` — esports group; `subSport` — дисциплина (46 = CS2, 1 = Dota 2, 2 = LoL, …).
- Браузера нет, cookie/token нет. Это те же запросы, что делает страница esports.
- `GAMES_CONCURRENCY = 4`; discovery TTL: line **5 мин**, live **30 с**, empty **5 с**, stale fallback **5 мин**.
- HTTP timeout: **15 000 мс**, один retry для timeout/сети/5xx/429; между retry `delay(300)`.
- Запросы идут через `fetchWithProxy(..., 'melbet')` → `SOURCE_PROXY_MELBET`.

#### 3.1.2 Замеры

| Тест | Результат |
|---|---|
| Direct, leftmenu line, 5 samples | **p50 86 мс**, min 54, max 397; 844 Б |
| Direct, CS2 games line, 2 samples | **95 и 226 мс**; 141 337 Б |
| Direct, полный live‑цикл (`fetchMelbetLiveQuotes`) | **530 мс**, 34 котировки |
| Direct, полный line‑цикл (`MelbetAdapter.fetchQuotes`) | **1 042 мс**, 120 котировок |
| UK/KZ proxy, leftmenu через `undici` | **20 000 мс timeout** (2 попытки) |
| UK/KZ proxy, полный live‑цикл | **30 316 мс → timeout** |
| UK/KZ proxy, leftmenu через `curl --noproxy ""` | **200 OK, 292 мс** |
| UK/KZ proxy, `api.ipify.org` через `undici` | **309–453 мс**, 3/3 успешно |
| TCP до прокси `91.147.117.53:2619` | TCP connect успешен |
| Prod prematch, 63 мин | **30 ok / 68 fail = 30,6%**; p50 1 471 мс, p95 18 921 мс, max 27 935 мс; avg period **131 с**, p50 gap 14,7 с, p95 gap **735 с**, max gap **1 082 с** |
| Prod live, 63,5 мин | **106 ok / 77 fail = 57,9%**; p50 gap **3,04 с**, p95 gap **32,8 с**, max gap **1 083 с**; avg period **36,3 с** |

Важно: `durationMs` в логах есть только у успешных циклов; 15‑секундные timeout'ы в p50/p95 длительностей не попадают. Реальная картина хуже, чем p50 1,47 с: успешных циклов всего 30,6%.

#### 3.1.3 Bottlenecks

1. **Прокси — главный.**  
   В `.env.local.cmd`:
   ```bat
   set "SOURCE_PROXY_MELBET=http://user448100:...@91.147.117.53:2619"
   ```
   С этой же машины direct отвечает за 60–500 мс, а тот же Melbet через `undici`/`ProxyAgent` — timeout 20–30 с. При этом:
   - сам прокси жив (`api.ipify.org` через него — 309–453 мс, TCP открывается);
   - `curl` через тот же прокси получает Melbet **200 за 292 мс**;
   - значит, проблема не «прокси мёртв», а специфична: Melbet + Node/undici + этот exit. Вероятные причины — TLS/HTTP fingerprint Node, политика exit‑IP или блокировка datacenter‑диапазона. Это требует отдельной диагностики, но для скорости вывод однозначен: **текущий статический proxy path хуже direct**.
   - IP `91.147.117.53` по GeoIP — **KZ**, не UK; `curl` через него иногда показывает RU IPv6. Комментарий «UK datacenter» в `.env.local.cmd` не гарантирует фактический exit.

2. **Timeout 15 с + retry = 30 с на один sub‑sport.**  
   Live‑цикл должен повторяться каждые 3 с, а один зависший запрос занимает 15 с, с retry — 30 с. При `GAMES_CONCURRENCY=4` и 11 дисциплинах три «волны» → p95 цикла 30–90 с. Это и есть p95 gap 32,8 с.

3. **11 отдельных sub‑sport запросов.**  
   API отдаёт `gamesBySportByChamp` только по одной дисциплине. Полный live‑цикл — 11 запросов; full line — те же 11. При direct это 0,5–1 с (нормально), при proxy — 11 × timeout.

4. **CDN `Cache-Control`.**  
   - live leftmenu/games: `max-age=5`;
   - line leftmenu/games: `max-age=10`.
   Поллинг live каждые 3 с **быстрее, чем CDN обновляет ответ**: часть циклов получает тот же кэш. Это не ошибка, но «пол» свежести — ~5 с live / ~10 с line. Cache‑busting (`&_t=…`) не рекомендуется: увеличит origin‑нагрузку и риск 429/403.

5. **Discovery TTL.**  
   Live leftmenu кэшируется 30 с; новая дисциплина/новый live‑рынок появляется с задержкой до 30 с. Line — до 5 мин. Leftmenu весит 306–844 Б, его можно обновлять чаще.

6. **Stale.**  
   Prematch snapshot живёт до `MAX_QUOTE_AGE_MS=180 с`; после 3 мин без успешного цикла Melbet исчезает из сравнений. Это корректно, но пользователь 3 мин видит старую цену, потом она пропадает. При p95 gap 735 с источник отсутствует большую часть времени.

#### 3.1.4 Melbet direct vs UK proxy — вывод

| Путь | Latency | Статус |
|---|---:|---|
| Direct (`undici`) | **530 мс live / 1 042 мс line** | Работает, 34/120 котировок |
| Через текущий `SOURCE_PROXY_MELBET` (`undici`) | **30 316 мс timeout** | Не работает |
| Через тот же прокси (`curl`) | **292 мс** | Работает, но это не production‑транспорт |
| Прокси до нейтрального URL (`undici`) | 309–453 мс | Прокси жив |

**Рекомендация:** сделать **direct primary**, а текущий прокси — только fallback по health‑check (403/429/timeout > N). Не держать статический proxy для Melbet. Если direct начнёт блокироваться по geo, использовать residential/TLS‑impersonating proxy или `curl`‑совместимый стек, а не текущий datacenter‑exit. Проверить фактический exit country у провайдера.

#### 3.1.5 Top‑3 ускорения Melbet

1. **Direct primary + proxy failover.**  
   Ожидаемо: 30,3 с → 0,53 с live (≈57×), 1,04 с line; success rate 30,6% → >95%; средний prematch period 131 с → ~15 с; live avg 36 с → ~3,5 с.  
   Риск: geo/anti‑bot, **средний**; сложность **низкая**.

2. **Разделить timeout'ы: live 3 с, prematch 8 с; убрать retry на live.**  
   Один timeout не должен блокировать 10 циклов. Следующий цикл сам повторит запрос. Ожидаемо: p95 live gap 32,8 с → 3–6 с; p95 prematch duration 18,9 с → ~8 с.  
   Риск: больше «пустых» циклов при нестабильной сети, **низкий**; сложность **низкая**.

3. **Discovery TTL: live 5–10 с, line 60 с; обновлять leftmenu параллельно с games.**  
   Leftmenu 306–844 Б, кэш CDN 5 с. Новая дисциплина появляется за ≤10 с вместо 30 с; line — за ≤60 с вместо 5 мин.  
   Риск: +1 запрос/5–10 с, **низкий**; сложность **низкая**.

Дополнительно: `GAMES_CONCURRENCY` можно поднять 4→6–8 **только после** direct‑фикса и только с мониторингом 429; на direct полный цикл уже 0,5–1 с, выигрыш небольшой.

#### 3.1.6 Метрики Melbet

- `melbet_fetch_duration_ms{p50,p95,max}` по line/live;
- `melbet_fetch_success_ratio`, `melbet_fail_reason{timeout,proxy,http,parse}`;
- `melbet_transport{direct|proxy}`, `melbet_proxy_country`;
- `melbet_live_gap_p95_ms`, `melbet_prematch_gap_p95_ms`;
- `melbet_snapshot_age_ms`, `melbet_cache_age_ms` (по `Age`/`Date`);
- `melbet_quotes_total`, `melbet_sub sports_answered`.

#### 3.1.7 ToS / anti‑bot

Публичные JSON‑эндпоинты без авторизации; браузер не нужен. CDN (Angie) отдаёт `Cache-Control`, значит, вендор допускает кэширование. Не делать cache‑busting, не поднимать concurrency без нужды, соблюдать 429/403, не использовать browser automation. Geo/anti‑bot могут блокировать datacenter‑прокси; direct с RU‑выхода сегодня работает.

---

### 3.2 Olimpbet

#### 3.2.1 Текущий транспорт

`packages/backend/src/sources/olimpbet.ts`

- API: `https://www.olimp.bet`
- Line: `GET /api/v4/0/line/sports-with-competitions-with-events?vids%5B%5D=112%3A`
- Live: `GET /api/v4/0/live/sports-with-competitions-with-events?vids%5B%5D=112%3A`
- `112` — Cyber sport; это полный esports‑срез, не «top» на 14 МБ.
- Браузера нет; timeout line **90 с**, live **15 с**; cadence 15 с / 500 мс.
- `eventToQuotes` фильтрует `RESULT`, `П1/Х/П2`, статистические «events» и виртуальные виды.

#### 3.2.2 Замеры

| Тест | Результат |
|---|---|
| Line `vids[]=112`, 5 samples | **p50 99 мс**, min 60, max 324; **147 327 Б** decoded, 13 168 Б gzip |
| Live `vids[]=112`, 5 samples | **p50 89 мс**, min 63, max 153; **39 990 Б** decoded, 4 882 Б gzip |
| Полный `OlimpbetAdapter.fetchQuotes` | **235 мс**, 122 котировки |
| Полный `fetchOlimpLiveQuotes` | **83 мс**, 20 котировок |
| Prod prematch, 8 ч | **1 564 ok / 162 fail = 90,6%**; p50 **460 мс**, p95 **2 846 мс**, max 8 316 мс; p50 gap **15,0 с**, p95 **28,7 с**, avg **18,9 с** |
| Prod live, 8 ч | **34 311 ok / 1 481 fail = 95,9%**; p50 gap **509 мс**, p95 **2,12 с**, avg **0,86 с** |
| `If-Modified-Since` (line) | **304**, 0 Б, 178–253 мс; `Last-Modified: Sun, 08 Nov 2026 16:56:14 GMT` |

Вывод: заявленные в старых документах «14 МБ top‑line» к текущему `vids[]=112` не относятся. Line — **147 КБ**, live — **40 КБ**. Это один из самых лёгких источников группы.

#### 3.2.3 Bottlenecks

1. **Prematch 15 с.** При p50 460 мс и 147 КБ можно безопасно перейти на 5 с; 304 делает неизменённые циклы почти бесплатными.
2. **Empty payload = ошибка.** В логах 162 `Olimpbet: the esports line payload was empty.`; adapter бросает исключение и не публикует снимок. Старый snapshot остаётся до 180 с. Это не «медленно» в network sense, но создаёт stale/false freshness.
3. **Нет conditional GET.** `Last-Modified` есть, `If-Modified-Since` возвращает 304 (проверено). Сейчас каждый цикл скачивает 147 КБ и парсит JSON, даже если line не менялся 2 часа.
4. **p95 сервера 2,8 с.** Вероятно, вариативность QRATOR/нагрузка; на p50 460 мс. Не критично.
5. **Pipeline 4 с** доминирует над live 500 мс. Дальнейшее уменьшение live‑цикла без live fast path не даст пользователю ничего.

#### 3.2.4 Top‑3 ускорения Olimpbet

1. **Prematch 15 с → 5 с + `If-Modified-Since`.**  
   Ожидаемо: p95 quote age 28,7 с → ~10 с; 304‑циклы 0 Б / ~180–250 мс; нагрузка на сеть ↓ на 60–80% при неизменной линии.  
   Риск: rate limit неизвестен, **средний**; сложность **низкая**.

2. **Пустой payload трактовать как «нет изменений» / короткий TTL, а не как ошибку.**  
   Если 200 + пустой массив — это легитимное «нет line», нужно публиковать пустой снимок или сохранять последний с явным `sourceUpdatedAt`, а не ждать 180 с. Ожидаемо: меньше ложных stale‑исчезновений.  
   Риск: можно пропустить реальное опустошение линии; **низкий**, если есть TTL и health. Сложность **низкая**.

3. **Live 500 мс оставить; 250 мс — только после live‑fast‑path.**  
   Сейчас 40 КБ / 83 мс позволяют 250 мс, но pipeline 4 с — узкое место. Если делать, то в памяти + SSE, без записи полного snapshot в SQLite каждый цикл.  
   Риск: нагрузка/БД, **низкий/средний**; сложность **средняя**.

#### 3.2.5 Метрики Olimpbet

- `olimp_fetch_ms{p50,p95}` line/live;
- `olimp_304_ratio`, `olimp_bytes_per_cycle`;
- `olimp_empty_payload_ratio`, `olimp_last_modified_age`;
- `olimp_quote_age_p50/p95`, `olimp_live_gap_p95`;
- `olimp_quotes_total`, `olimp_events_total`.

#### 3.2.6 ToS / anti‑bot

Публичный JSON, без cookie/token, браузер не нужен. `If-Modified-Since` поддерживается — это «вежливый» режим. Неизвестных rate limit'ов нет; 5 с prematch и 500 мс live выглядят умеренно. Не увеличивать live до 250 мс без наблюдения за 429/5xx.

---

### 3.3 PARI

#### 3.3.1 Текущий транспорт

`packages/backend/src/sources/pari.ts`

- API: `https://line-vk01-w.pb06e2-resources.ru`, `line-lb51-w…`, `line-lb01-w…`
- `GET /events/listBase?lang=en&scopeMarket=2300`
- Fonbet‑family packet: `sports`, `events`, `customFactors`, `eventBlocks`; full‑time result factors 921/922/923.
- Timeout **90 000 мс**; 3 хоста перебираются последовательно; `this.host` запоминает последний успешный.
- Только `place === 'line'`; live‑события отбрасываются.
- Cadence 15 с.

#### 3.3.2 Замеры

| Тест | Результат |
|---|---|
| Full `listBase`, 2 samples | **6 163 576 Б** decoded / 699 868 Б gzip; 202 и 515 мс |
| Полный `PariAdapter.fetchQuotes` | **559 мс**, 124 котировки |
| Prod prematch, 8 ч | **1 697 ok / 25 fail = 98,5%**; p50 **537 мс**, p95 **2 433 мс**, max 29 952 мс; p50 gap **15,0 с**, p95 **17,0 с**, avg **17,4 с** |
| Full `/events/list` (без version) | 6 130 605 Б / 679 мс; 6 880 events, 6 797 customFactors, 607 sports |
| Delta `/events/list?version=<packetVersion>` | **113 067 Б / 67 мс**, 24 events, 95 factors; `fromVersion` может быть старше запрошенного |
| Следующий delta с новым version | **648 Б / 62 мс**, 0 events, 0 factors |
| Первый delta в другом тесте | 366 254 Б / 110 events (version был уже устаревшим) |

Старая оценка «11–15 МБ» в `docs/HANDOVER.md` устарела: фактический full packet сейчас **6,16 МБ decoded / 0,70 МБ gzip**, но в нём **все виды спорта** (6 880 events, 607 sports), а adapter после загрузки фильтрует esports. Это ещё один аргумент за delta: полный baseline нужен редко, а дельта содержит только изменения.

#### 3.3.3 Delta cursor — ключевая находка

Пакет содержит `packetVersion` и `fromVersion`. Экспериментально подтверждено:

- `listBase` **игнорирует** `version` и всегда отдаёт полный пакет;
- `list?version=<packetVersion>` отдаёт **только изменения**:
  - 113 КБ / 67 мс / 24 events;
  - следующий запрос без изменений — **648 Б / 62 мс**;
- `fromVersion` в ответе может быть **старше** запрошенного (сервер отдаёт дельту от более старой базы); клиент должен применять всё, что пришло, и ставить курсор в **ответный `packetVersion`**, а не в запрошенный;
- версия растёт очень быстро (тысячи версий в секунду), поэтому курсор нужно использовать сразу; при отставании сервер отдаст дельту от старой базы или крупный фрагмент.

Это даёт **54× меньше байт** и **10× меньше latency** на типичном цикле. Главный риск — корректный merge: `events`/`customFactors` — это изменённые объекты, а удаления/блокировки нужно обрабатывать по `eventBlocks` и полному baseline. Нужен shadow‑режим и периодический full baseline (например, каждые 5–10 мин или после reconnect).

#### 3.3.4 Bottlenecks

1. **Full snapshot каждые 15 с.** 6,16 МБ decoded, ~0,7 МБ wire, 200–679 мс. Это не «медленно» в абсолютных числах, но 1,5 ГБ/ч и постоянная нагрузка на parse/GC.
2. **Нет cursor.** `packetVersion` уже в пакете, но adapter его не использует.
3. **3 хоста × 90 с последовательно.** Если первый хост завис, adapter может потратить до 270 с, хотя следующие хосты, возможно, живы. p95 2,4 с этого не показывает, потому что успешные циклы не включают timeout'ы.
4. **Нет live.** `parsePari` жёстко `event.place !== 'line'`; в пакете есть `liveEventInfos` (211 в замере) и live‑события. PARI live сейчас отсутствует как класс.
5. **Parse 6 МБ.** JSON.parse + обход 6 800 events/6 797 factors; на фоне 200–600 мс сети это немного, но при delta станет заметнее.

#### 3.3.5 Top‑3 ускорения PARI

1. **Перейти на `/events/list?version=<packetVersion>` + baseline + merge.**  
   Ожидаемо: 6,16 МБ → 0,1–0,4 МБ (15–50×), 679 мс → 60–100 мс (7–10×), cadence 15 с → 2–3 с, p95 quote age 17 с → 3–4 с.  
   Риск: недокументированная delta‑семантика, удаления, `fromVersion` может отставать; **средний/высокий**; сложность **средняя**.

2. **Timeout 10–15 с на хост + hedge/параллельная проверка двух хостов.**  
   Сейчас 90 с × 3. Ожидаемо: tail latency 270 с → 15–30 с; p95 при деградации хоста ↓.  
   Риск: больше запросов к хостам, **низкий**; сложность **низкая**.

3. **Добавить PARI live (`place=live`) на том же пакете/дельте.**  
   Это не «ускорение» prematch, а закрытие пробела: live‑события уже в пакете, `liveEventInfos` есть. Ожидаемо: новый live‑источник без второго транспорта; cadence 2–3 с.  
   Риск: period/status/settlement mapping, **средний**; сложность **средняя**.

#### 3.3.6 Метрики PARI

- `pari_packet_bytes`, `pari_delta_bytes`, `pari_full_vs_delta_ratio`;
- `pari_fetch_ms{p50,p95}`, `pari_parse_ms`;
- `pari_version_lag` (`packetVersion - fromVersion`), `pari_merge_errors`, `pari_full_resyncs`;
- `pari_events`, `pari_factors`, `pari_quotes`;
- `pari_host`, `pari_host_failovers`, `pari_timeout_count`.

#### 3.3.7 ToS / anti‑bot

Публичный Fonbet‑family JSON без cookie/token; браузер не нужен. Официальной документации на delta‑режим нет — это observed behavior, может измениться. Не хаммерить полным пакетом чаще 15 с; delta‑режим, наоборот, позволяет 2–3 с. Соблюдать 429/5xx, не использовать browser automation.

---

### 3.4 Polymarket

#### 3.4.1 Текущий транспорт

`packages/backend/src/sources/polymarket.ts`, `packages/backend/src/sources/polymarket-book-feed.ts`

- Gamma: `GET https://gamma-api.polymarket.com/events?closed=false&tag_id=64&order=startDate&ascending=false&limit=100&offset=…`
- CLOB books: `POST https://clob.polymarket.com/books` body `[{token_id}]`, batch 100, timeout 25 с.
- CLOB WS: `wss://ws-subscriptions-clob.polymarket.com/ws/market`
- WS config: `POLYMARKET_CLOB_WS_ENABLED=true`, ping 10 с, ping timeout 30 с, reconnect 1–30 с + jitter, `maxBookAgeMs=10 с`.
- Gamma cache: 5 с (`liveCache`); prematch — без кэша, 5 esports‑страниц.
- `ASK_LADDER_DEPTH=25`; `maxTokens=5500`.
- Live gating: `EVENT_STATUS_LIVE_GATING=true`, canonical status from Polymarket sports WS.

#### 3.4.2 Замеры

| Тест | Результат |
|---|---|
| Gamma, 5 esports‑страниц (`limit=100`) | **500 events, 25 385 024 Б, 3 456 мс** (с паузами 250 мс между страницами) |
| Gamma, `-12h..+48h`, `ascending=true` | **19 events, 688 211 Б, 367 мс** |
| Gamma, `-12h..+48h`, `ascending=false` | 19 events, 688 211 Б, 173 мс |
| Gamma, `-24h..+72h` | **47 events, 2 342 296 Б, 531 мс** |
| Gamma, `-36h..+96h` | 51 event, 2 451 976 Б, 358 мс |
| CLOB `POST /books`, 2 token | **1 284 мс**, 2 books; 59 asks, 0 bids в sample |
| CLOB WS open | **500 мс** |
| CLOB WS first `book` | **582 мс** от старта процесса, **82 мс** после subscribe; 2 167 Б; 59 asks, 0 bids |
| CLOB WS first `price_change` (конкретный CS2 map) | 6 112 мс; 5 `price_change` за 15 с |
| Prod prematch, 8 ч | **1 653 ok / 64 fail = 96,3%**; p50 **2 649 мс**, p95 **5 162 мс**, max 14 892 мс; p50 gap **15,0 с**, p95 **17,4 с**, avg **17,8 с** |
| Prod live, 8 ч | **20 665 ok / 748 fail = 96,5%**; p50 gap **525 мс**, p95 **3,43 с**, avg **1,43 с** |
| CLOB WS health (23,4 мин) | applied **896 030** (~638/с), ignored **581 012** (~414/с, 39,3%), books 1 946, subscriptions 124, reconnects 0, parseErrors 122, pings/pongs 137/137 |

#### 3.4.3 Gamma — главный bottleneck

Полный каталог 5 страниц — **25,4 МБ decoded / 3,46 с**. Live worker обновляет каталог каждые 5 с, но сам fetch занимает 3,5 с, поэтому фактически каталог обновляется раз в ~8–8,5 с. При 25 МБ на цикл это **~11 ГБ/ч** и постоянная нагрузка на JSON.parse/GC. Это не только bandwidth: пока каталог грузится, новые live‑события не попадают в wanted set, а CLOB WS не подписывается на их токены.

В открытом каталоге **>520 events**; 5×100 = 500 — жёсткий cap. Сортировка `startDate descending` сначала отдаёт ближайшие/текущие события, поэтому live‑хвост не теряется, но самые старые события могут отсутствовать. С date filter это перестаёт быть проблемой: 47 событий покрывают окно -24h..+72h.

Официальные параметры Gamma (`docs.polymarket.com/api-reference/events/list-events`) поддерживают `start_date_min` / `start_date_max`, `order`, `ascending`, `limit`. Фильтр **-12h..+48h** даёт **19 events / 688 КБ / 173–367 мс**, **-24h..+72h** — **47 events / 2,34 МБ / 531 мс**. Это в **11–37× меньше** по байтам и **7–20×** по latency.

#### 3.4.4 CLOB WS — что работает хорошо

- First `book` приходит через **82 мс** после subscribe; это отличный показатель.
- Схема соответствует официальной документации: `book`, `price_change` с `price_changes[]`, `tick_size_change`, `last_trade_price`.
- `price_change` содержит `asset_id` на каждом изменении; feed корректно применяет `size` как новое aggregate value, `size=0` удаляет уровень.
- Нет sequence numbers/replay: после reconnect старый стакан нельзя использовать; `awaitingSnapshot` это обеспечивает. Это правильное решение.
- В production 0 reconnect за последние 23 мин; ранее в логе было 2 reconnect за ~30 мин — логика восстановления работает.

#### 3.4.5 CLOB WS — что можно улучшить

1. **Subscription churn.**  
   `setAssets` каждый цикл заменяет набор токенов; `subscriptionsSent` = 124 за 23 мин (~1 каждые 11 с). Новые токены попадают в `awaitingSnapshot`, их дельты игнорируются (39% `priceChangesIgnored`), а отсутствующие/просроченные книги идут в HTTP fallback (1,28 с).  
   Рекомендация: держать **stable superset** (live + ближайшие 30–60 мин + TTL 60 с) и использовать incremental `{"assets_ids":[...],"operation":"subscribe"}` / `"unsubscribe"`, как описано в docs. Это уменьшит snapshot churn и fallback.

2. **`maxBookAgeMs=10 с`.**  
   `receivedAtMs` обновляется только на delta. Тихий рынок без изменений через 10 с становится «stale» → HTTP `/books` **на каждом следующем цикле** (до 2 запросов/с на токен), хотя цена не менялась. Для live это добавляет 1,28 с latency и лишнюю нагрузку на ровном месте.  
   Рекомендация: разделить TTL: live/активные 3–5 с, тихие/prematch 30–60 с; либо считать «нет изменений» валидным, пока WS connected и heartbeat свежий, а возраст показывать в `sourceUpdatedAt`.

3. **Reconnect/stale.**  
   `pingTimeoutMs=30 с` — до 30 с без данных; для live лучше 15 с. При reconnect нужен параллельный HTTP snapshot, чтобы не ждать первый WS `book` (сейчас fallback идёт только со следующего цикла).

4. **Parse errors.**  
   122 за 23 мин (~0,09/с) — немного, но это может быть смена схемы/битые кадры. Нужно логировать первые 200 символов и тип; сейчас только счётчик.

5. **Gamma cache/TTL.**  
   `liveCache` 5 с, но fetch 3,5 с; эффективный TTL ~8 с. После фильтра fetch 0,2–0,5 с, можно оставить 5 с или уменьшить до 2–3 с. Prematch лучше кэшировать каталог 30–60 с, а книги обновлять каждый цикл.

6. **Live gating.**  
   Даже при живом CLOB WS рынок становится eligible только после того, как sports WS отдал статус `running`. Задержка статуса + Gamma cache (~8 с) + pipeline (~4 с) — это отдельный путь задержки появления нового live‑рынка, не связанный со стаканом. `EVENT_STATUS_MAX_AGE_MS=600000` очень велик; стоит мониторить `status_age` и время от старта матча до первого quote.

#### 3.4.6 Contract books / stale

- `book` и `/books` возвращают полный ladder; adapter сохраняет все уровни, затем `askLadder()` сортирует и обрезает до 25. `askDepthCapped=true`, если levels ≥25.
- В sample: 59 asks, 0 bids для YES‑токена; это нормально для одностороннего стакана.
- `sourceUpdatedAt` берётся из `book.timestamp`, если он числовой; иначе `undefined`. Возраст книги считается по `receivedAtMs`, а не по venue timestamp. Для freshness лучше использовать `min(receivedAt, sourceTimestamp + skew)`.
- `getFreshBook` требует `health.connected`; при reconnect все книги недоступны, даже если в кэше есть недавние. Это безопасно, но добавляет 1–2 с gap; HTTP fallback смягчает.

#### 3.4.7 Top‑3 ускорения Polymarket

1. **Gamma: date filter + catalogue cache 30–60 с.**  
   Ожидаемо: 25,4 МБ / 3,46 с → 0,7–2,3 МБ / 0,17–0,53 с (11–37× bytes, 7–20× latency); prematch p50 2,65 с → ~1,2–1,8 с (CLOB `/books` остаётся ~1,3 с); bandwidth ~11 ГБ/ч → 0,2–0,6 ГБ/ч.  
   Риск: официальные параметры, **низкий**; сложность **низкая**.

2. **Stable WS superset + incremental subscribe/unsubscribe.**  
   Ожидаемо: `subscriptionsSent` ↓, ignored deltas 39% → <10%, HTTP fallback <5%, fewer snapshot gaps; first quote after new event ≤1–2 с.  
   Риск: нужно аккуратно удалять токены по TTL, **низкий/средний**; сложность **средняя**.

3. **WS tune: maxBookAge 3–5 с live, ping timeout 15 с, parallel HTTP snapshot on reconnect.**  
   Ожидаемо: reconnect gap 30 с → ~15 с; quiet‑book fallback реже/осмысленнее; p95 live gap 3,4 с → ~1–2 с.  
   Риск: больше HTTP fallback при неверном TTL, **низкий/средний**; сложность **низкая**.

#### 3.4.8 Метрики Polymarket

- `gamma_bytes`, `gamma_fetch_ms`, `gamma_events`, `gamma_cache_hit`, `gamma_pages`;
- `clob_ws_state`, `clob_ws_first_book_ms`, `clob_ws_reconnects`, `clob_ws_last_message_age`;
- `clob_ws_applied`, `clob_ws_ignored`, `clob_ws_ignore_ratio`, `clob_ws_parse_errors`;
- `clob_http_books_ms`, `clob_http_fallback_ratio`, `clob_http_tokens`;
- `poly_quote_age_p50/p95`, `poly_live_gap_p95`, `poly_prematch_fetch_ms`.

#### 3.4.9 ToS / anti‑bot

Официальные публичные Gamma/CLOB API; market WS — без auth, heartbeat `PING` каждые 10 с; sports WS — server `ping` каждые 5 с, ответ `pong` в течение 10 с. Соблюдать heartbeat и не открывать лишние сокеты. Sports data в docs помечены как informational only; для gating это надо учитывать. Gamma `Cache-Control: public, max-age=300` — вендор допускает кэш; не делать cache‑busting.

---

## 4. Сквозная свежесть: где реально теряется время

### 4.1 Pipeline

Из логов за 8 ч:

- `run complete`: **6 707** запусков;
- интервал p50 **4 038 мс**, p95 **5 197 мс**;
- duration p50 **3 065 мс**, p95 **4 018 мс**;
- phase timings: engine **2 574–2 704 мс**, normalize 6–7 мс, match 40–45 мс.

То есть даже при source latency 0,5 с пользователь видит обновление через **~4–5 с**. Для live это главный ограничитель. Ускорение Melbet/Olimp/PARI/Polymarket ниже 3 с **не будет видно в UI**, пока engine не получит live fast path.

### 4.2 TTL и stale

| Слой | TTL | Последствие |
|---|---:|---|
| Prematch snapshot | 180 с (`MAX_QUOTE_AGE_MS`, default) | До 3 мин можно показывать старую цену; после — источник исчезает |
| Live snapshot | 15 с (`LIVE_SNAPSHOT_MAX_AGE_MS`) | Один timeout 30 с → live‑источник исчезает |
| Live quote | 10 с (`MAX_LIVE_QUOTE_AGE_MS`) | После 10 с цена не используется |
| Live leg skew | 10 с (`MAX_LIVE_LEG_SKEW_MS`) | Ноги старше 10 с не сравниваются |
| Polymarket WS book | 10 с (`maxBookAgeMs`) | Тихая книга → HTTP fallback |
| Melbet CDN | 5 с live / 10 с line | «Пол» свежести на уровне CDN |

### 4.3 End-to-end оценка

| Площадка | Source p50 | Source p95 | + pipeline p50 | Итог p50 | Итог p95 |
|---|---:|---:|---:|---:|---:|
| Melbet prematch | 15 с (nominal) / 131 с (avg) | 735 с | 4 с | ~19 с (при успехе) / ~135 с | ~739 с |
| Melbet live | 3,0 с | 32,8 с | 4 с | ~7 с | ~37 с |
| Olimpbet prematch | 15,0 с | 28,7 с | 4 с | ~19 с | ~33 с |
| Olimpbet live | 0,51 с | 2,12 с | 4 с | ~4,5 с | ~6,1 с |
| PARI prematch | 15,0 с | 17,0 с | 4 с | ~19 с | ~21 с |
| Polymarket prematch | 15,0 с | 17,4 с | 4 с | ~19 с | ~21 с |
| Polymarket live | 0,53 с | 3,43 с | 4 с | ~4,5 с | ~7,4 с |

**Вывод:** для prematch все здоровые источники находятся в одном классе ~19 с из‑за cadence 15 с + pipeline 4 с. Для live Olimp/Poly ~4,5–7,4 с, и это ограничено pipeline. Melbet live ~7–37 с из‑за proxy/timeout.

### 4.4 Freshness semantics

`engine/freshness.ts` считает возраст по `observedAt` (когда **мы** наблюдали), а не по `sourceUpdatedAt` (когда цена изменилась на площадке). Это значит:

- Melbet CDN может отдать ответ с `max-age=5/10`, а `observedAt` будет «сейчас»;
- Olimp 304 переиспользует тело, но если обновить `observedAt`, цена будет выглядеть свежей, хотя `Last-Modified` старый;
- Polymarket WS `book.timestamp` может быть старше `receivedAt` на seconds;
- PARI `packetVersion` не даёт wall‑clock времени.

Рекомендация: для каждого источника писать `sourceUpdatedAt`, где он есть (Melbet `updateTs`, Polymarket `book.timestamp`, Olimp `Last-Modified`, PARI — время пакета/`packetVersion`), и считать freshness по `max(observedAt, sourceUpdatedAt)` с явным skew. Иначе «свежесть» — это свежесть нашего запроса, а не цены.

---

## 5. Матрица методов из индустрии

| Метод | Что даёт | Где применим | Ожидаемый эффект | Риск / сложность |
|---|---|---|---|---|
| **Persistent HTTP/1.1 keep-alive** | Убирает DNS/TCP/TLS на каждый цикл | Уже включён в `http.ts`: 120 с idle, 600 с max, 12 connections | Первый запрос 300–500 мс → 60–100 мс | Уже сделано; **низкий** |
| **HTTP/2 multiplexing** | Параллельные запросы в одном соединении, без head‑of‑line на уровне соединений | Melbet 11 sub‑sport, Gamma 5 страниц; проверить ALPN | Потенциально −30–50% на параллельных пачках | Требует проверки поддержки; **низкий/средний** |
| **Delta/version cursor** | Вместо full snapshot — только изменения | PARI `/events/list?version=`; Polymarket WS уже delta | PARI 6,16 МБ→0,1 МБ, 679→67 мс | Merge/удаления; **средний/высокий** |
| **WS push** | Сервер сам присылает изменения | Polymarket CLOB WS; sports WS для gating | First book 82 мс после subscribe; deltas 638/с | Reconnect/no replay; **средний** |
| **SSE** | Push в UI без polling | Уже есть `/api/stream`; нужен incremental payload | Убирает 4 с pipeline? Нет, только доставку | Не решает engine; **низкий** |
| **Compression** | Меньше байт по сети | Уже gzip/br у всех: Melbet br, Olimp gzip, PARI gzip, Gamma gzip | PARI 6,16 МБ→0,70 МБ wire; Olimp 147→13 КБ | Уже сделано; **низкий** |
| **Conditional GET / 304** | Не скачивать неизменённое | Olimp `If-Modified-Since` (подтверждено 304); Melbet нет ETag/Last-Modified; PARI no-cache | Olimp 0 Б / 180–250 мс на 304 | **Низкий** |
| **Local TTL / catalogue cache** | Не дублировать discovery | Polymarket Gamma 5 страниц каждые 15 с; Melbet leftmenu; Olimp line | Gamma 25 МБ→0,7–2,3 МБ; Melbet discovery 30 с/5 мин | **Низкий** |
| **Incremental updates** | Не пересобирать весь state | PARI delta; Polymarket price_change; CLOB incremental subscribe | Меньше parse/GC; ниже latency | **Средний** |
| **Subscriptions** | Подписка на нужные токены | Polymarket `operation: subscribe/unsubscribe`; stable superset | Меньше churn/snapshot; ignored 39%→<10% | **Низкий/средний** |
| **Connection warmup** | Прогреть DNS/TCP/TLS до первого цикла | Все HTTP‑источники; особенно Melbet/Olimp/PARI | Экономия 200–400 мс на старте | **Низкий** |
| **Parallel fetch** | Не ждать последовательно | Melbet sub‑sports; Gamma pages; PARI hosts | Melbet direct уже 0,5–1 с; Gamma 3,46 с можно ↓ | Rate limit; **средний** |
| **Avoid duplicate discovery** | Один каталог на N циклов | Polymarket Gamma; Melbet leftmenu | Главный выигрыш Polymarket | **Низкий** |
| **Reconnect/backoff + jitter** | Быстро восстановиться, не штормить | Polymarket WS уже 1–30 с + jitter; добавить 429/5xx backoff | Reconnect gap ↓, меньше 429 | **Низкий** |
| **Clock sync / NTP** | Корректно считать age/skew | Все; особенно WS timestamp vs receivedAt | Меньше ложных stale/fresh | **Низкий** |
| **Browser automation** | Обход анти‑бота | Не нужен ни для одной из четырёх | Хуже: +1–5 с, память, anti‑bot | **Высокий**; не применять |

---

## 6. План внедрения

### P0 — сегодня, без изменения кода (конфиг/эксплуатация)

1. **Melbet: убрать статический `SOURCE_PROXY_MELBET` из основного пути.**  
   Сделать direct primary; прокси — только fallback по health. Проверить 10–15 мин: success rate >95%, p95 live gap <6 с.
2. **Melbet: live timeout 3 с, prematch 8 с; retry только на prematch.**  
   Это изменение кода, но маленькое и локальное; можно выпустить вместе с P0 proxy.
3. **Мониторинг:** добавить в лог `transport=direct|proxy` и причину ошибки; сейчас `fetch failed` без деталей.

### P1 — 1–2 дня

4. **Polymarket: Gamma date filter + cache 30–60 с.**  
   `start_date_min = now-24h`, `start_date_max = now+72h`, `order=startDate`, `ascending=true`, `limit=100`. Ожидаемо 25,4 МБ → 2,3 МБ, 3,46 с → 0,53 с.
5. **Olimpbet: prematch 5 с + `If-Modified-Since`.**  
   Проверить 304 ratio и 429; откат на 10 с при проблемах.
6. **PARI: shadow‑режим delta cursor.**  
   Вести full baseline + `version`; сравнивать delta‑state с full раз в 5 мин; только после нулевых расхождений включать основной путь.

### P2 — неделя

7. **Polymarket: stable WS superset + incremental subscribe/unsubscribe.**
8. **Melbet: discovery TTL 5–10 с live / 60 с line; concurrency 6 после direct‑фикса.**
9. **PARI: live `place=live`; host timeout 10–15 с + hedge.**
10. **Live fast path в pipeline:** отдельный engine для 20–50 live events, чтобы не гонять 1 230 котировок каждые 4 с; цель — <500 мс на live‑обновление. Это вне source‑аудита, но без него source‑ускорения не видны.

---

## 7. Метрики и acceptance criteria

| Площадка | Метрика | Цель |
|---|---|---|
| Melbet | fetch p50 / p95 | <1,5 с / <3 с (direct) |
| Melbet | success rate | >95% |
| Melbet | live gap p95 | <6 с |
| Melbet | proxy fallback rate | <5% |
| Olimpbet | prematch fetch p95 | <1 с |
| Olimpbet | 304 ratio | >50% |
| Olimpbet | empty payload ratio | <1% |
| Olimpbet | quote age p95 | <10 с prematch, <2 с live |
| PARI | delta fetch p95 | <200 мс |
| PARI | bytes/cycle | <200 КБ |
| PARI | version lag | <5 с |
| PARI | merge errors | 0 |
| Polymarket | Gamma bytes / fetch | <2,5 МБ / <700 мс |
| Polymarket | prematch p50 | <1 с |
| Polymarket | WS first book | <1 с |
| Polymarket | WS reconnect | <2 с |
| Polymarket | HTTP fallback ratio | <5% |
| Polymarket | ignored delta ratio | <10% |
| Polymarket | parse errors | <0,1% |
| End-to-end | pipeline p95 | <1 с (live fast path) |
| End-to-end | SSE lag p95 | <1 с |
| End-to-end | quote age p95 | <5 с prematch, <2 с live |

---

## 8. Источники

### Официальные / первичные

- Polymarket, real-time market stream (WS schema, heartbeat, subscribe/unsubscribe, `initial_dump`):  
  https://docs.polymarket.com/developers/CLOB/websocket/market-channel
- Polymarket, Gamma `GET /events` (официальные `start_date_min`, `start_date_max`, `order`, `ascending`, `limit`):  
  https://docs.polymarket.com/api-reference/events/list-events
- Polymarket docs index:  
  https://docs.polymarket.com/llms.txt
- RFC 9110, HTTP semantics (conditional requests, 304):  
  https://www.rfc-editor.org/rfc/rfc9110.html

### Индустрия / веб‑платформа

- MDN, HTTP conditional requests (`If-Modified-Since`, `If-None-Match`, 304):  
  https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Conditional_requests
- MDN, Compression in HTTP (gzip/br, `Accept-Encoding`, `Content-Encoding`):  
  https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Compression
- MDN, `Cache-Control`:  
  https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control
- Cloudflare, HTTP/2 (multiplexing, lower latency):  
  https://developers.cloudflare.com/speed/optimization/protocol/http2/
- MDN, WebSocket API (events, backpressure):  
  https://developer.mozilla.org/en-US/docs/Web/API/WebSocket
- MDN, Using server-sent events:  
  https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events
- AWS Builders' Library, Timeouts, retries and backoff with jitter:  
  https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/

### Наблюдаемые endpoints (официальной документации нет)

- Melbet: `https://melbet.com/cyber-api/mainfeedline|mainfeedlive/web/cyber/v3/leftmenu/real`, `…/gamesBySportByChamp/real`
- Olimpbet: `https://www.olimp.bet/api/v4/0/line|live/sports-with-competitions-with-events?vids[]=112:`
- PARI: `https://line-vk01-w.pb06e2-resources.ru/events/listBase?lang=en&scopeMarket=2300`, delta `…/events/list?…&version=<packetVersion>`

---

## 9. Приложение: как воспроизвести

Все проверки — read-only, без записи в БД и без изменения production.

1. **Логи:** разобрать `logs/backend.log`, фильтр `message`:
   - `<source>: accepted` → `extra.durationMs`;
   - `<source>: fetch failed; snapshot not refreshed` → fail;
   - `<source> live: accepted` / `live: read failed`.
2. **Melbet direct:** `node --import tsx --input-type=module` + `fetchMelbetLiveQuotes(new Date())` / `new MelbetAdapter().fetchQuotes(new Date())` без `SOURCE_PROXY_MELBET`.
3. **Melbet proxy:** то же с `SOURCE_PROXY_MELBET=http://…@91.147.117.53:2619`.
4. **Olimpbet:** `fetchOlimpLiveQuotes` и `new OlimpbetAdapter().fetchQuotes`; отдельно `GET` с `If-Modified-Since`.
5. **PARI:** `new PariAdapter().fetchQuotes`; отдельно `/events/list?version=<packetVersion>`.
6. **Polymarket:** Gamma 5 страниц; Gamma с `start_date_min/max`; `POST /books` на 2 token; WS subscribe и замер первого `book`.

### Ключевые файлы

- `packages/backend/src/sources/melbet.ts`
- `packages/backend/src/sources/olimpbet.ts`
- `packages/backend/src/sources/pari.ts`
- `packages/backend/src/sources/polymarket.ts`
- `packages/backend/src/sources/polymarket-book-feed.ts`
- `packages/backend/src/sources/http.ts`
- `packages/backend/src/collectors/live-worker.ts`
- `packages/backend/src/collectors/worker.ts`
- `packages/backend/src/config.ts`
- `start.cmd`, `.env.local.cmd`

---

**Итог:** самый большой и дешёвый выигрыш группы — **Melbet direct вместо текущего прокси** (30 с → 0,5 с, доступность 30% → 95%+). Самый большой структурный выигрыш — **Polymarket Gamma date filter** (25 МБ → 0,7–2,3 МБ) и **PARI delta cursor** (6,16 МБ → 0,1 МБ). Olimpbet уже быстрый; ему достаточно 5 с prematch + conditional GET. Но пользовательская свежесть всё равно упрётся в **pipeline ~4 с**, пока не появится live fast path.
