# Live source-age gate: 60-минутный read-only shadow

Status: **shadow only**. Shadow не менял production-код, `.env`, базу и сервисы
и не включал `LIVE_SOURCE_AGE_GATE_ENABLED` / `LIVE_STALE_HARD_GATE_ENABLED`.
Shadow-процесс только читал `live_snapshots` и менял конфиг в своей памяти. Артефакты прогона лежат во временной папке
`C:\Users\Den\AppData\Local\Temp\opencode\live-source-age-shadow-60m`.

## Короткий вывод

- Прогон: **1800 сэмплов за 3598 с** (59 мин 58 с), интервал 2 с, ошибок 0.
- Baseline: **14 028** opportunity-сэмплов (в среднем 7,8 за сэмпл, максимум 36).
- Source-age gate удалил **0** opportunities (0 уникальных id), добавил **0**.
- Hard gate скрыл бы **0** строк; mismatch между `hasTimeSkew` и фактическим
  фильтром — 0.
- Polymarket: **1 786** gate-stale quote-сэмплов в **901** сэмпле, максимум
  возраста **509,5 с** (8,5 мин); ни одна из этих котировок не стала выбранной
  ногой baseline-opportunity, поэтому видимых строк gate не удалил.
- Melbet: **101/1800** сэмплов со свежим snapshot (5,6%); один непрерывный
  провал **3248 с (54,1 мин)** до конца прогона, максимум возраста snapshot
  **3261 с**. На 16:25 UTC Melbet всё ещё был stale с 15:19:26 UTC (~66 мин).
  Когда snapshot был свежим, `sourceUpdatedAt` был свежим: max usable source
  age **14,2 с**, ни одной котировки >60 с. То есть 60-минутный shadow поймал
  **зависание snapshot/worker**, но не historical-сценарий «fresh snapshot +
  22-минутный `updateTs`».
- Cloudbet/1win: **12 745** old quote-сэмплов вне allowlist; **70** baseline
  opportunities с old-ногой Cloudbet/1win, все **70** прошли gate, **0**
  удалено. Allowlist `melbet,polymarket` работает как задумано.
- Рекомендация: включать source-age gate с `melbet,polymarket` и порогом 60 с
  можно; hard gate сейчас включать не нужно. Отдельно и срочно нужно лечить
  availability Melbet: gate не спасает от отсутствия snapshot.

## Методика

Read-only процесс раз в 2 секунды читал `live_snapshots` из production SQLite
(`readOnly: true`), брал только snapshot'ы не старше `LIVE_SNAPSHOT_MAX_AGE_MS`
(15 с, как в pipeline), нормализовал котировки с `observedAt = captured_at`,
принудительно ставил `isLive=true` и прогонял один и тот же набор
quotes/events/now через `matchEvents` + `runEngine` в четырёх вариантах:

1. baseline: `LIVE_SOURCE_AGE_GATE_ENABLED=false`, `LIVE_STALE_HARD_GATE_ENABLED=false`;
2. source gate: `true/false`, allowlist `melbet,polymarket`, `MAX_LIVE_SOURCE_AGE_MS=60000`;
3. hard gate: `false/true`;
4. combined: `true/true`.

Использовались одни и те же `quotes`, `events` и `now`; конфиг менялся только
в памяти shadow-процесса и восстанавливался после каждого вызова. Это тот же
подход, что в 10-минутном прогоне, но с дополнительными счётчиками:
`gateStaleUsable`, `maxObservationFreshSourceAgeSec`, snapshot-age эпизоды и
проверка Cloudbet/1win.

Ограничения:

- shadow видит только live-снимки, без prematch-книг;
- human match reviews и FX не применяются;
- `live_snapshots` хранит только последний snapshot на источник, поэтому
  per-quote примеры за весь час не сохранялись;
- в 15:15:50–15:16:18 и 15:26:28–15:26:58 UTC все live-snapshot'ы кратко
  протухли (quotes падали до 0–32) — похоже на паузу/рестарт production
  pipeline. Это не результат gate, но это фон прогона.

