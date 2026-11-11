# BetBy live stateful cursor (prototype)

Статус: **прототип, по умолчанию выключен**. В production не активирован,
`start.cmd` и production-профили не менялись. При `BETBY_LIVE_CURSOR=false`
live-worker работает по прежней схеме: version list → snapshot-чанки →
`LIVE_BETBY_DELTA_HOPS` (по умолчанию 3) → full retry при partial.

Документ описывает реализацию, флаг, тесты, read-only shadow на Duel/BC.Game,
метрики, риски и порядок активации/отката.

## Зачем

Для BetBy white-label live-worker сейчас каждый цикл делает:

1. `GET /api/v4/live/brand/{brand}/{lang}/0` — version list;
2. читает все snapshot-чанки;
3. делает до `LIVE_BETBY_DELTA_HOPS` delta-hop'ов от курсора последнего чанка;
4. при `partial` не обновляет `knownVersions`, но всё равно публикует то, что
   успело прочитаться.

Из-за этого:

- полный путь после snapshot может отставать на десятки секунд (shadow ниже
  показывает 16–28 с на BC.Game);
- partial full read может выглядеть как полный snapshot;
- delta-chain ограничен 3 hops и не гарантирует догон до head.

Прототип вместо этого один раз сохраняет полный baseline в памяти воркера и
дальше следует за `version`-курсором, который отдаёт последний полученный
чанк. Каждый delta применяется к полному in-memory state; неполный ответ не
заменяет state и не публикуется как полный.

## Файлы

- `packages/backend/src/session/betby-live-cursor.ts` — state, merge,
  cursor follower, baseline/resync, bounded state, feature flag/config.
- `packages/backend/src/session/betby-live-cursor.test.ts` — 20 unit-тестов
  (flag off, baseline+delta, deletion, partial, timeout, resync, rewind,
  terminal chunk, allowlist, «не догнала за цикл»).
- `packages/backend/src/collectors/live-worker.ts` — единственная точка
  интеграции, внутри `runHttpLive()`; при выключенном флаге код прежний.
- `tools/bench/betby-live-cursor-shadow.mts` — read-only shadow: гоняет
  production-shaped reader и периодически сравнивает его state с полным live
  чтением. Пишет только temp JSONL/JSON.
- `docs/audits/betby-live-cursor.md` — этот документ.
- `.env.example` — пример переменных, флаг `false`.

Не менялись: `start.cmd`, registry, API, matching/engine, snapshot-таблицы,
другие источники (`1win`, `cloudbet`, `melbet`, `olimpbet`, `polymarket`,
`stake`, `winline`, `zenit`, `fonbet`, `betboom`).

## Флаг и env

Единственный включатель — `BETBY_LIVE_CURSOR` (default `false`). Остальные
переменные имеют консервативные значения и читаются один раз при старте
live-worker.

| Переменная | Default | Назначение |
|---|---:|---|
| `BETBY_LIVE_CURSOR` | `false` | Включает stateful live path |
| `BETBY_LIVE_CURSOR_VENUES` | пусто = все BetBy | Allowlist: `duel,bcgame,...`; явный неизвестный список = выключено |
| `BETBY_LIVE_CURSOR_RESYNC_MS` | `300000` | Периодический полный rebase (мин. 30 с) |
| `BETBY_LIVE_CURSOR_STALE_MS` | `120000` | Rebase, если `generated` state старше; `0` = off |
| `BETBY_LIVE_CURSOR_EVENT_TTL_MS` | `60000` | Событие без упоминания в чанках дольше TTL удаляется и перепроверяется полным rebase в том же цикле; `0` = off |
| `BETBY_LIVE_CURSOR_SNAPSHOT_SYNC_MS` | `5000` | Как часто проверять version list и подмешивать новые snapshot-чанки (новые события); `0` = off |
| `BETBY_LIVE_CURSOR_RETRY_MS` | `10000` | Backoff после неудачного full read |
| `BETBY_LIVE_CURSOR_MAX_DELTAS` | `20` | Максимум delta hops за цикл (1–100) |
| `BETBY_LIVE_CURSOR_CYCLE_MS` | `1500` | Wall-clock бюджет цикла; ограничивает одно `poll()` |
| `BETBY_LIVE_CURSOR_MAX_DELTA_BYTES` | `8000000` | Слишком большая delta → rebase |
| `BETBY_LIVE_CURSOR_MAX_EVENTS` | `50000` | Soft cap; превышение → rebase, state не обрезается |
| `BETBY_LIVE_CURSOR_TIMEOUT_MS` | `5000` | Long-poll timeout курсора; фактически `min(это, остаток CYCLE_MS)` |
| `BETBY_LIVE_CURSOR_FULL_TIMEOUT_MS` | `20000` | Timeout одного snapshot-чанка |
| `BETBY_LIVE_CURSOR_FULL_BUDGET_MS` | `60000` | Бюджет полного snapshot |
| `BETBY_LIVE_CURSOR_MAX_CHUNKS` | `40` | Cap snapshot-чанков |
| `BETBY_LIVE_CURSOR_GAP_MS` | `50` | Пауза между snapshot-чанками |
| `BETBY_LIVE_CURSOR_MERGE` | `spec` | `spec` (максимальный recall) или `market` |

При включённом флаге `LIVE_BETBY_DELTA_HOPS` не используется. При выключенном
— используется ровно как раньше.

Важно: allowlist с опечаткой (`BETBY_LIVE_CURSOR_VENUES=not-a-venue`) даёт
пустой список и **выключает** путь, а не включает его для всех venue.

