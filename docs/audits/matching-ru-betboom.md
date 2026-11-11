# Аудит сопоставления: RU-буки и BetBoom ↔ Polymarket

**Дата:** 2026-11-08  
**Режим:** read-only аудит. Production-код не менялся, сервисы не перезапускались, ставки не размещались.  
**Рабочая копия:** `C:\Project756`  
**Снимок API:** `2026-11-08T19:21:05Z`; последний цикл `19:21:02–19:21:05Z`.  
**Снимок:** 1447 котировок, 161 каноническое событие, 316 сравненных рынков, 88 `unsupportedMarkets`, 4 текущие возможности, 94 события `needs_review`.  
**Тесты:** `npx vitest run` в `packages/backend` — **629 passed**, exit 0. Целевые `engine.test.ts`, `interpreters.test.ts`, `marketScope.test.ts` — **114 passed**.

> Текущий режим проекта — `ENABLED_SPORTS=esports` (`config.ts:83-89`). Все выводы ниже относятся к фактическим данным этого режима. Для обычного спорта отмечены отдельные latent-риски; живых данных обычного спорта в аудите нет.

---

## 1. Краткое резюме

1. **BetBoom ↔ Polymarket: пары на уровне событий есть, но движок их не видит.** На снимке 16 событий имеют одновременно BetBoom и Polymarket (full-match moneyline). Все **88 из 88** котировок BetBoom имеют `marketType=unsupported`: русский заголовок `Исход матча` не распознаётся `classifyMarket`, а `rawOutcomeLabel` BetBoom — имя команды, а не `Home/Away`. Текущих возможностей BetBoom↔Polymarket — **0**. После минимального исправления на том же снимке арифметически появились бы как минимум `Alliance—Private` (+2.04% gross / +1.02% net) и `Ryvex—Drama` (+3.61% gross / +2.46% net); `MOUZ—G2` даёт +1.09% gross / +0.22% net, ниже порога 0.5%. Это **не подтверждённые исполнимые вилки**, а расчёт по текущим котировкам.
2. **Zenitbet почти полностью отбрасывается до движка.** 152 из 160 котировок Zenit имеют в `metadata.league` строку `... Best of 3` / `Best of 1`; `marketScope` считает это агрегатом даже для esports и удаляет котировки в `runEngine` до группировки. Остаются только 8 котировок с `Bo1`/без `Best of`. `/api/sources` при этом показывает Zenit `connected`, а `/api/stats` не показывает, что источник не участвует. Это самый крупный подтверждённый false negative.
3. **Реальные RU-пары в основном матчатся на уровне событий.** На снимке 93 события с ≥2 источниками (19:26), 91 событие `needs_review`. Основные пары: Fonbet+Pari 62, Fonbet+Olimpbet 54, Melbet+Olimpbet 48, Olimpbet+Pari 48, Fonbet+Melbet 43, Melbet+Pari 43, Olimpbet+Winline 40. Но «событие сматчилось» ≠ «есть арбитраж»: большинство пар даёт отрицательный ROI; на 19:09 единственная фактическая строка между классическими RU-буками — Olimpbet+1win `FOKUS—Acend` +1.68% net.
4. **Подтверждённые false negatives из-за времени и алиасов.** `UNiTY—BRUTE SQ` разбит на три события (19:30 / 20:00 / 20:30), `CyberHero—Team Lynx` — на 19:30 / 20:00, `Nemiga—Team Spirit Academy` — на 16:00 / 16:30 / 16:53. `PARIVISION` и `PVISION`, `BCG` и `BC.Game`, `EAC Extra` и `EA Copenhagen Extra`, `NAVI Junior` и `Natus Vincere Junior` не сводятся к одному событию. Это теряет конкретные RU-RU и RU↔Polymarket пары.
5. **Winline live не участвует в сравнениях by design.** `winline-live.ts` ставит `startTime: null`; матчер не соединяет событие без времени с событием, у которого время есть. 20 live-котировок Winline на снимке изолированы.
6. **BetBy-лейблы (500 Casino/BC.Game/Riobet/Duel) — один upstream-провайдер.** Кросс-лейбловые пары технически считаются как «две площадки», но это один BetBy-движок; на снимке встречаются одинаковые цены и дубли (например, 500casino+riobet и 500casino+Fonbet с одинаковыми 2.40/1.95). Это не независимые книги, и такие строки нельзя автоматически считать полноценной вилкой.
7. **Latent false positives:** главная команда и её academy/junior-состав могут слиться в одно событие (проверено synthetic-тестом: 3 источника → `auto`, confidence 0.92); `classifyMarket` ловит `12` раньше `over/under` и превращает `Over 12`/`Total 12` в `match_winner_no_draw`; `ASSUME_UNIVERSAL_DEPTH=true` отключает map-liquidity gate, а mixed-строки выше 5% только сортируются вниз, но не скрываются.
8. **API:** `/api/opportunities` не существует; фактический endpoint — `/api/arbitrage`. `/api/history` — это история котировок (`odds_quote_history`), а не история возможностей; история возможности — `/api/arbitrage/:id/history`. `/api/sources` противоречит `/api/arbitrage`: 500casino/riobet/duel могут быть `degraded` с текстом «prices excluded», но их live-ноги в это же время присутствуют в `/api/arbitrage`.

---

## 2. Что именно проверялось

### 2.1. Данные

- `/api/events`, `/api/matches`, `/api/odds`, `/api/arbitrage`, `/api/sources`, `/api/stats` — read-only, с локальным admin-токеном из `packages/backend/data/admin-token.txt` (токен не выводился).
- Read-only SQLite `packages/backend/data/project756.db` (`PRAGMA query_only`): `odds_quotes`, `arbitrage_opportunities`, `arbitrage_legs`, `event_match_reviews`, `canonical_event`.
- Дополнительные снимки в 19:08–19:15 UTC для живых примеров; данные live меняются каждые несколько секунд, поэтому у примеров указано время.
- Скрипты анализа были read-only и запускались вне production-кода; отчёт — единственный созданный файл.

### 2.2. Код

- `packages/backend/src/matching/eventMatcher.ts` — канонические события, время, алиасы, home/away.
- `packages/backend/src/normalization/normalize.ts`, `normalization/marketScope.ts`, `normalization/sports.ts`.
- `packages/backend/src/engine/arbitrage.ts`, `engine/interpreters.ts`, `engine/freshness.ts`, `engine/fiftyFifty.ts`.
- `packages/backend/src/pipeline.ts`, `pipeline/*.test.ts`.
- `packages/backend/src/sources/*`, особенно `betboom-protobuf.ts`, `polymarket.ts`, `winline-live.ts`, `browserSession.ts`, `session/betby.ts`.
- `packages/backend/src/api/server.ts`.

### 2.3. Тесты

- `npx vitest run` — 629/629 passed, exit 0.
- Целевые: `src/pipeline/engine.test.ts` (80), `src/engine/interpreters.test.ts` (9), `src/normalization/marketScope.test.ts` (25) — 114/114 passed.
- Тесты **не падают**, но не покрывают найденные сценарии; конкретные пробелы перечислены в §8.

---

## 3. Покрытие пар

### 3.1. Что считать «парой»

В отчёте разделены три уровня:

1. **Event-level**: обе площадки дали хотя бы одну котировку на один канонический `eventId`.
2. **Market-level**: у обеих есть совместимый рынок (одинаковый `marketType`, `line`, `isLive`, роли home/away/draw, с учётом `betbyMarketId`) и полный набор ролей.
3. **Engine-level**: пара реально дошла до `runEngine` после `marketScope`, `classifyMarket`, freshness, volume/liquidity и settlement-проверок и дала строку.

Счётчики event-level завышают «реальное покрытие»: событие может сматчиться, но рынки могут быть разные (map 1 vs map 2, 1X2 vs 12, live vs prematch) или цены могут не давать арбитража.

