# Fonbet live: почему 15 s и переход на version/delta

Дата: 2026-11-10  
Область: только live-контур Fonbet. Matching, engine, схема БД и формат
`RawQuote` не менялись.

## 1. Причина фактических 15 s

Код уже поддерживал `LIVE_REFRESH_MS_FONBET=1000`, но **работающий процесс
унаследовал старое окружение**:

- активный backend (hub) — PID `97792`, слушает `127.0.0.1:4000`;
- его live-worker Fonbet — PID `98368`;
- окружение PID `98368`, прочитанное через PEB процесса:

```text
LIVE_REFRESH_MS_FONBET=15000
LIVE_REFRESH_MS=500
COLLECTOR_INTERVAL_MS_FONBET=15000
LIVE_SUPERVISOR_ENABLED=true
```

При этом в `start.cmd` на момент диагностики уже стояло
`set "LIVE_REFRESH_MS_FONBET=1000"` (mtime `2026-11-09 08:14:24`).

Цепочка процессов объясняет расхождение:

- `tsx watch src/index.ts` — PID `33184`, запущен **2026-11-08 22:33:41**;
- backend-ребёнок PID `97792` перезапущен этим watch **2026-11-09 16:23:14**;
- live-worker PID `98368` — **2026-11-09 16:23:17**.

`tsx watch` перезапускает только child, но **не перечитывает `start.cmd`**.
Child наследует environment родителя, запущенного 08.11 в 22:33, то есть до
того, как в `start.cmd` появилось значение `1000`. Поэтому новый код/старый
код не имеет значения: worker жил с `15000`.

Замер production-лога (`logs/archive/backend-20261109-124539.log`, последние
100 строк `fonbet live: accepted`):

| Метрика | Значение |
|---|---:|
| snapshots | 100 |
| min interval | 14 686 ms |
| p50 | 15 009 ms |
| p95 | 15 102 ms |
| max | 15 350 ms |
| avg | 15 008 ms |

Пара `captured_at` из `live_snapshots` (`10:29:49.617Z` → `10:30:04.660Z`)
даёт те же **15.043 s**.

Вывод: источник и сеть не тормозили. Тормозил **фактический refresh interval
процесса**, унаследованный от старого hub-окружения.

## 2. Что изменено

### 2.1 `packages/backend/src/sources/fonbet-live.ts`

Добавлен stateful `FonbetLiveReader`:

1. Первый poll (и каждый periodic resync) читает полный
   `/ma/events/listBase?lang=en&scopeMarket=1600`.
2. Следующие poll'ы читают
   `/ma/events/list?lang=en&scopeMarket=1600&version=<packetVersion>`.
3. Delta — это **патч по id**, а не полная замена пакета:
   - `events` — merge по `event.id`;
   - `customFactors` — merge по `eventId` и **по `factor.f`**; отсутствующий
     фактор не удаляется (проверено: delta может содержать только тоталы,
     пока 1X2 не изменился);
   - `eventBlocks` — merge по `eventId`, состояния `blocked` / `partial` /
     `unblocked`;
   - `liveEventInfos` — merge по `eventId`;
   - `sports` (турнирные сегменты) — merge по `id`.
4. `place: "notActive"` — tombstone. Событие и его factors/blocks/info
   удаляются, поэтому завершённая игра не может отдать старую цену.
5. `v: 0` у фактора считается снятием/приостановкой: `parseFonbetLive`
   отбрасывает значение `<= 1`, а полный resync убирает фактор окончательно.
6. Любая malformed/partial delta (нет `packetVersion`/`fromVersion`,
   `fromVersion` новее курсора, `packetVersion` старее курсора, нечисловой
   фактор, битые массивы) **не применяется частично**: в этом же poll
   выполняется полный `listBase`, а следующий poll снова начинает с full.
7. Полный resync также выполняется периодически:
   `FONBET_LIVE_FULL_SNAPSHOT_MS`, default `60000`.
8. Если в full-пакете нет `packetVersion`, delta отключается и reader
   продолжает работать полными snapshot'ами.
9. Формат `RawQuote`, `parseFonbetLive`, `eventUrl`, `externalEventId`,
   `metadata` и фильтрация esports не изменены.

### 2.2 `packages/backend/src/collectors/live-worker.ts`

- Добавлен безопасный startup log для каждого live-worker:

```json
{"scope":"collector","message":"fonbet live: worker started",
 "extra":{"refreshMs":1000,"refreshEnvKey":"LIVE_REFRESH_MS_FONBET",
          "refreshEnvValue":"1000","liveRefreshMs":null,"worker":"native"}}
```

- Для Fonbet добавлен отдельный serial-loop `runFonbetLive`:
  - `await fetchFonbetLivePoll()` → `persist()` → `wait(refreshMs - elapsed)`;
  - запросы никогда не перекрываются, длительность запроса вычитается;
  - раз в 60 s пишет `fonbet live: delta stats`:
    `polls`, `fullPolls`, `deltaPolls`, `fallbackPolls`, `errors`,
    `avgLatencyMs`, `tombstones`;
  - первый poll и каждый full-fallback пишут `fonbet live: delta state`
    с `mode`, `packetVersion`, `fromVersion`, `bytes`, `latencyMs`, `quotes`;
  - fallback warning throttled до одного раза в 60 s.

