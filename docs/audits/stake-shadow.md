# Stake: shadow-тест постоянных вкладок (live)

**Дата:** 2026-11-08, 21:13:00–21:13:50 UTC (22:13–22:14 local, UTC+1)  
**Основной прогон:** run 2, чистый (без challenge)  
**Вердикт:** **SHADOW** — не GO и не NO-GO.  
**Продакшен-код не менялся, котировки в публичный feed не публиковались.**

---

## 1. TL;DR

- Три постоянные вкладки после одной гидратации читаются **in-place**: p50 **8 мс** на страницу, p95 **41 мс**; параллельное чтение трёх вкладок — p50 **9 мс**, p95 **42 мс** (только `page.evaluate(readLiveRows)`, без goto).
- Текущий live-путь (одна страница, 3 × `page.goto` за цикл): p50 **10 509 мс**, p95 **10 565 мс** (n=3). Холодная гидратация одной вкладки — p50 **3 083 мс**; три вкладки последовательно — **9 328 мс** один раз.
- Ускорение полного цикла по p50: **~553×** (10.5 с → 19 мс). По p95: **~6.4×** (10.6 с → 1.64 с), потому что p95 тёплого цикла упирается не в чтение, а в один медленный gate-check (1.597 с). Чистое чтение трёх вкладок p95 — **42 мс**.
- Coverage на 21:13–21:14 UTC совпал с production feed: **4 котировки / 2 live-события** (CS2 + Dota 2). League of Legends — **0 live rows**, на странице явное сообщение «Результаты в режиме лайв недоступны». Это не фабрикация: LoL-событий в момент теста не было.
- В **run 1** (до фикса детектора) первая навигация получила Cloudflare-интерстишиал: HTTP **403**, `<title>Один момент…</title>`, body 280 байт. Текущий `detectStakeGate` проверяет только body/frames, не title, поэтому challenge не был распознан: страница провисела 20 с и дала 0 строк. CAPTCHA не решалась и не обходилась; после этого детектор в shadow-скрипте был дополнен проверкой title и HTTP 403/429, run 2 выполнен заново и был чистым.
- **SHADOW**, а не GO: нужен heartbeat/soft refresh для discovery новых событий, семантика `observedAt`/`changedAt`, title-aware gate detection, watchdog на вкладку и 24–48 ч shadow-сравнение. Текущий `stakeLiveRowsToQuotes` ставит `observedAt = now` при каждом чтении; если DOM не изменился, старые цены получают новую метку свежести — это главный риск для production.

---

## 2. Что именно проверялось

Страницы (ровно те, что использует live-worker):

- `https://stake.com/ru/sports/live/counter-strike`
- `https://stake.com/ru/sports/live/dota-2`
- `https://stake.com/ru/sports/live/league-of-legends`

Сравнивались:

1. **Текущий live-путь:** одна страница, последовательно 3 × `page.goto(..., waitUntil: 'domcontentloaded')`, проверка gate, `waitForFunction` (fixture-preview или empty-marker, timeout 20 с), `waitForTimeout(1200)`, `page.evaluate(readLiveRows)`. Это точный повтор `fetchStakeLiveQuotes` из `packages/backend/src/sources/stake.ts`.
2. **Постоянные вкладки:** один Chromium, три вкладки, по одной на спорт. Гидратация каждой вкладки один раз теми же шагами; затем 5 циклов только `page.evaluate(readLiveRows)` + gate-check, без `goto`.
3. **Метрики:** cold hydration, warm read, полный цикл, live rows/quotes, suspended, coverage, stale/redirect/lease, Cloudflare/Kasada, DOM mutations, WebSocket frames, память, cookie TTL.

Ограничения:

- 3 цикла текущего пути, 5 тёплых циклов; p95 при n=3/5 — это фактически максимум, поэтому p95 считать индикативным.
- Один чистый прогон (run 2) на одном срезе рынка. LoL был пустым, Dota содержала одну suspended-строку.
- Production в это время несколько раз перезапускался супервизором из-за **внешних** правок `src/*.ts` (см. §8), поэтому часть production-сравнений шумная.

---

## 3. Стенд, профиль, безопасность

- Production Stake live worker и prematch worker **не останавливались**.
- Production profile `C:\Project756\packages\backend\data\profiles\stake-live-en2` **не открывался** shadow-скриптом.
- Свежая файловая копия профиля была сделана в `%TEMP%`, но Chromium production держит `Default\Network\Cookies` с эксклюзивной блокировкой, поэтому файл Cookies не скопировался (Windows error 32). Останавливать production ради копии было нельзя. Использован самый свежий **unlocked temp snapshot того же профиля**:
  `C:\Users\Den\AppData\Local\Temp\opencode\bench-profiles\stake-live-en2`
  (создан из `stake-live-en2` в 21:20 local; Cookies последний раз обновлялись в 20:25 UTC).
  Snapshot скопирован в `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\profile-shadow-en2`.
- Run 1 обновил Cloudflare clearance уже в temp-профиле; run 2 использовал этот же temp-профиль. Production profile по-прежнему не трогался.
- Браузер: Playwright Chromium **156.0.8078.4**, headed, minimized, `locale=ru-RU`, тот же UA, что в production; `--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`; settle 1200 мс.
- Скрипт только читал DOM. Он не писал в SQLite, не вызывал `acceptLiveSnapshot`/pipeline и не отправлял котировки в feed. Чтение production SQLite для сверки выполнялось read-only.
- При challenge скрипт не кликает и не решает CAPTCHA: фиксирует title/body/status, делает попытку screenshot и останавливается. В run 1 детектор пропустил challenge (см. §7); после исправления run 2 прошёл без challenge.

Артефакты:

- run 2: `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\stake-shadow-result.json`
- run 1: `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\stake-shadow-result-run1.json`
- логи: `shadow-run.log`, `shadow-run-run1.log`
- temp-профиль: `profile-shadow-en2`
- скрипт: `stake-shadow-live.ts`

---

## 4. Результаты run 2 (чистый прогон, 21:13:00–21:13:50 UTC)

### 4.1. Холодная гидратация постоянных вкладок

| Спорт | goto, мс | wait marker, мс | settle, мс | read, мс | всего, мс | rows | quotes | suspended |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| counter-strike | 1 173 | 599 | 1 200 | 42 | **3 083** | 1 | 2 | 0 |
| dota-2 | 1 112 | 607 | 1 200 | 28 | **3 010** | 2 | 2 | 1 |
| league-of-legends | 1 111 | 782 | 1 200 | 77 | **3 235** | 0 | 0 | 0 |

Все три ответа — HTTP **200**. Три вкладки гидратируются последовательно за **9 328 мс** (один раз). Это сопоставимо с одним текущим полным циклом (10.5 с), но дальше goto уже не нужны.

### 4.2. Текущий путь: 3 × page.goto за цикл

| Цикл | Всего, мс | CS2 | Dota 2 | LoL | Ответы |
|---|---:|---|---|---|---|
| 1 | **10 509** | 1 row / 2 quotes | 2 rows / 2 quotes / 1 susp | 0 / 0 | 200 / 200 / 200 |
| 2 | **10 565** | 1 / 2 | 2 / 2 / 1 susp | 0 / 0 | 200 / 200 / 200 |
| 3 | **8 913** | 1 / 2 | 2 / 2 / 1 susp | 0 / 0 | 200 / 200 / 200 |

p50 **10 509 мс**, p95 **10 565 мс**. Постранично p50 — **3 229 мс** (goto p50 1 290 мс, wait p50 610 мс, settle 1 200 мс, read p50 4 мс).

### 4.3. Тёплые циклы: только in-place чтение