## Параметры

| Параметр | Значение |
|---|---:|
| Окно UTC | 2026-11-09T15:13:50.158Z — 2026-11-09T16:13:48.169Z |
| Длительность | 3598 с |
| Сэмплов | 1800 |
| Интервал | 2000 мс |
| Ошибок сэмплирования | 0 |
| Allowlist | melbet, polymarket |
| `MAX_LIVE_SOURCE_AGE_MS` | 60 000 |
| `MAX_LIVE_QUOTE_AGE_MS` | 10 000 |
| `MAX_LIVE_LEG_SKEW_MS` | 10 000 |
| `LIVE_SNAPSHOT_MAX_AGE_MS` | 15 000 |

## Итоговая таблица

| Метрика | Значение |
|---|---:|
| Baseline opportunities, сумма по сэмплам | 14 028 |
| Source-gated opportunities, сумма | 14 028 |
| Удалено source-age gate, сумма по сэмплам | **0** |
| Удалено, уникальных opportunity id | **0** |
| Добавлено source-age gate | 0 |
| Сэмплов хотя бы с одним удалением | 0 |
| Максимум удалений в одном сэмпле | 0 |
| Hard-gate rows (`hasTimeSkew`), сумма | 0 |
| Hard-gate rows фактически скрыто | 0 |
| Hard-gate mismatch | 0 |
| Удалено combined (source или hard) | 0 |
| Удалено строк без stale-ноги из allowlist | 0 |
| `staleQuotes` baseline | 14 640 |
| `staleQuotes` source gate | 16 426 |
| Прирост `staleQuotes` | **+1 786** (весь — Polymarket) |

Прирост `staleQuotes` ровно совпадает с `gateStaleUsable` Polymarket: gate видел
старые котировки, но ни одна не попала в выбранную ногу opportunity.

## Источники

| Источник | Snapshot fresh | Max snapshot age | Max continuous snapshot stale | Gate-stale usable quote-samples | Сэмплов с gate-stale | Max usable source age | Avg usable source age | Old quotes вне allowlist |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Melbet | 101/1800 | 3261,4 с (54,4 мин) | 3248 с / 1624 сэмпла | 0 | 0 | 14,2 с | 5,8 с | 0 |
| Polymarket | 1782/1800 | 32,9 с | 18 с / 9 сэмплов | **1 786** | **901** | **509,5 с** | 6,1 с | 0 |
| 1win | 1786/1800 | 31,6 с | 18 с / 9 сэмплов | 0 | 0 | 990,3 с | 78,1 с | **7 623** |
| Cloudbet | 1772/1800 | 41,7 с | 28 с / 14 сэмплов | 0 | 0 | 26,9 лет (sentinel) | — | **5 122** |
| Stake | 1646/1800 | 188,4 с | 174 с / 87 сэмплов | 0 | 0 | — | — | 0 |
| Остальные* | 1762–1787/1800 | 23–52 с | 10–38 с | 0 | 0 | — | — | 0 |

\* 500casino, bcgame, betboom, duel, fonbet, olimpbet, riobet, winline, zenit.
Roobet не учитывался: его snapshot не обновлялся с 2026-11-04 (4,9 дня).

Cloudbet и 1win остаются вне allowlist. Это принципиально:

- у Cloudbet `sourceUpdatedAt` — это `Last-Modified`; в прогоне **1612**
  quote-сэмплов имели timestamp старше года, включая sentinel
  `1999-12-31T23:00:00.000Z` при валидной live-котировке;
- у 1win timestamp тоже не является возрастом цены (event/odd clock);
- если добавить их в allowlist, gate начал бы скрывать валидные книги.

## Melbet: что именно поймали

Это главный результат длинного прогона. Melbet не просто «иногда stale» —
в этом окне он практически отсутствовал:

| Интервал UTC | Состояние | Длительность |
|---|---|---:|
| до 15:16:20 | snapshot stale, captured 15:06:51 | 418 с на старте |
| 15:16:20–15:19:42 | snapshot fresh, 101 сэмпл | ~202 с |
| 15:19:42–16:13:48 | snapshot stale, captured 15:19:26 | **3248 с (54,1 мин)** |
| 16:25:42 (после прогона) | всё ещё captured 15:19:26 | ~66 мин |

За 60 минут:

- snapshot fresh: **101/1800** (5,6%);
- snapshot старше 15 с: **1699/1800** (94,4%);
- snapshot старше 60 с: **1676/1800** (93,1%);
- максимальный возраст snapshot: **3261,4 с**;
- в fresh-окне `sourceUpdatedAt`: avg **5,8 с**, max usable **14,2 с**,
  ни одной котировки >60 с.

То есть **historical failure mode «fresh snapshot + старый `updateTs`» в этом
окне не воспроизвёлся**. Воспроизвёлся другой, более грубый отказ: live-worker
перестал публиковать snapshot. Production и без source-age gate выкидывает
такой snapshot по `LIVE_SNAPSHOT_MAX_AGE_MS=15s`; gate здесь ничего не меняет.
Это не аргумент против gate, но это значит, что 60-минутный прогон **не
доказал** ловлю 22-минутного stale Melbet — он доказал, что Melbet route
сломан на уровне availability.

На момент проверки 16:25 UTC процесс `live-worker.ts melbet` существовал, но
snapshot не обновлялся с 15:19:26 UTC; CPU процесса за 10 с не изменился.
Причину (network timeout, залипший worker или иное) этот shadow не
диагностирует. Параллельный read-only probe
`docs/audits/melbet-live-latency.md` в 15:20–15:22Z получил 0 котировок и
timeout и через proxy, и напрямую; это согласуется с сетевым/маршрутным
провалом, а не с ошибкой gate.

## Polymarket: stale-котировки есть, удалённых строк нет

- **1 786** quote-сэмплов с `sourceUpdatedAt > 60 с`, observation age при этом
  свежий (baseline считает их fresh);
- это **901/1800** сэмплов, в среднем 2,0 stale-котировки на затронутый сэмпл,
  максимум 5;
- максимум source age **509,5 с** (8,5 мин);
- 23 эпизода `sourceAge > 60 с`, самый длинный — **450 с** (15:30:26–15:37:54);
- **0** opportunities удалено: ни одна stale Polymarket-котировка не стала
  выбранной ногой baseline-opportunity.

Пример того же класса, снятый сразу после прогона (16:15:38 UTC, не входит в
60-минутную статистику): `HAVU vs BOJONG`, `Map 1 Winner`, home, цена `0.01`,
`sourceUpdatedAt=16:12:52.556Z`, source age **166,1 с**, observed age 0,9 с.
Baseline считает её fresh, gate — stale. В这个机会 она не входила.

Это ожидаемое поведение: gate уменьшает пул котировок, но не обязан удалять
видимые строки. Для false-positive арбитража важны только те stale-котировки,
которые реально выбираются в лучшую ногу.

## Hard gate

За 1800 сэмплов **0** baseline opportunities имели `hasTimeSkew=true`; hard gate
не скрыл ни одной строки. Это не случайность, а следствие текущих настроек:

- `MAX_LIVE_QUOTE_AGE_MS=10 000` — baseline не использует live-ногу старше 10 с;
- `MAX_LIVE_LEG_SKEW_MS=10 000`, а `hasTimeSkew` срабатывает только при
  `skew > 10 000 мс`;
- две live-ноги, каждая не старше 10 с, не могут дать skew больше 10 с.

То есть для all-live baskets hard gate структурно не может сработать. Он может
быть полезен для prematch-групп (в `.env.example` `MAX_QUOTE_AGE_MS=90000`,
`MAX_LEG_SKEW_MS=45000`) или если в будущем `MAX_LIVE_QUOTE_AGE_MS` поднимут
выше 10 с, но это отдельный сценарий, который этот live-only shadow не
проверял.