### 3.2. Сводная таблица (снимок 19:21 UTC)

| Пара | Event-level, событий | После `marketScope`/`classify` | Фактические возможности на снимке | Комментарий |
|---|---:|---:|---:|---|
| Fonbet + Pari | 62 | 62 | 0 | Цены близки; большинство отрицательные |
| Fonbet + Olimpbet | 54 | 54 | 0 (RU-RU) | Olimpbet участвует в mixed-парах |
| Melbet + Olimpbet | 48 | 48 | 0 (RU-RU) | Melbet нестабилен по snapshot, но матчится |
| Olimpbet + Pari | 48 | 48 | 0 | Цены близки |
| Fonbet + Melbet | 43 | 43 | 0 | — |
| Melbet + Pari | 43 | 43 | 0 | — |
| Olimpbet + Winline | 40 | 40 | 0 | Winline prematch; live изолирован |
| Fonbet + Zenit | 64 | **3** | 0 | 152/160 Zenit-котировок отброшены `marketScope` |
| Pari + Zenit | 56 | **3** | 0 | То же |
| Olimpbet + Zenit | 55 | **3** | 0 | То же |
| Melbet + Zenit | 44 | **3** | 0 | То же |
| Winline + Zenit | 39 | **0** | 0 | Ни одно из 4 выживших Zenit-событий не пересекается с Winline |
| BetBoom + Zenit | 38 | **0** | 0 | BetBoom unsupported + Zenit scope |
| BetBoom + Fonbet | 34 | **0** | 0 | BetBoom unsupported |
| BetBoom + Olimpbet | 32 | **0** | 0 | BetBoom unsupported |
| BetBoom + Pari | 28 | **0** | 0 | BetBoom unsupported |
| BetBoom + Winline | 27 | **0** | 0 | BetBoom unsupported |
| BetBoom + 1win | 23 | **0** | 0 | BetBoom unsupported |
| BetBoom + Polymarket | 17 | **0** | 0 | 16 из них с full-match moneyline; BetBoom unsupported; после фикса появляются сравнения |
| Polymarket + Zenit | 30 | **1** | 0 | Выжило только событие Cloud9—Virtus.pro (Bo1) |
| 1win + Olimpbet | 29 | 29 | **1** (FOKUS, 19:09) | Реальная RU-RU строка +1.68% net |
| 1win + Fonbet | 24 | 24 | 0 на 19:21 | Цены не дали положительной строки |
| Polymarket + Fonbet | 25 | 25 | 0 | Mixed-пары в основном через Olimpbet/1win |
| Polymarket + Olimpbet | 26 | 26 | **2** на 19:21 (3 в 19:09) | Ground Zero и M80; в 19:09 ещё Alliance |
| Polymarket + Melbet | 16 | 16 | 1 | Bilibili—T1 |
| 500casino + Riobet | 8 | 8 (live) | 0 на 19:21 | В 19:08 была +7.59% live; один BetBy-провайдер |
| 500casino + Duel | 7 | 7 (live) | 0 на 19:21 | Цены часто идентичны |
| BC.Game + Duel | 6 | 6 (live) | 0 на 19:21 | Один BetBy-провайдер |
| Stake + Fonbet | 8 | 8 | 0 | Цены не дают плюса |
| Stake + Olimpbet | 8 | 8 | 0 | — |

**Важно:** «0» в колонке возможностей не означает «пара не матчится». Наоборот, большинство пар матчится, но цены не дают положительного ROI. Исключения — Zenit и BetBoom, где пары **есть на event-level, но уничтожаются до расчёта**.

### 3.3. Post-снимок 19:21: текущие строки

| ID | Событие | Рынок | Ноги | Net ROI |
|---|---|---|---|---|
| `arb-972b594c07253b14` | Ground Zero Gaming — Frank Esports | `match_winner_no_draw` | Olimpbet Away 9.50 + Polymarket home 0.86 | **+2.96%** |
| `arb-67107a447f800a80` | Bilibili Gaming — T1 | `match_winner_no_draw` | Melbet Home 1.855 + Cloudbet Away 2.25 | **+1.67%** |
| `arb-ba738c8e75643232` | Bilibili Gaming — T1 | `match_winner_no_draw` | Polymarket away 0.44 + Melbet Home 1.855 | **+0.87%** |
| `arb-8d0b8e8a8806fe8a` | M80 — Weibo Gaming | `match_winner_no_draw` | Olimpbet Away 3.22 + Polymarket home 0.67 | **+0.85%** |

Чистых RU-RU строк на 19:21 нет; одна RU-RU строка была в 19:09 (см. §4.1).

---

## 4. Конкретные примеры

### 4.1. Фактическая RU-RU пара: Olimpbet + 1win, FOKUS—Acend

- Время: `2026-11-08T19:09:45Z`.
- `opportunityId`: `arb-a3a1879d45808771`.
- `canonicalEventId`: `evt-cd6c9c1f62b97a0f`.
- Заголовки: `FOKUS - Acend`, `FOKUS  - Acend`, `FOKUS vs Acend`.
- Рынок: `match_winner_no_draw`, live.
- Ноги:
  - Olimpbet `Home` = **1.46** (FOKUS);
  - 1win `Away` = **3.35** (Acend).
- Сумма cost per unit payout: `1/1.46 + 1/3.35 = 0.98344`.
- Gross ROI: **+1.684%**; net = gross, комиссии 0.
- Почему принята: обе котировки на одном canonical event, роли home/away не перепутаны (`metadata.competitorName` = FOKUS/Acend), рынок один и тот же, live-флаг один, цены свежие.
- Почему это не «подтверждённая сделка»: liquidity/depth не проверялись как строгий gate (`REQUIRE_LIQUIDITY=false`), live-цены могли измениться; строка является арифметической возможностью, а не гарантией исполнения.

### 4.2. Zenitbet: котировки есть, но движок их не видит

**Подтверждённый false negative.** На снимке 19:21:

- Zenit — 160 котировок, 80 событий.
- В `metadata.league` у **152 из 160** котировок есть `Best of 3` / `Best of 1` (например, `CS2. BLAST Rivals. Best of 3`, `Dota 2. DreamLeague. Division 2. Best of 3`).
- `scopeTextOf` включает `metadata.league` (`marketScope.ts:46-64`), `AGGREGATE_SCOPE` содержит `best\s*of\s*\d` (`marketScope.ts:23-37`), а `isAggregateScopeText` для esports делает исключение только для `BO3`-кода, но **не для prose `Best of 3`** (`marketScope.ts:73-77`).
- `runEngine` вызывает `isAggregateScopeQuote` до группировки (`arbitrage.ts:663-684`), поэтому 152 котировки удаляются.
- Остаются 8 котировок с `Bo1` (4 события: M80—Weibo, G2—DarkZero, Cloud9—Virtus.pro, Sharper—LOS).

Пример потенциальной пары, которая **не попала в движок** (расчёт по котировкам 19:09, не текущая строка):

- Событие `evt-8dcadd1c7c92f460`, `Amaru Gaming — Inner Circle`, live.
- Zenit `Home` = **3.13**, Fonbet `Away` = **1.57**.
- Cost = `1/3.13 + 1/1.57 = 0.95643`; gross ROI = **+4.555%**.
- Это RU-RU пара Zenit+Fonbet; `marketScope` удаляет Zenit-ногу, поэтому строка не могла быть опубликована. На 19:21 цена уже изменилась (Zenit 3.81 / Fonbet 1.22), то есть это иллюстрация потери пары, а не действующая возможность.

Более «горячий» пример того же типа — 1win+Zenit на FOKUS в 19:09: Zenit Home 1.63 + 1win Away 3.35 → +9.65% gross. Он ещё сильнее похож на live-расхождение/устаревшую ногу; использовать как доказательство реальной вилки нельзя.

### 4.3. Разрывы по времени: одно событие → несколько canonical events

