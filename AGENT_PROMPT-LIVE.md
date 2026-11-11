# Задание агенту: улучшение live-котировок Project756

Прочитай сначала:

1. `docs/plans/LIVE_IMPROVEMENT.md`
2. `AGENTS.md`
3. `docs/RUN.md`
4. `docs/research/VILKA_ONBOARDING_AUDIT.md`
5. `docs/research/VILKA_FILTERS_AUDIT.md`

## Цель

Улучшить live-контур Project756: больше живых площадок, меньше задержки, никакой ложной свежести. Не менять структуру UI и не включать демо-данные в публичную ленту.

## Текущее состояние

- Рабочий live идёт через BetBy white-label: `500casino`, `riobet`, `bcgame`.
- `roobet` уже переведён в prematch-only; его live не включать без повторной проверки.
- `gamdom` удалён из проекта 08.11.2026 и не должен возвращаться.
- `1win` live уже подключён через нативный live-каталог и Socket.IO и проверен на тестовой БД.
- `olimpbet` live уже подключён через компактный esports-only live JSON и проверен на тестовой БД.
- `LIVE_REFRESH_MS=500`.
- BetBy live-worker каждый цикл читает полный HTTP snapshot; hub пересчитывает полный engine; SSE отправляет полный список.
- Live TTL уже ужесточён: snapshot 15 с, quote 10 с, live skew 10 с.

## Работать по этапам

### Этап 0 — baseline

- Снять baseline через `/api/collectors/live`, `/api/health`, `/api/arbitrage?phase=live`, `/api/stream`.
- Зафиксировать: источники, возраст snapshot, p50/p95 возраста котировок, число live-строк, размер SSE payload, длительность cycle.
- Не менять код на этом этапе.
- Результат сохранить в `docs/research/live-baseline.json`.

### Этап 1 — P0: честная свежесть (уже сделано)

- Roobet переведён в prematch-only; Gamdom удалён.
- Введены live-пороги:
  - `LIVE_SNAPSHOT_MAX_AGE_MS=15000`;
  - `MAX_LIVE_QUOTE_AGE_MS=10000`;
  - `MAX_LIVE_LEG_SKEW_MS=10000`.
- Prematch `MAX_LEG_SKEW_MS` не изменён.
- Тест на prematch-only Roobet добавлен.
- Нужно проверить на новом ПК, что supervisor не запускает live-worker Roobet.

### Этап 2 — P1: BetBy cursor/delta (частично сделано)

- Уже сделано: если version list не изменился, чанки не скачиваются, а heartbeat снапшота обновляется последними валидными котировками.
- Осталось: полный cursor/delta по новым версиям, а не полный список при любом изменении.
- Не допускать наложения двух циклов одного источника.
- Добавить backoff на 429/5xx и network errors.
- Расширить `/api/collectors/live` метриками:
  - `versionsSeen`, `versionsRead`, `deltaHops`;
  - `accepted`, `duplicate`, `outdated`;
  - `lastError`, `nextRetryAt`.
- Тесты: cursor, delta apply, отсутствие новых версий, duplicate/outdated, восстановление после ошибки.

### Этап 3 — P2: 1win live (pilot уже сделан)

- Добавлен `fetchOneWinLiveMatches`, live-режим `oneWinQuotes` и отдельная ветка в `collectors/live-worker.ts`.
- `sources/onewin.ts` использует `service: "live"` и Socket.IO `subscribe-match-odds`.
- `supervisor.ts` больше не требует BetBy venue для `1win` live.
- Проверено на тестовой БД: живой снапшот принят (18 котировок).
- Осталось улучшить: сейчас сокет переоткрывается на цикл; для production сделать долгоживущий Socket.IO-клиент с reconnect/backoff и обновлением каталога live-матчей.
- Fixture-тесты на реальных пакетах добавить.

### Этап 4 — P3: PARI/Fonbet live (не сделано)

`listBase` уже содержит сотни live-событий, но payload 11–15 МБ; нельзя просто
качать его каждую секунду. Нужен подтверждённый компактный live endpoint или
более редкий отдельный цикл, иначе не включать.



- `parsePari` сейчас отбрасывает всё, где `event.place !== 'line'`.
- Подтвердить live endpoint и параметры, не угадывать.
- Разрешить live-режим, не ломая prematch.
- Отдельный live snapshot с `isLive`.
- Тесты на live-фикстурах.
- Если endpoint нестабилен — оставить выключенным.

### Этап 5 — проверка

- `npm run typecheck`
- `npm test`
- `npm run build`
- Повторить live-bench и сравнить с baseline.
- Проверить, что публичная лента по-прежнему только positive ROI, только esports, две разные площадки.
- Проверить, что `4001` не публикуется.

## Жёсткие ограничения

- Не коммитить без разрешения.
- Не делать `git reset`, `git checkout`, `git clean`.
- Не включать источник, пока live-поток реально не подтверждён.
- Не подмешивать демо/учебные строки в публичную ленту.
- Не отключать prematch при изменении live.
- Не менять UI-структуру без необходимости.
- Не публиковать админку и backend напрямую.
- Не выводить секреты из `.env.local.cmd` в чат.

## Приоритет

P0, P1 (частично), P2 (1win pilot) и P4 (Olimpbet pilot) уже сделаны.
Следующий агент должен:

1. проверить их на новом ПК и снять baseline;
2. завершить P1 — cursor/delta по BetBy и метрики;
3. сделать P3 PARI/Fonbet только после подтверждения компактного live endpoint;

Не включать Roobet live, не возвращать Gamdom и не пытаться включить все источники сразу.

## Формат отчёта

1. Что изменено.
2. Какие файлы затронуты.
3. Какие команды/тесты запущены.
4. Метрики до/после.
5. Какие источники включены/выключены.
6. Риски и что осталось.

## Polymarket live (уже реализовано)

- Добавлен live-режим `PolymarketAdapter.fetchLiveQuotes(now)`.
- Каталог live esports-событий берётся из Gamma и кешируется на 5 секунд.
- Стакан CLOB обновляется на каждом live-цикле через `/books`.
- Live-цитаты помечаются `metadata.isLive`.
- `live-worker.ts` поддерживает `polymarket`; supervisor включает его при `SCRAPE_LIVE_POLYMARKET=true`.
- На тестовом запуске supervisor: Polymarket — 24 свежие live-котировки.
- Условные карты 3+ помечаются `conditionalMap`; contract map против decimal-карты букмекера отклоняется.
- `alertRoi` использует `sizeCheck.probeRoiPercent`, поэтому тонкий стакан не даёт ложный Telegram-алерт.

`Polymarket` — prediction market, поэтому его live-нога сопоставляется с live-ногами букмекеров как contract + decimal; это не добавление ещё одной обычной букмекерской книги.