| Цикл | Весь цикл, мс | gate-check, мс | чтение 3 вкладок, мс | CS read | Dota read | LoL read | Quotes |
|---|---:|---:|---:|---:|---:|---:|---|
| 1 | 72 | 51 | 21 | 20 | 13 | 7 | 2 / 2 / 0 |
| 2 | **1 639** | **1 597** | 42 | 19 | 18 | 41 | 2 / 2 / 0 |
| 3 | 19 | 10 | 9 | 8 | 9 | 7 | 2 / 2 / 0 |
| 4 | 19 | 11 | 8 | 7 | 8 | 5 | 2 / 2 / 0 |
| 5 | 17 | 10 | 7 | 7 | 7 | 4 | 2 / 2 / 0 |

- Весь тёплый цикл (с gate-check): p50 **19 мс**, p95 **1 639 мс**.
- Чистое чтение трёх вкладок (`Promise.all` + `evaluate`): p50 **9 мс**, p95 **42 мс**.
- Чтение одной вкладки: p50 **8 мс**, p95 **41 мс** (n=15).
- Выброс 1.639 с — это **один gate-check**, а не чтение DOM. Для production это аргумент делать gate-check реже/с таймаутом, а не на каждом тике.

### 4.4. Сравнение

| Метрика | 3 × goto (current) | 3 постоянные вкладки | Выигрыш |
|---|---:|---:|---:|
| Полный цикл p50 | 10 509 мс | **19 мс** | **~553×** |
| Полный цикл p95 | 10 565 мс | 1 639 мс | ~6.4× |
| Чистое чтение p95 | — | 42 мс | — |
| Холодная цена | 3 229 мс/страница каждый цикл | 3 083 мс/страница один раз + 9 328 мс на 3 вкладки | окупается уже после первого тёплого цикла |

По p50 постоянные вкладки быстрее в ~553 раза. По p95 выигрыш скромнее только из-за gate-check; если вынести health-check в отдельный редкий heartbeat, доминирующей станет задержка чтения 8–42 мс.

---

## 5. Live rows / quotes / suspended / coverage

### 5.1. Run 2

| Спорт | DOM rows | Live events | Quotes | Suspended rows | Комментарий |
|---|---:|---:|---:|---:|---|
| counter-strike | 1 | 1 | 2 | 0 | `Team UNiTY - BRUTE SQ`, `1-Я Карта`, цены менялись между циклами |
| dota-2 | 2 | 1 | 2 | 1 | live: `CyberHero - Team Lynx`; suspended: `HULIGANI - InterActive Philippines` |
| league-of-legends | 0 | 0 | 0 | 0 | пусто: «Результаты в режиме лайв недоступны» |
| **Итого** | **3** | **2** | **4** | **1** | |

Сверка с production feed (read-only `live_snapshots`) на **2026-11-08T21:14:25.621Z**:

- production: **4 котировки**, события `stake_1794157200000-team-unity-brute-sq` и `stake_1794164400000-cyberhero-team-lynx`;
- shadow run 2: те же **2 события / 4 котировки**;
- LoL: в production feed котировок LoL нет, в shadow — 0 строк и явный empty-marker. Совпадение.

То есть на этом срезе coverage **полный** (2/2 live-события, 4/4 котировки). Это не означает, что постоянные вкладки всегда увидят новые события — см. §6.

### 5.2. Run 1 (для контекста, не для метрик)

В run 1 (21:09–21:10 UTC) было: CS2 — 1 строка / 2 котировки в циклах 2–3; Dota 2 — 1 suspended-строка / 0 котировок; LoL — 0. Production в 21:09:11/22 публиковал 2 котировки, а в 21:10:58 — уже 4, с новым Dota-событием `cyberhero-team-lynx`. Это показывает: событие, появившееся после гидратации, постоянная вкладка может не увидеть без soft refresh. В run 2 (позже) `CyberHero` уже был на странице при гидратации и попал в coverage.

