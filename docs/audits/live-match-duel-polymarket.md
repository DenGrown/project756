# Аудит live-сопоставления Duel ↔ Polymarket

- **Дата:** 2026-11-09, окно 12:04–12:35 UTC (13:04–13:35 local, GMT+1).
- **Режим:** read-only. Production-код, `start.cmd`, БД и сервисы не изменялись. Запросы к API шли с локальным admin-token из `data/admin-token.txt`; токен нигде не выводился.
- **Что читалось:** `packages/backend/data/project756.db` (`live_snapshots`, `canonical_event`, `canonical_event_ref`, `arbitrage_*`, `odds_quotes`, `events`), `logs/backend.log`, read-only API `/api/health`, `/api/collectors/live`, `/api/live/status`, `/api/events`, `/api/odds`, `/api/arbitrage`.
- **Временные артефакты:** только `C:\Users\Den\AppData\Local\Temp\opencode\p756_*`.
- **Важное ограничение:** `live_snapshots` хранит только последний снимок каждого источника, а current-state таблицы БД (`arbitrage_opportunities`, `odds_quotes`) пишутся не каждый цикл, а раз в `PERSIST_INTERVAL_MS=120000` (`pipeline.ts:675`). Поэтому задержку надо мерить по API/логам (`updatedAt`, `lastSeenAt`), а не по `updated_at` в БД.
- Во время аудита другой процесс изменил `packages/backend/src/collectors/live-worker.ts` (13:14:57 local). Номера строк ниже — на состояние файлов 13:35 local; на выводы это не влияет, ветка `result.unchanged` сохранилась.

## 1. Verdict

**Сопоставление событий Duel ↔ Polymarket в проверенном окне — в основном корректное, но контур не является надёжным для live-арбитража.**

Что подтвердилось:

- 5 одновременных live-пар Duel/Polymarket имеют **один и тот же** `canonicalEventId`, одинаковый порядок home/away и одинаковые family для сравнения (match winner; у части пар ещё map 1/map 2).
- Инверсии home/away, склейки `map_winner` с `match_winner` и склейки разных номеров карт в проверенных парах **не было**. Engine действительно разделяет map-рынки по `mapNumber` (`engine/arbitrage.ts:268-330`).
- Часовой пояс Polymarket `startTime = "2026-11-09 10:00:00+00"` в Node 24 парсится правильно в `10:00Z`; расхождения на час нет.

Что не в порядке:

1. **Публикация opportunity задерживается на ~4–5 с.** Формально лог называет это фазой `engine`, но внутри неё до `runEngine` выполняется `syncCanonicalRegistry` — около 750 autocommit-записей (и столько же SELECT) в SQLite за цикл. На копии текущей БД этот sync занял **4.9–5.9 с**, тогда как сам `runEngine` — **0.18–0.28 с**.
2. **Freshness live-котировок считается по времени snapshot, а не источника.** Duel при неизменной версии книги перепубликует старые котировки с новым `capturedAt`; `metadata.observedAt`/`sourceUpdatedAt` у Duel вообще нет. Polymarket `sourceUpdatedAt` (timestamp стакана CLOB) пишется, но freshness его игнорирует. В результате 30-секундная котировка Duel может выглядеть «свежей».
3. **`canonical_event_id` нестабилен.** На один и тот же матч за минуты появляются разные `evt-*`: Xipto–HULIGANI — 8 ID, Balkan Outlaws — 10 ID за ~1.5 часа. ID зависит от набора source-кандидатов в кластере (`eventMatcher.ts:544-548`), а live-источники постоянно пропадают/появляются.
4. **Есть два параллельных canonical-контура Polymarket.** Matcher пишет refs с Gamma `event.id` (например, `1344268`), status-контур — с `gameId` (`1791682`) в отдельное событие `polymarket:1791682`. `opportunity.canonicalEventId` (`evt-*`) не резолвится в status-событие.
5. **`scheduled_start_at` в status-контуре — это дата листинга рынка, а не время матча.** `gammaCatalog.ts:154` берёт `event.startDate`. Примеры: Froglings status start `2026-11-08T22:29:29Z` при фактическом `2026-11-09T10:00:00Z`; BakS — `2026-11-08T01:45:32Z` при фактическом `2026-11-09T12:00:00Z`; Balkan Outlaws — `2026-11-07T03:35:35Z` при фактическом `2026-11-09T12:20:00Z`.
6. **Кейс Froglings — Team Synapse, map 2:** Duel и Polymarket не были сравнимы по картам в один момент: у Duel в 12:06 была только **Map 3 Winner** (следующая карта), у Polymarket — Map 1/Map 2/Match Winner. Map 2 у Duel отсутствовал. Engine не спарил map 2 с map 3 (правильно), но в 12:10, когда Duel уже убрал событие, Polymarket Map 2 всё ещё был «live» с ценой `0.001`; status `finished 2-0` пришёл только в 12:13:33. Это риск lifecycle, а не ошибка сопоставления.
7. **Пример ложного 10.4% «арбитража» Duel+Polymarket** опубликован в 12:34:33 на уже устаревших ценах: Poly away `0.35` (наблюдение 12:34:23.830), Duel home `1.80` (12:34:29.155). К 12:35:10 Duel home стал `1.52`, Poly away — `0.34`, и комбинация исчезла. Это прямое следствие задержки публикации.

