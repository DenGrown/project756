# Stable canonical ID: прототип и read-only shadow

Статус: **прототип за флагом, shadow only**. `CANONICAL_ID_STABLE=false` по
умолчанию. Production-матчер, API, engine, публичные `evt-*`, БД и сервисы не
переключались. Новые `evt2-*` живут только в памяти shadow-прогона; записи в
production SQLite не было.

Дата прогона: **2026-11-10**. Артефакты shadow лежат во временной папке
`C:\Users\Den\AppData\Local\Temp\opencode\canonical-id-shadow\`.

## 1. Короткий вывод

- Текущий матчер на одном снимке выдаёт **135** prematch-событий и **28**
  live-событий. Stable-прототип — **147** и **29**.
- Stable-прототип схлопнул **5** prematch-дублей и **3** live-дубля
  (`manyToOne`), но и разделил несколько старых склеек: **17** лишних
  prematch-ID и **4** live-ID. Почти все разделения — это старые ложные
  склейки: разные турниры, main/academy-составы, `ex-`ростеры.
- Пары/вилки: prematch **9 → 7** (2 missing, 0 extra), live **11 → 11**
  (0 missing, 0 extra). Оба prematch-missing — один и тот же матч
  `Team Falcons — MURASH GAMING`, который старый матчер склеил из двух разных
  турниров (`Asia Champions` и `2 Champions Japan`). Это скорее false positive
  старого пути, чем потеря stable-прототипа; `extra suspicious = 0`.
- При **общем alias registry** удаление/возврат источника не изменил ни одного
  quote-ID: **0/2494** prematch и **0/257** live. Это главный результат:
  после первого связывания refs ID переживает изменение состава источников.
- С **чистым** registry (эмуляция самого первого цикла без истории) удаление
  источника меняет **526/2494 (21,1%)** prematch и **190/257 (73,9%)** live
  quote-ID. Это ожидаемая плата за fuzzy-reconciliation; именно поэтому
  production-включение требует durable alias registry и миграции, а не
  одноразового расчёта.
- Live-watch read-only: **8 циклов / 1932 quote-цикла**, **662** refs,
  **0** изменений canonical ID при 25 изменениях состава источников и 114
  исчезновениях refs. Ошибок 0. Дополнительный 180-секундный прогон: 12 циклов,
  3520 quote-циклов, тоже **0** изменений ID.
- Историческая база: **439** старых `evt-*`, из них 410 с временем; **64**
  группы с 2+ ID, **87** лишних ID. По более широкому base-key (без строгого
  турнира) — 84 группы и 126 лишних ID. Пример: `yakult s brothers vs
  interactive philippines` имеет 5 старых ID.
- Тесты: **767 passed**, `typecheck`, `typecheck:tests`, `build` — без ошибок.

Рекомендация: **флаг пока не включать для публичных ID**. Прототип безопасен
как shadow, но перед production-switch нужны durable alias registry, миграция
старых `evt-*`/refs/pins и отдельное решение по 2 найденным расхождениям.

## 2. Варианты и выбранный алгоритм

Рассматривались варианты из `docs/plans/canonical-id-stabilization.md`:

| Вариант | Итог |
|---|---|
| A. `sport + teams + дата` | слишком грубо: две серии в один день склеиваются |
| B. `teams + время + турнир` | лучше, но ID зависит от допуска и написания турнира |
| C. provider fixture ID | точнее, но нужен внешний провайдер и покрытие |
| D. alias registry | переживает источники, но не создаёт ID для нового матча |
| **E. гибрид** | **выбран**: stable key + refs/aliases + явный merge/survivor + status через ref |

### Stable key

```text
fixture|sport=<sport>|game=<game>|teams=<sorted normalized teams>|start=<60m bucket>|tournament=<normalized>
```

- `evt2-*` — новый префикс, чтобы не пересекаться с текущими `evt-*`.
- Команды нормализуются через существующий `canonicalName`, дополнительно
  снимаются ведущий `Team` и хвостовой `Gaming`.
- Турнир нормализуется: убираются игра, `Bo3/Best of`, stage/group/playoff,
  сезоны, годы, edition-номера, `Series #N`, `Episode N`; `div → division`,
  `eu → europe`, `sa → south america`; токены сортируются. Небольшой
  curated-alias слой покрывает `World Championship/Worlds`,
  `1W Essence/Essence`.
- Bucket по умолчанию **60 минут**: обычный разброс старта между книгами
  (например, live 13:00 vs 13:47) не должен менять ID каждый цикл.
- `startTime=null` **не** даёт автоматического слияния: ключ получает
  `lock=<source>:<externalEventId>`, событие уходит в `needs_review`. Слить
  его можно только через уже известный ref/alias или ручное подтверждение.
- Map 1/2/3 используют **минимальный start** внутри одного
  `source + externalEventId`, поэтому Bo3/Bo5 — один canonical event, а не
  три.

