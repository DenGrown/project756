# Project756 — методы тестирования и расследований

Рабочий плейбук для повторного использования. Все временные скрипты и профили
держать в `C:\Users\Den\AppData\Local\Temp\opencode`, не в проекте.

## Общие правила

- Не открывать production persistent-профили браузеров, пока с ними работают
  воркеры.
- Для браузерных тестов — только новые временные профили.
- Production SQLite открывать `readOnly: true` + `PRAGMA query_only=ON`.
- Не перезапускать backend/frontend без необходимости.
- Не печатать cookies, токены, пароли и содержимое профилей.
- Не делать `git reset/checkout/clean`; коммит — только по разрешению.
- Для сравнения с системой фиксировать время снимка и учитывать, что рынок
  двигается между запросами.

## Логи и ротация

- CMD-редирект `>> backend.log` держит файл открытым, поэтому внешний процесс
  не может его переименовать.
- `tools/log-host.mjs` запускает дочерний процесс, владеет файлом и умеет
  close → rename → reopen.
- Проверка: временный лог-каталог, `LOG_MAX_BYTES` маленький,
  `LOG_ROTATE_CHECK_MS=5000`, заранее создать архив 12-дневной давности;
  проверить ротацию и удаление по `LOG_RETENTION_DAYS`.
- Текущие параметры: 50 МБ или смена дня; хранение 10.5 дней.

## 1win persistent Socket.IO — stateful merge

Протокол:

- `match-odds-snapshot` — авторитетный набор текущих групп;
- `match-odds` — частичные дельты;
- группы/odds имеют стабильные id; ключ состояния — `matchId` + `groupId`;
- `status: 0` — suspended, `status: 2` — removed, `cf: null` — удаление;
- настоящая match-winner группа: точное имя `Winner` или id `53278`;
  **не** делать fallback на `Map N. Winner`.

Тест:

1. Один persistent WebSocket, answer `2` → `3`.
2. Snapshot заменяет группы; delta мержит по stable id, обновляет `cf/status`,
   сохраняет labels/outcomes.
3. Для каждого outcome хранить `observedAt`; на reconnect не эмитить до первого
   нового snapshot.
4. Сравнивать naive per-frame `oneWinQuotes` и merged state на одних и тех же
   кадрах: доля кадров с валидными котировками, delta-кадры, средний возраст,
   max gap.
5. Контролируемый reconnect: сравнить свежий state с накопленным, считать
   расхождения.
6. Проверка snapshot: 100% общих odds должны совпадать; исчезнувшие odds
   допустимы только после status 0/2.

Результат предыдущего теста: stateful 100/119 валидных кадров против 28/119 у
naive; весь выигрыш на дельтах; max age 456 с, нужен freshness guard.

## Браузерные источники

- Временные профили; измерять дерево процессов Chromium по parent PID,
  private bytes предпочтительнее working set.
- Проверять: HTTP status/challenge, число строк/карточек, live/prematch,
  валидные odds, время до первой строки, transfer bytes, JS heap.
- Для live-маршрутов искать прямой URL, а не копировать дорогой prematch-проход.
- MutationObserver: сравнивать число изменений odds-ячеек, а не только общих
  мутаций DOM.
- WebSocket-фреймы использовать как триггер обновления, DOM — как источник
  текущего снимка.
- Блокировка ресурсов: отдельно image/font/media и known trackers; не блокировать
  JS/CSS вслепую; проверять селекторы и hydration; помнить, что fingerprint
  браузера меняется.
- Один браузер/два контекста: проверять cookie-изоляцию, challenge/reload,
  crash-домен, proxy per browser launch и persistent-profile migration.

## Консолидация HTTP-воркеров

- Прототип: один процесс импортирует несколько адаптеров; fetch параллельно,
  результаты сравнивать с production snapshots по source, time window, IDs,
  prices, titles, normalized values.
- Измерять peak/steady RSS, CPU, event-loop max lag, время синхронной
  конвертации `captureToQuotes`.
