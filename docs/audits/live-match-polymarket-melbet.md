# Аудит live-сопоставления Polymarket ↔ Melbet

- **Дата:** 2026-11-09
- **Окно аудита:** 11:55–12:54 UTC (12:55–13:54 local, GMT+1)
- **Режим:** read-only. Production-код, `start.cmd`, БД и сервисы не изменялись; commit/reset/clean не выполнялись.
- **Источники:** SQLite `packages/backend/data/project756.db` (`live_snapshots`, `odds_quotes`, `odds_quote_history`, `canonical_event*`, `events`, `arbitrage_*`, `processing_runs`), `logs/backend.log`, read-only replay текущих snapshots. `GET /api/health` доступен; `/api/sources`, `/api/collectors/live`, `/api/arbitrage` требуют auth (401) и не использовались.
- **Сэмплирование:** `live_snapshots` 1 Гц, 893 сэмпла, 12:11:41–12:26:41 UTC; плюс точечные snapshot/replay в 12:27, 12:41, 12:53 UTC.
- **Ограничение:** в ходе окна другой агент перезапустил backend (12:37 UTC) и менял `collectors/live-worker.ts` (mtime 13:14 local). Номера строк — по состоянию файлов на момент отчёта.

## 1. Verdict

**Сопоставление событий и рынков в проверенных live-парах Polymarket ↔ Melbet — в основном корректное на уровне участников, времени, family и home/away. Live-контур в целом — нет: свежесть, время старта и публикация содержат ошибки, способные дать ложноположительные live-«арбитражи».**

Что проверено и не подтвердилось как ошибка:

- Нет пары **`map_winner` ↔ `match_winner`**: ключ группы включает `marketType` и `line`/`mapNumber` (`engine/arbitrage.ts:268-334`, `742-747`).
- Нет пары **map 2 ↔ map 3**: `mapNumber` входит в ключ. На PR–Nemiga BetBy держит `Map 3 Winner` (1.45/2.70), Polymarket — `Map 2 Winner` (0.001); в одном цикле обе котировки принадлежат `evt-d9db...`, но в разные группы и не сравниваются.
- Нет **инверсии home/away** в 4 текущих live-парах: Polymarket и Melbet перечисляют команды в одном порядке. Защита от инверсии есть в `matching/eventMatcher.ts:508-518` и `pipeline.ts:491-513`.
- Нет ошибки **timezone**: Melbet `startTs`/`updateTs` — epoch seconds → UTC (`melbet.ts:189-194,282,312`); Polymarket `2026-11-09 10:00:00+00` в Node 24 парсится как `10:00Z`. Проверено: `Date.parse` → `2026-11-09T10:00:00.000Z`.
- Нет пары **Polymarket map 2 ↔ Melbet**: Melbet отдаёт только `Match Winner (1X2)`, map-рынков у него нет.

Что подтвердилось как проблема:

1. **Задержка 3–4+ секунды находится в pipeline, а не в источниках.** Фаза, помеченная `engine`, включает `syncCanonicalRegistry` (запись canonical registry) + `runEngine`. По production-логам `engine` p50 = **3 527 мс**, p95 = **4 186 мс** (5 193 цикла). Независимый аудит `docs/audits/live-match-duel-polymarket.md` изолировал: `syncCanonicalRegistry` — **4.9–5.9 с**, `runEngine` — **0.18–0.28 с**. Наш offline replay текущих snapshots: `runEngine` — **0.26 с**. То есть основной вклад — registry sync в hot path, а не расчёт арбитража.
2. **`sourceUpdatedAt` не участвует в freshness.** Engine проверяет только `observedAt` = `snapshot.capturedAt`. Пример: Melbet `Power Rangers–Nemiga` home 1.42 с `updateTs=12:04:14` использовался в 12:26–12:35 (22–31 минута) как свежий; engine выдал `arb-13de...` с gross **7.0–9.4%**, net **6.0–8.4%**. После обновления Melbet до 1.336 в 12:41 ложный «арб» исчез.
3. **Melbet snapshot был stale 15 минут:** `captured_at` 12:04:22 → 12:19:28; в 509 из 893 сэмплов age >15 с, p50 age = **456 с**. Причина — proxy/direct timeout (`ETIMEDOUT`, `The operation was aborted`) и последовательные 32-секундные direct-попытки.
4. **Polymarket Map 2 остаётся `open` в live snapshot после фактического определения карты:** ask 0.001, `sourceUpdatedAt` 12:04:14 при наблюдении в 12:26; `conditionalMap` выставляется только для map 3+ (`polymarket.ts:845-854`), поэтому map 2 не отсекается. На PR–Nemiga BetBy уже убрал map 2; на других событиях (например BakS–Leo) map 2 ещё есть, поэтому при совпадении такая пара возможна.
5. **Canonical registry раздвоен и нестабилен:** на один матч 4–11+ `canonical_event`. Status пишется в `polymarket:<gameId>` с `scheduled_start_at` = дата листинга (ошибка 10–34 ч), а matcher — в `evt-*`; `canonical_event_id` в `odds_quotes` меняется между циклами.
6. **`hasTimeSkew` — только флаг для Telegram, не фильтр:** `engine/arbitrage.ts:1045,1446,1818`; `monitoring/telegram.ts:110-116`; public UI/SSE получают строки с `hasTimeSkew=true`. `oldestLegAgeSeconds` и skew считаются по `observedAt`, а не по `sourceUpdatedAt`.

