# Melbet live latency

Дата: 2026-11-09  
Область: только `packages/backend/src/sources/melbet.ts` (live-путь) и его тесты.  
Matching / engine / freshness / snapshot-слой не менялись. Production не перезапускался,
`start.cmd` / `stop.cmd` не запускались.

## 1. Что изменено

### 1.1. Короткие и раздельные бюджеты live

Раньше live использовал общий prematch-бюджет: direct timeout по умолчанию 32 с,
proxy timeout 6 с, а discovery (`leftmenu`) делал дополнительный direct-retry. Один
плохой маршрут мог занять десятки секунд.

Теперь у live свой профиль запроса:

| Параметр | Default | Clamp | Действие |
|---|---:|---:|---|
| `MELBET_LIVE_TIMEOUT_MS` | 4000 | 500..15000 | direct-запрос live, один attempt |
| `MELBET_LIVE_PROXY_TIMEOUT_MS` | 2000 | 500..10000 | proxy-запрос live |
| `MELBET_LIVE_DISCOVERY_BUDGET_MS` | 4000 | 500..15000 | максимум на cold `leftmenu` |
| `MELBET_LIVE_CYCLE_BUDGET_MS` | 7000 | 1000..30000 | максимум на весь live-цикл |
| `MELBET_PROXY_FAILURE_LIMIT` | 2 | 1..10 | сколько proxy-сбоев до cooldown |
| `MELBET_PROXY_COOLDOWN_MS` | 120000 | 30000..600000 | cooldown мёртвого proxy |

Live больше не делает extra direct retry: на sub-sport ровно один proxy attempt (если
он разрешён) и один direct attempt. `requestJson` принимает `deadlineAt`: каждый
следующий attempt получает только оставшееся время, а если бюджет исчерпан — новый
маршрут не запускается. Поэтому 4-секундный discovery не может «съесть» весь цикл,
а зависший sub-sport не ждётся дольше `MELBET_LIVE_CYCLE_BUDGET_MS`.

Prematch оставлен на прежних значениях: `MELBET_DIRECT_TIMEOUT_MS=32000`,
`MELBET_PROXY_TIMEOUT_MS=6000`, один extra direct attempt. Это важно: полная
prematch-линия по-прежнему важнее секунд задержки.

### 1.2. Allowlist live-дисциплин

Live `leftmenu` отдаёт только id, без имён. В коде закреплён явный default allowlist:

- `46` — CS 2
- `1` — Dota 2
- `2` — League of Legends

Управление:

```cmd
set "MELBET_LIVE_SUBSPORTS=46,1,2"
REM или явно добавить дисциплину:
set "MELBET_LIVE_SUBSPORTS=46,1,2,<valorant-id>"
REM вернуть старое поведение — все дисциплины из leftmenu:
set "MELBET_LIVE_SUBSPORTS=*"
```

Некорректные/пустые id игнорируются, а полностью битое значение не отключает live:
используется default `[46,1,2]`. Allowlist применяется **только к live**; prematch
по-прежнему обходит все дисциплины. Сейчас в live-меню Melbet также встречаются
Mobile Legends (36) и Standoff 2 (49) — они больше не опрашиваются по умолчанию.
Valorant в текущем live `leftmenu` не появляется; когда появится, его id нужно
добавить в `MELBET_LIVE_SUBSPORTS` (стабильного id в этом фиде пока нет).

### 1.3. Discovery и partial snapshot

- У live discovery отдельный дедлайн (4 с). Если `leftmenu` не ответил, используется
  последний успешный список; для live он хранится до 30 минут (для prematch — 5 минут).
  Цены при этом всё равно запрашиваются заново, stale только id.
- `mapLimit` не менялся: упавший/зависший sub-sport возвращает `answered: false`,
  остальные ответы обрабатываются. Если хотя бы один sub-sport ответил, возвращается
  partial snapshot. Ошибка выбрасывается только когда не ответил никто — как и раньше.
- Добавлен общий cycle deadline: запросы, не успевшие к дедлайну, завершаются ошибкой,
  а уже полученные дисциплины публикуются.

## 2. Замеры