## Архитектура

### 1. Baseline

Первый `poll()` (и каждый resync) делает полный live read через существующий
`fetchBetbyLiveHttp()` с `deltaHops: 0`, `maxChunks`, `budgetMs`, таймаутами и
переданными descriptions. Baseline принимается только если:

- нет `networkFailure`;
- `partial === false` (version list не обрезан, все чанки ответили, бюджет не
  исчерпан);
- есть хотя бы один chunk;
- у последнего чанка есть числовой `version` (next cursor).

Иначе baseline **отклоняется**: старый state остаётся, новый не создаётся, в
лог идёт причина (`partial full read`, `network failure`, `empty full read`,
`full snapshot has no cursor`). Первый неудачный baseline ничего не публикует.
Повтор — после `RETRY_MS`.

### 2. Cursor

Курсор — поле `version` последнего чанка/дельты (это next cursor, не id
самого чанка). Следующий запрос:

```
GET /api/v4/live/brand/{brand}/{lang}/{cursor}
```

Сервер держит long poll (обычно до 4–5 с), если изменений нет. Reader
ограничивает запрос остатком `CYCLE_MS` (минимум 250 мс), поэтому один
`poll()` не может залипнуть на минуты.

Правила применения ответа:

- `version` отсутствует → ошибка (нельзя двигать курсор);
- `version === requested` — обычно heartbeat. Если тело содержит события,
  оно применяется **один раз**; повтор с тем же телом и версией — heartbeat
  (защита от дублей через SHA-1 тела);
- `version !== requested`:
  - если версия уже в `knownVersions` — это rewind/дубль, state не трогаем,
    форсируем rebase;
  - иначе delta применяется, курсор становится новым `version`;
- HTTP 404/410 → курсор устарел, немедленный rebase;
- timeout → idle: state сохраняется, публикуется как последний полный;
- прочие ошибки/не-JSON/нет version → state сохраняется, публикуется с
  `stale=true`, retry; после 3 подряд ошибок — rebase;
- delta больше `MAX_DELTA_BYTES` → rebase без применения.

### 3. Merge и tombstones

Правила скопированы с проверенного prematch-shadow:

- `events[id] === null` — удалить событие;
- `desc` — merge полей описания;
- `markets[id] === null` — удалить рынок;
- `markets[id]` — обновить specifiers/outcomes; в `spec`-режиме нетронутые
  specifiers сохраняются, в `market` — рынок заменяется целиком;
- event без `markets` — цены не менялись;
- `null` для specifier внутри рынка — удалить только этот specifier.

Tombstones хранятся в bounded map (10 000 записей, старые вытесняются). Событие
или рынок, пришедший снова, удаляет свой tombstone.

`knownVersions` — bounded set (20 000) версий baseline и применённых дельт. Он
нужен для обнаружения rewind/дубля, а не для пропуска изменений.

### 4. Rebase / resync

Полный rebase выполняется, если:

- state ещё нет (baseline);
- прошло `RESYNC_MS` (default 5 мин);
- `stateGeneratedAt` старше `STALE_MS` (default 2 мин);
- истёк `EVENT_TTL_MS` хотя бы для одного события (default 60 с);
- курсор 404/410;
- delta больше лимита;
- 3 последовательные ошибки;
- `eventCount` превысил `MAX_EVENTS` (soft cap, state не обрезается);
- после неудачного forced/stale rebase истёк backoff.

Кандидат строится отдельно и подменяет state только после полной валидации.
Неудачный rebase не сбрасывает старый state. Если он был, live-worker
продолжает публиковать последний полный state с пометкой `stale` в логах.

### 5. Bounded state

- tombstones: 10 000;
- `knownVersions`: 20 000;
- `MAX_DELTA_BYTES`: защита от гигантской дельты;
- `MAX_DELTAS` + `CYCLE_MS`: ограничение работы за цикл;
- `MAX_EVENTS`: soft cap (при превышении — rebase; события не выбрасываются,
  чтобы не публиковать частичный state);
- периодический rebase ограничивает накопление устаревших рынков.

### 6. Публикация

State конвертируется в тот же `RawQuote[]`, что и раньше:

```
BetbyLiveCursorState.toCapture() → captureToQuotes() → filter(isLive === true)
```

То есть matching/engine получают тот же формат; изменений в matching нет.
Публикуется только полный state на текущем курсоре. Partial baseline,
недогнанная delta и heartbeat не создают «частичный snapshot»: state либо
применён целиком, либо остался прежним. На heartbeat/timeout публикуется
последний полный state (как прежняя ветка `result.unchanged`).

`behind=true` означает только «остановились по бюджету/лимиту hops, не дошли
до heartbeat», а не «частичный state». Следующий цикл продолжит с курсора.

### 7. Source timestamp (`generated`)

BetBy отдаёт `generated` в каждом live-чанке (epoch ms). Теперь он доходит до
`RawQuote.sourceUpdatedAt` в обоих путях:

- **полный путь**: `captureToQuotes()` строит `eventId -> generated` по всем
  `liveChunks` (для события, встретившегося в нескольких чанках, берётся
  максимальный `generated`);
- **cursor state**: у каждого события хранится `generated` чанка, который
  последним его упомянул; `toCapture()` передаёт эту карту явно, чтобы единый
  `generated` синтетического чанка не «омолодил» тихие события;