**Итог:** event/market matching — корректный; freshness/publish path — нет. Live-строки с высоким ROI в этом окне нельзя считать исполнимой вилкой без проверки возраста Melbet и статуса карты.

## 2. Собранные данные

| Показатель | Значение |
|---|---:|
| `live_snapshots` (источников) | 15 |
| Polymarket live events / quotes (12:41 UTC) | 7 / 28 |
| Melbet live events / quotes (12:41 UTC) | 14 / 30 |
| Пересечение title Polymarket/Melbet за 15 мин (БД) | 36 событий |
| Одновременное live-пересечение (12:41 UTC) | 4 события |
| Сэмплов `live_snapshots` (1 Гц) | 893 |
| Polymarket snapshot age p50 / p95 / max | 985 / 3 979 / 9 618 мс |
| Polymarket accepted gap p50 / p95 / max (лог) | 557 / 2 821 / 10 043 мс |
| Melbet snapshot age p50 / p95 / max | 456 130 / 861 348 / 905 706 мс |
| Melbet `sourceUpdatedAt` age p50 / p95 / max (12:39, healthy) | 1 634 / 3 634 / 3 634 мс |
| Melbet stale >15 с | 509 / 893 сэмплов (57%) |
| `engine` p50 / p95 / max (5 193 цикла) | 3 527 / 4 186 / 7 000 мс |
| `run complete` duration | ~3.9–6.0 с |
| Offline replay `runEngine` (текущие snapshots) | 0.26 с |

Важно: 36 «пересечений» — это все пары title в БД за окно, включая prematch/future Melbet. Реальных одновременных live-пересечений — 4; ещё одно (Froglings–Synapse) было live до ~12:13, но Melbet в это время был в 15-минутном stale-окне.

## 3. Live-пары Polymarket ↔ Melbet

### 3.1. Текущие одновременные live-пары (12:41 UTC)

| Событие | Polymarket start | Melbet start | Polymarket markets | Melbet markets | canonicalEventId (доминирующий) | Комментарий |
|---|---|---|---:|---|---|---|
| Xipto Esports–HULIGANI | 10:00Z | 10:00Z | Map 2 Winner, Match Winner (12) | Match Winner (1X2) | `evt-7763582b5dcdcf7b` (также `evt-ab298...`, `evt-342...`) | family совпадает; Melbet map-рынков нет; ID нестабилен |
| Power Rangers–Nemiga Gaming | 10:00Z | 10:00Z | Match Winner (12), Map 2 Winner | Match Winner (1X2) | `evt-d9db3e23e20acb57` | корректная пара match winner; Melbet 1.42 был 22 мин stale в 12:26; BetBy map3 vs Poly map2 корректно разделены |
| PlayTime–potn9ki | **10:10Z** | **10:00Z** | Map 2 Winner, Match Winner (12) | Match Winner (1X2) | `evt-1c6b01645dfbadec` | старт расходится на 10 мин; всё ещё внутри 15-мин gate; текущая live-пара назначена в один cluster |
| BakS eSports–Leo Team | 12:00Z | 12:00Z | Match Winner (12), Map 1/2 Winner | Match Winner (1X2) | `evt-408d7e65e506ef81` | текущая пара 3.9% gross, source age ~2–4 с; требует ручной проверки, но не stale |

### 3.2. Froglings–Team Synapse (map 2)