## 2. Собранный live-срез

На момент среза (12:34–12:35 UTC):

| Показатель | Значение |
|---|---:|
| Строк в `live_snapshots` | 15 |
| Свежих источников (≤15 с) | 14 |
| Котировок в свежих snapshot | 274 |
| Уникальных live-заголовков | 47 |
| Свежих live-событий Duel | 5 |
| Свежих live-событий Polymarket | 7 |
| Пересечений Duel/Polymarket по canonical id | 5 |
| Pipeline-циклов за 15 мин | 166 |
| `engine` p50 / p95 | 3 882 / 5 209 мс |
| `engine` min / max | 3 340 / 6 520 мс |
| Интервал между `run complete` p50 / p95 | 5 038 / 6 512 мс |
| Полная длительность цикла p50 | ~4.3–4.4 с |

Источники с медленной/остановленной live-публикацией в этом окне: `roobet` (снимок от 2026-11-04, live-воркер не активен), `melbet` (13.7 с на момент среза), `stake` (5.6 с, browser-путь 15 с).

## 3. Пересекающиеся live-пары Duel ↔ Polymarket

Срез 12:34 UTC, 5 одновременных пар. `start Δ` — разница `metadata.startTime` Duel минус Polymarket.

| Событие | canonicalEventId | Duel title / start | Poly title / start | start Δ | Общие family | Роли | Итог |
|---|---|---|---|---:|---|---|---|
| Balkan Outlaws — ex-ENCE | `evt-76856b4f1c7add2f` | `Balkan Outlaws - ex-ENCE` / 12:20Z | `Balkan Outlaws vs ex-ENCE` / 12:30Z | −10 мин | match, map1, map2 | home/away совпадают | корректно, но 10 мин — близко к порогу 15 мин |
| Xipto Esports — HULIGANI | `evt-7763582b5dcdcf7b`¹ | `Xipto Esports - HULIGANI` / 10:00Z | `Xipto Esports vs HULIGANI` / 10:00Z | 0 | match | home/away совпадают | корректно; Duel map3 vs Poly map2 не сравниваются |
| BakS eSports — Leo Team | `evt-408d7e65e506ef81` | `BakS eSports - Leo Team` / 12:00Z | `BakS eSports vs Leo Team` / 12:00Z | 0 | match, map1, map2 | home/away совпадают | корректно |
| Power Rangers — Nemiga Gaming | `evt-d9db3e23e20acb57` | `Power Rangers - Nemiga Gaming` / 10:01Z | `Power Rangers vs Nemiga Gaming` / 10:00Z | +1 мин | match | home/away совпадают | корректно; Duel map3 vs Poly map2 |
| Team Spirit Academy — Zero Tenacity | `evt-e6761da5800f2761` | `Team Spirit Academy - Zero Tenacity` / 10:05Z | `Spirit Academy vs Zero Tenacity` / 10:00Z | +5 мин | match, map2 | home/away совпадают | корректно, но start расходится на 5 мин |

¹ На 12:32–12:33 тот же матч уже появлялся как `evt-277907c00b5ec4fc`; это пример churn, см. раздел 5.1.

Дополнительно к таблице:

- **Froglings — Team Synapse** (`Poly: evt-ef4c29f33090921b`): в 12:06 Duel live snapshot содержал только `Map 3 Winner` (`1.57 / 2.40`), Polymarket — `Map 1 Winner`, `Map 2 Winner`, `Match Winner (12)` (обе map-цены `0.001` на away). Общей family не было, Duel/Poly opportunity не возникало. В 12:13:33 status Polymarket уже `finished`, score `2-0 Bo3`, period `2/3`. Duel к 12:09–12:10 убрал Froglings из live.
- **PlayTime — potn9ki**: в другом срезе обе площадки сходились в `evt-1c6b01645dfbadec` (Duel 10:03Z, Polymarket 10:10Z), с общей family `match`; Duel имел map3, Poly — map1/map2. Это ещё один пример корректного event-level merge при разном покрытии карт.