---

## 6. Stale page / redirect / lease / heartbeat

### 6.1. DOM и WebSocket

- Run 2: подписки WebSocket `wss://stake.com/_api/websockets` + Intercom, без ошибок и закрытий. За окно гидратации + 5 циклов (~14 с) получено кадров: CS **7→10**, Dota **4→7**, LoL **3→5**.
- MutationObserver (все DOM-мутации, не только odds): CS 73→103, Dota 41→71, LoL 65→96. LoL мутировал при **нулевых** live rows, значит счётчик мутаций сам по себе — **не** heartbeat котировок.
- Price signatures run 2 за 5 циклов (10 с) не менялись: цены стабильны. В run 1 у CS2 было два изменения цен в тёплых циклах (`priceChanges=1` и `2`), то есть in-place обновление цен **реально работает**.
- Вывод: stale в run 2 не доказан (цены могли просто не двигаться), но и «живость» нельзя подтверждать только mutation count. Нужен явный heartbeat: последний WS-кадр, последнее изменение цены, `lastPriceChangeAt`, а не только `observedAt`.

### 6.2. Redirect / навигация

- За 5 тёплых циклов **нет** cross-origin redirect и смены URL: все три вкладки оставались на `/ru/sports/live/<sport>`.
- На каждой вкладке сразу после загрузки зафиксировано **два** `framenavigated` на тот же URL (второй — примерно через 1 с, вероятно client-side router/soft navigation). Дальше — 0 навигаций.
- `responses` — по одному HTTP 200 на вкладку; `navFailures` и `pageErrors` — пусто.
- `document.visibilityState` во всех 15 чтениях — `visible`, `hidden=false` (спасибо anti-throttling args).

### 6.3. Lease

- Один persistent Chromium, один profile dir, **3 вкладки** в одном `BrowserContext`; в конце `contextPages=3`, `browser.isConnected=true`, все страницы `isClosed=false`.
- Profile dir удерживается одним Chromium на весь процесс; второй worker на том же `user-data-dir` не сможет работать параллельно. В production это уже так: один выделенный `stake-live-en2`.
- Cookie TTL после run 2 (значения не сохранялись):

| Cookie | Домен | Истекает (UTC) | Осталось на 21:13:50Z | Комментарий |
|---|---|---|---:|---|
| `__cf_bm` | `.stake.com` | 2026-11-08T21:43:42Z | ~30 мин | короткий Cloudflare lease |
| `__cfwaitingroom_stake_com` | `.stake.com` | 2026-11-08T21:38:47Z | ~25 мин | waiting room |
| `cf_clearance` | `.stake.com` | 2027-11-08T21:09:35Z | номинал ~1 год | фактическая валидность не гарантирована (см. §7) |
| `KP_UIDz` / `KP_UIDz-ssn` | `stake.com` | 2026-11-09T21:13:47Z | ~24 ч | Kasada-подобная идентификация |

Номинальный TTL `cf_clearance` в год **не** означает, что сессия не будет challenged: run 1 показал обратное. Реальный короткий lease — `__cf_bm`/waiting room (~25–30 мин).

### 6.4. Stale page risk

- Постоянная вкладка обновляет уже отрисованные строки, но **не гарантирует discovery** новых событий, которые появились после гидратации. Run 1: Dota-вкладка не увидела `CyberHero` до конца окна; событие появилось в production позже. Run 2: оно уже было при гидратации.
- Suspended-строка `HULIGANI` оставалась в DOM все 5 циклов и корректно отбрасывалась конвертером (`suspended → skip`). Это правильное поведение, но если событие закончится и исчезнет из DOM не сразу, без TTL/heartbeat можно повторно опубликовать старую цену.
- Для production нужен soft refresh (например, `page.reload()`/повторный `goto` одной вкладки или SPA-переход) каждые 30–60 с, плюс per-tab watchdog и TTL на события.