Инструмент: `tools/bench/melbet-live-probe.mts` — read-only, вызывает
`fetchMelbetLiveQuotes` в отдельном процессе, не пишет в БД и не трогает worker.
`quotes` — число котировок, `events` — число уникальных `externalEventId`,
`books` — дисциплины, от которых пришли котировки.

Маршрут: локальный `SOURCE_PROXY_MELBET` из `.env.local.cmd` (URL не печатается),
Windows, Node 24.

### 2.1. До изменений

Прогон в 15:04Z, старые default-настройки (direct 32 с, proxy 6 с, без allowlist
и без cycle deadline):

| Цикл | Elapsed | Quotes | Events | Books |
|---|---:|---:|---:|---|
| 1 (cold discovery) | **54 052.5 ms** | 30 | 15 | CS 2, Dota 2, LoL, Mobile Legends, Standoff 2 |
| 2 (warm) | 126.5 ms | 30 | 15 | те же 5 |

В первом цикле был proxy timeout и уход в direct. Это совпадает с исходной
проблемой: холодный цикл 54 с при неблагоприятном маршруте.

### 2.2. После изменений

Успешный прогон в 15:19Z (в тот момент в коде ещё стояли proxy 2.5 с / cycle 9 с;
после замера default-ы ужесточены до proxy 2.0 с / cycle 7 с):

| Цикл | Elapsed | Quotes | Events | Books | Комментарий |
|---|---:|---:|---:|---|---|
| 1 (cold) | **9 013 ms** | 20 | 10 | CS 2 | partial: proxy timeout, direct успел только по CS 2 |
| 2 (warm) | **220.3 ms** | 24 | 12 | CS 2, Dota 2 | discovery из кэша |
| 3 (warm) | **97.3 ms** | 24 | 12 | CS 2, Dota 2 | discovery из кэша |

Итог по успешному прогону: cold-цикл сократился с **54.1 с до 9.0 с** (и это был
partial, а не ожидание всех маршрутов); warm-циклы — **126 мс → 97–220 мс**.
Количество книг снизилось с 5 до 2–3 из-за allowlist; число котировок — с 30 до
20–24, потому что Mobile Legends/Standoff 2 больше не опрашиваются.

### 2.3. Сетевой шум после замера

После 15:19Z Melbet перестал отвечать с этого хоста и через proxy, и напрямую:

- 15:20–15:22Z: три прогона probe завершились на discovery за **4.0–4.01 с** с
  `The operation was aborted` и 0 котировок;
- direct-only прогон (`MELBET_PROBE_NO_PROXY=1`) — те же 4.0 с и 0 котировок;
- при этом `curl https://example.com` отвечал 200 за 0.16 с, а `curl` напрямую к
  Melbet — timeout после 8–15 с;
- `SOURCE_PROXY_MELBET` к `example.com` работал, а к Melbet — timeout.

Это ограничение сети/выхода, а не «зависание» кода: discovery-дедлайн 4 с сработал
ровно как задумано. Когда Melbet снова начнёт отвечать, live-цикл вернётся к
warm-профилю ~0.1–0.3 с. Гарантированный верхний предел нового кода:
`MELBET_LIVE_DISCOVERY_BUDGET_MS=4000` на cold discovery и
`MELBET_LIVE_CYCLE_BUDGET_MS=7000` на весь цикл (вместо 16–32+ с).

## 3. Тесты

| Проверка | Результат |
|---|---|
| `vitest run src/sources/melbet.test.ts` | **32 passed** |
| `npm run typecheck --workspace backend` | passed |
| `npm run typecheck:tests --workspace backend` | passed |
| `npm run build --workspace backend` | passed |
| `npm test --workspace backend` | **58 files / 733 tests passed** |

Финальный полный прогон backend: 733/733. В промежуточных параллельных прогонах
падали TTL/interval-тесты Betby cursor; изолированные запуски
`src/session/betby-live-cursor.test.ts` и `src/session/betby-cursor-shadow.test.ts`
проходили, а финальный полный прогон — тоже. В этих тестах нет импорта Melbet, и
изменения в Betby/matching/engine не вносились, поэтому это был не связанный с
задачей flake.

Добавленные тесты Melbet покрывают:

- default allowlist и `*`/`all`, битые id;
- фильтрацию live-дисциплин и отсутствие фильтра в prematch;
- partial snapshot при timeout одной дисциплины;
- ошибку только когда не ответила ни одна дисциплина;
- отдельный discovery-бюджет;
- cycle deadline с зависшим маршрутом;
- proxy cooldown после повторных сбоев;
- переиспользование stale discovery при падении `leftmenu`.

## 4. Риски

1. **Allowlist меняет охват.** Mobile Legends, Standoff 2 и прочие live-дисциплины
   не опрашиваются, пока их id не добавлены в `MELBET_LIVE_SUBSPORTS`. Это сделано
   осознанно: меньше запросов и меньше времени на цикл. Откат — `=*`.
2. **Худший cold-цикл — 7 с.** Это лучше 16–54 с, но не «0.5 с»: если proxy мёртв,
   direct получает 4 с. Warm-цикл при живом маршруте — 0.1–0.3 с.
3. **Оба маршрута недоступны — данных нет.** Fail-fast не изобретает котировки.
   Partial публикуется только если часть дисциплин ответила.
4. **Proxy cooldown 2 минуты.** После двух сбоев live идёт direct; если direct в это
   время заблокирован, snapshot не обновится до восстановления маршрута/cooldown.
   Это осознанный компромисс против 20–30-секундных proxy timeout.
5. **ID дисциплин — внутренние для Melbet.** Неверный id просто вернёт 204/пусто;
   на другие источники это не влияет.
6. **Prematch не ускорен специально.** Его бюджеты оставлены прежними; менялся
   только live-профиль и общий proxy cooldown (было 10 минут, стало 2 минуты по
   умолчанию).

## 5. Откат

Репозиторий в `C:\Project756` не является git-репозиторием, поэтому `git revert`
недоступен. Полный откат — вернуть три файла из резервной копии/предыдущего
deploy-артефакта:

- `packages/backend/src/sources/melbet.ts`
- `packages/backend/src/sources/melbet.test.ts`
- `.env.example`

Новый read-only probe `tools/bench/melbet-live-probe.mts` можно удалить отдельно.

Env-приближение к старому поведению (без отката кода; применяется только после
перезапуска backend):

```cmd
set "MELBET_LIVE_SUBSPORTS=*"
set "MELBET_LIVE_TIMEOUT_MS=15000"
set "MELBET_LIVE_PROXY_TIMEOUT_MS=10000"
set "MELBET_LIVE_DISCOVERY_BUDGET_MS=15000"
set "MELBET_LIVE_CYCLE_BUDGET_MS=30000"
set "MELBET_PROXY_COOLDOWN_MS=600000"
```

Это не восстановит старый 32-секундный direct timeout и старое поведение retry —
для полного отката нужен старый `melbet.ts`.

## 6. Как включить

Код уже собран (`npm run build --workspace backend`). Production не перезапускался.
Чтобы настройки применились, нужен штатный перезапуск backend (не выполнять без
согласования):

```cmd
REM не запускалось в этой задаче
stop.cmd
start.cmd
```

Если нужно зафиксировать значения явно, добавить в `.env.local.cmd` (не выполнялось):

```cmd
set "MELBET_LIVE_TIMEOUT_MS=4000"
set "MELBET_LIVE_PROXY_TIMEOUT_MS=2000"
set "MELBET_LIVE_DISCOVERY_BUDGET_MS=4000"
set "MELBET_LIVE_CYCLE_BUDGET_MS=7000"
set "MELBET_LIVE_SUBSPORTS=46,1,2"
set "MELBET_PROXY_FAILURE_LIMIT=2"
set "MELBET_PROXY_COOLDOWN_MS=120000"
```

Без этих строк действуют те же значения из кода.

## 7. Повторный read-only замер

```cmd
npx tsx tools/bench/melbet-live-probe.mts 3
REM только direct, без SOURCE_PROXY_MELBET:
set "MELBET_PROBE_NO_PROXY=1"
npx tsx tools/bench/melbet-live-probe.mts 3
```

Результат пишется в `%TEMP%\opencode\method-tests-http\melbet-live-probe.json`;
proxy URL в вывод не попадает.