- Один rejection проверять с `Promise.all` и `Promise.allSettled`.
- Внедрять только при `allSettled`, per-source timeout, ограничении concurrency
  и отдельном restart group.
- Live 1 Hz и browser workers не объединять с prematch JSON-конвертацией.
- Shadow mode: запускать рядом со старыми воркерами 24–48 ч и сравнивать
  snapshots перед переключением.

## Incremental engine

- Сравнивать full `runEngine` с event-scoped recompute: dirty должен быть весь
  canonical event, не отдельная quote.
- Проверять TTL/freshness с advancing `now`, matcher merge/split, human review,
  FX, reachability, config.
- Кэш результатов нельзя инвалидировать только по hash входных котировок:
  TTL и matcher/event id меняются без изменения JSON.
- Стоимость хеширования считать отдельно: stringify + hash может быть дороже
  самого engine.
- На текущем масштабе (≈2k quotes / 175 events) экономия не оправдывает сложность;
  более безопасный шаг — content/version gate на snapshot, чтобы пропускать
  полностью чистые циклы.
- Пересматривать при >10k quotes или p95 engine >250 мс.

## Depth/Polymarket расследования

- Сначала сохранять текущие source-файлы в temp, затем откатывать к backup.
- Проверять `conditionalMap`, ask ladder, `depthSufficient`, max executable,
  frontend filters и `netRoiPercent`.
- Не делать вывод только по одному снимку: рынок двигается; сравнивать
  несколько моментов и историю `arbitrage_opportunities`.
- Любой тестовый расчёт глубины проверять на реальных ask-уровнях и с явным
  bankroll, а не на top ask.

## Depth + bankroll / два ROI

- `sizeCheck` хранит execution inputs: payout, fee rate, other cost/stake per
  share, max shares by other legs.
- Top-of-book ROI и bankroll ROI — разные величины; не использовать bankroll
  ROI как единственный фильтр основной ленты.
- Проверять API с `?bankroll=N`: `meta.bankrollUsd`, `sizeCheck.budgetUsd`,
  `bankrollRoiPercent`, `executableRoiPercent`, `depthSufficient`.
- При недостаточной глубине не выдумывать полный размер; проверять
  `maxExecutableShares`, `maxExecutableBudget`, `filledShares`, `feeUsd`.
- `conditionalMap` проверять отдельно для map 3/4/5 и для map 1/2.

## Spread / detail retention / cancellation (50/50)

- History писать только при изменении ROI/цены; stale-точки не писать.
- Проверять downsampling: first/last/min/max сохраняются.
- History API должен требовать auth; пустая история — `[]`, без demo.
- Detail pin: отрицательная/устаревшая строка остаётся в scoped detail, но не
  попадает в `/api/arbitrage`, `/api/stream`, alerts или counters.
- 50/50 считать для одной contract + одной decimal ноги; использовать
  cumulative `filledShares`, fees и stake. Не скрывать сценарий только из-за
  `event.reviewStatus`/`isPreliminary`: помечать `estimate` и `warnings`.
  Скрывать только при неверных ногах/рынке/глубине.
- ROI 50/50 считать к полной вложенной сумме (контракт + fees + ставка БК), а
  возврат ставки БК показывать отдельно от P&L.
- Не показывать сценарий отмены 50/50 для conditional map 3+.

## UI reference tests

- Для filters drawer проверять desktop 1440, mobile 390, dark/light, sticky
  footer, focus trap, Escape/backdrop, draft/apply и result count.
- Для onboarding — отдельный overlay, не подмешивать demo-строки в feed;
  проверять 8–10 шагов, target/tooltip overlap, mobile 42dvh, localStorage и
  повторный запуск из header.
- Скриншоты хранить в `C:\Users\Den\AppData\Local\Temp\opencode\...`; при
  отсутствии auth использовать mocked `/api/auth/me`, `/api/arbitrage`,
  `/api/stream`, явно указывать, что real-auth shell не проверен.