---

## 7. Cloudflare / Kasada

### Run 1: пропущенный challenge (важный дефект)

- Первая навигация run 1 (CS2, 21:09:10Z): HTTP **403**, `<title>Один момент…</title>`, `bodyLength=280`, `fixture-preview=0`.
- Текущий `detectStakeGate()` в production смотрит только `document.body.innerText` и DOM-маркеры; title не проверяется. Body 280 байт не содержал фразы «один момент», поэтому gate не определился:
  - `page.waitForFunction` ждал 20 000 мс;
  - прочитано 0 строк;
  - цикл занял 21 409 мс;
  - исключения не было, потому что `pagesLoaded > 0` (Dota/LoL загрузились).
- CAPTCHA не решалась, кликов не было. После первого 403 последующие навигации получили 200 и свежий `cf_clearance` (21:09:35Z).
- **Это production-риск:** Cloudflare-интерстишиал может выглядеть как «пустая страница» и молча съедать 20 с / coverage, а не поднимать challenge-алерт. В shadow-скрипт добавлена проверка `document.title`, HTTP 403/429 и screenshot; run 2 после этого прошёл без challenge.

### Run 2

- Все три страницы: HTTP **200**, gate `null`, Cloudflare/Kasada-маркеров нет.
- Kasada-challenge не наблюдалась; `wss://stake.com/_api/websockets` работал, socket errors нет.
- Никаких автоматических обходов/решений CAPTCHA не выполнялось.

---

## 8. Влияние на production и внешние события

Shadow-скрипт **не запускал, не останавливал и не перезапускал** production-процессы, не менял `src`, не писал в БД/feed.

При этом в журнале production в те же минуты видны внешние события:

- `tsx watch` несколько раз перезапускал API: `boot API listening` в 21:09:41/44/46/50Z, 21:10:06/09Z и далее. Причина — внешние правки `packages/backend/src/*.ts` (mtime 21:05–21:11Z: `kalshi.ts`, `olimpbet.ts`, `betboom.test.ts` и др.), а не shadow-скрипт.
- Production Stake live продолжал публиковать 4 котировки: 21:13:03, 21:13:14, 21:13:27, 21:13:47, 21:13:58, 21:14:25Z; coverage совпал с shadow.
- В 21:14:45Z, **через 55 с после закрытия shadow-контекста**, production получил `ERR_NETWORK_CHANGED` / `ERR_NETWORK_ACCESS_DENIED` на страницах Stake (и prematch, и live). Это не 403/challenge и не действие shadow; похоже на сетевое событие хоста/VPN. Production восстановился: 21:15:38, 21:15:48, 21:16:02, 21:16:18, 21:16:35Z снова по 4 котировки; worker PID 75968 (создан 21:15:20Z) жив. На финальной проверке 21:18:44Z — снова 4 котировки (worker PID 83888). Последствия для feed не длятся.
- Вывод: в окне shadow были внешние рестарты и сетевой сбой, поэтому production-сравнение нужно трактовать осторожно; устойчивого влияния shadow-теста не видно.

---

## 9. Память

CDP `Performance.getMetrics` после 5 тёплых циклов:

| Вкладка | JS heap used | JS heap total | Nodes | Documents | Frames |
|---|---:|---:|---:|---:|---:|
| counter-strike | 72.0 MB | 130.8 MB | 17 169 | 15 | 10 |
| dota-2 | 69.3 MB | 127.4 MB | 17 270 | 15 | 10 |
| league-of-legends | 59.1 MB | 123.2 MB | 16 056 | 15 | 10 |
| **Итого** | **~200.4 MB (191.1 MiB)** | ~381.3 MB | 50 495 | 45 | 30 |

