# BetBy cursor shadow

Статус: реализован отдельный диагностический контур. В production не подключён,
публичный feed не изменён. Флаг по умолчанию выключен.

## Зачем

BetBy white-labels (Duel, Riobet, Roobet, BC.Game, 500 Casino) отдают prematch
и live одним и тем же протоколом:

```
GET /api/v4/{prematch|live}/brand/{brand}/{lang}/0       — version list
GET /api/v4/{prematch|live}/brand/{brand}/{lang}/{version} — chunk / delta
GET /api/v3/descriptions/brand/{brand}/markets/{lang}    — описания рынков
```

Текущий полный путь каждый цикл читает version list, все snapshot-чанки и
`deltaHops` (по умолчанию 3). Cursor-контур вместо этого один раз сохраняет
baseline и далее следует за курсором, который отдаёт последний чанк.

Shadow нужен, чтобы измерить на реальном venue:

- совпадение событий, рынков и котировок cursor-состояния с полным чтением;
- расхождение цен;
- свежесть (`generated` источника) и задержку обновления;
- трафик и latency baseline / delta / full-read;
- случаи, когда полный путь отдаёт удалённые события и рынки.

## Файлы

- `packages/backend/src/session/betby-cursor-shadow.ts` — состояние, HTTP-чтение,
  сравнение, JSONL/SQLite-аудит, `startBetbyCursorShadow()` / `runBetbyCursorShadow()`.
- `packages/backend/src/session/betby-cursor-shadow.test.ts` — 10 unit/integration
  тестов (флаг off, merge/deletion, сравнение, полный цикл с fake fetch).
- `tools/bench/betby-cursor-shadow.mts` — реальный smoke на одном venue,
  temp DB/JSONL, без запуска/остановки production.
- `docs/audits/betby-cursor-shadow.md` — этот документ.

Общие файлы (`start.cmd`, `config.ts`, `live-worker.ts`, registry/types,
frontend/API) не менялись.

## Флаг и env

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `BETBY_CURSOR_SHADOW` | `false` | Единственный включатель контура |
| `BETBY_CURSOR_SHADOW_VENUES` | `duel,riobet` | Список venue |
| `BETBY_CURSOR_SHADOW_KIND` | `prematch` | `prematch` или `live` |
| `BETBY_CURSOR_SHADOW_COMPARE_MS` | `60000` | Период сравнения с полным чтением |
| `BETBY_CURSOR_SHADOW_RESYNC_MS` | `600000` | Период полного rebase |
| `BETBY_CURSOR_SHADOW_POLL_MS` | `250` | Пауза после пустого ответа курсора |
| `BETBY_CURSOR_SHADOW_TIMEOUT_MS` | `30000` | Таймаут запроса (cursor — long poll) |
| `BETBY_CURSOR_SHADOW_READ_BUDGET_MS` | `60000` | Бюджет полного чтения |
| `BETBY_CURSOR_SHADOW_FULL_DELTA_HOPS` | `3` | Сколько hops делает полный путь при сравнении |
| `BETBY_CURSOR_SHADOW_MAX_DELTA_BYTES` | `8000000` | Слишком большой delta → rebase |
| `BETBY_CURSOR_SHADOW_DIVERGENCE_PCT` | `0.5` | Порог warning по quote/event divergence |
| `BETBY_CURSOR_SHADOW_MERGE` | `spec` | `spec` (максимальный recall) или `market` |
| `BETBY_CURSOR_SHADOW_DESCRIPTIONS_TTL_MS` | `21600000` | Кэш descriptions |
| `BETBY_CURSOR_SHADOW_SPORTS` | `config.sports.enabled` | Scope сравнения, по умолчанию `esports` |
| `BETBY_CURSOR_SHADOW_OUT` | пусто | JSONL-аудит; только temp-путь |
| `BETBY_CURSOR_SHADOW_DB` | пусто | SQLite-аудит; только temp-путь |
| `BETBY_CURSOR_SHADOW_DURATION_MS` | `0` | Ограничение времени; 0 = до `stop()` |

При `BETBY_CURSOR_SHADOW=false` `startBetbyCursorShadow()` возвращает `null` до
создания таймеров, запросов, файлов и БД.

## Алгоритм

1. **Baseline.** Полное чтение (`deltaHops: 0`) через существующий
   `fetchBetbyBookHttp`/`fetchBetbyLiveHttp`, descriptions кэшируются.
   Сохраняются чанки, `version list`, `generated`, байты, latency.
2. **Cursor.** Курсор — `version` последнего чанка. Следующий запрос:
   `GET .../{cursor}`. Сервер отвечает long-poll'ом: обычно 4–5 с, если
   изменений нет, и сразу, если есть.