## 4. Время: raw startTime, sourceUpdatedAt, observedAt, capturedAt

Типовые значения из среза:

| Источник | raw `metadata.startTime` | Разбор в UTC | `sourceUpdatedAt` | `metadata.observedAt` | `capturedAt` snapshot | Комментарий |
|---|---|---|---|---|---|---|
| Duel (SoT Balkan) | `2026-11-09T12:20:00.000Z` | 12:20Z | **нет** | **нет** | 12:34:12.674 | в snapshot нет ни source-, ни quote-времени |
| Polymarket (SoT Balkan) | `2026-11-09 12:30:00+00` | 12:30Z | 12:34:15.431 | нет | 12:34:15.801 | не-ISO строка, но Node парсит верно |
| BetBoom (BakS) | `2026-11-09T12:10:00.000Z` | 12:10Z | 12:35:10.174 | 12:35:10.782 | 12:35:10.782 | свой source timestamp и observedAt есть |
| Polymarket (Power Rangers) | `2026-11-09 10:00:00+00` | 10:00Z | 12:35:10.394 | нет | 12:35:10.497 | source timestamp свежий, но freshness его не использует |

Выводы по времени:

1. **Часовой пояс/парсинг:** `Date.parse("2026-11-09 10:00:00+00")` в Node 24 даёт `2026-11-09T10:00:00.000Z`. Ошибки на час нет. Но формат не ISO 8601 (`+00` вместо `+00:00`), поэтому его стоит нормализовать на границе адаптера, а не полагаться на снисходительность `Date.parse`.
2. **Duel не публикует время котировки.** В `runHttpLive` используется `captureToQuotes` напрямую (`live-worker.ts:236-240`), а не `duelLiveQuotes` с `metadata.observedAt` (`sources/duel-live.ts:108-131`). Поэтому единственное время Duel — `capturedAt` snapshot.
3. **Polymarket `sourceUpdatedAt` есть, но не участвует в freshness.** Он пишется в `polymarket.ts:812-813`, сохраняется в `OddsQuote.sourceUpdatedAt` (`normalize.ts:351`), но `evaluateFreshness` смотрит только `quote.observedAt` (`engine/freshness.ts:20-58`).
4. **Status-контур хранит неверный scheduled start.** `gammaCatalog.ts:154` берёт `event.startDate` (дату листинга), а не `gameStartTime`/`start_time`. Это подтверждено тремя независимыми событиями (Froglings, BakS, Balkan Outlaws). Future-start veto в `polymarketLiveStatus.ts:271-279` из-за этого практически не работает: дата листинга всегда в прошлом.

## 5. Найденные проблемы

### 5.1 P0. `syncCanonicalRegistry` внутри фазы `engine` — основной источник задержки 4–5 с

**Факт из логов:**

```
12:34:33.630  phase timings: engine=4098 ms, quotes=3280, events=185
12:34:33.630  run complete: durationMs=4376, opportunities=70
```

`run complete` в 12:34:33.630 при `durationMs=4376` означает старт цикла в **12:34:29.254**. Opportunity `arb-a3faca2106fa0395` имеет `updatedAt=12:34:29.254` и `lastSeenAt=12:34:33.630`. То есть от старта цикла до публикации прошло **4.376 с**, из них `engine` — **4.098 с**.

**Что входит в `engine`:** в `pipeline.ts` метка `mark('engine')` ставится после `runEngine` (`pipeline.ts:581`), но предыдущая метка — `mark('match')` (`pipeline.ts:517`). Между ними находятся:

- `syncCanonicalRegistry(...)` (`pipeline.ts:528`);
- `getUsdRubRate()` (`pipeline.ts`, перед engine);
- `runEngine(...)` (`pipeline.ts:572-580`).

**Замер на копии текущей БД** (те же 180 events / 572 refs, что в логе):

| Операция | Время |
|---|---:|
| `syncCanonicalRegistry` (3 прогона) | 4 903 / 5 874 / 4 803 мс |
| `runEngine` на тех же 2 968–3 120 котировках (3 прогона) | 176–281 мс |

`syncCanonicalRegistry` пишет 180 событий и 572 ref. Внутри `upsertCanonicalEvent` после каждого INSERT/UPDATE делается SELECT (`canonicalRegistry.ts:139`), внутри `upsertCanonicalEventRef` — тоже (`canonicalRegistry.ts:229-238`). Транзакции нет: каждая запись — отдельный autocommit. БД в WAL с `synchronous=FULL`; это ~750 autocommit-фиксаций (плюс ~750 SELECT) на цикл. Отсюда 4–5 с.