Матчер требует, чтобы **у обеих сторон был startTime** и разница была ≤ 15 минут (`eventMatcher.ts:21-28, 465-502`). Если книги расходятся на 30–60 минут, событие распадается. На текущих данных это не редкость:

| Событие | canonical events | Время (UTC) | Источники |
|---|---|---|---|
| `UNiTY — BRUTE SQ` | `evt-21c6a788944e6cd8` | 19:30 | Polymarket, Kalshi, Pari, Fonbet, Zenit |
|  | `evt-3697bf010658c5b1` | 20:00 | BetBoom |
|  | `evt-f502882b42c7b913` | 20:30 | Olimpbet, Winline, 1win, Melbet |
| `CyberHero — Team Lynx` | `evt-fe07412f1a19ff4f` | 19:30 | Polymarket, Kalshi, Cloudbet |
|  | `evt-703dfb61d68ab311` | 20:00 | Olimpbet, Pari, Fonbet, Zenit, BetBoom, Winline, 1win |
| `Nemiga — Team Spirit Academy` | `evt-5e58c44d2574f441` | 16:30 | Riobet, 500casino, Duel, Fonbet, BetBoom, Polymarket |
|  | `evt-fb5cccd59fa81081` | 16:53 | Zenit |
|  | `evt-5a92316a3ddf8a32` | 16:00 | Stake |
| `RED Canids Academy — Gremio` | `evt-07044cae7761abde` | 18:30 | Olimpbet, Winline, 1win, Melbet |
|  | `evt-a2d4aa9eaabb5bd6` | 19:00 | Cloudbet |
| `SokerOrg — MOUZ NXT` | `evt-46271e69077b3ad5` | 11:30 | Olimpbet, 1win, Melbet |
|  | `evt-04dd4dce043644f2` | 14:30 | Polymarket, Pari, Fonbet, Zenit, BetBoom |

Для `UNiTY`, `CyberHero`, `Nemiga`, `RED` лиги совпадают (`MČR`, `Asgard Championship`, `Gamers Club Liga`), поэтому это **сильные кандидаты на один и тот же матч**, а не разные события. Для `SokerOrg` разрыв 3 часа: либо две встречи, либо ошибка расписания; автоматически склеивать нельзя.

**UNiTY** — самый показательный случай: в 19:30 есть Polymarket/Kalshi/Pari/Fonbet/Zenit, в 20:30 — Olimpbet/Winline/1win/Melbet, в 20:00 — BetBoom. Все три группы остаются раздельными, хотя лига `MČR` одна. Это теряет:
- RU-RU: Olimpbet/Winline/1win/Melbet ↔ Pari/Fonbet/Zenit;
- RU↔Polymarket: Olimpbet/Winline/1win/Melbet ↔ Polymarket;
- BetBoom ↔ все.

`CyberHero` теряет 7 RU-книг (Olimpbet, Pari, Fonbet, Zenit, BetBoom, Winline, 1win) от Polymarket/Kalshi/Cloudbet.

`Nemiga` теряет Zenit и Stake от основной группы Riobet/500/Duel/Fonbet/BetBoom/Polymarket.

### 4.4. Алиасы: точные false negatives

Все примеры — одинаковый startTime, одна лига, разные написания команд.

| Событие | canonical events | Источники | Проблема |
|---|---|---|---|
| `PARIVISION — DENDELE` | `evt-969f1a1bc88f9a53` | Pari, Fonbet, 1win, BetBoom | `PARIVISION` |
|  | `evt-71ec09a1d26fe339` | Olimpbet, Zenit | `PVISION` |
| `Team Liquid — BCG/BC.Game` | `evt-2006515c57166c20` | Olimpbet, Pari, Fonbet | `BCG` |
|  | `evt-9540d9d2f640bc6e` | 1win, Zenit, BetBoom | `BC.Game`, `BC.G`, `BC Esports` |
| `EAC Extra — MASONIC` | `evt-3b9801e8ec1b831c` | Kalshi, Cloudbet, Zenit | `EAC Extra` |
|  | `evt-ef56f10afe8ea622` | Olimpbet, Pari, Fonbet | `EA Copenhagen Extra` |
| `NAVI Junior — SANCTUM` | `evt-0d865520638bdbdc` | Polymarket, Kalshi | `NAVI Junior` |
|  | `evt-50ca81670033208b` | Olimpbet, Winline, Melbet | `Natus Vincere Junior` |
|  | `evt-edb2b3e12bf4cb39` | Pari, Fonbet, Zenit | `NAVI Junior` (09:00) |
|  | `evt-aab33b5032d33244` | Cloudbet | `Natus Vincere Junior` (09:00) |

Почему не матчатся:
- `nameMatchScore("PARIVISION", "PVISION")` = 0: токены не совпадают и не являются префиксами (`normalize.ts:122-153`).
- `BCG` vs `BC Game` = 0: `bcg` и `bc`/`game` не проходят prefix-правило.
- `EAC Extra` vs `EA Copenhagen Extra` = 0: `eac` не совпадает с `ea` (короткий токен < 3).
- `NAVI Junior` vs `Natus Vincere Junior` = 0: alias `navi` покрывает только `Natus Vincere`, но не junior-вариант (`normalize.ts:10-47`).

Последствия: конкретные RU-RU пары (`Olimpbet/Zenit` ↔ `Pari/Fonbet/1win/BetBoom`) и RU↔Polymarket пары вообще не возникают, хотя событие и рынок совпадают.

### 4.5. Winline live: нет startTime — нет сравнения

`winline-live.ts:93-98` прямо документирует: live-карточка не публикует время начала, поэтому `startTime: null` (строка 154). В `eventPairSimilarity` (`eventMatcher.ts:493-502`) пара с одним `startTime=null` и одним заполненным всегда возвращает 0. Итог: **live Winline не может соединиться ни с одной timed-книгой**.

На снимке 19:21:
- Winline: 116 котировок, из них 20 live с `startTime=null`; 96 prematch с временем.
- Пример: `Wild Lotuses — Dragon Riders` (`evt-f58d4d1bf27fafbf`, 18:57, Riobet/500/Fonbet/Zenit) и отдельное Winline-событие `evt-d59e99251de95ce9` без времени.
- Аналогично `HULIGANI—InterActive Philippines`, `Amaru—Inner Circle`, `Isurus—tao toma`, `Alliance—PRIVATE`, `FOKUS—Acend` и др.

Prematch Winline при этом матчится (96 котировок), поэтому проблема именно в live-контуре.

### 4.6. BetBy-лейблы: пары есть, но это один провайдер

`session/betby.ts:4-7` прямо говорит, что Riobet/Duel/Roobet/BC.Game/500 Casino — white-labels одного BetBy-движка. В `metadata` нет `provider`, поэтому движок считает их независимыми `sourceId`.

Пример 19:08:28Z:
- `arb-af09899eba7ed756`
- событие `evt-bd759dcd7b34346d`, `Dragon Riders — Wild Lotuses`, live, `match_winner_no_draw`;
- 500casino `Home` 2.40 + Riobet `Away` 1.95;
- gross/net **+7.586%**;
- numeric event id у обеих ног один и тот же: `2731275393809133588`;
- market key: `evt-bd759dcd7b34346d|match_winner_no_draw|na||||live:1`.

В том же снимке есть дубль по цене `arb-27b5466562c70665`: 500casino Home 2.40 + Fonbet Away 1.95, тот же canonical eventId и тот же ROI. То есть 500casino+Riobet — не «две независимые книги», а две витрины одного BetBy; сравнивать их можно только как кросс-брендовое расхождение, а не как классическую межбукмекерскую вилку. На снимке 19:21 положительных BetBy-строк нет, но в 19:12–19:15 были map-строки 500casino/riobet/bcgame/duel.

### 4.7. BetBoom: 88/88 unsupported