| Поле | Polymarket | Melbet |
|---|---|---|
| title | Froglings vs Team Synapse | Froglings - Team Synapse |
| startTime | `2026-11-09 10:00:00+00` → 10:00Z | `2026-11-09T10:00:00.000Z` |
| markets | Map 1 Winner, Map 2 Winner, Match Winner (12) | Match Winner (1X2) |
| canonicalEventId | `evt-ef4c29f33090921b` | `evt-ef4c29f33090921b` (alias `melbet_769410305`) |
| status | live до 12:13:33; затем `finished`, score 2-0 Bo3 | последняя live-котировка 11:54Z; в 12:04–12:19 snapshot stale |
| map 2 | ask 0.001 (away), `sourceUpdatedAt` 12:04:14, `conditionalMap=false` | map-рынков нет |

**Вывод по map 2:** неправильной пары «map 2 Polymarket ↔ map 3 BetBy/Melbet» нет: у Melbet map-рынков нет, у BetBy `mapNumber=3`, engine группирует по `line`. Но сама Polymarket `Map 2 Winner` остаётся open/live с ценой 0.001 и 22-минутным `sourceUpdatedAt`; это lifecycle-риск, если у другой книги появится map 2.

### 3.3. Бывшая live-пара, где Melbet выпал

`Froglings–Team Synapse` был live-пересечением до ~12:13. В 12:04–12:19 Melbet не публиковал свежий snapshot (15 мин), поэтому пары не было; Polymarket в это время жил с Map 2/Match Winner. `arb-364d60...` (12:04:16) был построен Polymarket + букмекер с 1.04 (BetBoom), не Melbet (у Melbet 1.045/8.95 дали бы другой ROI).

## 4. Timestamp chain: где теряются 3–4 секунды

### 4.1. Пример Power Rangers–Nemiga, 12:26–12:27 UTC

| Этап | Polymarket | Melbet |
|---|---|---|
| `sourceUpdatedAt` (book/updateTs) | 12:26:45.612 | **12:04:14.000** (22 мин 31 с) |
| `live_snapshots.captured_at` | 12:26:45.739 | 12:26:45.797 |
| `pipeline` cycle `startedAt` | 12:26:46.667 | 12:26:46.667 |
| `finishedAt` / `engine` bucket | 12:26:50.759 / 4 092 мс | 12:26:50.759 |
| UI/SSE после `emit()` | ~12:26:50.8 | ~12:26:50.8 |
| Итог source→UI | **~5.2 с** | **~22 мин 36 с** (по source update) |

В 12:27 engine выдал `arb-13de1dcafead0f6a`: Polymarket away 0.21–0.22 + Melbet home 1.42, gross **8.2–9.4%**, net 7.2%. `hasTimeSkew=false`, `oldestLegAgeSeconds≈5.7`, потому что оба `observedAt` — 12:27. `sourceUpdatedAt` Melbet (12:04:14) не проверялся. В 12:41 Melbet обновился до 1.336, и «арб» исчез.

### 4.2. Где именно 3–4 секунды

1. **`pipeline.ts:526-533`** — `syncCanonicalRegistry(...)` выполняется между `mark('match')` и `runEngine`.
2. **`pipeline.ts:572-581`** — `runEngine(...)`, затем `mark('engine')`. Поэтому в лог `engine` попадает и registry sync, и сам engine.
3. **`pipeline.ts:576`** — `now: startedAt`: freshness оценивается на старте цикла, а не на момент публикации.
4. **`pipeline.ts:750-757`** — `log('run complete')` и `emit()` только после engine/history/persist.
5. **Следствие:** snapshot, принятый в 12:26:45, публикуется в UI в ~12:26:50.8; quote, которому на старте было 9 с, к UI имеет ~13 с, но всё ещё проходит `MAX_LIVE_QUOTE_AGE_MS=10000`.
6. **Polymarket `/books` fallback** добавляет вариативность: p95 accepted gap 2.8 с, max 10 с; snapshot age p95 3.98 с. CLOB WS при этом часто `cachedBooks:0/freshBooks:0` (health logs 12:02–12:13), `reconnects=371`; адаптер идёт в HTTP `/books` (`polymarket.ts:1133-1185`).

**Точка потери:** `syncCanonicalRegistry` (canonical registry writes) + `runEngine` в одном синхронном цикле; не источники и не SSE. Это же подтверждает независимый аудит `docs/audits/live-match-duel-polymarket.md` §5.1: sync — 4.9–5.9 с, runEngine — 0.18–0.28 с.