**Где теряется время:** не в poll (снимки Duel/Polymarket приходят за 0.3–0.9 с), не в normalize/match (10–120 мс), не в `persist` (обычно skipped), не в UI. Время теряется **до публикации, внутри фазы, подписанной `engine`**, на синхронизации canonical registry. UI/API просто получает уже готовый результат через 4–5 с.

### 5.2 P0. Freshness live-котировок фиктивная: snapshot time вместо времени источника

- В hub-режиме `observedAt` каждой котировки принудительно ставится в `snapshot.capturedAt` (`pipeline.ts:304`, `pipeline.ts:465-469`).
- При `result.unchanged` Duel-воркер делает `persist(lastQuotes)` с новым `capturedAt` (`live-worker.ts:230-234`, `persist` — `live-worker.ts:125-139`). Старые цены получают новый `observedAt`.
- У Duel нет `metadata.observedAt`/`sourceUpdatedAt` (проверено на snapshot: `meta observedAt = undefined`).
- У Polymarket `sourceUpdatedAt` есть, но `evaluateFreshness` его не читает.

Следствие: `MAX_LIVE_QUOTE_AGE_MS=10000` проверяет возраст **снимка**, а не книги. Duel может не менять цену 30–60 с (в существующем аудите `docs/audits/live-speed.md:29`: median изменения цены Duel 30.3 с, p95 66.4 с; Polymarket p95 3.9 с), но в движке она будет «fresh». Это и есть механизм ложных live-арбитражей.

### 5.3 P0/P1. Пример конкретного ложного срабатывания

`arb-a3faca2106fa0395`, Power Rangers — Nemiga Gaming, `match_winner_no_draw`, gross **10.429%**, net **9.060%**:

| Поле | Polymarket | Duel |
|---|---|---|
| outcome | away (Nemiga) | Home (Power Rangers) |
| quote | 0.35 | 1.80 |
| `observedAt` | 12:34:23.830 | 12:34:29.155 |
| `updatedAt` opportunity | 12:34:29.254 | — |
| `lastSeenAt` | 12:34:33.630 | — |

На момент публикации (12:34:33.630) Poly-нога была старше **9.8 с**, Duel-нога — **4.5 с**. К 12:35:10 Duel home = `1.52`, Poly away = `0.34`; сумма `0.34 + 1/1.52 = 1.338`, то есть арбитража уже нет. Строка была опубликована на цене, которая перестала существовать до/во время публикации.

Второй пример того же класса — `arb-364d60d0c8e51b50` Froglings — Team Synapse (Poly away `0.001` + BetBoom home `1.04`, gross 3.89%, net 3.89%, `updatedAt=12:09:28.231`, `lastSeenAt=12:09:32.513`). Это уже Poly+BetBoom, а не Duel, но механизм тот же: snapshot-freshness + задержка публикации. На 12:09 матч был live (score 1-0, period 2/3), а к 12:13 status стал `finished 2-0`.

### 5.4 P1. `canonical_event_id` нестабилен и плодит дубли

`mergeCandidates` формирует ключ кластера как `members.map(m => m.key).sort().join('#')` (`eventMatcher.ts:544-548`). Если live-источник с обратным порядком команд пропал/появился, набор member-key меняется — меняется и `canonicalEventId`.

Факты из `canonical_event`:

- Xipto — HULIGANI: 8 ID, из них 4 обновлялись в последние 15 минут (`evt-ab298fd...`, `evt-7763582...`, `evt-277907c...`, `evt-34223da...`).
- Balkan Outlaws — ex-ENCE: 10 ID за ~1.5 часа (12:00–12:30), с `scheduled_start_at` 12:00, 12:20 и 12:30.
- Froglings — PlayTime: 7 ID; текущий live — `evt-960685d9...`, но ещё недавно использовался `evt-5edc6e...`.
- Всего `canonical_event`: **3 465** строк; **1 431** обновлена за последние 15 минут при ~185 текущих событиях.

Последствия: сбрасывается `firstSeen`/`detectedAt`, ломаются pinned details, history и Telegram-дедуп, а `canonical_event_ref` накапливает refs на «мёртвые» ID. Это же усиливает write amplification в 5.1.

### 5.5 P1. Два canonical-контура Polymarket и неполные refs