Synthetic-тест с принудительным `MAX_LIVE_LEG_SKEW_MS=1000` и observedAt skew
5 с дал 1 baseline-строку и 0 после hard gate — логика фильтра работает, когда
порог реально ниже возраста ноги. В текущем production-конфиге она — no-op для
live-строк.

## Synthetic 22-минутный тест

Отдельный in-memory прогон, без БД и сети. Он проверяет именно historical
failure mode, который не попал в 60-минутное окно.

| Сценарий | Baseline | Gate | Удалено | Комментарий |
|---|---:|---:|---:|---|
| Melbet + Polymarket, оба свежие | 1 | 1 | 0 | no-regression |
| Melbet `sourceUpdatedAt` 22 мин | 1 | 0 | 1 | gate ловит false-fresh, `gatedStaleQuotes=1` |
| Polymarket `sourceUpdatedAt` 22 мин | 1 | 0 | 1 | gate ловит false-fresh |
| Cloudbet 22 мин (вне allowlist) | 1 | 1 | 0 | корректно не трогает |
| 1win 22 мин (вне allowlist) | 1 | 1 | 0 | корректно не трогает |
| Принудительный observedAt skew 5 с, только hard gate | 1 | 0 | 1 | hard-gate логика работает |

Synthetic подтверждает, что при появлении fresh snapshot с 22-минутным
`updateTs` gate удалит ложную строку. 60-минутный shadow такого события не
поймал, потому что Melbet в это время не публиковал fresh snapshot.

## Историческое подтверждение

В `docs/audits/live-match-polymarket-melbet.md` зафиксирован реальный случай:

- Melbet home `1.42` с `updateTs=12:04:14` использовался как свежий в
  12:25–12:27; исторический аудит фиксирует для этого класса возраст
  **22–31 минуту** в окне 12:26–12:35;
- engine выдал `arb-13de1dcafead0f6a` с gross **7,0–9,4%**, net **6,0–8,4%**;
- после смены цены Melbet (следующая запись в history — `1.35` в 12:27:38)
  ложный «арб» исчез.

В `arbitrage_history` те же строки подтверждаются:

| Время UTC | Gross ROI | Melbet | Polymarket |
|---|---:|---:|---:|
| 12:25:55.923 | 7,04% | 1,42 | 0.23 |
| 12:26:11.204 | 8,20% | 1,42 | 0.22 |
| 12:26:26.143 | **9,38%** | 1,42 | 0.21 |

`sourceUpdatedAt` тогда не участвовал в freshness, а `observedAt` обеих ног был
одинаковым, поэтому `hasTimeSkew` был false. Это ровно тот класс, который
закрывает source-age gate.

## Проверка allowlist и отсутствия ложных удалений

| Проверка | Значение |
|---|---:|
| Добавлено source-age gate | 0 |
| Удалено строк без stale-ноги Melbet/Polymarket | 0 |
| Baseline-строк с old-ногой Cloudbet/1win | 70 |
| Из них без stale-ноги allowlist | 70 |
| Из них удалено gate | **0** |
| Из них прошло gate | **70** |
| Old-котировки 1win (quote-samples) | 7 623 |
| Old-котировки Cloudbet (quote-samples) | 5 122 |
| Из них Cloudbet с timestamp старше года / sentinel | 1 612 |
| Hard-gate mismatch | 0 |

Это ключевая проверка для решения «включать ли `melbet,polymarket`»: gate не
трогает Cloudbet/1win, даже когда их timestamp выглядит абсурдно старым, и не
удаляет ни одной строки, где нет stale-ноги из allowlist.

## Риски

1. **Melbet availability важнее gate.** 54-минутный (и продолжающийся)
   провал snapshot нельзя исправить source-age gate. Нужен fail-fast,
   health-check и алерт на `captured_at` age >15–60 с, иначе пара просто
   исчезает из выдачи.