На снимке 19:21:
- BetBoom: 88 котировок, 44 события.
- Все 88 `rawMarketTitle` = `Исход матча`.
- Все 88 `marketType` = `unsupported`.
- `rawOutcomeLabel` = имя команды (`BakS eSports`, `Leo`, `MOUZ`, `G2 Esports`, ...), а не `Home/Away`.
- `metadata.outcomes` = `['home','away']`, `metadata.competitorName` заполнен.
- `metadata.role` отсутствует.

`classifyMarket` (`normalize.ts:410-448`) знает только английские `winner`, `1x2`, `moneyline`, `12`, `draw no bet`; русского `Исход матча` там нет. Даже если добавить классификацию, `outcomeRole`/`basketRole` (`arbitrage.ts:242-248, 342-351`) читают только `outcomeLabel`, поэтому роли останутся именами команд, и `analyseDecimalGroup` увидит `requiredRoles=['home','away']`, а `byRole` — ключи `MOUZ`/`G2`, то есть `incomplete`.

`/api/stats` на 19:21: `unsupportedMarkets=88` — ровно все BetBoom-котировки. Это не совпадение, а прямое следствие.

### 4.8. Подозрительная mixed-строка выше plausibility ceiling

19:14:55Z, `Amaru Gaming — Inner Circle`, map 1, live:
- `arb-457ff6ffdc5d258f`;
- 500casino `Away` 1.57 + Polymarket `home` 0.25;
- gross **+12.7469%**, net **+11.5676%**;
- обе котировки live, наблюдались 19:14:50–51;
- `conditionalMap` у Polymarket map 1 = false, поэтому `settlementCompatible` не блокирует;
- `ASSUME_UNIVERSAL_DEPTH=true` отключает map-liquidity gate (`arbitrage.ts:204-214`), `REQUIRE_LIQUIDITY=false`;
- ROI выше `MIXED_MAX_PLAUSIBLE_ROI_PERCENT=5`, но строка не скрывается — только получает note и сортируется вниз (`arbitrage.ts:946-963`).

Это **не доказанный false positive**: возможно, реальное кратковременное расхождение live-цен. Но 12.7% на map 1 между двумя живыми рынками — типичный признак stale/lag или разных состояний карты; для публикации как «вилки» этому нужен freshness/размер стакана/подтверждение. На 19:21 эта строка уже отсутствовала.

---

## 5. BetBoom ↔ Polymarket: verdict

### 5.1. Event-level

На снимке 19:21 — **16 событий** с одновременно BetBoom и Polymarket (full-match moneyline):

`Spirit—FUT`, `Legacy—FURIA`, `Vitality—Falcons`, `MOUZ—G2`, `Low Cortisol—Rush`, `Balkan Outlaws—ex-ENCE`, `Sökerorg—MOUZ NXT`, `Nemiga—Spirit Academy`, `Froglings—Ka4kanarskie Cyxariki`, `OG—9INE`, `Amaru—Inner Circle`, `Isurus—tao toma`, `Yakult—PuckChamp`, `Alliance—PRIVATE`, `Ryvex—Drama`, `Xipto—Rottweilas`.

Team names в этих парах в основном совпадают или проходят fuzzy-правила: `Spirit` vs `Team Spirit` (0.7), `FUT` vs `FUT Esports`, `FURIA` vs `FURIA Esports`, `G2` vs `G2 Esports` (alias), `Team Vitality` vs `Vitality` (alias), `Sökerorg` vs `Sokerorg` (accent), `Low Cortisol` vs `Low Cortisol BR` (0.85), `Rush` vs `Rush Gaming` (0.7). **Имена команд — не главный блокер**; матчер их сводит.

Home/away: у BetBoom и Polymarket заполнен `metadata.competitorName`; в проверенных 16 событиях инверсии не найдено. `winnerRole` BetBoom использует явный ключ `od:match:<id>/1/<1|2>` (`betboom-protobuf.ts:610-618`), а не порядок команд в title, поэтому риск инверсии ниже, чем у книг, где home/away выводится из позиции.

### 5.2. Market-level

BetBoom отдаёт **только full-match winner** (group 8489; `betboom-protobuf.ts:99,591-608,636-696`). Polymarket для этих событий отдаёт `Match Winner (12)` (full match) и отдельные map-рынки. Для full-match пары рынок в принципе один: 2-way match winner, без draw.

Почему сейчас 0:
1. BetBoom `marketType=unsupported` → `groupKeyOf` возвращает null (`arbitrage.ts:305-306`), котировка не попадает даже в группу.
2. Даже с классификацией BetBoom `outcomeLabel` — имя команды; роли home/away не выводятся.

### 5.3. Цены: что было бы после минимального фикса

Расчёт по текущим котировкам 19:21, **гипотетический** (не применён, не является подтверждённой возможностью):

| Событие | Ноги | Gross | Net после taker fee Polymarket | Статус |
|---|---|---:|---:|---|
| `Alliance—Private` (`evt-60c502e543fc8bf5`) | BetBoom Away `Private` 4.00 + Polymarket home `Alliance` 0.73 | **+2.041%** | **+1.025%** | live; BetBoom start 18:10 vs Polymarket 18:00 |
| `Ryvex—Drama` (`evt-6a24b0eb1fd83e4b`) | BetBoom Home `Ryvex` 1.55 + Polymarket away `Drama` 0.32 | **+3.610%** | **+2.455%** | live; start 18:28 vs 18:30 |
| `MOUZ—G2` (`evt-9cd6a5f07eab9080`) | BetBoom Home `MOUZ` 1.30 + Polymarket away `G2` 0.22 | **+1.089%** | **+0.219%** | prematch; ниже порога 0.5% |
| `Elusive—Marsborne` (`evt-410b31102d528c7c`) | BetBoom Away `Marsborne` 1.15 + Olimpbet home `Elusive` 10.0 | **+3.14%** | +3.14% (без fee) | это BetBoom↔RU, не Polymarket; цена Olimpbet 10.0 подозрительна |

`Alliance` и `Ryvex` — live-события; их цены могли измениться к моменту чтения. `MOUZ` — prematch, но не проходит минимальный порог. Поэтому корректная формулировка: **пары есть, текущих подтверждённых арбитражей BetBoom↔Polymarket нет; после исправления P0 появятся сравнения, из которых 2 могут пройти порог, но требуют проверки freshness/depth/правил.**

### 5.4. Settlement rules

- Для esports `settlementKeyFor` возвращает `ml:match` **для всех источников** (`interpreters.ts:83-88`). Поэтому BetBoom full-match и Polymarket full-match формально совместимы по ключу.
- Polymarket map 3+ помечается `conditionalMap:true`; `settlementCompatible` не разрешает mixed-пару с bookmaker map (`interpreters.ts:45-68`, `polymarket.ts:785-793`, `docs/research/POLYMARKET_MAP_RULES.md:47-62`). Это правильно и подтверждено.
- BetBoom не отдаёт map-рынки, поэтому 50/50 map-риск к BetBoom↔Polymarket **не относится**.
- Для **full-match** Polymarket код не моделирует правило отмены/возврата: `fiftyFifty.ts:1-20` — это UI-сценарий «если букмекер вернул ставку, а Polymarket рассчитал 50/50», а не gate. Если Polymarket действительно рассчитывает отменённый full-match как 50/50, а BetBoom возвращает ставку, nominal arb может стать убытком. **Это не подтверждено для full-match**; в репозитории подтверждено только для map 3+.
- BetBoom cancellation/OT rules в коде не описаны; `Исход матча` — только название рынка, не доказательство эквивалентности. Для esports OT нет, но отмена/техническое поражение могут отличаться.
- **Вывод:** settlement equivalence BetBoom↔Polymarket **не доказана**; текущий `settlementKeyFor` слишком грубый, чтобы считать её доказанной. Строку можно показывать только как preliminary с ручной проверкой правил.

