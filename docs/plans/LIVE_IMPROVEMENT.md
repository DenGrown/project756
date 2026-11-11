# Project756 — план улучшения live-котировок

> Historical document. Gamdom was removed from the project on 08.11.2026; ignore the Gamdom steps below.

Дата: 2026-11-04.

Цель: сделать live-контур **быстрым, честным и покрывающим больше площадок**, не ломая prematch, матчинг, публичный фильтр положительного ROI и текущий UI.

## Статус реализации

Уже сделано в рабочем дереве:

- P0: Roobet переведён в prematch-only; Gamdom удалён 08.11.2026;
- P0: live snapshot TTL — 15 с, live quote TTL — 10 с;
- P0: отдельный live skew — 10 с, prematch skew не изменён;
- P1 partial: BetBy не скачивает чанки, если version list не изменился; при этом обновляет heartbeat последним валидным снапшотом;
- P2 pilot: 1win live через нативный live-каталог и Socket.IO;
- P4 pilot: Olimpbet live через компактный esports-only live JSON;
- Polymarket live: started esports fixtures + CLOB order books; каталог обновляется раз в 5 с, стакан — на live-цикле 500 мс;
- 1win live-worker проверен на тестовой БД: живой снапшот принят;
- Olimpbet live-worker проверен на тестовой БД: живой снапшот принят;
- Polymarket live-worker проверен: live-снапшот на 24 котировки;
- supervisor проверен на тестовой БД: fresh live snapshots от 500 Casino (20), Riobet (20), BC.Game (12), 1win (14), Olimpbet (10), Polymarket (24); Roobet без live-worker и stale;
- baseline сохранён в `docs/research/live-baseline.json`;
- тесты: **393 passed**, typecheck/build проходят.

Текущий ожидаемый live-набор после запуска:

- 500 Casino;
- Riobet;
- BC.Game;
- 1win;
- Olimpbet.

Ещё не сделано:

- P1 remaining: полный cursor/delta по BetBy (сейчас только skip неизменённого version list) и live-метрики в API;
- P3: PARI/Fonbet live — payload 11–15 МБ, нужен компактный endpoint;
- P5: инкрементальный SSE;
- 1win: сейчас сокет переоткрывается на цикл, для production нужен долгоживущий Socket.IO-клиент.

Следующий агент должен начать с проверки P0/P2/P4 на новом ПК и затем делать P1/P3. Не включать обратно Roobet live без подтверждённого потока; Gamdom не возвращать.

## 0. Что уже есть

Сейчас live-контур Project756:

- BetBy white-label: **500 Casino, Riobet, BC.Game** — основной живой источник;
- **Roobet** live числится включённым, но фактически сломан/устаревает; Gamdom удалён;
- `LIVE_REFRESH_MS=500`;
- каждый live-worker раз в секунду делает **полный HTTP-снимок** BetBy;
- снимок целиком пишется в SQLite (`live_snapshots`), hub читает его и на каждом цикле заново нормализует, матчит и прогоняет **весь** engine;
- SSE `/api/stream` отправляет полный список opportunities;
- `MAX_LIVE_QUOTE_AGE_MS=10000`, отдельный `MAX_LIVE_LEG_SKEW_MS=10000`;
- hub interval `500 ms`.

Проверка VILKA 2026-11-04:

- 19 площадок в каталоге;
- в живом ответе было 46 live-связок и 92 live-ноги;
- большинство источников в `/health` имели `status: verified`;
- live-delivery идёт через **WebSocket** `wss://vilka.live/v1/stream/socket`, с field-delta патчами, gzip-кадрами, ack/resume и SSE fallback;
- часть источников опрашивается примерно каждые 650 мс;
- их преимущество — не «магия 1 мс», а **широкое покрытие источников + нормальный live-транспорт и health**.

Наш главный разрыв: **мало живых источников**, а не только интервал.

## 1. Приоритеты

### P0 — не показывать ложную свежесть

1. Отключить live у Roobet до отдельного исправления:
   - `VENUE_PROFILES.roobet.live = false`;
   - проверить, что supervisor больше не спавнит live-worker Roobet.
2. Ввести отдельные live-пороги:
   - `LIVE_SNAPSHOT_MAX_AGE_MS=15000`;
   - `MAX_LIVE_QUOTE_AGE_MS=10000`;
   - `MAX_LIVE_LEG_SKEW_MS=10000`;
   - значения вынести в env, чтобы менять без пересборки.
3. В UI показывать причину скрытия/устаревания:
   - `нет свежей котировки`;
   - `источник отстал`;
   - `проверено N секунд назад`.
4. Не считать live-строку валидной, если одна нога старше порога, даже если вторая свежая.

**DoD:** тесты на TTL/skew; в live-ленте нет строк с котировкой старше порога; Roobet не создаёт live-worker.

### P1 — ускорить и стабилизировать BetBy

1. Не делать полный `fetchBetbyLiveHttp` каждый цикл:
   - хранить последний `version`/cursor по каждому brand;
   - запрашивать `/0`, сравнивать версии;
   - если новых версий нет — не качать чанки;
   - при наличии — читать только новые дельты;
   - полный snapshot оставить как периодический recovery (например, раз в 30–60 с или после разрыва).