## 5. Проблемы

### P0

| # | Проблема | Файл/строки | Влияние |
|---|---|---|---|
| P0-1 | `syncCanonicalRegistry` в hot path, ~750 autocommit SELECT/INSERT/UPDATE за цикл; входит в `engine` bucket | `pipeline.ts:526-533`, `572-581`; `status/canonicalRegistry.ts:139,206-238,350-380` | 3.5–5+ с задержка каждой live-публикации; UI/SSE отстаёт на 4–5 с |
| P0-2 | freshness игнорирует `sourceUpdatedAt` | `engine/freshness.ts:20-21,40-58`; `normalize.ts:350-351`; `pipeline.ts:465-468`; `melbet.ts:312`; `polymarket.ts:812-813` | 22–31-минутный Melbet 1.42 проходит как свежий → ложный 8–9% live-арб |
| P0-3 | Melbet live worker блокируется на 32-секундных direct timeout и делает до двух попыток; snapshot на 15 минут stale | `melbet.ts:74-81,609-617,775-810`; `live-worker.ts:579-594` (serial `runJsonLive`); `start.cmd:126` | 15-мин отсутствие Melbet в live; p50 age 456 с; пары теряются |
| P0-4 | `MAX_LIVE_LEG_SKEW` не фильтрует public live rows; `hasTimeSkew` только Telegram | `engine/arbitrage.ts:1045,1446,1818`; `monitoring/telegram.ts:110-116`; `pipeline.ts:750-757` | строки со skew >10 с видны в UI/SSE; freshness gate не соответствует заявленному |
| P0-5 | canonical registry: нестабильные ID, дубли, status в отдельном `polymarket:<gameId>` | `matching/eventMatcher.ts:544-555`; `status/canonicalRegistry.ts:216-227,350-380`; `status/polymarketSportsApply.ts:47` | один матч = 4–11 canonical_event; pins/history/status ломаются; `odds_quotes.canonical_event_id` мигает |
| P0-6 | `scheduled_start_at` Polymarket status = дата листинга, не старт матча | `status/gammaCatalog.ts:154` | ошибки 10–34 ч: Froglings 22:29Z vs 10:00Z; BakS 01:45Z vs 12:00Z; PR–Nemiga 22:29Z vs 10:00Z |

### P1

| # | Проблема | Файл/строки | Влияние |
|---|---|---|---|
| P1-1 | Polymarket map 2 остаётся open/live после фактического определения карты; conditional только для 3+ | `polymarket.ts:845-854`; `engine/interpreters.ts:55-60`; `engine/arbitrage.ts:279-289` | map2 ask 0.001 + 22 мин source age; ложная пара, если у книги есть map2 |
| P1-2 | CLOB WS cache почти всегда пуст; HTTP `/books` fallback | `sources/polymarket-book-feed.ts:387-400,727-747`; `polymarket.ts:1133-1185`; health logs | p95 snapshot 4 с; reconnect 371; HTTP-запрос на каждый цикл |
| P1-3 | Source health обновляется только по prematch snapshot; live-only успех не учитывается | `pipeline.ts:255-273`; `pipeline.ts:780-796` | Melbet live pair может не попасть в Telegram; `/api/sources` показывает degraded при свежем live snapshot |
| P1-4 | `now=startedAt` для freshness; engine 4 с; возраст к UI недооценён | `pipeline.ts:576`; `pipeline.ts:750-757` | 9-секундная котировка на старте = 13 с в UI, но проходит 10-секундный gate |
| P1-5 | status gate cache 5 с; status freshness 10 мин | `polymarketLiveStatus.ts:30,393-400`; `start.cmd:164` (`EVENT_STATUS_MAX_AGE_MS=600000`) | задержка начала/конца live до 5 с; до 10 мин «running» после потери фида |
| P1-6 | PlayTime start 10:10Z vs Melbet 10:00Z; Cloudbet 10:11Z | `eventMatcher.ts:28` (15 мин) | пара проходит, но display start неоднозначен; при >15 мин пара распадётся |
| P1-7 | Winline live `startTime:null`; matcher не сливает timed с untimed | `winline-live.ts:154`; `eventMatcher.ts:493-501` | Winline live никогда не pairится с Polymarket/Melbet; покрытие теряется |

### P2