### Alias registry

`InMemoryAliasRegistry` хранит:

- `source + externalEventId → canonical ID`;
- `stable key → canonical ID`;
- `merged ID → survivor ID` (alias chain);
- журнал конфликтов и merge-решений.

Правила:

1. Сначала ищется ref (`source + externalEventId`).
2. Потом stable key.
3. Только потом создаётся новый `evt2-*`.
4. Существующий ref **никогда не перевешивается молча**: `bindRef` возвращает
   `conflict`, матчер оставляет ref-ID и помечает событие `needs_review`.
5. Merge — только явный вызов `merge(survivor, mergedId)`. Старый ID остаётся
   alias'ом; история, pins и status резолвятся в survivor.
6. Survivor policy: живой provider ref/status → больше refs → более старый ID.
   В матчере дополнительно: уже существующий ID важнее нового, чтобы новый
   источник не «переезжал» в свежий ID.

### Reconciliation

Первый проход — точный stable key. Затем:

- **fuzzy-сверка** в пределах 30 минут: тот же sport/game, orientation-safe
  participant similarity ≥ 0.7, совместимый турнир (равенство, subset или
  Jaccard ≥ 0.6), совпадающий level-marker лиги и roster-marker команд.
- **unknown tournament**: если у матча есть ровно один известный турнир-
  кандидат, unknown-событие присоединяется к нему и помечается
  `needs_review`. Если известных турниров несколько — unknown остаётся
  отдельным, без угадывания.
- **sticky merges**: события, существовавшие до текущего прогона, повторно
  автоматически не сливаются. Новый дубль может присоединиться к старому, но
  старый ID не меняется. Это дало 0 изменений ID в ablation с общим registry.
- **roster/level guards**: `FUT` не сливается с `FUT Academy`, `Zero Tenacity`
  — с `Ex Zero Tenacity`, senior — с U19/women/reserves.

### Polymarket status

`resolvePolymarketStatusTarget()` резолвит `gameId` и/или Gamma event id через
`canonical_event_ref`/alias в canonical match. Функция **не создаёт** событие:
если ref не найден, возвращает `null` и причину. Старый status-only
`polymarket:<gameId>` не создаётся. В production status-сервис пока не
переключён — это отдельная миграция.

## 3. Что изменено

Новые файлы:

- `packages/backend/src/matching/stableFixture.ts` — stable key, нормализация
  турнира/команд, bucket.
- `packages/backend/src/matching/canonicalAliases.ts` — in-memory alias
  registry, conflict log, merge/survivor, snapshot.
- `packages/backend/src/matching/stableEventMatcher.ts` — `matchEventsStable`,
  reconciliation, diagnostics.
- `packages/backend/src/matching/stableShadow.ts` — сравнение старого/нового
  matching, JSONL writer.
- `packages/backend/src/status/stableStatusResolver.ts` — Polymarket status
  через ref/alias.
- `packages/backend/src/shadow/canonicalIdShadow.ts` — read-only CLI replay и
  live-watch.
- `packages/backend/src/matching/stableEventMatcher.test.ts` — 17 тестов.

Изменено:

- `packages/backend/src/config.ts` — `matching.stableCanonicalIds`
  (`CANONICAL_ID_STABLE`, `CANONICAL_ID_TIME_BUCKET_MS`,
  `CANONICAL_ID_STABLE_SHADOW_JSONL`), default **false**.
- `packages/backend/src/pipeline.ts` — при включённом флаге считает shadow в
  памяти и пишет structured log/JSONL. Публичные `matching`, engine,
  persistence и API не меняются.
- `.env.example` — документированные переменные, default false.

Текущий `matching/eventMatcher.ts` не изменялся: при выключенном флаге путь
байт-в-байт прежний.

## 4. Shadow: методика

Production SQLite читалась только read-only. Для replay сделана консистентная
копия через `VACUUM INTO` (integrity_check = ok) во временный файл:

```text
C:\Users\Den\AppData\Local\Temp\opencode\project756-shadow-src.db
```

Команда replay:

```bat
cd C:\Project756\packages\backend
npx tsx src/shadow/canonicalIdShadow.ts ^
  --db C:\Users\Den\AppData\Local\Temp\opencode\project756-shadow-src.db ^
  --out C:\Users\Den\AppData\Local\Temp\opencode\canonical-id-shadow\replay-v9 ^
  --tables both
```

Live-watch (read-only, production DB, без записи):

```bat
cd C:\Project756\packages\backend
npx tsx src/shadow/canonicalIdShadow.ts ^
  --db C:\Project756\packages\backend\data\project756.db ^
  --out C:\Users\Den\AppData\Local\Temp\opencode\canonical-id-shadow\live-watch-120s-fixed ^
  --watch-seconds 120 --interval-ms 15000 --tables live
```