- Matcher пишет refs только для Polymarket (`canonicalRegistry.ts:374-379` вызывает `canonicalRefsForPolymarketQuote`), причём с `Gamma event.id` (`1344268`, `1344401`, …).
- Status-сервис пишет отдельные refs с `gameId` (`1791682`) в событие `polymarket:1791682`.
- У Duel в `canonical_event_ref` **нет ни одной строки** (проверено для `betby_duel_live_2731478706433433616` и других live-событий).
- Для Froglings существуют одновременно:
  - `evt-ef4c29f33090921b` — matcher, `scheduled_start_at=2026-11-09T10:00:00Z`, `status=scheduled`, refs только 3 market-level с event id `1344268`;
  - `polymarket:1791682` — status, `scheduled_start_at=2026-11-08T22:29:29Z`, `status=finished 2-0`, 22 refs с gameId `1791682`.

`opportunity.canonicalEventId` указывает на `evt-*`, поэтому связать opportunity со status-событием по `canonical_event_id` нельзя. Сейчас это не ломает gating (он идёт по `gameId`), но любой будущий join/audit по canonical id будет неверным.

### 5.6 P1. Live start-time gate: 15 минут, первый источник и отсутствие live-проверки

- `MERGE_MAX_TIME_DIFF_MS = 15 * 60_000` (`eventMatcher.ts:28`); merge разрешён только при разнице ≤15 мин (`eventMatcher.ts:493-496`).
- `startTime` итогового события берётся как `members.find(m => m.startTime)?.startTime` — первый попавшийся, а не медиана/консенсус (`eventMatcher.ts:550`).
- Для live engine полностью отключает settlement-shift guard: `if (!isLive && settlementShift ...)` (`engine/arbitrage.ts:941-944`). То есть после merge расхождение startTime вообще не проверяется.
- `hasTimeSkew` меряет только `observedAt` ног (`engine/freshness.ts:73-90`), а не `metadata.startTime`. При snapshot-freshness он может быть `false`, хотя источники наблюдались с разницей 5.3 с (см. 5.3) или startTime расходится на 10 мин.

Примеры:

- Balkan Outlaws: Duel 12:20, Polymarket 12:30 → 10 мин, ещё проходит, но запас всего 5 мин. При задержке старта Polymarket до 12:35 пара распадётся.
- Xipto — Team Synapse на 13:00: `evt-0f1e32...` (10 источников, start 13:00) и `evt-50411c3a...` (6 источников, start 13:20) — **один и тот же матч разъехался на два canonical event** из-за разницы 20 мин > 15. Это уже пропущенная пара, а не только риск.
- Froglings — Team Synapse: Duel start 10:00, Poly 10:00, но у Duel не было match winner, а только map3; после 12:13 status finished. Здесь merge был корректным, но покрытие рынков разное.

### 5.7 P2. Polymarket map lifecycle: сыгранные карты остаются live

`marketAllowedForLive` проверяет только `closed/active/acceptingOrders` и `start <= now` (`sources/polymarket.ts:951-970`). Он не смотрит на `status_detail.period`, `score`, `ended`.

В результате в 12:06–12:10 Polymarket Map 2 Froglings висел с `0.001` на away и без home ask, при этом Duel уже убрал событие, а status `finished 2-0` пришёл только в 12:13:33; Map 1/Map 2 оставались `isLive`. Engine не смог собрать по ним basket (нет второй стороны), но мог сравнить такую map-котировку с другой площадкой, у которой map market ещё открыт. Для Froglings другой площадки с map2 не было, поэтому ложной пары не возникло. Это риск, а не подтверждённый false positive.

### 5.8 P2. `conditionalMap` размечен только у Polymarket

`sources/polymarket.ts:845-854` ставит `conditionalMap: true` для map 3+. У Duel/BetBy map3+ такой метки нет. `settlementCompatible` отклоняет пару «conditional Polymarket + bookmaker» (`engine/interpreters.ts:45-60`), но не отклоняет map3+ Duel против map3+ другого букмекера, где правила void/50-50 могут различаться. Для Duel↔Polymarket это пока не сработало (Poly не публиковал map3 для live-пар), но при появлении map3 с обеих сторон риск есть.

### 5.9 P2. `canonical_event_ref` не позволяет аудировать Duel

Так как refs пишутся только для Polymarket, по БД нельзя доказать, что Duel-событие `betby_duel_live_...` соответствует `evt-*`; приходится использовать in-memory `/api/events` или `events.externalRefs`. Для аудита и будущего status-слоя это пробел.

### 5.10 P2. DB current-state отстаёт от UI на ~120 с

`persistRun` вызывается не чаще `PERSIST_INTERVAL_MS=120000` (`pipeline.ts:675-690`). В 12:06 строка `arb-364d...` в БД имела `updated_at=12:06:16`, тогда как API уже отдавал 12:09:28. Это не влияет на UI, но любые выводы о задержке по `arbitrage_opportunities.updated_at` будут ошибочны.