2. **Polymarket quiet books.** 60-секундный порог задел 1 786 quote-сэмплов;
   сейчас это не удалило ни одной строки, но в будущем тихая валидная книга
   может быть скрыта. Нужен мониторинг removed ids и, при ложных срабатываниях,
   порог 90 с.
3. **Hard gate не проверен на prematch.** В live-only он no-op; включать его
   «за компанию» нельзя, пока не измерено, сколько prematch-строк он скроет.
4. **Фон прогона не чистый.** В 15:15:50 и 15:26:28 UTC все live-snapshot'ы
   кратко протухали; в `logs/backend.log` в 15:23:14 UTC виден hot-reload
   `melbet.ts` и попытки рестарта с `EADDRINUSE`. Это не действия shadow, но
   это confounder для интерпретации Melbet.
5. **Shadow live-only.** Абсолютное число opportunities может отличаться от
   production из-за отсутствия prematch-книг, human reviews и FX; сравнение
   baseline/gate на одних данных от этого не страдает.
6. **Нет per-quote истории.** Для 1 786 stale Polymarket-котировок сохранены
   только counts/ages, не event/market. Пример `HAVU vs BOJONG` снят после
   прогона и является иллюстрацией, а не строкой из 60-минутной статистики.

## Рекомендация

1. **Включать `LIVE_SOURCE_AGE_GATE_ENABLED=true` с
   `LIVE_SOURCE_AGE_GATE_SOURCES=melbet,polymarket` и
   `MAX_LIVE_SOURCE_AGE_MS=60000`.** 60-минутный shadow не дал ни одного
   false removal, allowlist проверен на 12 745 old quote-сэмплах Cloudbet/1win,
   а historical + synthetic подтверждают целевой failure mode.
2. **Rollout поэтапный:** сначала только source-age gate, 24–48 часов
   наблюдения за `staleQuotes`, removed ids и source age p95 по Melbet и
   Polymarket. Если пойдут ложные удаления валидных Polymarket-строк — поднять
   порог до 90 с, не убирая allowlist.
3. **`LIVE_STALE_HARD_GATE_ENABLED` пока не включать.** Для all-live строк он
   no-op при текущих 10 с/10 с; для prematch/mixed нужен отдельный замер.
4. **Отдельно и срочно чинить Melbet live-worker/route.** 54 минуты без
   snapshot и ~66 минут на момент проверки — это не «иногда stale», это
   отсутствие источника. Нужны fail-fast, partial snapshot, рестарт по
   health-check и алерт на возраст snapshot.
5. **Добавить observability:** per-source snapshot age (p50/p95/max), количество
   quote-сэмплов с `sourceUpdatedAt > 60 с`, `staleQuotes` delta по источникам и
   число удалённых opportunity id. Без этого 54-минутный провал Melbet виден
   только как «пропала пара».
6. **Не добавлять Cloudbet/1win в allowlist.** Их timestamp — не возраст цены;
   sentinel Cloudbet `1999-12-31` это прямо подтверждает.

## Артефакты

- `C:\Users\Den\AppData\Local\Temp\opencode\live-source-age-shadow-60m\2026-11-09T15-13-50-154Z.jsonl`
  — 1800 сэмплов, сырые записи;
- `...\2026-11-09T15-13-50-154Z.summary.json` — итоги shadow-процесса;
- `...\2026-11-09T15-13-50-154Z.analysis.json` — агрегированный анализ;
- `...\long-run-2.out.log` — stdout прогона;
- `C:\Users\Den\AppData\Local\Temp\opencode\synthetic-live-source-age-22m.out.json`
  — synthetic 22-минутный тест.

Shadow не вносил production-изменений. Кроме этого отчёта, все артефакты лежат
во временной папке; флаги, `.env`, БД, commit/reset не менялись.