Сравниваются:

- старый `matchEvents` → `evt-*`;
- новый `matchEventsStable` → `evt2-*`;
- assignment по quote.id (это join между двумя разбиениями);
- `runEngine` на обоих matching с одинаковыми quotes/now/reachable;
- ablation: поочерёдное удаление каждого источника и возврат;
- история: `events` с `evt-%`, сгруппированные по stable key.

## 5. Результаты replay

Снимок: prematch `2026-11-10T16:13:46Z`, live `2026-11-10T16:13:48Z`.

### Prematch

| Метрика | Значение |
|---|---:|
| Источников / quotes | 16 / 2494 |
| Старых событий | 135 |
| Stable-событий | 147 |
| `manyToOne` (дубли схлопнуты) | 5 |
| `oneToMany` (старые склейки разделены) | 30 |
| Лишних stable-ID к старым | 17 |
| Конфликтов ref/key | 0 |
| Untimed events | 0 |
| Unknown tournament присоединено / ambiguous | 61 / 6 |
| Fuzzy fixture merges | 64 |
| Opportunities старые / stable | 9 / 7 |
| Missing / extra | 2 / 0 |
| Extra cross-old-event / suspicious | 0 / 0 |

### Live

| Метрика | Значение |
|---|---:|
| Источников / quotes | 13 / 257 |
| Старых событий | 28 |
| Stable-событий | 29 |
| `manyToOne` | 3 |
| `oneToMany` | 6 |
| Лишних stable-ID | 4 |
| Конфликтов | 0 |
| Untimed events (Winline и т.п.) | 8 |
| Unknown tournament присоединено | 9 |
| Fuzzy fixture merges | 6 |
| Opportunities старые / stable | 11 / 11 |
| Missing / extra | 0 / 0 |
| Suspicious extra | 0 |

Примеры схлопывания дублей:

- `Froglings — Power Rangers`: 2 старых `evt-*` → 1 `evt2-*`;
- `HULIGANI — Inner Circle`: 2 → 1;
- `Team Rostikfacekid — Team iLTW` (live): 2 → 1;
- `Zero Tenacity — Inner Circle` (live): 2 → 1;
- `Xipto Esports — PlayTime` (live): 2 → 1.

Примеры намеренного разделения старых склеек:

- `FUT — Spirit` и `FUT Academy — Spirit` — разные составы;
- `Zero Tenacity` и `Ex Zero Tenacity` — разные составы;
- `Team Falcons — MURASH GAMING`: `Asia Champions` vs `2 Champions Japan` —
  старый матчер склеил разные турниры; stable оставил два события.

Именно из-за последнего prematch opportunities 9 → 7: две старые пары
`fonbet/polymarket` и `pari/polymarket` исчезли. Это ожидаемое поведение
stable-прототипа: он не должен подтверждать пару, построенную на склейке двух
разных турниров. `extra suspicious = 0`.

### Ablation: источник исчез / вернулся

| Snapshot | С общим alias registry | С чистым registry |
|---|---:|---:|
| Prematch, 2494 quotes | **0** изменённых ID | 526 (21,1%) |
| Live, 257 quotes | **0** изменённых ID | 190 (73,9%) |

- «С общим registry» — эмуляция production после первого цикла: refs уже
  связаны, alias'ы сохранены. Удаление и возврат любого источника не меняет
  ID ни одной оставшейся котировки.
- «С чистым registry» — самый первый цикл без истории. Здесь fuzzy-
  reconciliation зависит от набора источников: если исчезает «якорный»
  источник, survivor может стать другим. Это причина, по которой включать
  флаг без durable alias registry нельзя.

### Live-watch

Основной прогон: 120 секунд, интервал 15 секунд, production `live_snapshots`
read-only.

| Метрика | Значение |
|---|---:|
| Циклов | 8 |
| Ошибок | 0 |
| Quote-циклов | 1932 |
| Старых / stable событий (сумма) | 219 / 226 |
| Уникальных refs | 662 |
| Изменений canonical ID | **0** |
| Исчезло refs | 114 |
| Изменений состава источников | 25 |

Дополнительный 180-секундный прогон (12 циклов, 3520 quote-циклов) тоже дал
**0** изменений ID. В конце обоих прогонов production live-снимки частично
протухли (осталось 1–6 источников) — это фон, не результат shadow; ID
оставшихся источников не менялись.

### История старых ID

| Метрика | Значение |
|---|---:|
| Старых `evt-*` | 439 |
| С временем старта | 410 |
| Без времени | 29 |
| Групп по stable key | 323 |
| Групп с 2+ ID | 64 |
| Лишних ID | 87 |
| Групп по base-key без строгого турнира | 284 |
| Групп с 2+ ID (base) | 84 |
| Лишних ID (base) | 126 |

Топ-примеры:

- `yakult s brothers vs interactive philippines` — **5** ID;
- `playtime vs xipto` — **4** ID;
- `blue gem keepers vs dragon riders` — **4** ID;
- `nexus gaming vs mouz nxt` — **4** ID;
- `ex inox division vs bet m 33` — **4** ID.

Это подтверждает исходную проблему: один матч получал 4–5 `evt-*` за разные
циклы/наборы источников.

## 6. Тесты

`packages/backend/src/matching/stableEventMatcher.test.ts` (17 тестов):

1. набор источников меняется — `evt2` не меняется;
2. источник исчез/вернулся — ID тот же (shared registry);
3. та же пара в разных турнирах/времени/играх — разные ID;
4. Bo3 maps + match winner — один event;
5. `startTime=null` — без ref/review не сливается;
6. untimed с известным ref — сливается;
7. конфликт ref/key — ref побеждает, конфликт записан, событие review;
8. alias merge/survivor/alias chain;
9. main vs academy/ex-roster не сливаются;
10. Polymarket `gameId`/event id → canonical match;
11. неизвестный Polymarket gameId не создаёт status-only row;
12. status после merge резолвится в survivor;
13. default флага — false, bucket 60 минут.

Проверки:

```text
npm test            → 767 passed
npm run typecheck   → ok
npm run typecheck:tests → ok
npm run build       → ok
```

## 7. Риски и ограничения

1. **Первый цикл без alias history** зависит от состава источников
   (21%/74% quote-ID в ablation). Для production нужен durable alias registry,
   заполненный из текущих `event_aliases`/`canonical_event_ref`; иначе первый
   после включения цикл может выдать новые ID.
2. **Fuzzy reconciliation** всё ещё может склеить две близкие пары в одном
   турнире/времени. Добавлены level/roster guards, в shadow suspicious extra =
   0, но перед включением нужен ручной review спорных групп.
3. **Турнирные написания** покрыты эвристикой и коротким alias-слоем. В
   shadow осталось 17 «лишних» stable-ID на prematch; часть — реальные разные
   турниры/составы, часть — редкие написания команд вроде `korya mc` vs
   `koryamc`, которые должен добить alias/migration.
4. **`startTime=null`** остаётся отдельным staging-событием до ref/review; в
   live-снимке таких 8 (в основном Winline live). Это соответствует плану, но
   означает, что часть live-пар без ref не появится автоматически.
5. **Polymarket status** пока не переключён в production-сервисе. Резолвер
   готов и протестирован, но wiring в `polymarketStatusService`/`liveStatus`
   — отдельный шаг миграции.
6. **Merge-миграция не выполнялась**. `merged_into` в БД нет; alias registry
   in-memory. Старые pins/history/refs не переписывались.
7. **Reconciliation sticky-правило**: события, существовавшие до прогона, не
   сливаются повторно автоматически. Это защищает ID, но означает, что
   случайно созданный дубль потребует явного merge/review.

## 8. Как включить / откатить

Сейчас флаг **выключен** (`CANONICAL_ID_STABLE=false`). Публичное поведение не
меняется.

Shadow-режим (не рекомендуется на production без наблюдения):

```env
CANONICAL_ID_STABLE=true
# необязательно:
CANONICAL_ID_STABLE_SHADOW_JSONL=C:\Project756\logs\canonical-id-shadow.jsonl
# CANONICAL_ID_TIME_BUCKET_MS=3600000
```

После изменения переменной нужен рестарт backend. В этом режиме pipeline
дополнительно считает stable matching в памяти и пишет summary в log/JSONL, но
**не** подменяет `matching`, quotes, engine, API, БД или canonical registry.

Откат:

```env
CANONICAL_ID_STABLE=false
```

и рестарт backend. Никаких миграций/записей БД откатывать не нужно.

**Публичный `evt2-*` включать нельзя** до отдельного решения и migration:
нужно заполнить durable alias registry, выполнить dry-run merge старых
`evt-*`, обновить refs/quotes/opportunities/pins и только затем переключить
матчер. Это не входит в текущий прототип.

## 9. Артефакты

```text
C:\Users\Den\AppData\Local\Temp\opencode\project756-shadow-src.db
C:\Users\Den\AppData\Local\Temp\opencode\canonical-id-shadow\replay-v9.json
C:\Users\Den\AppData\Local\Temp\opencode\canonical-id-shadow\replay-v9.jsonl
C:\Users\Den\AppData\Local\Temp\opencode\canonical-id-shadow\live-watch-120s-fixed.json
C:\Users\Den\AppData\Local\Temp\opencode\canonical-id-shadow\live-watch-120s-fixed.jsonl
C:\Users\Den\AppData\Local\Temp\opencode\canonical-id-shadow\live-watch-180s.json
```

Production DB, `.env.local.cmd`, сервисы и публичные данные не изменялись.