### 5.11 P2. Остаточные риски типичных ошибок

- **Одинаковые названия команд.** В проверенных парах `canonicalName`/`splitParticipants` корректно свели `Team Spirit Academy` и `Spirit Academy`, `BakS eSports`/`BakS Esports`, `Team Synapse`/`Synapse`. Но roster/состав и формат в ключе matcher'а отсутствуют: два разных состава с одинаковым именем и стартом в пределах 15 минут могут слипнуться (`eventMatcher.ts:164-174`, `544-550`). Для live это особенно опасно в академических составах и showmatch'ах.
- **Bo3/Bo1.** В проверенных live-событиях формат совпадал (status `Bo3`), но сам matcher не использует best-of/format. `marketScope` отсекает текстовые series/best-of, однако если у двух источников одинаковые команды и старт, но один матч Bo1, а другой Bo3, автоматического запрета на merge нет.
- **`startTime = null`/оценочный.** У Winline live `startTime` бывает `null`; matcher не сливает timed и untimed кандидаты (`eventPairSimilarity`, `eventMatcher.ts:493-501`). Для Duel/Polymarket в проверенном окне `startTime` был у всех live-событий, поэтому этот путь не сработал. Если Polymarket временно отдаст `null`, пара с Duel просто не появится — это безопаснее ложного merge, но даёт пропуски.
- **Title normalisation.** `-` против `vs`, регистр, `Team`/`Esports` и обратный порядок команд обработаны корректно; ложных merge по title в проверенных парах не было. Основная проблема — не нормализация, а нестабильный ID кластера (5.4).

## 6. Цепочка задержки: где именно теряется время

Для строки `arb-a3faca2106fa0395` (12:34):

```
12:34:23.830  Poly leg observedAt (snapshot capturedAt)
12:34:29.155  Duel leg observedAt (snapshot capturedAt)
12:34:29.254  opportunity.updatedAt = pipeline startedAt
12:34:29.254  engine phase starts (after normalize/match/sync)
12:34:33.630  run complete / lastSeenAt (engine=4098 ms, duration=4376 ms)
             ↑ публикация в UI/SSE
```

Возраст ног на момент публикации: Poly **9.8 с**, Duel **4.5 с**. Причина — не один, а два независимых вклада:

1. **Collector skew:** Duel и Polymarket обновляются независимо; snapshot’ы взяты с разницей 5.3 с. Лимит live leg skew 10 с (`MAX_LIVE_LEG_SKEW_MS=10000`) это пропускает.
2. **Publication delay:** `syncCanonicalRegistry` + `runEngine` занимают 4.4 с, результат появляется после того, как обе котировки уже устарели.

Если убрать registry sync из критического пути, ожидаемая задержка публикации становится ~0.2–0.5 с (сам `runEngine` + match), а основной остаток — 0.3–0.9 с poll и источниковая задержка Duel/Polymarket.

## 7. Рекомендации (не применены)

### P0 — latency

1. **Обернуть `syncCanonicalRegistry` в одну транзакцию** `BEGIN IMMEDIATE … COMMIT` и батчить prepared statements. Сейчас ~750 autocommit-записей; в транзакции это будет один fsync.
2. **Дедуплицировать refs до записи.** `canonicalRefsForPolymarketQuote` вызывается на каждую котировку; 572 refs за цикл — это в основном повторные `(provider, event_id, market_id)`. Нужен `Set`/`Map` по ключу.
3. **Не обновлять неизменившиеся строки.** `upsertCanonicalEvent` всегда пишет `updated_at`, даже если title/league/start не изменились. Нужен `WHERE`/`changes()`-guard или сравнение перед записью.
4. **Вынести registry sync из hot path.** Он не нужен для расчёта текущей opportunity. Варианты: после `state.emit()`/SSE, раз в 10–30 с, или в отдельном worker. Тогда live-публикация не ждёт каталог.
5. **Разделить метрики:** `registry`, `fx`, `engine` вместо одного `engine`. Иначе текущий лог вводит в заблуждение.

Ожидаемый эффект: engine-фаза с 3.9–5.2 с до <0.3 с; source→UI с 5–10 с до ~1–2 с.

### P0 — freshness

6. **Передавать `observedAt`/`sourceUpdatedAt` из quote в hub.** В `pipeline.ts:465-469` сейчас всегда `snapshot.capturedAt`. Нужно:
   - для Duel/BetBy — сохранять время версии/чанка или хотя бы исходный `metadata.observedAt` при `unchanged` republish;
   - для Polymarket — использовать `book.timestamp` как верхнюю границу свежести.
