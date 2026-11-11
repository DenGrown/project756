# Durable stable canonical aliases: migration dry-run

Дата: **2026-11-10**  
Статус: **реализовано и проверено на копии БД; production-данные не заполнены, публичные ID не менялись**

## 1. Что сделано

Добавлен постоянный alias registry для stable canonical ID:

- `stable_canonical_event` — стабильные события `evt2-*`;
- `stable_canonical_ref` — `source + externalEventId → evt2-*`;
- `stable_canonical_key` — stable fixture key → `evt2-*`;
- `stable_canonical_legacy` — старый `evt-*` → `evt2-*`;
- `stable_canonical_merge` — явные решения merge/survivor.

Код:

- `packages/backend/src/matching/durableAliasRegistry.ts` — загрузка/сохранение durable registry;
- `packages/backend/src/matching/durableAliasMigration.ts` — планировщик и применение миграции;
- `packages/backend/src/shadow/durableAliasMigration.ts` — CLI dry-run / apply / rollback;
- `packages/backend/src/db/durableAliasSchema.ts` — схема;
- миграция БД **v8**.

Все новые таблицы отдельные. Старые `canonical_event`, `canonical_event_ref`,
`event_aliases`, `odds_quotes`, `arbitrage_opportunities` и pins не изменяются.

## 2. Флаги

```env
CANONICAL_ID_STABLE=false
CANONICAL_ID_STABLE_DURABLE=false
```

`CANONICAL_ID_STABLE_DURABLE` используется только shadow-путём. Публичные
`evt2-*` не включались. Если флаг выключен, pipeline не создаёт durable
registry и не пишет в новые таблицы.

## 3. Dry-run

Dry-run выполнялся на консистентной копии production SQLite, read-only.

| Метрика | Значение |
|---|---:|
| Старых событий | **5281** |
| Пригодных старых событий | **5154** |
| Новых stable events | **3496** |
| Групп с 2+ старыми ID | **919** |
| Схлопнутых лишних старых ID | **1658** |
| Безопасных refs | **3159** |
| Конфликтующих refs (исключены) | **28** |
| Без start time | **156** |
| Не удалось разобрать как 2-team match | **127** |
| Всего конфликтов | **28** |

Интерпретация:

- 919 групп и 1658 лишних ID — это исторические дубли/ошибочные склейки
  старого registry; новый ключ их схлопывает;
- 28 конфликтов — один и тот же `polymarket` ref встречается в двух разных
  stable key. Такие refs **не записываются вообще**, чтобы не привязать
  источник к случайному матчу;
- 127 unresolved — в основном outright/futures/сезонные рынки, а не матчи;
- 156 без start time получают locked-ключ и не склеиваются автоматически.

Примеры конфликтов:

```text
polymarket 1329425 → evt2-09bf3ba15ca7149d / evt2-83f3946aaa080926
polymarket 1352076 → evt2-9d1f1198b8ab8100 / evt2-8e3ef8a2a7343d7a
polymarket 1320450 → evt2-a26d9584d0fe6f90 / evt2-672402f05540bab4
```

Их нужно разобрать до production-заполнения.

## 4. Apply на копии

На копии БД (не на production) применён план:

```text
applied { events: 3496, keys: 3496, refs: 3159, legacy: 5154 }
```

После применения:

- `DurableAliasRegistry` загружается и находит `evt2-*` по refs;
- новые таблицы читаются без ошибок;
- legacy-таблицы остались на месте.

## 5. Rollback на копии

Команда:

```bat
npx tsx src/shadow/durableAliasMigration.ts ^
  --db <copy.db> --rollback
```

Проверено:

- все пять `stable_canonical_*` таблиц удалены;
- запись миграции v8 удалена;
- старые `events` и `canonical_event` не изменились;
- никакие старые refs/quotes/opportunities/pins не затронуты.

## 6. Команды

Dry-run (ничего не пишет):

```bat
cd C:\Project756\packages\backend
npx tsx src/shadow/durableAliasMigration.ts ^
  --db C:\Users\Den\AppData\Local\Temp\opencode\durable-alias\project756-dryrun.db ^
  --out C:\Users\Den\AppData\Local\Temp\opencode\durable-alias\dryrun-v2 ^
  --bucket-minutes 60
```

Apply (только новые таблицы):

```bat
npx tsx src/shadow/durableAliasMigration.ts ^
  --db <copy.db> --out <prefix> --apply
```

Rollback:

```bat
npx tsx src/shadow/durableAliasMigration.ts --db <copy-or-prod.db> --rollback
```

## 7. Текущее состояние production

- миграция v8 создаёт пустые `stable_canonical_*` таблицы;
- строк в durable registry: **0**;
- `CANONICAL_ID_STABLE=false`;
- `CANONICAL_ID_STABLE_DURABLE=false`;
- публичные `evt-*` не менялись;
- API/engine/matching работают как раньше.

## 8. Следующий шаг

1. Разобрать 28 Polymarket ref-конфликтов и 919 групп дублей.
2. При необходимости выбрать survivor вручную/по правилам.
3. Повторить dry-run на свежей копии.
4. Применить registry на копии, включить `CANONICAL_ID_STABLE_DURABLE=true`
   и `CANONICAL_ID_STABLE=true` в shadow-режиме.
5. После отдельного review решать вопрос о публичных `evt2-*`.

## 9. Проверки

```text
npm test             → 772 passed
npm run typecheck    → ok
npm run typecheck:tests → ok
npm run build        → ok
```

Артефакты dry-run:

- `C:\Users\Den\AppData\Local\Temp\opencode\durable-alias\dryrun-v2.json`
- `C:\Users\Den\AppData\Local\Temp\opencode\durable-alias\dryrun-v2.jsonl`
- `C:\Users\Den\AppData\Local\Temp\opencode\durable-alias\apply-v1.json`