### 5.5. Home/away

В проверенных 16 событиях инверсии нет: `competitorName` BetBoom и Polymarket указывает на разные команды, роли home/away после pipeline-коррекции совпадают. После добавления `metadata.role` BetBoom `rolesReferToDistinctTeams` продолжит работать.

Остаточный риск: `swapHomeAway` не меняет `metadata.competitorName` (правильно), но `outcomeRole`/`basketRole` сейчас игнорируют `metadata.role`; для BetBoom это и есть причина, почему роли — имена команд. Исправление должно добавить fallback на `metadata.role`, а не просто переименовать `rawOutcomeLabel`.

---

## 6. False positives / false negatives

### 6.1. Подтверждённые false negatives

| # | Что | Пример | Причина | Код |
|---|---|---|---|---|
| FN1 | Zenitbet не участвует | 152/160 котировок Zenit; `MOUZ—G2` Fonbet 1.28/3.70 vs Zenit 1.28/3.70 | `Best of 3` в league → `marketScope` aggregate | `marketScope.ts:23-37,73-77`; `arbitrage.ts:663-684` |
| FN2 | BetBoom не участвует | 88/88 `unsupported`; `Исход матча` | Нет русского title в `classifyMarket`; outcome label = team name | `normalize.ts:410-448`; `arbitrage.ts:242-248,342-351`; `betboom-protobuf.ts:636-696` |
| FN3 | UNiTY разбит | 19:30 / 20:00 / 20:30; 3 canonical events | 15-мин окно; 30–60 мин расхождение | `eventMatcher.ts:21-28,465-502` |
| FN4 | CyberHero разбит | 19:30 / 20:00; 2 canonical events | То же | То же |
| FN5 | Nemiga разбит | 16:00 / 16:30 / 16:53; 3 canonical events | То же | То же |
| FN6 | PVISION/PARIVISION | `evt-71ec…` vs `evt-969f…` | Нет alias | `normalize.ts:10-47` |
| FN7 | BCG/BC.Game | `evt-2006…` vs `evt-9540…` | Нет alias | То же |
| FN8 | EAC Extra/EA Copenhagen Extra | `evt-3b98…` vs `evt-ef56…` | Нет alias | То же |
| FN9 | NAVI Junior/Natus Vincere Junior | 09:00 и 11:30, 3–4 canonical events | Нет alias + время | То же |
| FN10 | Winline live | 20 live-котировок без startTime | Матчер не соединяет timed+untimed | `winline-live.ts:93-98,154`; `eventMatcher.ts:493-502` |
| FN11 | BetBy prematch | 500/BC/Riobet/Duel prematch degraded | Floor 200 после sport-фильтра; см. `speed-group-d.md:12,79` | `browserSession.ts:50-55,138-154` |
| FN12 | Melbet intermittent | 19:21 — 120 котировок, 19:26 — degraded | Snapshot expiry, не матчинг | `pipeline.ts:255-273` |
| FN13 | `/api/sources` врёт про live | degraded 500/riobet, но live-ноги в `/api/arbitrage` | Status считается по prematch, live не учитывается | `pipeline.ts:255-273,302-315` |

### 6.2. Кандидаты в false positives (не подтверждены как факт)

| # | Что | Пример | Почему подозрительно | Статус |
|---|---|---|---|---|
| FP1 | Main team + academy/junior | `Team Spirit` vs `Team Spirit Academy`; `NAVI` vs `NAVI Junior`; `MOUZ` vs `MOUZ NXT` | `nameMatchScore` 0.7–0.85; `levelMarker` смотрит только league и не знает academy/junior/nxt; при 3 источниках → `auto` 0.92 | **Synthetic-тест подтвердил слияние; на текущих данных такого совпадения по времени нет** |
| FP2 | `12` раньше total | `Total goals over/under 12`, `Over 12` | `classifyMarket` ветка `\b12\b` стоит до `over/under` | **Подтверждено inline-вызовом; в текущих данных таких рынков нет** |
| FP3 | BetBy white-label | 500casino+Riobet, 500casino+Duel | Один upstream-провайдер; одинаковые цены/eventId; не независимые книги | **Структурный риск, не доказанная ошибка расчёта** |
| FP4 | Map 1 live > ceiling | Amaru map 1 500casino 1.57 + Polymarket 0.25 = 12.75% gross | `ASSUME_UNIVERSAL_DEPTH=true` отключает map-liquidity; live lag | **Не подтверждено; требует freshness/depth** |
| FP5 | Tournament mismatch | `Froglings—Ka4Kanarskie Cyxariki`: Zenit `Essence I`, BetBy `Essence III`, Cloudbet `1W Essence` | Матчер не сравнивает league, кроме level-маркеров | **Кандидат, требует ручной проверки** |
| FP6 | Unknown settlement keys | Non-esports Zenit/Melbet/BetBoom | `settlementKeyFor` для них возвращает null; null не veto | **Latent; в esports early-return маскирует** |
| FP7 | All legs without competitorName | `rolesReferToDistinctTeams` возвращает true, если known.length=0 | Legacy/test fixtures; текущие адаптеры публикуют имя | **Latent** |

### 6.3. Почему текущие false positives не «подтверждены»

- На снимке 19:21 все 4 текущие строки имеют `metadata.competitorName` на обеих ногах, разные команды и один canonical event. Явной инверсии home/away нет.
- Строки выше 5% (Amaru 12.75%) могут быть реальными live-расхождениями; без синхронного стакана и проверки состояния карты нельзя утверждать, что это ошибка кода.
- BetBoom white-label пара — реальная разница цен между витринами; вопрос в том, считать ли её независимой вилкой, а не в арифметике.

---

## 7. API: что проверено и что не так

| Endpoint | Фактическое поведение | Замечание |
|---|---|---|
| `GET /api/health` | Публичный; `running`, uptime, scheduler | Норма |
| `GET /api/sources` | Admin token; статусы, `quotesLastRun` | **Противоречие**: 500casino/riobet/duel `degraded` «prices excluded», но live-ноги есть в `/api/arbitrage`; Zenit/BetBoom `connected`, но движок их не использует |
| `GET /api/stats` | `lastRun`, counters | `unsupportedMarkets=88` (BetBoom) есть; **scope-dropped Zenit (152) не виден**; `quotesRejected=0` не означает, что все котировки использованы |
| `GET /api/events` | 161 событие, pagination max 500 | Работает; auth требуется глобальным preHandler |
| `GET /api/matches` | 93 multi-source, 91 needs_review (19:26); фильтры `status`, `multiSourceOnly` | Это события, не пары; `multiSourceOnly` не гарантирует общий рынок |
| `GET /api/odds` | 1447 котировок; фильтр `source`, `eventId` | Работает; `limit` max 500 |
| `GET /api/arbitrage` | 4 текущие строки; фильтры `source`, `minRoi`, `sort` | **`/api/opportunities` отсутствует**; фактический endpoint — этот |
| `GET /api/history` | Admin; `odds_quote_history` | Это **история котировок**, не история возможностей; история возможности — `GET /api/arbitrage/:id/history` (`server.ts:787-806`) |
| `GET /api/arbitrage/:id/history` | Opportunity history, downsample 300 | Работает |
| `POST /api/matches/:id/review` | Запись `event_match_reviews` | Не вызывался; в БД 66 confirmed, 0 rejected |
| `POST /api/run` | Требует admin token и `ALLOW_MANUAL_RUN` | Не вызывался (read-only) |

### 7.1. `event_match_reviews`

- На снимке в БД 66 `confirmed`, 0 `rejected`.
- `confirmed` ставит confidence=1 и снимает `needs_review`; mixed-движок для confirmed event обходит time-shift guard и ceiling (`arbitrage.ts:926-963`).
- Это означает: ошибочно подтверждённая пара может дать «уверенную» строку. В аудите не найдено доказательств такой ошибки, но 94 `needs_review` на 161 событие — большой ручной хвост.