| # | Проблема | Файл/строки | Влияние |
|---|---|---|---|
| P2-1 | Polymarket startTime в не-ISO формате `+00`; `Date.parse` зависит от runtime | `polymarket.ts:784-788` | сейчас работает на Node 24; хрупко для других runtime/БД |
| P2-2 | Melbet `isLive` ставится всему live-feed, включая будущие startTime | `melbet.ts:285-291,368`; `pipeline.ts:309-311` | возможен future event как live; текущий snapshot: 2 future quote |
| P2-3 | `event_aliases` содержит коллизии (Stake timestamp ID) | `storage/repository.ts:75`; пример `stake_1794218400000` | audit/alias data pollution; matching это не читает, но статус/история могут путаться |
| P2-4 | `PERSIST_INTERVAL_MS=120000`; current-state DB отстаёт от UI | `pipeline.ts:675-685` | DB-аудит по `arbitrage_opportunities`/`odds_quotes` даёт не тот момент; использовать `arbitrage_history`/логи |

## 6. Рекомендации (не применять в этом аудите)

### P0 — убрать задержку и ложную свежесть

1. **Убрать `syncCanonicalRegistry` из live hot path / обернуть в одну транзакцию.**
   - Сейчас ~180 events + ~570 refs = ~750 autocommit-запросов с SELECT после каждого upsert (`canonicalRegistry.ts:139,229-238`). При `synchronous=FULL` это 4–5 с.
   - Варианты: один `BEGIN IMMEDIATE … COMMIT`; batch `INSERT … ON CONFLICT`; писать только изменённые строки; вынести sync в отдельный async worker после `emit()`; кэшировать canonical refs.
   - Цель: `engine` bucket <300 мс; UI обновление <1.5 с от snapshot.

2. **Ввести gate по `sourceUpdatedAt` для live.**
   - Для Melbet: `sourceUpdatedAt` (game.updateTs) старше, например, 10–15 с → не считать fresh; помечать `stale_source_quote`, не выбирать в engine или показывать как stale.
   - Для Polymarket: отдельный порог (book timestamp может быть старым при неизменном стакане; 30–60 с + статус рынка).
   - Минимум: вычислять `sourceAgeSeconds` и `hasSourceAgeSkew`; включать в opportunity notes/UI; не давать `hasTimeSkew=false`, если source age > gate.

3. **Проверять freshness на момент публикации, а не на `startedAt`.**
   - `evaluateFreshness` вызывать с `finishedAt`/`new Date()` перед `emit()`, либо повторно фильтровать `engine.opportunities` после engine.
   - `oldestLegAgeSeconds` и skew считать по `max(observedAt, sourceUpdatedAt)` (с учётом venue semantics).

4. **Сделать `hasTimeSkew`/source-age hard gate для public live rows.**
   - Не только Telegram (`telegram.ts:110-116`), но и `pipeline`/`/api/arbitrage`/SSE: либо исключать, либо явно `validationStatus='stale'` и не показывать как actionable.

5. **Melbet: fail-fast и partial snapshot.**
   - Отдельный live timeout 3–5 с на запрос, не 32 с; не делать два direct-retry подряд.
   - `mapLimit` должен возвращать уже ответившие subSports, не ждать «зависший» один; partial snapshot допустим с флагом.
   - Discovery 30 с не должен блокировать odds; кэшировать отдельно.
   - Цель: p95 snapshot age <3 с, без 15-мин дыр.

### P1 — время, canonical, map lifecycle

6. **Исправить `gammaCatalog.ts:154`:**
   - `scheduledStartAt` брать из `event.gameStartTime`/market `gameStartTime`, затем `startDateIso`/`startDate` только как fallback.
   - Нормализовать в ISO UTC; хранить `startDate` отдельно как `listed_at`, не как `scheduled_start_at`.
   - После миграции пересчитать/объединить `polymarket:*` events.

7. **Стабилизировать canonical ID:**
   - ID должен следовать provider ref (gameId/pandascore) или нормализованным участникам+дате, а не составу cluster (`eventMatcher.ts:544-555`).
   - `upsertCanonicalEventRef` не должен молча перевешивать ref на новый event (`canonicalRegistry.ts:216-227`); при конфликте — merge/alias, не reassign.
   - Status писать на **все** alias/ref одного fixture, либо резолвить `gameId` через provider pandascore, а не только `polymarket`.
   - Добавить dedup-миграцию: Froglings 4 ID, PR–Nemiga 11, Spirit Academy 10, PlayTime 5, BakS 6.