3. **Merge.** Состояние — in-memory map событий. Правила сняты с живых
   payload'ов Duel/Riobet:
   - `events[id] === null` — удалить событие;
   - `desc` — merge полей описания;
   - `markets[id] === null` — удалить рынок;
   - `markets[id]` — обновить specifiers/outcomes; в `spec`-режиме
     нетронутые specifiers сохраняются, в `market` — рынок заменяется целиком;
   - событие без `markets` — цены не менялись.
4. **Rebase.** Раз в `RESYNC_MS` (10 мин) или после ошибок/слишком большого
   delta состояние полностью перечитывается из snapshot. Это ограничивает
   накопление устаревших рынков.
5. **Сравнение.** Раз в `COMPARE_MS` выполняется полное чтение текущим путём
   (`deltaHops` из конфига). Обе стороны прогоняются через один и тот же
   `parsePrematch` + `captureToQuotes`, поэтому сравнивается фактический
   output парсера, а не вторая интерпретация.
6. **Публикации нет.** Shadow не пишет snapshot, engine, odds history,
   live_snapshots и не вызывает API. Наружу отдаются только лог, summary,
   JSONL/SQLite-аудит.

Дополнительно сразу после baseline выполняется `baseline-fidelity`:
полный snapshot и cursor-состояние строятся из одних и тех же чанков. Любое
расхождение там — баг shadow, а не разница во времени.

## Что сравнивается

- события: полный набор event id;
- котировки: `externalOutcomeId` из `captureToQuotes`;
- рынки: `externalMarketId` (match winner и map winner — то, что реально
  публикует BetBy-адаптер);
- цены: common outcome id, абсолютная/относительная разница, p50/p95/max;
- свежесть: `generated` источника, возраст последнего delta и возраст чанка,
  который последним упоминал событие;
- coverage: `common / union` для событий, рынков, котировок;
- `fullDeleted`: события/котировки, которые полный путь показывает, а cursor
  явно удалил через `null`. Сейчас `parsePrematch` внутри одного полного
  чтения не применяет tombstones, поэтому такие записи считаются staleness
  полного пути, а не missing coverage.

Важно: `quoteAge` — возраст чанка, который последний раз упоминал событие.
Полный snapshot переотмечает все события свежим `generated`, даже если цена не
менялась; cursor обновляет только изменённые. Поэтому `quoteAge` cursor выше,
хотя задержка реального обновления измеряется через `sourceLag` delta.

## Smoke: Duel prematch

Команда:

```powershell
cd C:\Project756
npx.cmd tsx tools/bench/betby-cursor-shadow.mts duel 50 25
```

Условия: использован отдельный процесс, temp SQLite/JSONL в
`%TEMP%\opencode\betby-cursor-shadow\...`, `ENABLED_SPORTS=esports`. Полный
итоговый прогон выполнялся после внешнего stop/start production (см. примечание
о watcher ниже); API после него отвечал 200.

Результат прогона `duel-2026-11-08T21-34-35-742Z` (50 с, сравнение раз в 25 с):

| Метрика | Значение |
|---|---:|
| Baseline: чанки / events / raw markets | 4 / 1323 / 4047 |
| Baseline: байты / запросы / latency | 1 740 458 B / 5 / 1 478 мс |
| Descriptions | 651 308 B (один раз, кэш 6 ч) |
| Delta: количество / байты | 23 / 1 645 668 B |
| Delta: максимальный | 1 130 342 B (первый catch-up) |
| Delta: catch-up (lag > 5 с) | 13, суммарно 1 448 875 B |
| Delta `sourceLag` p50 / p95 | 12 097 / 58 012 мс (включая догон) |
| Delta `sourceLag` steady p50 / p95 | **502 / 2 325 мс** |
| Delta HTTP wait p50 / p95 | 134 / 5 173 мс (long poll) |
| Полное чтение для сравнения | 2 917 373 B / 8 запросов / 2 460 мс |
| Котировки full / cursor | 164 / 164 |
| Missing / extra quotes | 0 / 0 |
| Price changed | 0 из 164 |
| Quote coverage | 100% |
| Event coverage | 99.925% |
| Events: common / missing / extra / fullDeleted | 1326 / 0 / 0 / 1 |
| Итоговое состояние | 1326 events, 6250 raw markets |
| Ошибки | 0 |

JSONL: `%TEMP%\opencode\betby-cursor-shadow\duel-2026-11-08T21-34-35-742Z\shadow.jsonl`  
SQLite: `...\shadow.db` (28 audit rows: start, baseline, 23 delta, 2 comparison,
venue-stop; run status `stopped`).  
Report: `...\report.json`.

Вывод smoke:

- cursor-состояние дало **100% совпадение публикуемых котировок** и **0
  изменённых цен** на общем наборе;
- event coverage 99.925%: единственное событие полного чтения cursor удалил
  (tombstone), на котировки это не повлияло;
- steady-state задержка обновления ~0.5 с (p50), p95 ~2.3 с; long-poll
  ограничивает «ожидание» ~5 с, но не задержку самих изменений;