2. Добавить метрики на источник:
   - `snapshotAgeMs`;
   - `quoteAgeMs` p50/p95;
   - `versionsSeen`, `versionsRead`, `deltaHops`;
   - `accepted`, `duplicate`, `outdated`;
   - `events`, `quotes`;
   - `lastError`, `nextRetryAt`.
3. Защита от наложения циклов: один источник не должен иметь два одновременных чтения.
4. Backoff на 429/5xx и сетевые ошибки.
5. Проверять, что 500 Casino/Riobet/BC.Game не отдают частичный снимок как свежий.

**DoD:** unit-тесты курсора и дельт; при отсутствии изменений не растёт число полных snapshot-чтений; p95 возраста live-котировки не хуже baseline; нет duplicate/outdated snapshots в статусе.

### P2 — live от 1win (pilot сделан)

1win использует Socket.IO (`wss://api-gateway.top-parser.com/push-server-v2/`). Pilot уже добавлен в `sources/onewin.ts` и `collectors/live-worker.ts`:
- live-каталог через `service: "live"`;
- live-режим `oneWinQuotes` с `isLive`;
- отдельная ветка live-worker;
- supervisor разрешает `1win` live без BetBy venue;
- проверено на тестовой БД.

Осталось для production:

- проверить, что live-события приходят в том же протоколе с `service: LIVE`;
- сделать долгоживущий live-клиент, а не одноразовый WS на цикл;
- подписываться на live-матчи и обновлять базовые коэффициенты;
- нормализовать `observedAt` и `isLive`;
- не смешивать prematch и live в одном snapshot;
- добавить fixture-тесты на реальных пакетах;
- включать источник только после проверки: ≥ N live-событий и p95 возраста < 5 с.

**DoD:** отдельный `onewin-live` worker; live-котировки в `/api/collectors/live`; тесты парсинга и переподключения; нет утечки prematch-строк в live.

### P3 — live для PARI и Fonbet

У них общий Fonbet-family API. Сейчас `parsePari` жёстко отбрасывает всё, где `event.place !== 'line'`.

1. Найти/подтвердить live endpoint и параметры (не угадывать).
2. Разрешить `place === 'live'` в отдельном режиме, не ломая prematch.
3. Добавить `isLive` в metadata и отдельный live snapshot.
4. Проверить:
   - live-события действительно приходят;
   - start time/period не ломают матчинг;
   - нет смешивания с prematch;
   - российские площадки не требуют прокси, отличного от текущего.
5. Если endpoint нестабилен — оставить источник выключенным, не показывать фейковую свежесть.

**DoD:** отдельные fixture-тесты live-парсинга; live-строки PARI/Fonbet видны в collectors; оба источника можно выключить env-флагом.


- **Olimpbet:** проверить live JSON endpoint; если он стабилен — добавить после PARI/Fonbet.
- **Winline:** live-карточки сейчас отбрасываются; браузерный live дорогой, поэтому только после появления отдельного live-worker и метрик.

Не включать источник только потому, что «так должно работать». Сначала — проба и подтверждённый поток.

### P5 — инкрементальная публикация

Делать не сразу, а после P1–P3, когда станет понятно, где реальное узкое место.

Если полный engine > 300–500 мс p95 или SSE payload > 150–200 КБ:

- пересылать в SSE только изменённые opportunities;
- добавить revision/sequence;
- на клиенте применять patch/upsert/delete;
- не отправлять полный список каждую секунду.

Пока live-строк немного, это может быть преждевременной оптимизацией.

## 2. Метрики и тестовая обвязка

### `tools/live-bench.mjs`

Скрипт должен:

- 60–120 секунд опрашивать `/api/collectors/live`, `/api/health`, `/api/arbitrage?phase=live` и `/api/stream`;
- считать:
  - количество live-источников;
  - возраст последнего snapshot;
  - возраст live-котировок p50/p95/max;
  - количество live-opportunities;
  - размер SSE payload;
  - длительность pipeline cycle;
  - stale/rejected/duplicate counts;
- сохранять JSON в `docs/research/live-baseline.json`;
- не запускаться в CI и не требовать секретов.

### Тесты

Обязательные:

- unit: TTL, skew, duplicate/outdated snapshots;
- unit: BetBy version cursor / delta apply;
- unit: 1win live packet parser;
- unit: PARI/Fonbet live parser;
- integration: snapshot -> normalize -> engine только для live;
- regression: prematch не изменился; публичный только positive ROI; две разные площадки.

### Приёмка

Считать улучшением только если одновременно:

- live-строки не старше заданного TTL;
- нет broken sources в live;
- p95 freshness не хуже baseline, а покрытие источников выросло;
- тесты/typecheck/build проходят;
- UI не показывает stale-котировку как свежую;
- 4001 не публикуется.

## 3. Порядок работы для агента

1. Снять baseline текущего live (скрипт + логи).
2. Сделать P0: отключить Roobet live, ввести пороги, исправить статусы.
3. Сделать P1: BetBy cursor/delta + метрики.
4. Сделать P2: 1win live pilot.
5. Сделать P3: PARI/Fonbet live pilot.
6. Прогнать bench и тесты, сравнить с baseline.
7. Только после этого — P4/P5.

Останавливаться и спрашивать пользователя, если:

- для источника нужен новый прокси/аккаунт;
- live-эндпоинт не подтверждён;
- изменение затронет схему БД;
- придётся отключать существующий источник, который сейчас даёт строки.