- если `generated` в чанке нет, поле **не выставляется**: `receivedAt` и
  `stateGeneratedAt` не подменяют источник. Значения вне epoch-ms диапазона
  также игнорируются, чтобы не принять секунды за миллисекунды.

Prematch-путь не меняется: `sourceUpdatedAt` добавляется только к live-котировкам.
Matching/engine не менялись; поле `RawQuote` аддитивное.

### 8. Event TTL

`EVENT_TTL_MS` (default 60 с) ограничивает жизнь события в cursor state:
если `generated` (или локальное время последнего упоминания, когда `generated`
не было) старше TTL, событие удаляется из state. В том же `poll()` выполняется
полный rebase: если venue всё ещё отдаёт событие, оно возвращается уже с
актуальным `generated` полного snapshot; если нет — остаётся удалённым.
Неудачный rebase не возвращает просроченные события: они не публикуются, пока
следующий rebase не подтвердит их у venue. Это осознанный age-out, а не
partial snapshot; в shadow он учитывается отдельно как `ttlExpired`, не как
`missingInCursor`. Tombstones (`events[id] === null`) остаются отдельной
категорией и никогда не «возвращают» удалённое.

### 9. Snapshot sync (новые события)

Live version list (`/0`) содержит `top_events_versions` и
`rest_events_versions` — версии snapshot-чанков. Их содержимое стабильно для
данной версии и меняется только при появлении новой. Новое событие может
попасть в snapshot-чанк раньше, чем его упомянет delta-цепочка; тогда cursor
без синхронизации не видел его до TTL/periodic rebase (до 60 с).

Раз в `SNAPSHOT_SYNC_MS` (default 5 с) reader читает крошечный `/0`, находит
версии, которых ещё не применял, скачивает только эти snapshot-чанки и
сливает их в state через `applySnapshotChunk()`:

- delta-cursor **не двигается**;
- существующее событие не перезаписывается более старым snapshot
  (`generated` сравним); более новый snapshot обновляет его;
- удалённые из snapshot события не воскрешаются: их убирает tombstone/TTL;
- `snapshotEventsAdded` в логах показывает, сколько новых событий нашёл sync.

Это дешевле полного rebase: version list — единицы байт, а snapshot-чанк
скачивается только когда его версия новая (на Duel — примерно раз в 20–30 с).

## Интеграция

В `runHttpLive()`:

```ts
const cursorReader = createBetbyLiveCursorReader(endpoint, {
  descriptions: descriptions ?? null,
});
```

- флаг off → `null`, дальше выполняется старый код без изменений;
- флаг on → цикл вызывает `cursorReader.poll()` и публикует `read.quotes`,
  если `read.publish === true`.

Логи:

- `cursor baseline` / `cursor resync` — info: cursor, events, quotes,
  rawMarkets, bytes, latencyMs, baselines, resyncs, notes;
- `cursor state not refreshed` — warn: status, cursor, stateAgeMs, stale,
  publish, reason, notes;
- `cursor delta` — debug: cursor, applied, behind, events, deleted totals,
  bytes;
- обычный `live: accepted/...` от `persist()`.

Браузер, профиль и `start.cmd` не используются и не меняются. Это тот же
HTTP-путь white-label воркеров (duel, riobet, bcgame, 500casino; roobet live
сейчас запрещён профилем).

## Тесты

```powershell
cd C:\Project756\packages\backend
npx.cmd vitest run src/session/betby-live-cursor.test.ts
npm.cmd test
npm.cmd run typecheck
npm.cmd run typecheck:tests
npm.cmd run build
```

Результат на этой ветке:

- `betby-live-cursor.test.ts`: **20 тестов passed**;
- весь backend: **737 тестов passed** (58 files), включая shadow (12) и
  `duel-live`/`betby-collect`/`betby` timestamp-тесты;
- typecheck, typecheck:tests и build проходят.

Что покрыто:

1. flag off: config false, reader `null`, fetch не вызывается;
2. парсинг флага/allowlist/merge mode/TTL; неизвестный allowlist = disabled;
3. baseline + delta: цены, cursor advance, heartbeat;
4. deletion: `event: null`, `market: null`, specifier-null;
5. partial baseline: state не создаётся, публикации нет; следующий полный
   baseline проходит;
6. cursor timeout: idle, старый state сохранён и публикуется;
7. resync по интервалу: полный snapshot заменяет state;
8. cursor 404: ошибка, последний полный state публикуется, затем rebase;
9. rewind/known version: повторная версия не применяется;
10. terminal same-version payload: применяется один раз, повтор игнорируется;
11. delta chain не догнала за цикл: state полный на текущем курсоре,
    `behind=true`, следующий poll продолжает и доходит до heartbeat;
12. source timestamp: у каждого события свой `generated`, delta обновляет
    только затронутые события; полный путь выводит карту из чанков;
    explicit map имеет приоритет; без `generated` поле не выдумывается;
13. TTL: старые события удаляются, полный rebase в том же цикле возвращает их
    с актуальным timestamp; при неудачном rebase они не публикуются;
    `EVENT_TTL_MS=0` выключает TTL;
14. snapshot sync: новое событие из version-list snapshot добавляется без
    сдвига delta-cursor; более старый snapshot не откатывает цену;
15. TTL-age-out и specifier-tombstone классифицируются в shadow отдельно от
    missing/tombstone.
16. suspended outcome (`b:1`/`k<=1`) не считается missing, если cursor
    новее full quote; более старый cursor не скрывает пропажу.

Тесты используют fake fetch, без реальной сети. Реальный live в CI не нужен.