7. **При `result.unchanged` не выдавать старые котировки за новые.** Либо сохранять исходный `observedAt` и дать им истечь по TTL, либо помечать `carried: true` и применять отдельный, более короткий лимит.
8. **Добавить проверку `sourceUpdatedAt`** по образцу BetBoom (`sources/betboom.ts:502-522`) для всех live-источников. Для Duel можно использовать `metadata.observedAt` из `duelLiveQuotes` (`duel-live.ts:108-131`), а не `captureToQuotes` напрямую.
9. **Снизить live leg skew** с 10 с до ~3 с для mixed contract+decimal (или требовать `sourceUpdatedAt` для обеих ног). Сейчас 5.3 с проходит и даёт ложные строки.

### P1 — стабильность canonical id

10. **Строить `canonicalEventId` из стабильной идентичности:** сортированные canonical participants + start bucket (или provider fixture id), а не из `members.map(m=>m.key).sort().join('#')` (`eventMatcher.ts:544-548`).  
11. **Переиспользовать существующий ID по refs.** Если у кластера есть Polymarket `event.id`/PandaScore `matchId`/Duel external id, искать уже созданный `canonical_event` и переиспользовать его ID; не генерировать новый из набора членов.
12. **Хранить alias-таблицу** `old_event_id -> canonical_event_id`, чтобы pin/history/refs переживали merge/split.
13. **Брать startTime как медиану/консенсус** источников (`eventMatcher.ts:550` сейчас берёт первый). Для live добавить отдельный gate: расхождение >5–10 мин → `needs_review`, а не auto-accept.
14. **Использовать provider id в приоритете:** Gamma `eventMetadata.pandascoreMatchId`, Duel `externalEventId` и Polymarket `gameId` должны сходиться в одну запись. Для Xipto—Synapse 13:00/13:20 это уже привело к двум событиям.

### P1 — status/canonical

15. **Исправить `gammaCatalog.ts:154`:** `scheduledStartAt` должен брать фактический `gameStartTime`/`start_time`, а `event.startDate` — только как fallback с пометкой «listing date», не как время матча.
16. **Слить два контура Polymarket:** matcher-event `evt-*` и status-event `polymarket:<gameId>` должны ссылаться друг на друга через refs. Сейчас `opportunity.canonicalEventId` не резолвится в status.
17. **Писать refs для всех источников**, не только Polymarket (`canonicalRegistry.ts:374-379`). Иначе Duel↔Poly нельзя проверить по БД.

### P2 — рынки и false-positive

18. **Закрывать map-рынки Polymarket по статусу.** `status_detail` уже содержит `period`, `score`, `ended`; если period > N или `ended=true`, map N и меньшие не должны попадать в live. Сейчас `marketAllowedForLive` (`polymarket.ts:951-970`) этого не делает.
19. **Помечать `conditionalMap` для всех букмекеров** или отклонять любую map3+ пару, где одна сторона Polymarket, а другая — decimal-карта без явного правила void/50-50.
20. **Добавить live-disagreement/staleness flag** для mixed-строк:
    - любая нога старше 3 с по `sourceUpdatedAt`/`observedAt` → `needs_review`/`preliminary`;
    - расхождение implied probability >20 п.п. → не показывать как headline;
    - `contractPrice <= 0.01` или `>= 0.99` → отдельная метка;
    - `roi > MIXED_MAX_PLAUSIBLE_ROI_PERCENT` (сейчас 5%) → не отправлять в Telegram без подтверждения.
    Сейчас `aboveCeiling` только сортирует такие строки ниже (`arbitrage.ts:798-808`, `953-962`); при `STRICT_MIXED_CEILING` не заданном они всё равно публикуются.
21. **Не использовать `arbitrage_opportunities.updated_at` для latency-аудита**; только API `updatedAt`/`lastSeenAt` или SSE.

## 8. Риски рекомендаций

- Транзакция registry sync может держать write-lock; её нужно делать короткой и не во время persist. WAL уже включён, но `synchronous=FULL` остаётся.
- Переход на `sourceUpdatedAt` может отбросить валидные медленно обновляющиеся рынки (Duel median 30 с). Нужен per-source TTL и различие «нет изменения» vs «источник не отвечает».
- Стабильный canonical id изменит существующие ID; без alias-миграции сломаются pinned/history и старые refs.
- Закрытие map-рынков по provider period может преждевременно убрать рынок, если score-фид отстаёт. Нужен `ended=true`/period boundary + fallback.
- Исправление `scheduledStartAt` может сделать часть событий «future» и временно отключить gating; нужен fallback на `gameStartTime`/`start_time`.
- `STRICT_MIXED_CEILING=true` скроет потенциально реальные арбитражи; лучше флаг и ручное подтверждение, а не полное подавление.