- полный путь на сравнении стоил 2.92 МБ и 2.46 с, cursor после первого догона
  — примерно 0.2 МБ на 10 небольших delta в этом прогоне;
- первый догон после snapshot — дорогой: snapshot-cursor отстаёт от текущего
  состояния, поэтому первые 13 delta с lag > 5 с суммой ~1.45 МБ. Это главный
  аргумент за периодический полный rebase и аккуратный warm-up.

В одном из промежуточных прогонов полное чтение вернуло только 2 из 4 snapshot
чанков (`partial: true`, 736 событий). Shadow теперь **пропускает сравнение с
partial full-read**, чтобы не выдавать сетевой сбой за divergence. Сам факт
partial full-read — риск текущего полного пути, а не shadow.

## Тесты и проверки

```powershell
npm.cmd run typecheck --workspace backend
npm.cmd run typecheck:tests --workspace backend
npm.cmd test
```

Результат: `678` тестов passed, включая `10` новых; typecheck и build проходят.

## Интеграция (решение за main)

Сейчас достаточно добавить в точку запуска:

```ts
import { startBetbyCursorShadow } from './session/betby-cursor-shadow.js';

const cursorShadow = startBetbyCursorShadow();
// при остановке процесса:
await cursorShadow?.stop();
```

и выставить `BETBY_CURSOR_SHADOW=true`. Никаких изменений в API/registry/
pipeline не требуется; shadow сам ничего не публикует. Если main решит не
подключать — модуль остаётся диагностическим инструментом.

Рекомендуемое первое включение: один venue (`duel`), `COMPARE_MS=300000`,
`RESYNC_MS=900000`, `OUT`/`DB` в temp. При старте shadow сразу делает baseline
и одно полное сравнение — это дополнительный пик трафика к venue; лучше
разнести с тяжёлым циклом production или включать вручную на короткое окно.

`stop()` немедленно прерывает cursor long-poll. Если в этот момент идёт полное
сравнение, оно дочитывается в пределах `READ_BUDGET_MS` (по умолчанию 60 с);
для быстрого shutdown задайте 20–30 с. Вызов `startBetbyCursorShadow()` нужно
сделать один раз и сохранить handle до остановки процесса.

## Rollback

- Выключить `BETBY_CURSOR_SHADOW` (или не добавлять вызов `start...`) —
  поведение production не меняется.
- Если вызов уже добавлен: убрать `startBetbyCursorShadow()`/`stop()`.
- Temp JSONL/SQLite можно удалить; production БД они не касаются.
- Полный путь BetBy не изменён, откатывать нечего.

## Риски и ограничения

- **Семантика delta недокументирована.** `null` для события и рынка проверены;
  возможны другие tombstones (например, `state`) — периодический rebase и
  сравнение с полным чтением остаются обязательными.
- **Первый догон дорогой.** Snapshot-cursor может отставать на десятки секунд;
  первые delta — крупный catch-up (1.5–2 МБ). Нужен warm-up и/или более
  аккуратный выбор стартового курсора.
- **Stale markets.** `spec`-merge сохраняет нетронутые specifiers; это
  максимизирует recall, но может держать устаревшие линии до rebase.
  `market`-режим, наоборот, теряет часть рынков. Выбор — за main после shadow.
- **Полный путь тоже не безгрешен.** `parsePrematch` не применяет null-tombstones
  внутри одного чтения; partial full-read возможен при сетевом сбое.
- **Long poll.** HTTP-запрос курсора может висеть ~5 с; это не latency
  обновления, а ожидание следующего изменения. При остановке процесса запрос
  прерывается AbortSignal.
- **Дополнительный трафик.** Shadow делает второй набор запросов к venue
  (полное сравнение раз в 60 с + курсор). Включать на production только после
  решения по лимитам/ToS и, желательно, на одном venue.
- **ToS/антибот.** Используются те же публичные JSON-эндпоинты, что и страница;
  это не официальный API. Нужна юридическая проверка перед постоянным
  включением.

## Примечание о production watcher

Production запущен через `tsx watch src/index.ts` (`tools/backend.cmd` ->
`npm run dev:backend`). Появление нового файла в `packages/backend/src/session/`
вызвало штатный auto-restart watcher'а: PID backend сменился, API остался
доступен (`/api/health` = 200), поведение не изменилось, потому что shadow
никем не импортируется. Явной команды restart/stop со стороны shadow не
выполнялось. Дополнительно в 22:33:31 локальный внешний процесс (не этот
диагностический контур) выполнил `stop.cmd` + `start.cmd`; после него
`/api/health` снова отвечал 200, backend поднялся новым PID. Если auto-restart
watcher'а нежелателен на будущее, новый диагностический модуль лучше держать
вне `src` или добавить путь в watch-exclude; на публикуемый feed это не влияет.