## Read-only shadow

Инструмент:

```powershell
cd C:\Project756
npx.cmd tsx tools/bench/betby-live-cursor-shadow.mts duel 120 30
npx.cmd tsx tools/bench/betby-live-cursor-shadow.mts bcgame 120 30
```

Он форсирует флаг только в своём процессе, не запускает/останавливает
production, не открывает production БД, не публикует snapshot. Артефакты —
`%TEMP%\opencode\betby-live-cursor-shadow\...`.

Параметры shadow-прогона: 120 с, сравнение раз в 30 с, warm-up 15 с, полное
чтение текущим production-путём (`deltaHops: 3`), курсор — с `CYCLE_MS=5000`
и `MAX_DELTAS=100`, чтобы state успевал догонять.

### Duel, 120 с

Прогон: `duel-2026-11-09T12-39-45-584Z`.

| Метрика | Значение |
|---|---:|
| Циклы | 22 (1 baseline + 21 delta) |
| Ошибки poll | 0 |
| Применено delta | 122 |
| Cursor body bytes | 3 040 344 |
| Full reads / payload | 4 / 2 355 132 B |
| Partial full reads | 0 |
| Сравнений | 4 |
| Финальный full read | 2 395 мс, 5 чанков, 259 quotes |
| Финальный cursor state | 192 events, 259 quotes, 3 470 мс age |
| Quotes common / missing / extra | 259 / 0 / 0 |
| Quotes fullDeleted | 0 |
| Events common / missing / extra | 192 / 0 / 0 |
| Events fullDeleted | 1 |
| Quote coverage | 100% |
| Event coverage | 99.482% |
| Price changed | 7 / 259 (2.703%), p50 0.2, p95 2.7 |
| Divergence (порог 0.5%) | false |

Все 4 сравнения:

| # | full age | cursor age | missing Q | extra Q | fullDeleted Q | changed Q | quote cov |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 18.9 с | 3.0 с | 0 | 13 | 10 | 96 | 91.8% |
| 2 | 23.3 с | 3.3 с | 5 | 11 | 10 | 102 | 90.8% |
| 3 | 28.2 с | 3.3 с | 0 | 11 | 12 | 116 | 92.0% |
| 4 | 2.4 с | 3.5 с | 0 | 0 | 0 | 7 | 100% |

Первые три сравнения — это не «cursor разошёлся», а полный 3-hop путь,
который отстал на 19–28 с: cursor в этот момент был свежее и содержал
события/рынки, которых полный путь ещё не видел (`extra Q`). Когда обе
стороны оказались рядом по времени (сравнение 4), совпадение было полным:
0 missing, 0 extra, 100% quote coverage, 7 изменённых цен за время 2.4-секундного
full read.

### BC.Game, 120 с

Прогон: `bcgame-2026-11-09T12-42-00-506Z`.

| Метрика | Значение |
|---|---:|
| Циклы | 21 (1 baseline + 20 delta) |
| Ошибки poll | 0 |
| Применено delta | 145 |
| Cursor body bytes | 3 679 071 |
| Full reads / payload | 4 / 2 258 623 B |
| Partial full reads | 0 |
| Сравнений | 4 |
| Финальный full read | 3 292 мс, 5 чанков, 244 quotes |
| Финальный cursor state | 200 events, 246 quotes, 4 914 мс age |
| Quotes common / missing / extra | 233 / 0 / 13 |
| Quotes fullDeleted | 11 |
| Events common / missing / extra | 194 / 0 / 6 |
| Quote coverage | 90.661% |
| Event coverage | 95.098% |
| Price changed | 87 / 233 (37.3%) |
| Divergence (порог 0.5%) | true: 13 quote(s) only in cursor |

Все 4 сравнения:

| # | full age | cursor age | missing Q | extra Q | fullDeleted Q | changed Q | quote cov |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 16.2 с | 4.3 с | 2 | 5 | 7 | 77 | 94.4% |
| 2 | 20.1 с | 4.2 с | 0 | 9 | 7 | 95 | 93.9% |
| 3 | 26.7 с | 4.8 с | 2 | 8 | 23 | 84 | 87.5% |
| 4 | 26.8 с | 4.9 с | 0 | 13 | 11 | 87 | 90.7% |

Интерпретация:

- полный 3-hop путь на BC.Game стабильно отставал на **16–27 с**, cursor — на
  **4–5 с**; поэтому `extra Q` (5–13) — это в основном cursor-ahead, а не
  лишние данные;
- `missing Q` 0–2 (0–0.8%) в двух из четырёх сравнений — кандидат на более
  длинный shadow; это не доказанный баг merge, но и не «0», поэтому включать
  venue без дополнительного прогона нельзя;
- `fullDeleted` (7–23) — cursor применил `null`-tombstones, а полный путь их
  не применяет; это ожидаемое поведение полного пути, отмеченное ещё в
  prematch-shadow;
- `changed Q` 33–39% — цена полного пути устарела на 16–27 с; comparison не
  является синхронным ground truth для быстро меняющегося live-рынка.

### Дополнительный 20-hop stress (не success metric)