- Node-драйвер Playwright: RSS 165.3 MB → 203.1 MB за прогон (без браузерных процессов).
- Память браузера в одном tab для сравнения не измерялась; ожидаемо три вкладки дороже одной примерно на 130 MB JS heap.
- Для production нужен memory cap/watchdog и периодический per-tab restart; иначе за сутки возможен рост heap (SPA + WebSocket + реклама/Intercom).

---

## 10. Вердикт: SHADOW

**SHADOW** — путь «3 постоянные вкладки + in-place read» технически быстрый и на проверенном срезе даёт полный coverage, но его ещё нельзя ставить единственным production-путём.

Почему не GO:

1. **Нет heartbeat/discovery.** Постоянные вкладки не гарантируют появление новых событий; run 1 показал отставание Dota-вкладки от production. Нужен soft refresh/переодический goto одной вкладки или другой механизм обновления каталога.
2. **`observedAt` врёт о свежести.** `stakeLiveRowsToQuotes` ставит `observedAt = now` на каждом чтении. Если DOM не менялся, старая цена снова выглядит «наблюдённой сейчас». Нужны `changedAt`/`sourceUpdatedAt`/`lastPriceChangeAt` и TTL, иначе engine получит ложную свежесть.
3. **Gate detection неполный.** Production `detectStakeGate` пропускает Cloudflare `<title>Один момент…</title>`/HTTP 403, что уже стоило 20 с и нулевого coverage в run 1. Нужна проверка title + HTTP 403/429 + alert, без обхода CAPTCHA.
4. **Мало данных.** 5 тёплых циклов, один чистый прогон, LoL пустой, Dota с suspended-строкой; p95 при n=5 — максимум. Нужен 24–48-часовой shadow.
5. **Операционные риски.** Один profile lock, три вкладки, ~200 MB JS heap, отсутствие per-tab restart/watchdog; при падении одной вкладки нельзя терять остальные.
6. **Внешний шум.** В окне теста production перезапускался из-за внешних правок `src` и позже словил сетевой сбой; сравнение coverage на одном срезе хорошее, но условия не идеальные.

Что нужно для GO (минимум):

- 24–48 ч shadow: сравнивать `rows/quotes/events` с текущим production-путём и feed; считать stale age, challenge count, coverage loss, memory.
- Heartbeat: последний WS-кадр/последняя мутация **только odds-узлов**/последнее изменение цены; при отсутствии heartbeat дольше N секунд — не публиковать или делать soft refresh.
- `observedAt` ≠ `changedAt`: не перештамповывать неизменившиеся цены; TTL/lease на событие.
- Gate detection: title + HTTP 403/429 + видимое окно для человека; никакого auto-solve.
- Per-tab watchdog и restart только сломанной вкладки; memory cap; проверка profile lock при старте.
- Soft refresh новых событий (например, 30–60 с) и корректное удаление завершившихся событий.
- Отдельный feature flag, чтобы можно было мгновенно вернуть текущий 3 × goto без отката кода.

---

## 11. Артефакты и воспроизводимость

Временные (вне repo):

- `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\stake-shadow-result.json` — run 2, основной.
- `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\stake-shadow-result-run1.json` — run 1, инцидент с 403/«Один момент…».
- `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\shadow-run.log` — run 2.
- `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\shadow-run-run1.log` — run 1.
- `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\profile-shadow-en2` — temp-профиль.
- `C:\Users\Den\AppData\Local\Temp\opencode\stake-shadow\stake-shadow-live.ts` — read-only shadow-скрипт.

В repo изменён только этот отчёт: `docs/audits/stake-shadow.md`.

Ограничения методики:

- Run 1 не считается валидным измерением из-за пропущенного challenge; он сохранён как доказательство дефекта детектора.
- В run 2 нет ни одного challenge, поэтому поведение «остановиться и зафиксировать» проверено только частично (run 1 — инцидент, run 2 — чистый путь).
- LoL в момент теста не имел live-событий; вывод по LoL ограничен проверкой empty-marker и отсутствием котировок.