### 7.2. Статус источников

`pipeline.ts:255-273`:

```ts
const valid = status.fresh && status.count > 0;       // prematch
const liveFresh = live?.fresh === true && live.count > 0;
status = valid ? 'connected' : 'degraded';
statusReason = valid
  ? (liveFresh ? 'Fresh prematch + live snapshot...' : 'Fresh prematch...')
  : 'Collector snapshot expired or empty; prices excluded...';
```

Но live-котировки добавляются отдельно (`pipeline.ts:302-315`) и **не удаляются** из `raws`, даже если `valid=false`. Поэтому статус «prices excluded» неверен: live-only цены могут участвовать. Это подтверждено 19:08 (500casino/riobet degraded, но `arb-af09899…` с их ногами).

---

## 8. Тесты: что покрыто и чего нет

### 8.1. Что проходит

- `src/pipeline/engine.test.ts` — 80 тестов: incomplete outcomes, freshness, market types, contract vs decimal, mixed, volume, scope, depth, merging, reversed home/away, map lines, same-team guard.
- `src/engine/interpreters.test.ts` — 9 тестов: settlement keys для Pari/Olimpbet/1win/Cloudbet/BetBy/Polymarket conditional map.
- `src/normalization/marketScope.test.ts` — 25 тестов: aggregate vs single fixture.
- Полный suite — 629/629 passed.

### 8.2. Пробелы, которые скрывают найденные баги

| Тест | Пробел |
|---|---|
| `marketScope.test.ts:30-40` | В `MATCH_CASES` есть `(BO5)`, но нет `Best of 3` / `Best of 5` prose. Поэтому Zenit-баг не ловится |
| `engine.test.ts:732-753` | «esports match winner written as a best-of series» использует `(BO5)` в question, а не `Best of 3` в league |
| `engine.test.ts:262-270` | `classifyMarket` не проверяет `Исход матча`, `Total ... 12`, `Over 12` |
| `engine.test.ts:337-343` | «weak matches» — один unresolved title; нет пары `Team Spirit` vs `Team Spirit Academy` |
| `interpreters.test.ts:30-63` | Нет `zenit`, `melbet`, `betboom` для non-esports 1X2/12 |
| `betboom-protobuf.test.ts:99-108` | Проверяет raw event/odds, но не `classifyMarket` и не `rawOutcomeLabel`/роль |
| Нет теста | BetBoom↔Polymarket full-match mixed |
| Нет теста | Winline live `startTime=null` + timed event |
| Нет теста | BetBy provider correlation |
| Нет теста | Event id stability при добавлении нового source в cluster |

---

## 9. Исправления по приоритету

> Ничего из этого не применено. Это минимальные предложения; перед внедрением нужны тесты и проверка на реальном снимке.

### P0 — исправить до следующих выводов о покрытии

#### P0.1. `marketScope`: не считать `Best of 3` агрегатом для esports

**Файл:** `packages/backend/src/normalization/marketScope.ts:23-37,73-77`.

**Патч:**
1. Вынести `best\s*of\s*\d` из общего `AGGREGATE_SCOPE` в отдельный `BEST_OF_PROSE`.
2. В `isAggregateScopeText`:
   - `AGGREGATE_SCOPE` (без best-of) — всегда aggregate;
   - `BEST_OF_PROSE` и `BEST_OF_CODE` — aggregate только при `sport !== 'esports'`;
   - для esports `Best of 3` — формат матча, не агрегат.
   - Для non-esports `Best of 1` — это один матч, а не серия; regex должен исключать `1` (`Best of 2..N` — серия).
3. Чтобы не потерять настоящие series-рынки, добавить в общий regex `series\s*(?:winner|results?)` (сейчас есть только `series winner`).

**Тест:**
- `marketScope.test.ts` MATCH_CASES: `['CS2. European Pro League. Best of 3', 'esports']` → false; `['Dota 2. DreamLeague. Division 2. Best of 3', 'esports']` → false.
- `marketScope.test.ts` AGGREGATE_CASES: `['USA · WNBA Series Results (Best of 7 games)', 'basketball']` → true; `['CS2 Series Results (Best of 7 games)', 'esports']` → true.
- `marketScope.test.ts` MATCH_CASES: `['NBA: Game 1 (Best of 1)', 'basketball']` → false (один матч, не серия).
- `engine.test.ts`: Zenit-like quote с league `CS2. BLAST Rivals. Best of 3` + Fonbet 1X2 должен дать opportunity (или хотя бы попасть в `marketsCompared`).

**Риск:** низкий; меняется только esports `Best of N`, остальные aggregate-маркеры сохранены.

#### P0.2. BetBoom: классификация `Исход матча` и роли home/away

**Файлы:** `sources/betboom-protobuf.ts:636-696`; `normalization/normalize.ts:410-448`; `engine/arbitrage.ts:242-248,342-351`.

**Патч:**
1. В `classifyMarket` добавить русские варианты:
   - `исход матча`, `победитель матча`, `победа в матче` → `match_winner`;
   - при declared home/away без draw `groupKeyOf` сам переведёт в `match_winner_no_draw` (`arbitrage.ts:317-321`).
2. В BetBoom quote metadata добавить `role` (`home`/`away`) рядом с `competitorName`.
3. В `outcomeRole` и `basketRole` использовать `metadata.role`, если это `home|draw|away`; иначе — текущий `outcomeLabel`. `swapHomeAway` уже переворачивает `metadata.role`, так что reversed-кейсы сохранятся.
4. Не менять `rawOutcomeLabel` (там остаётся имя команды) — это сохраняет raw-принцип.

**Тест:**
- `pipeline/normalize.test.ts` / `pipeline/engine.test.ts`: `classifyMarket('Исход матча')` = `match_winner`.
- Engine-тест с BetBoom-цитатой: `rawOutcomeLabel='MOUZ'`, `metadata.role='home'`, `metadata.outcomes=['home','away']`, `rawMarketTitle='Исход матча'`; после `normalizeQuote` + двух ног opportunity должна собраться, роли home/away.
- BetBoom↔Polymarket тест с ценами `Alliance` (4.00 / 0.73) — ожидать строку с net ~1.02%.
- Тест на reversed BetBoom: `metadata.role` переворачивается, `competitorName` не меняется, same-team guard не срабатывает.

**Риск:** средний; нужно проверить, что `metadata.role` не конфликтует с `swapHomeAway` и с `outcomeLabel` у других адаптеров. Все остальные адаптеры `metadata.role` не задают, fallback сохраняет текущее поведение.

### P1 — важные false negatives / false positive risks

#### P1.1. Алиасы для реальных пар

**Файл:** `normalization/normalize.ts:10-47`.

Добавить:
```ts
'parivision': ['pvision'],
'bc game': ['bcg', 'bc g', 'bc esports'],
'ea copenhagen extra': ['eac extra'],
'natus vincere junior': ['navi junior', 'navi jr'],
```

**Тесты:** `matchEvents` с одинаковым startTime:
- `PARIVISION - DENDELE` vs `PVISION - DENDELE CS` → 1 event;
- `Team Liquid - BCG` vs `Team Liquid - BC.Game` → 1;
- `EAC Extra - MASONIC` vs `MASONIC - EA Copenhagen Extra` → 1;
- `NAVI Junior - SANCTUM` vs `Natus Vincere Junior - SANCTUM` → 1.

**Риск:** `eac extra` может быть неоднозначным; alias стоит добавлять только в паре с `EA Copenhagen Extra`, не общий `eac`.

#### P1.2. Roster-qualifier guard: main vs academy/junior/nxt

**Файл:** `matching/eventMatcher.ts:419-440,465-502`.