Прогон `bcgame-2026-11-09T12-44-23-381Z` с
`BETBY_LIVE_CURSOR_SHADOW_FULL_HOPS=20`: полный read занимал ~9.5 с и 22
чанка. В последовательном shadow это «замораживало» cursor на время full read,
cursor отставал на 11–14 с, а к концу venue/proxy начал отдавать
`fetch failed` (25 error-циклов, один неудачный rebase). Во время этого прогона
(13:45 локально) внешний процесс перезапустил production-стек (все backend и
worker процессы созданы в 13:45:25–28); команды start/stop/restart из этой
задачи не выполнялись. Сетевые ошибки могли быть связаны с этим внешним
перезапуском и конкуренцией за прокси, поэтому прогон тем более не является
чистым success metric. Reader при этом:

- не потерял последний полный state;
- продолжил публиковать его с `stale=true`;
- сделал backoff и повтор;
- не публиковал partial.

Этот прогон не используется как подтверждение точности: он показывает
ограничение последовательного shadow (full read блокирует cursor) и то, что
дополнительные тяжёлые full reads может не выдержать venue/proxy. Для
production-пути это аргумент за cursor-only режим и против частых full read.

### Честные ограничения shadow

- Сравнение не одновременное: full read занимает 2–10 с, cursor state
  меняется во время чтения.
- 3-hop full path сам является stale; он не является истиной в последней
  инстанции.
- Прогоны только на Duel и BC.Game, по 120 с; Riobet/500 Casino не
  проверялись, roobet live отключён профилем.
- Реальный launch production не выполнялся; флаг не включался.
- Артефакты temp; секреты/прокси не логируются.

## Метрики и что смотреть

В JSON-логах:

- `cursor baseline` / `cursor resync`: `cursor`, `events`, `quotes`,
  `rawMarkets`, `bytes`, `latencyMs`, `baselines`, `resyncs`, `notes`;
- `cursor state not refreshed`: `status`, `cursor`, `stateAgeMs`, `stale`,
  `publish`, `reason`, `notes`;
- `cursor delta` (debug): `applied`, `behind`, `events`,
  `deletedEventsTotal`, `deletedMarketsTotal`, `expiredEventsTotal`,
  `snapshotSyncs`, `snapshotEventsAdded`, `bytes`;
- `live: ... accepted ...` — фактическая публикация.

Рекомендуемые пороги для первого окна:

- `stateAgeMs` p95 < 5 с (при `CYCLE_MS=1500`);
- cursor error rate < 1% циклов;
- resync не чаще `RESYNC_MS`, кроме forced по 404/410/oversize;
- missing quotes относительно полного чтения — 0; допустимые единичные
  расхождения расследовать, а не игнорировать;
- `fullDeleted` — нормально для полного пути, но резкий рост должен
  объясняться реальными удалениями рынков;
- нет логов `partial full read` как опубликованного snapshot.

Отдельного API-счётчика нет: метрики — структурные логи live-worker.

## Риски и ограничения

- **Семантика delta недокументирована.** Проверены `null` события, рынка и
  specifier. Другие tombstone-формы (например, `state`-переходы) могут
  требовать rebase; поэтому он обязателен.
- **State только в памяти.** Рестарт воркера = новый baseline; между
  рестартами state не переносится.
- **Stale markets.** `spec`-merge сохраняет нетронутые specifiers и может
  держать устаревшую линию до rebase. `market`-режим теряет recall. Выбор
  режима — после shadow на конкретном venue.
- **MAX_EVENTS — soft cap.** State не обрезается, чтобы не публиковать
  частичный snapshot; при реальном превышении будет rebase, а не eviction.
- **Long poll.** Idle-цикл может ждать до `min(TIMEOUT_MS, CYCLE_MS)`; это
  ожидание, а не задержка изменения. При частых heartbeat возможен более
  частый polling, чем у старого пути.
- **Трафик.** Steady-state дешевле полного snapshot, но при idle всё равно
  идут маленькие запросы каждые ~1.5 с. Нужны лимиты/ToS-проверка.
- **Сетевые сбои.** При ошибке публикуется последний полный state с
  `stale=true`; если venue недоступен долго, лучше остановить источник, а не
  считать старые цены свежими. Порог свежести задаётся
  `LIVE_SNAPSHOT_MAX_AGE_MS`/engine и не менялся.
- **Один writer на venue.** Нельзя запускать два live-worker одного venue с
  включённым флагом: они будут дублировать запросы, хотя публикация атомарна.
- **Флаг читается при старте воркера.** Изменение env требует штатного
  рестарта; в этом прототипе рестарт не выполнялся.
- **Allowlist.** Неизвестное значение явно выключает путь; это защита от
  опечатки, но требует внимательности.
- **Matching/engine не менялись.** Любое расхождение формата `RawQuote` —
  баг прототипа; покрыто тестами и comparison.

## Активация и rollback

Порядок (не выполнен в этой задаче):

1. Оставить `BETBY_LIVE_CURSOR=false` в production.
2. Запустить read-only shadow на целевом venue (2–5 мин, лучше в спокойное
   окно) и разобрать `missingInCursor`, `extraInCursor`, `fullDeleted`,
   `changed`, `fullAge/cursorAge`.
3. Включить один venue, например:
   ```
   BETBY_LIVE_CURSOR=true
   BETBY_LIVE_CURSOR_VENUES=duel
   BETBY_LIVE_CURSOR_RESYNC_MS=300000
   BETBY_LIVE_CURSOR_CYCLE_MS=1500
   ```
4. Перезапустить только этот live-worker штатным способом (не через
   `start.cmd` из этого прототипа; рестарт production здесь не выполнялся).
5. Наблюдать 24–48 ч: state age, ошибки, resync, missing quotes относительно
   периодического shadow, отсутствие partial-публикаций.