8. **Map lifecycle:**
   - Для Polymarket map N: если status/period/score показывает карту завершённой или `sourceUpdatedAt` > threshold — исключать рынок, даже если `closed=false`.
   - Сохранить `conditionalMap` gate для 3+ (проверено: map3 BetBy vs map2 Poly не сравниваются).
   - Для map2 добавить отдельный `mapFinished`/`resolving` флаг, иначе 0.001 остаётся «живой» ценой.

9. **CLOB WS:**
   - Не истекать «тихий» стакан через 10 с, если сокет жив и не было delta; использовать liveness сокета/`price_change`, а не только `receivedAt`.
   - Уменьшить churn `setAssets`/resubscribe; держать superset токенов с TTL.
   - Либо оставить HTTP `/books` как основной путь с одним batch и коротким timeout; цель p95 <1 с.

10. **Health/alerts:**
    - Обновлять `lastSuccessAt` из live snapshots (отдельно `lastLiveSuccessAt`); не требовать prematch-успех для live-алерта.
    - `/api/sources` должен показывать live freshness отдельно.

11. **Status cache:**
    - Уменьшить `DEFAULT_CACHE_MS=5000` до 1 с или инвалидировать по изменению `status_updated_at`; для finished — не держать 10 мин.

12. **Null startTime:**
    - Для Winline live либо выводить start из каталога/period, либо явно исключать из cross-venue live matching и не создавать untimed cluster.

### P2 — гигиена

13. Нормализовать Polymarket `startTime` в ISO (`2026-11-09T10:00:00Z`) на границе адаптера.
14. Добавить метрики: `sourceUpdatedAtAge`, `snapshotAge`, `syncCanonicalRegistryMs`, `engineMs`, `statusCacheAge`; вывести в `/api/collectors/live`/health.
15. Тесты: Melbet stale `updateTs`; map2 finished; canonical dedup/merge; live skew hard gate; source age gate; Winline null.
16. Не считать `event_aliases` источником истины для matching; либо сделать alias collision-safe (Stake timestamp ID).

## 7. Риски и ограничения

- **Read-only:** API `/api/arbitrage`, `/api/sources`, `/api/collectors/live` требуют auth; аудит опирался на SQLite/логи/replay. DB current-state отстаёт на `PERSIST_INTERVAL_MS=120000`; для точных моментов использованы `arbitrage_history` и логи.
- **Melbet network:** proxy/direct нестабильны; 15-мин дыра может быть сетевой, но код усугубляет её 32-секундными попытками.
- **Canonical registry:** вывод о 4.9–5.9 с sync подтверждён независимым аудитом `docs/audits/live-match-duel-polymarket.md` §5.1; наш replay `runEngine` — 0.26 с. Для полной уверенности нужен profile production-процесса, но код/логи однозначно указывают на sync в engine bucket.
- **Изменения другими агентами:** backend перезапущен 12:37 UTC, `live-worker.ts` менялся 13:14 local; line numbers могут сместиться. Секреты, токены и proxy URL не включены.
- **Не применялось:** код, `start.cmd`, БД, сервисы не менялись; commit/reset/clean не выполнялись.

## 8. Приложение: что именно проверено

- `live_snapshots`: 15 источников; текущие Polymarket 7 events/28 quotes, Melbet 14/30.
- Пересечения по title: 36 за 15 мин; 4 реальных live одновременно; Froglings–Synapse — до 12:13.
- `canonical_event`/`canonical_event_ref`/`event_aliases`: дубли и split status; примеры Froglings, PR–Nemiga, Spirit Academy, PlayTime, BakS.
- `arbitrage_history` 11:50–12:54: пары Polymarket+Melbet, в т.ч. `arb-13de...` 8.2–9.4% на stale Melbet.
- `odds_quote_history`/`odds_quotes`: sourceUpdatedAt, observedAt, market/map, live flags.
- Логи 11:55–12:14: Polymarket 1 172 accepted, p95 gap 2 821 мс; Melbet 13 accepted, 18 failures; engine p50 3 527 мс.
- Replay: `matchEvents` + `runEngine` на текущих snapshots — 0.26 с; map2/map3, match/map, home/away проверены на реальных данных PR–Nemiga, Froglings, PlayTime, BakS, Xipto.
- Timezone: `Date.parse("2026-11-09 10:00:00+00")` → `2026-11-09T10:00:00.000Z`; Melbet epoch seconds → UTC; ошибки TZ не найдено.