**Патч:**
- Добавить проверку не только league, но и **participants**: если у одной стороны есть `academy|junior|juniors|youth|nxt|ares`, а у другой нет — не сливать.
- Дополнительно: `isFuzzy` считать fuzzy при `<= 0.85`, а не `< 0.85` (`eventMatcher.ts:320`), чтобы 0.85-совпадения не получали 0.97 auto при 3+ источниках.

**Тест:**
- `Team Spirit - NAVI` + `Team Spirit Academy - NAVI` при 3 источниках → 2 events, не auto;
- `MOUZ - G2` + `MOUZ NXT - G2` → 2 events;
- `G2 - Falcons` + `G2 Ares - Falcons` → 2 events;
- `Passion Academy - X` + `Passion UA Academy - X` → 1 event (оба qualifier).

**Риск:** средний: если один источник опускает `Academy`/`NXT` в названии, пара станет false negative, но попадёт в review, а не в auto-арбитраж. Это безопаснее.

#### P1.3. Time-window: 30 минут для esports при совпадении лиги

**Файл:** `matching/eventMatcher.ts:21-28,465-502`.

**Патч (минимальный):**
- Оставить 15 минут для точного совпадения названий.
- Для esports разрешить 15–30 минут **только если** нормализованные лиги пересекаются (например, `MČR`, `Asgard`, `Gamers Club`, `European Pro League`).
- Не использовать `config.matching.maxStartTimeSkewMs` (36 ч) — это опасно; лучше новый `MATCH_ESPORTS_MERGE_WINDOW_MS=30*60_000`.

**Тест:**
- `UNiTY vs BRUTE SQ` 19:30 и 20:00, league `MČR` → 1 event;
- `CyberHero vs Team Lynx` 19:30 и 20:00, league `Asgard` → 1;
- `Nemiga` 16:00/16:30/16:53, league `Asgard` → 1;
- те же команды 19:30 и 20:30 с разными лигами → 2;
- те же команды 48 часов → 2 (существующий тест).

**Риск:** цепное слияние 16:00→16:30→16:53 даёт span 53 минуты; для одного матча это нормально, но для двух матчей подряд — риск. Поэтому лига обязательна, а результат кластера с span > 60 минут лучше отправлять в `needs_review`, не auto.

#### P1.4. Winline live: не терять live-сравнения

**Файл:** `sources/winline-live.ts:93-98,154`.

Два варианта:
- **Адаптер:** получить scheduled start из карточки/события (если появится в DOM/JSON); тогда `startTime` заполняется.
- **Матчер:** разрешить untimed live-кандидату сливаться с timed-кандидатом только при точном совпадении команд и лиги, с `needs_review`, не auto. Это не идеально, но вернёт live-пары.

**Тест:** timed event + Winline live untimed с теми же командами → один event (review), и opportunity не auto.

**Риск:** высокий, если разрешать общий untimed-merge; лучше сначала попробовать adapter.

#### P1.5. `/api/sources`: не писать «prices excluded», если live-цены используются

**Файл:** `pipeline.ts:255-273,302-315`.

**Патч:** если `valid=false`, но `liveFresh=true`, статус должен быть `degraded` с reason `Prematch snapshot expired; live-only prices are used in live comparisons`, а не «prices excluded». Дополнительно добавить per-source counts:
- `quotesCollected`, `quotesAfterSport`, `quotesDroppedScope`, `quotesUnsupported`, `marketGroups`, `opportunities`.
Это сразу покажет Zenit 152/160 и BetBoom 88/88.

**Тест:** pipeline state с expired prematch + fresh live snapshot → health reason содержит `live-only`, а не `excluded`.

#### P1.6. `classifyMarket`: `12` не должен перехватывать totals

**Файл:** `normalization/normalize.ts:424`.

**Патч:** заменить `\b(?:12|...)\b` на явные формы:
```ts
/\b(?:match\s*winner\s*\(12\)|winner\s*\(12\))\b|^12$/i
```
или перенести `over/under`/`total` выше ветки `12`.

**Тест:** `classifyMarket('Total goals over/under 12')` → `{marketType:'total_points', line:12}`; `classifyMarket('Over 12')` → total_points; `classifyMarket('Match Winner (12)')` → match_winner_no_draw.

**Риск:** низкий; текущие заголовки `Match Winner (12)` сохраняются.

#### P1.7. BetBy provider correlation

**Файлы:** `session/betby.ts:420-427,560-570`; `engine/arbitrage.ts` selection.

**Патч:**
- Добавить `provider: 'betby'` в metadata BetBy-котировок.
- В `bestCrossVenueLegs`/`allCrossVenueLegs` либо (а) запретить пары с одинаковым provider, либо (б) разрешить, но помечать `isPreliminary`/note `same upstream provider; not an independent book`. Второй вариант меньше ломает продукт.
- UI: badge «BetBy white-label».

**Тест:** 500casino+Riobet пара с одинаковым eventId → note/badge; разные provider (500casino+Fonbet) — обычная пара.

**Риск:** средний; продуктовое решение, а не чистая ошибка.

### P2 — latent / документация / устойчивость

#### P2.1. `settlementKeyFor` для Zenit/Melbet/BetBoom (non-esports)

`interpreters.ts:93-151` не содержит `zenit`, `melbet`, `betboom`. В esports early-return `ml:match` это маскирует. Если вернуть обычный спорт, Zenit 1X2 и 12 могут встретиться без veto. Добавить cases и тесты.

#### P2.2. Мёртвый `MATCH_MAX_START_SKEW_MS`

`config.ts:201` задаёт 36 ч, но `eventMatcher.ts:28` hard-coded 15 мин; env не влияет. Либо удалить, либо заменить на реально используемый `MATCH_MERGE_WINDOW_MS`; комментарий `eventMatcher.ts:18` говорит «30 minutes», что тоже неверно.

#### P2.3. Event id stability

`mergeCandidates` строит key из всех member keys (`eventMatcher.ts:544-548`), поэтому добавление нового источника меняет `evt-…` id; `event_match_reviews` и pinned history ключуются по id. Риск: подтверждение/отклонение пары перестанет применяться. Рассмотреть стабильный `identityKey` (canonical participants + sport + start bucket) или миграцию review-ключей.

#### P2.4. `rolesReferToDistinctTeams` при полном отсутствии competitorName

`arbitrage.ts:496-498`: если `known.length===0`, возвращает true. Сейчас все production-адаптеры публикуют `competitorName`, но новый адаптер может открыть дыру. Сделать `false` для mixed/basket, если metadata вообще отсутствует, либо требовать явный `legacy`-флаг в тестах.

#### P2.5. `ASSUME_UNIVERSAL_DEPTH` и map-liquidity

`config.ts:226-232`, `arbitrage.ts:204-214`: при `true` map-рынки не проверяют displayed liquidity, `REQUIRE_LIQUIDITY=false` не veto. Это policy, но для mixed map-строк это главный источник неисполнимых «вилок». Либо `ASSUME_UNIVERSAL_DEPTH` не должен отключать map-gate, либо UI обязан показывать sizeCheck до публикации.

#### P2.6. Full-match 50/50 и BetBoom rules

Добавить `docs/research/BETBOOM_RULES.md` с первоисточником по `Исход матча` (OT, отмена, walkover) и явно решить, блокировать ли full-match Polymarket+BetBoom при неизвестных cancellation rules. `fiftyFifty.ts` — сценарий, не gate.

#### P2.7. API naming

- `/api/opportunities` отсутствует; добавить alias на `/api/arbitrage` или обновить документацию/клиентов.
- `/api/history` — история котировок; переименовать в `/api/odds/history` или явно документировать, что opportunity history — `/api/arbitrage/:id/history`.

---

## 10. Что предлагается проверить после исправлений