6. Расширять allowlist по одному venue.

Rollback:

- выставить `BETBY_LIVE_CURSOR=false` и штатно перезапустить воркер — старый
  путь (`fetchBetbyLiveHttp` + delta hops) не изменён;
- либо убрать блок `createBetbyLiveCursorReader`/ветку в `runHttpLive()`;
- state в памяти исчезает при рестарте, БД/файлы не затронуты;
- откатывать нечего в matching/engine — они не менялись.

## Почему не включать без shadow

1. Протокол delta недокументирован; tombstones проверены только для
   `null`-события/рынка/specifier. Ошибка merge может скрыть рынок или
   оставить удалённый.
2. Live-книга меняется каждую секунду; полный 3-hop путь сам отстаёт на
   16–28 с (BC.Game), поэтому «совпало с full read» — не всегда корректный
   критерий. Нужно смотреть на missing/extra и freshness вместе.
3. BC.Game показал 0–2 missing quotes (0–0.8%) в двух сравнениях. Это
   достаточно, чтобы не включать вслепую, но недостаточно, чтобы объявить
   прототип готовым к production.
4. Partial/timeout-поведение на реальном venue проверено только
   ограниченно; unit-тесты не заменяют длительный shadow.
5. Включение флага — это изменение публикуемого live feed. Без отдельного
   решения main и наблюдения за venue 24–48 ч это не делается.

## Примечание о внешнем перезапуске production

Во время работы (09.11.2026, около 13:45 локального времени) production-стек
был перезапущен внешним процессом: backend и все worker-процессы имеют
creation time 13:45:25–28. Из этой задачи не выполнялись `start.cmd`,
`stop.cmd`, `restart` или иные команды управления production. После перезапуска
`GET http://127.0.0.1:4000/api/health` отвечает `200`/`ok`.

Проверено, что `BETBY_LIVE_CURSOR` отсутствует в `start.cmd`, `tools/backend.cmd`,
`config/` и `.env`; production-воркеры запущены без флага. То есть они
исполняют новый код live-worker'а по старой ветке (`cursorReader === null`),
поведение feed не меняется. Если перезапуск был нежелателен, это ограничение
внешнего supervisor/watcher'а, а не действие прототипа; откатывать код не
требуется, пока флаг выключен.

## Итог

- Реализован минимальный stateful cursor merge для BetBy live, только внутри
  `runHttpLive()`, за флагом `BETBY_LIVE_CURSOR` (default false).
- При выключенном флаге поведение и файлы запуска не изменены.
- 20 unit-тестов cursor, 737 backend-тестов, typecheck/tests/build — зелёные.
- Read-only shadow 120 с на Duel и BC.Game: cursor state не публикует
  partial, держит полный state, показывает свежесть лучше полного пути;
  на Duel финальное сравнение 100% quote coverage / 0 missing / 0 extra,
  на BC.Game — 0 missing в 2 из 4 сравнений и 0–2 missing в остальных при
  полном пути, отставшем на 16–27 с.
- Production не активирован; нужен более длинный shadow и решение main.

## Дополнительный 30-минутный shadow (09.11.2026)

Запуск: `duel-2026-11-09T13-40-03-792Z`, 1800 секунд, сравнение раз в 60 секунд,
production-shaped full path (`deltaHops: 3`) против cursor state.

| Метрика | Результат |
|---|---:|
| Циклы | 319 (1 baseline, 314 delta, 4 idle) |
| Ошибки poll | 0 |
| Сравнения | 29 |
| Финальные quotes full / cursor | 347 / 331 |
| Финальные events full / cursor | 225 / 210 |
| Финальная quote coverage | **92.55%** |
| Финальные missing quotes / events | **6 / 5** |
| Финальные extra quotes / events | 4 / 0 |
| Финальный cursor state age | 1.5 с |
| Финальный cursor quote age p50 / p95 | 16.7 с / **250.8 с** |
| Финальный full quote age p50 / p95 | 1.5 с / 1.5 с |
| Cursor latency p50 / p95 | 4.99 с / 5.21 с |
| Behind cycles | 314 / 319 |

Вывод: 30 минут **не подтверждают готовность**. Пропущенные события и
особенно cursor quote age p95 в сотнях секунд означают, что cursor state
удерживает старые события/рынки; production-путь не имеет source timestamp для
Duel, поэтому engine считает их свежими по времени snapshot. Включать Duel в
production в таком состоянии нельзя.

Следующие шаги до повторного shadow:

- добавить/пробросить source timestamp каждого BetBy-события в `RawQuote`
  (тогда source-age gate сможет отсекать старые события);
- ограничить время жизни event в cursor state (TTL/prune) или чаще делать
  полный rebase;
- разобрать missing events/quotes последнего сравнения;
- после исправления прогнать 24 часа и только затем включать один venue.

Разбор причин и исправления — в следующем разделе.

## Исправления после 30-минутного shadow (09.11.2026)

### Что изменено

1. **Source timestamp.** `BetbyCapture` получил карту
   `generatedByEvent`; `captureToQuotes()` выводит её из реальных live-чанков
   для полного пути. Cursor state хранит `generated` последнего чанка каждого
   события и передаёт карту в `toCapture()` явно. `eventsToQuotes()` ставит
   `RawQuote.sourceUpdatedAt` только для live-котировок и только из реального
   `generated` (epoch ms). Если `generated` нет или значение не похоже на
   epoch-ms, поле отсутствует — `receivedAt` не подставляется.