## 9. Ограничения аудита

- `live_snapshots` не хранит историю версий: в БД только последний snapshot каждого источника. Историю 12:04–12:35 пришлось собирать из логов и периодических API-срезов.
- `odds_quote_history`/`arbitrage_history` — не per-cycle; использовать их для точной задержки нельзя.
- Полные Gamma/CLOB payloads не сохранялись; время `sourceUpdatedAt` взято из уже нормализованных quote metadata.
- Один срез `live_snapshots` может быть на 0.5–1 с моложе/старше API-ответа; в таблицах указаны конкретные timestamp’ы.
- Во время аудита `live-worker.ts` изменился (13:14:57 local). Проверялись текущие строки; ветка `unchanged` и её поведение сохранились.
- Секреты не включались; admin-token и локальные пути к профилям не печатались.

## 10. Ключевые файлы/строки

| Файл | Строки | Что |
|---|---|---|
| `packages/backend/src/pipeline.ts` | 304, 465–469 | `observedAt` live-котировки = `snapshot.capturedAt` |
| `packages/backend/src/pipeline.ts` | 517–528, 572–581 | `mark('match')` → `syncCanonicalRegistry` → `runEngine` → `mark('engine')` |
| `packages/backend/src/pipeline.ts` | 675–690 | `PERSIST_INTERVAL_MS=120000`; current-state БД отстаёт |
| `packages/backend/src/collectors/live-worker.ts` | 126–137, 230–234 | `persist` ставит новый `capturedAt`; `unchanged` republish |
| `packages/backend/src/status/canonicalRegistry.ts` | 350–380 | `syncCanonicalRegistry`; refs только Polymarket |
| `packages/backend/src/status/canonicalRegistry.ts` | 139, 229–238 | SELECT после каждого upsert; autocommit |
| `packages/backend/src/status/gammaCatalog.ts` | 154 | `scheduledStartAt = event.startDate ?? event.gameStartTime` |
| `packages/backend/src/matching/eventMatcher.ts` | 28, 493–496 | окно merge 15 мин |
| `packages/backend/src/matching/eventMatcher.ts` | 544–550 | ID из member-key; start = первый найденный |
| `packages/backend/src/engine/arbitrage.ts` | 268–330 | map number/line в group key |
| `packages/backend/src/engine/arbitrage.ts` | 798–808, 941–962 | live обходит settlement-shift; ceiling 5% только сортирует |
| `packages/backend/src/engine/freshness.ts` | 20–58, 73–90 | freshness по `observedAt`; leg skew по `observedAt` |
| `packages/backend/src/sources/polymarket.ts` | 784–788, 812–813 | startTime fallback; `sourceUpdatedAt` из CLOB |
| `packages/backend/src/sources/polymarket.ts` | 845–854, 951–970 | `conditionalMap` только map3+; live gate без period/status |
| `packages/backend/src/sources/betboom.ts` | 502–522 | существующий пример проверки `sourceUpdatedAt` |
| `docs/audits/live-speed.md` | 21–29 | измеренные интервалы изменения цен (Duel 30.3/66.4 с, Poly 0.699/3.9 с) |

## 11. Итог

- **Event-level matching Duel ↔ Polymarket:** 5/5 проверенных одновременных пар сопоставлены верно (same `canonicalEventId`, participants, home/away, совместимые family). Ложных склеек map2/map3, match_winner/map_winner и инверсий home/away в проверенных данных нет.
- **Froglings — Team Synapse, map 2:** Duel не публиковал map 2; у него была только map 3 (следующая карта), у Polymarket — map 2 и match winner. Пара не возникала, что для сравнения карт правильно. Но в 12:10, когда Duel уже убрал событие, Polymarket map 2 оставался live с `0.001`; status `finished` пришёл в 12:13:33 — это lifecycle-риск.
- **Задержка 3–4 с (и больше) реальна:** основной вклад — `syncCanonicalRegistry` в фазе `engine` (4–5 с на цикл), плюс независимый snapshot-skew ног (до 5.3 с) и source-задержка Duel/Polymarket. В конкретном 10.4% Duel+Poly кейсе opportunity была опубликована через 4.376 с после старта цикла, когда Poly-нога была уже 9.8 с, а Duel-нога — 4.5 с; к следующему срезу цены разошлись и арбитраж исчез.
- **Главные системные проблемы:** нестабильный `canonicalEventId`, два параллельных Polymarket canonical-контура, `scheduled_start_at` из даты листинга, отсутствие source-time freshness и запись canonical registry в критический путь публикации.

Отчёт: `docs/audits/live-match-duel-polymarket.md`.