### 2.3 Настройки

`start.cmd`:

```bat
set "LIVE_REFRESH_MS_FONBET=1000"
REM Fonbet lives on a version/delta cursor: ~100 KB patches every second,
REM with one full listBase resync per minute as the deletion/drift backstop.
set "FONBET_LIVE_FULL_SNAPSHOT_MS=60000"
```

`.env.example` дополнен теми же пояснениями.

### 2.4 Диагностический/bench-скрипт

`tools/bench/fonbet-live-delta.mts` — read-only probe реального
`FonbetLiveReader`; не открывает SQLite и не пишет snapshot'ы.

```bat
npx.cmd tsx tools/bench/fonbet-live-delta.mts 120 1000
```

## 3. Замеры

### 3.1 Production до изменения

См. таблицу в разделе 1: **p50 = 15 009 ms**, p95 = 15 102 ms,
`live_snapshots` — 15.043 s.

### 3.2 Read-only probe после изменения

Окно: `2026-11-10 11:01:19–11:03:20 UTC`, 120 s, интервал 1000 ms,
full resync 60 s. Production-БД не использовалась.

| Метрика | Значение |
|---|---:|
| polls | 120 |
| full snapshots | 2 (старт + periodic resync) |
| delta reads | 118 |
| fallbacks | 0 |
| errors | 0 |
| interval min | 483 ms |
| interval p50 | **1 007 ms** |
| interval p95 | 1 038 ms |
| interval max | 1 274 ms (полный snapshot) |
| latency p50 | 45.4 ms |
| latency p95 | 78.9 ms |
| latency max | 573.7 ms (полный snapshot) |
| quotes | 14–16 |
| tombstones applied | 188 |
| bytes total | 23 181 091 |
| bytes full | 16 718 160 |
| bytes delta | 6 462 931 |
| avg bytes/poll | 193 176 |

`bytes` — размер JSON-тела после декомпрессии (как его видит парсер), не
объём сжатого трафика на проводе.

`fromVersion` в delta обычно на 1.3–5.5 тыс. версий старше `packetVersion`
(p50 ≈ 2.2 тыс.); это нормальный формат ответа (патч содержит финальные
значения изменённых объектов). Дубликатов id в 28 последовательных delta
не обнаружено.

### 3.3 Реальный worker с временной БД

Чтобы проверить не только reader, но и `persist` + env-путь, запускался
штатный `live-worker.ts fonbet` с:

```text
DATABASE_FILE=C:\Users\Den\AppData\Local\Temp\opencode\fonbet-live-worker-test.db
LIVE_REFRESH_MS_FONBET=1000
ENABLED_SPORTS=esports
```

Результат за 65 s (последний прогон финального кода):

- startup log: `refreshMs:1000`, `refreshEnvValue:"1000"`;
- первый full: 8 419 353 bytes, 528 ms, 16 quotes;
- 64 accepted snapshot'а;
- interval p50 **1 008 ms**, p95 1 038 ms, max 1 645 ms, avg 1 000 ms;
- 61 poll за 61.1 s: 2 full (старт + 60 s resync), 59 delta, 0 errors;
- средняя latency 70 ms, tombstones 64;
- quotes 16.

Временная БД удалена после теста. Production `live_snapshots` не менялась:
штатный worker продолжает работать на старом env до рестарта.

### 3.4 Итог по скорости и трафику

| Вариант | Интервал p50 | Трафик |
|---|---:|---:|
| Текущий production | 15 009 ms | ~8.3 MB / 15 s ≈ 33 MB/min |
| Новый delta reader | **1 007 ms** | ~11.5 MB/min |
| Гипотетический full snapshot каждую 1 s | ~1 s | ~8.3 MB/s ≈ 500 MB/min |

Ускорение обновления: **≈14.9×** (15.043 s → 1.007 s). Трафик при этом
примерно в 2.9 раза ниже, чем у старого 15-секундного full snapshot.

## 4. Тесты

- `npx.cmd vitest run src/sources/fonbet-live.test.ts` — **15 passed**.
- `npm.cmd test --workspace backend` — **746 passed** (58 files).
- `npm.cmd run typecheck` — OK.
- `npm.cmd run typecheck:tests --workspace backend` — OK.
- `npm.cmd run build` — OK (backend + frontend).
- Read-only live probe 120 s — OK, 0 errors (см. 3.2).
- Временный worker с temp DB 65 s — OK, 0 errors (см. 3.3).

Добавленные unit-тесты:

- merge `events` / `customFactors` / `liveEventInfos` / `sports`;
- сохранение 923, когда delta содержит только 921;
- пустой factor patch — no-op;
- `notActive` tombstone + удаление factors (повторный live без factors не
  воскрешает старую цену);