2. **TTL старых событий.** `BETBY_LIVE_CURSOR_EVENT_TTL_MS` (default `60000`,
   `0` = off). В начале каждого `poll()` события старше TTL удаляются; в том же
   цикле делается полный rebase, чтобы venue переподтвердил их. Успешный
   rebase возвращает всё, что venue реально отдаёт; неудачный не возвращает
   просроченные события. `expiredEvents` — отдельная категория, не tombstone.
3. **Follow loop / missing.** Само следование за курсором не теряло дельты:
   `behind=true` в 30-минутном прогоне означал «бюджет цикла кончился на
   непрерывном потоке дельт», а не отставание. Причин missing было три, и все
   разобраны:
   - **sequential shadow**: пока full read 2–10 с читает книгу, cursor не
     опрашивается; shadow теперь догоняет cursor до `generated`, который видел
     full read, и только потом сравнивает;
   - **новые события в snapshot-чанках**: delta-цепочка может упомянуть их
     позже. Добавлен snapshot sync раз в `SNAPSHOT_SYNC_MS`: version list →
     только новые snapshot-версии → merge без движения cursor;
   - **артефакт full read**: его 3 delta-hop'а могут добавить событие, а
     следующий hop удалить (`events[id] === null`); `parsePrematch` игнорирует
     null, поэтому production-shaped full read «воскрешает» удалённое событие,
     рынок или specifier. Cursor, наоборот, никогда не возвращает удалённое.
     Shadow вычисляет net-tombstones (`e|`, `m|`, `s|`) по всей цепочке full
     read и исключает такие котировки из ground truth, а не считает их missing;
   - **suspended outcome**: cursor получил более новое состояние рынка, где
     исход заблокирован (`b: 1`) или цена невалидна (`k <= 1`); production
     parser законно не публикует такую котировку, а старый full read ещё
     держит прежнюю цену. Shadow исключает full quote только если
     `generated` cursor-события не старше `sourceUpdatedAt` full quote; если
     cursor потерял валидный рынок, это по-прежнему missing.
   `fullDeleted` (cursor tombstone) и `ttlExpired` (cursor TTL) по-прежнему
   считаются отдельно; `missingInCursor` — только то, что действительно есть
   в актуальной книге и отсутствует в cursor.

### 10-минутный smoke финальной конфигурации

`duel-2026-11-09T17-37-06-959Z`, 600 с, сравнение раз в 30 с, TTL 60 с,
snapshot sync 5 с, полная классификация tombstone/suspended:

| Метрика | Значение |
|---|---:|
| Циклы / ошибки poll | 86 / **0** |
| Сравнений | 18 |
| Missing quotes во всех 18 сравнениях | **0** |
| Missing events во всех 18 сравнениях | **0** |
| Extra quotes (cursor впереди full) | 2–22 |
| `fullDeleted` quotes (cursor tombstones) | 0–15 |
| Suppressed full quotes (cursor новее, outcome `b:1`/`k<=1`) | 130 суммарно, до 11 за сравнение |
| TTL rebase | 2 |
| Snapshot syncs / новых событий / байт | 38 / 12 / 5.9 MB |
| Cursor source age p50 / p95 / max | 14.5 с / 36.0 с / 36.0 с |
| Финальные cursor/full quotes | 303 / 295 (cursor свежее) |
| Финальные missing quotes / events | **0 / 0** |
| Финальные poll errors | **0** |

Вывод smoke: после timestamp/TTL/snapshot sync и полной tombstone-классификации
(включая suspended outcomes) missing = 0 во всех 18 сравнениях, ошибок нет,
source age p95 ограничен ~36 с. Промежуточный 45-минутный прогон с неполной
классификацией дал 24 missing quote в 10 из 42 сравнений; разбор показал, что
это `b:1`/`k<=1` в более новом cursor state, а не потерянные котировки.
Предыдущий smoke с TTL 120 с давал source age p95 106 с; поэтому TTL снижен
до 60 с.

### 45-минутный shadow (финальная конфигурация)

Запуск: `duel-2026-11-09T17-48-04-283Z`, 2700 секунд, сравнение раз в 60 с,
TTL 60 с, snapshot sync 5 с, full read `deltaHops: 3`.

| Метрика | Результат |
|---|---:|
| Циклы | 427 (1 baseline, 410 delta, 2 idle, 14 resync) |
| Ошибки poll | **0** |
| Сравнений | 43 |
| Missing quotes во всех сравнениях | **0** |
| Missing events во всех сравнениях | **0** |
| Extra quotes (cursor впереди full) | 0–20 |
| `fullDeleted` quotes (cursor tombstones) | 0–14 |
| Suppressed full quotes (`b:1`/`k<=1` в cursor новее) | 163 суммарно, до 13 |
| Cursor source age p50 / p95 / max | 20.1 с / **36.0 с** / 36.5 с |
| Финальный full read | 11.0 с, 5 чанков, 335 quotes |
| Финальный cursor state | 248 events, 343 quotes, state age 0.4 с |
| Финальные cursor/full quotes | 343 / 335 (cursor свежее) |
| Финальные missing quotes / events | **0 / 0** |
| TTL rebase | 14 |
| Snapshot syncs / новых событий / байт | 150 / 44 / 24.7 MB |
| Cursor body bytes / full payload | 96.5 MB / 32.6 MB |
| Cursor latency p50 / p95 | 4.99 с / 5.19 с |