1. `npx vitest run` — все тесты, плюс новые P0/P1 тесты.
2. `GET /api/sources` + `/api/stats`: Zenit `quotesDroppedScope` = 0 (или только реальные series), BetBoom `quotesUnsupported` = 0.
3. `GET /api/arbitrage?source=betboom` — появляются ли BetBoom↔Polymarket строки; проверить, что `isPreliminary=true` и есть volume/sizeCheck.
4. `GET /api/matches?multiSourceOnly=true` — события `UNiTY`, `CyberHero`, `Nemiga`, `PVISION`, `BCG`, `EAC`, `NAVI` должны стать одним canonical event (или попасть в review, если время/лига не совпали).
5. Для 5–10 mixed-строк вручную проверить: same event, same market, same line, same live/prematch, home/away, fees, depth, cancellation rules.
6. Сравнить 19:21-снимок с новым: не появились ли ложные пары main/academy, разные турниры, map 1 vs map 2.

---

## 11. Ограничения и что не подтверждено

- **Не проверялись внешние правила площадок** (BetBoom, Polymarket, Fonbet, Pari, Olimpbet, Zenit, Melbet, Winline, Stake, BetBy) по первоисточникам; выводы о settlement equivalence — только по коду и метаданным.
- **Не утверждается, что Polymarket full-match рассчитывается 50/50 при отмене.** Подтверждено только map 3+ (docs/research/POLYMARKET_MAP_RULES.md).
- **Не утверждается, что BetBoom `Исход матча` эквивалентен Polymarket full-match.** Для esports это вероятно, но cancellation/OT правила в репозитории не описаны.
- **Не утверждается, что high-ROI mixed-строки (Amaru 12.75%) — ошибка.** Это кандидат на stale/lag; без синхронного стакана и состояния карты факта нет.
- **Не утверждается, что все пары с 0 opportunities не матчатся.** Большинство матчится; 0 — это отсутствие положительного ROI или отсечение по freshness/volume.
- **Данные live меняются**; счётчики 19:21 могут отличаться от 19:26. Все примеры привязаны к timestamp.
- **BetBy prematch floor** подробно разобран в `docs/audits/speed-group-d.md`; здесь он указан как причина отсутствия prematch-пар, а не как новый вывод.
- **Тесты:** `npm test --workspace` в этом окружении вернул exit 1 при отчёте 629 passed; прямой `npx vitest run` — exit 0. Это инфраструктурный сигнал, не падение тестов; отдельно не расследован.
- **Параллельные изменения:** во время аудита mtime `sources/betboom-protobuf.ts` и `sources/betboom.ts` менялись другим процессом (20:14–20:15 UTC); выводы BetBoom перепроверены по текущему коду на 20:15–20:39. Если правки продолжаются, номера строк могут сместиться — перед патчем сверять по функциям, а не только по номерам.

---

## 12. Ссылки на код и данные

### Сопоставление

- `packages/backend/src/matching/eventMatcher.ts:21-28` — 15-минутное окно.
- `packages/backend/src/matching/eventMatcher.ts:164` — bucket.
- `packages/backend/src/matching/eventMatcher.ts:419-440` — levelMarker (только league).
- `packages/backend/src/matching/eventMatcher.ts:465-502` — eventPairSimilarity; untimed/timed.
- `packages/backend/src/matching/eventMatcher.ts:508-519` — reversed home/away.
- `packages/backend/src/matching/eventMatcher.ts:544-548` — merged key/id.
- `packages/backend/src/normalization/normalize.ts:10-47` — TEAM_ALIASES.
- `packages/backend/src/normalization/normalize.ts:80-153` — normalizeName/canonicalName/nameMatchScore.
- `packages/backend/src/normalization/normalize.ts:410-448` — classifyMarket.

### Рынки и settlement

- `packages/backend/src/normalization/marketScope.ts:23-37,46-64,73-102` — aggregate/scope.
- `packages/backend/src/engine/interpreters.ts:22-68` — sameSourceSameEvent/settlementCompatible.
- `packages/backend/src/engine/interpreters.ts:70-151` — settlementKeyFor; esports early return.
- `packages/backend/src/engine/arbitrage.ts:268-330` — groupKeyOf.
- `packages/backend/src/engine/arbitrage.ts:603-636` — mixedMarketCompatible.
- `packages/backend/src/engine/arbitrage.ts:663-684` — scope drop before grouping.
- `packages/backend/src/engine/arbitrage.ts:733-763` — mixed grouping.
- `packages/backend/src/engine/arbitrage.ts:204-214` — map liquidity gate / universal depth.
- `packages/backend/src/engine/arbitrage.ts:946-963` — mixed ceiling.
- `packages/backend/src/engine/fiftyFifty.ts:1-20` — 50/50 scenario.

### Источники

- `packages/backend/src/sources/betboom-protobuf.ts:99,591-608,636-696` — BetBoom winner/group/metadata.
- `packages/backend/src/sources/betboom-protobuf.ts:610-618` — winnerRole.
- `packages/backend/src/sources/polymarket.ts:579-616,756-802` — map/full-match metadata, conditionalMap.
- `packages/backend/src/sources/winline-live.ts:93-98,154` — live startTime null.
- `packages/backend/src/sources/winline.ts:197-199,259` — prematch startTime.
- `packages/backend/src/sources/browserSession.ts:50-55,138-154` — BetBy floor after sport filter.
- `packages/backend/src/session/betby.ts:4-7,420-427,560-570` — white-label provider.

### Pipeline / API

- `packages/backend/src/pipeline.ts:255-273,302-315` — source health vs live.
- `packages/backend/src/pipeline.ts:461-515` — matching + swap.
- `packages/backend/src/pipeline.ts:572-580` — runEngine.
- `packages/backend/src/api/server.ts:498-548` — events/matches.
- `packages/backend/src/api/server.ts:615-679` — arbitrage.
- `packages/backend/src/api/server.ts:787-806` — opportunity history.
- `packages/backend/src/api/server.ts:809-844` — quote history.
- `packages/backend/src/config.ts:195-202` — matching config/dead max skew.
- `packages/backend/src/config.ts:226-232` — universal depth.
- `docs/research/POLYMARKET_MAP_RULES.md:47-62` — map 3+ 50/50.
- `docs/audits/speed-group-d.md:12,79` — BetBy/Riobet prematch floor.

### Тесты

- `packages/backend/src/pipeline/engine.test.ts:262-270` — classifyMarket.
- `packages/backend/src/pipeline/engine.test.ts:337-343` — weak match.
- `packages/backend/src/pipeline/engine.test.ts:732-753` — esports BO5.
- `packages/backend/src/pipeline/engine.test.ts:892-1118` — merging/reversed/home-away.
- `packages/backend/src/engine/interpreters.test.ts:30-99` — settlement keys.
- `packages/backend/src/normalization/marketScope.test.ts:30-58` — match/aggregate cases.
- `packages/backend/src/sources/betboom-protobuf.test.ts:99-108` — BetBoom raw quotes.

---

## 13. Итоговый verdict

- **RU-буки между собой:** матчатся в основном нормально (Fonbet/Pari/Olimpbet/Melbet/Winline/1win), но реальных положительных RU-RU строк мало; на 19:09 была одна — Olimpbet+1win FOKUS +1.68% net. Zenitbet фактически выключен из расчёта из-за `Best of N` в `marketScope`; BetBoom выключен из-за русского title и role labels; BetBy-лейблы live-only и коррелированы; Winline live изолирован.
- **BetBoom ↔ Polymarket:** event-level пары есть (16 событий), team names/home-away в порядке, рынок full-match 2-way в принципе совместим. **Сейчас 0 строк** из-за двух adapter-багов. После P0-фикса появятся сравнения; на снимке 2 пары проходят 0.5% net, но settlement equivalence и исполнение **не доказаны**. Это «пары есть, движок их не видит», а не «рынки несовместимы».
- **Главные исправления:** P0 — `marketScope` esports Best-of + BetBoom classify/role; P1 — aliases/time, Winline live start, source health, `12` classification, BetBy provider correlation. Все — с тестами; production-код в этом аудите не менялся.