- `blocked` / `unblocked`;
- `v: 0` как приостановка;
- malformed delta (нет `packetVersion`);
- malformed factor (`NaN`);
- `fromVersion` новее курсора;
- missing `packetVersion` в full → full-only режим;
- periodic full resync.

## 5. Риски и ограничения

1. **Протокол недокументирован.** Мы проверили его на реальных ответах:
   patch-by-id, per-factor `customFactors`, tombstone `place:"notActive"`.
   Если источник изменит семантику, periodic full resync и fallback не
   позволят публиковать частичное состояние, но cadence может временно
   упасть до полного snapshot каждый poll.
2. **Omitted factor.** Если фактор удалён без `v:0` и без tombstone,
   последнее значение живёт до полного resync (≤60 s). Для 1X2 это
   ограничено ещё и `MAX_LIVE_QUOTE_AGE_MS=10000` на стороне engine.
   `v:0` и `eventBlocks` применяются сразу.
3. **Full resync — 8.3 MB и ~0.5–0.65 s.** Раз в минуту один интервал
   растягивается (в замере max 1.395 s). Это цена гарантии удаления
   «потерянных» событий/факторов.
4. **`fromVersion` может быть старше запрошенного.** Патч трактуется как
   финальные значения изменённых объектов; дубликатов id в проверенных
   ответах нет. При сомнении срабатывает full resync.
5. **Matching/engine не изменялись.** `RawQuote` и `parseFonbetLive`
   сохраняют прежнюю семантику.
6. **До рестарта production остаётся 15 s.** Новый код не применяется к
   уже запущенному worker'у.

## 6. Рестарт: что и почему нужно

**Рестарт только Fonbet live worker недостаточен.** Supervisor
(`/api/collectors/fonbet/restart` или падение child) запускает новый процесс
с `env: {...process.env}` **hub-процесса**. У hub PID `97792` в окружении
всё ещё `LIVE_REFRESH_MS_FONBET=15000`, поэтому worker перезапустится с
`refreshMs=15000`. Новый код при этом будет, но cadence останется 15 s.

Минимально необходим **рестарт backend/hub** (PID `97792`), чтобы он
прочитал текущий `start.cmd`. В admin-панели это действие
**restart → backend** (панель убивает только порт `4000` и запускает
`start.cmd --backend-only`); полный `start.cmd`/`stop.cmd` не нужен.

- затронет API `127.0.0.1:4000` на несколько секунд;
- перезапустит всех collector-children (prematch + live), не только Fonbet;
- frontend (`:5173`) и отдельный admin (`:4001`) не затрагиваются;
- схема БД и миграции в этой задаче не менялись.

Рестарт **не выполнялся** (ограничение задачи). После него проверить:

```text
logs/backend.log:
  "fonbet live: worker started" extra.refreshMs = 1000
  "fonbet live: delta state"   mode = "full", bytes ≈ 8.3 MB
  "fonbet live: delta stats"   deltaPolls ≈ 59–60, fullPolls ≈ 1–2 / 60 s
```

Затем:

```sql
SELECT source_id, captured_at FROM live_snapshots WHERE source_id = 'fonbet';
```

`captured_at` должен обновляться примерно раз в секунду, а не раз в 15 s.

## 7. Откат

### Быстрый операционный откат (без изменения кода)

В `start.cmd`:

```bat
REM вернуть старый режим полного snapshot каждые 15 s
set "LIVE_REFRESH_MS_FONBET=15000"
REM или оставить 1 s, но отключить delta (полный snapshot каждый poll)
set "FONBET_LIVE_FULL_SNAPSHOT_MS=0"
```

Затем рестарт backend/hub. Вариант с `FONBET_LIVE_FULL_SNAPSHOT_MS=0`
включает полный `listBase` на каждом poll — это безопасно, но трафик
~8.3 MB/s при 1 s; использовать только как временный откат.

### Полный откат кода

Вернуть `packages/backend/src/sources/fonbet-live.ts`,
`packages/backend/src/collectors/live-worker.ts`, `start.cmd` и
`.env.example` к предыдущей версии (в дереве нет git-репозитория, поэтому
нужен backup/предыдущая копия файлов), затем пересобрать backend и
перезапустить hub. Без файлового backup'а операционного отката через
`FONBET_LIVE_FULL_SNAPSHOT_MS=0` достаточно для возврата к полному snapshot.

## 8. Изменённые файлы

- `packages/backend/src/sources/fonbet-live.ts` — delta reader + full
  resync + tombstones.
- `packages/backend/src/sources/fonbet-live.test.ts` — 15 тестов.
- `packages/backend/src/collectors/live-worker.ts` — startup log,
  `runFonbetLive`, delta stats.
- `start.cmd` — `FONBET_LIVE_FULL_SNAPSHOT_MS=60000`.
- `.env.example` — документация нового параметра.
- `tools/bench/fonbet-live-delta.mts` — read-only live probe.
- `tools/bench/fonbet-delta.mts` — уточнена семантика tombstone.
- `docs/audits/fonbet-live-delta.md` — этот отчёт.