Итог 45 минут: **missing quotes 0 и missing events 0 во всех 43 сравнениях**,
ошибок poll нет, source age p95 ограничен ~36 с (было 250.8 с). `fullDeleted`
и suppressed — это удалённые/заблокированные в более новом cursor state
котировки, которые full read ещё держит; cursor их не возвращает.
`extraInCursor` 0–20 — cursor впереди уже прочитанного full snapshot, не
лишние данные. 14 resync — это TTL-rebase, не аварийные.

### 24-часовой shadow

Команда (read-only, отдельный процесс, не production):

```powershell
cd C:\Project756
npx.cmd tsx tools/bench/betby-live-cursor-shadow.mts duel 86400 300
```

Для фонового запуска используется `Start-Process` с `-RedirectStandardOutput`
/ `-RedirectStandardError` в `%TEMP%\opencode\betby-live-cursor-shadow`.
Запущено 09.11.2026 в 19:34 локального времени, отдельный процесс вне
production, флаг `BETBY_LIVE_CURSOR` в production не менялся.

- PID: `84764` (cmd/npx wrapper; node child `104268`)
- PID file: `%TEMP%\opencode\betby-live-cursor-shadow\duel-86400-20261109-193410.pid`
- stdout log: `%TEMP%\opencode\betby-live-cursor-shadow\duel-86400-20261109-193410.out.log`
- stderr log: `%TEMP%\opencode\betby-live-cursor-shadow\duel-86400-20261109-193410.err.log`
- artifacts: `%TEMP%\opencode\betby-live-cursor-shadow\duel-2026-11-09T18-34-12-744Z\`
  (`shadow.jsonl`, `report.json` — report появится через 24 ч)
- конфигурация процесса: `durationSec=86400`, `compareSec=300`,
  `fullDeltaHops=3`, `eventTtlMs=60000`, `snapshotSyncMs=5000`

Процесс оставлен работать; он read-only и не публикует snapshot. Проверить,
что он жив:

```powershell
Get-Process -Id 84764
Get-Content "$env:TEMP\opencode\betby-live-cursor-shadow\duel-2026-11-09T18-34-12-744Z\shadow.jsonl" -Tail 3
```

### Риски после исправлений

- **TTL — это политика, а не доказательство удаления.** Событие, о котором
  venue молчит дольше TTL, временно исчезает из публикации до успешного
  rebase. Для live это лучше, чем публиковать его как свежее; при массовых
  тихих рынках возможны periodic full reads каждые `EVENT_TTL_MS`.
- **`generated` — время чанка, не обязательно время изменения цены.**
  Полный snapshot перештамповывает неизменившиеся события новым `generated`;
  cursor сохраняет реальный последний chunk timestamp. Это честно по
  отношению к протоколу, но source-age gate для BetBy пока не включён
  (`LIVE_SOURCE_AGE_GATE_SOURCES` = `melbet,polymarket`), поэтому TTL —
  основной барьер от старых событий.
- **Ребаланс TTL.** Слишком короткий TTL увеличивает частоту полных чтений и
  риск missing на время недоступности full read; слишком длинный — снова
  позволяет старым событиям жить. 60 с — компромисс под `MAX_LIVE_SOURCE_AGE_MS`
  (60 с), требует наблюдения на 24-часовом shadow.
- **Snapshot sync — дополнительный трафик.** Раз в 5 с читается `/0`, а
  snapshot-чанки скачиваются только при смене версии (на Duel ~раз в 20–30 с).
  Это дешевле полного чтения каждую секунду, но дороже чистого delta-follow.
  При проблемах с квотой прокси `SNAPSHOT_SYNC_MS` можно увеличить (появится
  задержка обнаружения новых событий) или выключить (`0`).
- **Sequential shadow.** Сравнение не одновременное; catch-up уменьшает, но
  не устраняет разницу. `extraInCursor` в отчётах — это в основном cursor
  впереди уже прочитанного full snapshot, а не лишние данные. `fullNetDeleted`
  в отчёте — события, которые full-read цепочка добавила и затем удалила, но
  `parsePrematch` их не убрал; именно они раньше выглядели как `missing`.
- **Один writer на venue** и in-memory state после рестарта — как раньше.

## Итог после исправлений (09.11.2026)

- Флаг `BETBY_LIVE_CURSOR` остался `false`; `start.cmd`, production env и
  сервисы не менялись.
- Source timestamp из BetBy `generated` теперь есть в полном и cursor-пути;
  TTL 60 с не даёт старым событиям публиковаться как свежие; snapshot sync
  5 с находит новые события, которые delta-цепочка ещё не упомянула;
  specifier-tombstones и suspended outcomes не считаются missing.
- 45-минутный shadow Duel: 427 циклов, **0 ошибок poll**, 43 сравнения,
  **missing quotes 0 / missing events 0 во всех**, source age p95 36.0 с,
  cursor state свежее full read в финале (343 vs 335 quotes).
- 10-минутный smoke перед ним: 18/18 сравнений с missing 0.
- Тесты: 20 cursor-тестов, 12 shadow-тестов, **737 backend-тестов**;
  typecheck, typecheck:tests, build — зелёные.
- 24-часовой read-only shadow запущен отдельным процессом (`PID 84764`,
  artifacts `%TEMP%\opencode\betby-live-cursor-shadow\duel-2026-11-09T18-34-12-744Z\`)
  и оставлен работать.
- Duel по 45-минутным метрикам технически готов к controlled canary, но
  production не включался. Для включения лучше дождаться зелёного 24-часового
  shadow и затем включать один venue с наблюдением.
