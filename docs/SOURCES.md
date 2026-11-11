# Sources: what works, what does not, and why

Verified live on this machine while building. No invented endpoints.

## Summary

| Source | Mechanism | Live data here? |
|---|---|---|
| Polymarket | Official Gamma + CLOB public API | **Yes** — ~730 quotes/cycle |
| Kalshi | Official public REST, curated sports series | **Yes** — ~1100 quotes/cycle |
| Riobet | Headed browser session; parse the page's BetBy responses | Yes on a supported network; prior probe: 6885 quotes |
| BC.Game | Headed browser session; parse the page's BetBy responses | Yes on this network: 6149 quotes in `scrapeVenue` |
| Duel.com | Headed browser session; parse the page's BetBy responses | Yes on this network: 6397 quotes in `scrapeVenue` |
| Roobet | Headed browser session; parse the page's BetBy responses | Yes on this network: 5870 quotes in `scrapeVenue` |
| Pinnacle | — | Not connected (you confirmed it does not work) |
| VBet | — | Not connected (you confirmed it does not work) |

Each blocked venue reports its **real** reason through `/api/sources`. A venue
that opens but renders no price rows is marked `degraded`, never a fake
"connected, 0 quotes".

## The sportsbook books

The accessible books use BetBy, reached through their sportsbook pages.
The engine is loaded by a browser; our adapter does not make separate API calls.

The active pipeline is scoped to **prematch sports and competitive esports**:
BetBy live responses are ignored, all sources require an explicit future start
time and a recognized sport, and politics/crypto/virtual-simulation fixtures
are not fed to the arbitrage engine. Source health shows the number of quotes
that survive this scope filter, not the number of raw prices on the website.
Single-book decimal combinations with positive ROI are suppressed: apparently
opposing prices from incompatible settlement rules must not be advertised as
guaranteed profit without verification. Cross-venue matches still require
confirmation of equivalent settlement terms before placing a bet.
Fixture matching retains Cyrillic names (previously they were erased during
normalization, causing unrelated games to collide) and now accepts start times
only within 30 minutes. This prevents false three-digit ROI from mixing games
on the same day. A diagnostic-only negative ROI remains a comparison, not an
actionable arbitrage.
Swapped home/away participant order is not auto-merged: the associated outcome
roles must be remapped before such odds can be safely compared. Ambiguous names
and settlement terms still require manual validation.
BetBy result markets retain their native market ID in the comparison key: two
different Result rules are never combined just because both are called a
match-winner market. The frontend may show diagnostic negative comparisons when
`ARB_INCLUDE_NON_ARB=true`; these are not profitable arbitrages.
The comparison now picks the best *complete cross-venue* set of outcomes (exactly
two distinct venues), even when a single bookmaker has the best price for
every outcome. Same-venue YES/NO pairs and baskets no longer appear in the
cross-platform results. Equal payout is required for cross-venue contract
baskets. A mixed prediction-market/bookmaker basket is compared by unit payout
cost (`contractPrice / contractPayout` or `1 / decimalOdds`) only when the full
outcome set, start time, sport and known BetBy result market are compatible.
The raw contract price is preserved; gross ROI is preliminary and net ROI stays
unknown until exchange fees and settlement rules are verified.
Polymarket uses its public Gamma/CLOB endpoints. Sports and esports pages are
read newest-first; the earlier oldest-first order returned mostly old events,
leaving only a few eligible prematch quotes. A single two-outcome moneyline
market now maps both outcome-token asks to home/away; separate YES markets map
the declared 1X2 roles. Map, handicap and period books remain separate and are
not advertised as full-match bets. The UI lists up to 500 raw Polymarket sports
quotes under “Котировки Polymarket” even when they have no matching bookmaker.
The screener currently visits its configured soccer, basketball, American
football, CS2 and Dota 2 pages on each browser cycle; each BetBy response can
contain a book-wide prematch snapshot. Browser runs have a per-venue time
budget (`SCRAPE_VENUE_BUDGET_MS`, default 75 seconds), so an unresponsive sport
route cannot hold the entire pipeline indefinitely.
Kalshi uses the official public REST feed rather than a browser. Its 69 sports
series must be rate-limited: rapid parallel polling produced HTTP 429 for most
series. Calls are now globally spaced at 600 ms with at most two concurrent
series and a bounded Retry-After retry. A live probe read 68/69 series and
2235 raw quotes; the next full pipeline cycle kept 2260 eligible prematch
quotes. If it fails again, `/api/sources` now reports the leading HTTP status
or timeout instead of only saying that all series failed.

BC.Game uses `https://bc.game/sports`, Roobet uses the bare
`https://roobet.com/sports` (verified 17.10.2026: it loads the full English book,
~19 prematch chunks / 5500 quotes; the old `/ru/sports` redirect to the casino
feed no longer applies), and Duel uses `/sports` with a `bt-path` sport route.
The Counter-Strike subroute remains only as a fallback for Roobet.
Configured soccer, basketball, American football, Counter-Strike and Dota 2
pages are visited on each scrape; BetBy may already return a book-wide snapshot
on the first page, while later pages can contribute additional chunks. A separate
`<venue>-en` persistent profile protects the English selection from the old
Russian/Ukrainian cookies. The collector verifies `lang=en`; if an account
forces another language, change the site's setting in that visible profile.

How the scraper works (`src/session/`):

1. Launch a real Chromium with a **persistent profile per venue**.
2. Open the sportsbook page and wait for the engine to hydrate.
3. Observe the JSON responses fetched by the sportsbook page itself: market
   descriptions and versioned prematch snapshots containing actual prices.
4. Parse those responses into raw quotes; use DOM harvesting only as a fallback.

### Per-venue findings on this machine

Observed directly with `npx tsx src/session/explore.ts <venue>`:

- **Riobet** — works headed on a permitted network; some VPN exits redirect to
  `restricted-country`. Headless may render a blank sportsbook.
- **BC.Game** — a headed fresh profile captured 6149 quotes across 2314 events.
- **Duel.com** — 6397 quotes across 2457 events. An SPA redirect occasionally
  causes `page.goto` to report `ERR_ABORTED` even while the sportsbook loads;
  the scraper now continues in this case.
- **Roobet** — a fresh profile sometimes takes a second navigation to load the
  sports iframe. 5870 quotes across 2244 events after initialization.
- **Gamdom** — removed 08.11.2026. Its OneBitTech API returns HTTP 403 to
  non-browser clients; the browser page still answers, but the venue is not
  worth a separate Chromium transport. The adapter, registry entry, profiles,
  proxy setting and UI references were deleted.

Connectivity and restrictions vary by network and can change. Older captures
for Duel, BC.Game and Roobet showed `chrome-error://chromewebdata/` with zero
responses (transport failure before parsing); the current network reaches them.

### How to make it produce odds

Run with a **visible** window on a network where the site loads:

```powershell
# from packages/backend
$env:SCRAPE_HEADED='true'
$env:ENABLED_SOURCES='polymarket,riobet,duel,bcgame,roobet'
npx tsx src/index.ts
```

A Chromium window opens per venue. If a site shows a challenge, clear it by
hand (the default wait is five minutes). The profile is saved under
`data/profiles/<venue>/` and reused on later cycles. Only sources listed in
`ENABLED_SOURCES` are polled: the default now enables Polymarket, Kalshi,
Duel, BC.Game and Roobet. Riobet is geo-restricted on this connection, so it is
opt-in. Restart the backend after
changing this setting. Copying `.env.example` to `.env` alone does not load
that file: export the variables in the shell or load the file through your
process manager. To test just one book without running the full pipeline:

```powershell
cd packages/backend
npx tsx src/session/scrape-one.ts duel  # or bcgame / roobet / riobet
```

Do not run the standalone probe and the backend simultaneously with the same
`SCRAPE_PROFILE_DIR`: Chromium locks persistent profiles while in use. Use a
separate profile directory for diagnostics.

We do not attempt to solve or evade any challenge — that would be circumventing
an access control, and it is also what your brief forbids (line 96).

### The underlying data protocol (documented, not guessed)

Found by observing the site's own network traffic with Playwright:

```
GET https://rbt-sprt-400.com/api/v3/descriptions/statuses/{lang}
GET https://rbt-sprt-400.com/api/v3/descriptions/brand/{brandId}/markets/{lang}
GET https://rbt-sprt-400.com/api/v4/prematch/brand/{brandId}/{lang}/{version}
GET https://rbt-sprt-400.com/api/v4/live/brand/{brandId}/{lang}/{version}
WSS wss://rbt-sprt-400.com/api/v1/ws_new?brand_id={brandId}&lang={lang}
```

Riobet's `brandId` is `2446333828839645188`.

- Version `0` is a manifest. The versioned **prematch chunks contain event
  markets and actual decimal prices**; descriptions supply outcome roles. Both
  are read from responses to requests made by the page, not fetched directly
  by our adapter. The websocket is not needed for prematch odds.
- Other accessible brands have their own engine hosts and brand IDs; the
  collector recognizes BetBy response paths regardless of host.

Brand IDs seen in page traffic: Riobet `2446333828839645188`, BC.Game
`2103509236163162112`, Roobet `2186449803775455232`. The code does not
hard-code these IDs.

## Diagnosis commands

```bash
npx tsx src/session/probe.ts riobet        # frames, sockets, xhr
npx tsx src/session/discover.ts riobet     # endpoints + response bodies
npx tsx src/session/dom-probe.ts riobet    # whether odds appear in the DOM
npx tsx src/session/ws-probe.ts riobet     # websocket frames
npx tsx src/session/explore.ts bcgame      # walk into a league, report markup
```

### Reliability fixes worth knowing about

- A browser context that dies (window closed, process killed) is detected and
  rebuilt on the next attempt instead of poisoning every later cycle.
- Browser-session sources are marked non-probeable: a reachability probe can
  never flip them back to "connected" without an actual scrape.
- A venue whose page opens but yields no price rows is reported `degraded` with
  that reason, rather than a misleading "connected, 0 quotes".

## Kalshi

Implemented against the official public REST API on `api.elections.kalshi.com`.

The default `/markets` feed is unusable for arbitrage: it is dominated by
**MVE combination products** (multi-leg parlay-style markets), not single
fixtures. The adapter instead walks a **curated list of sports game series**
(`GET /events?series_ticker=X` + `GET /markets?series_ticker=X`), for example:

```
KXUCLGAME  KXUELGAME  KXUECLGAME  KXEPLGAME       # soccer
KXNBAGAME  KXWNBAGAME  KXEUROLEAGUEGAME          # basketball
KXMLBGAME                                          # baseball
KXNHLGAME                                          # ice hockey
KXNFLGAME                                          # american football
KXLOLGAME  KXVALORANTGAME  KXDOTA2GAME           # esports
```

Each event is a mutually-exclusive set. For every market the adapter resolves
the outcome **role** (`home` / `draw` / `away`) from the market's
`yes_sub_title` — falling back to a draw regex (`/tie|draw/`) and finally to the
participant name — and declares the full role set on every quote. A market whose
role cannot be resolved is **skipped**, so the outcome set stays honestly
incomplete rather than silently mislabelled.

Quotes are emitted as **YES-only `contract_price`** cash flows with a payout of
`notional_value_dollars` (usually $1.00). `yes_ask` of `0.0000` is treated as no
offer and dropped. Kalshi charges a **variable taker fee** which is *not*
modelled, so every Kalshi-sourced basket is flagged `isPreliminary` and its net
ROI is left unknown rather than guessed.

Event titles occasionally begin with `Game N: ` (stripped) and NFL titles use
abbreviations (`SEA Seahawks`) while `yes_sub_title` uses the city
(`Seattle`); the prefix-tolerant name matcher bridges that gap.

## Polymarket

Uses the official Gamma (`/events`) and CLOB (`/books`) endpoints, no key.

- `/events` already returns each event **with its nested `markets`**, plus
  `sport.sport` (code), `sport.ordering`, and a `teams[]` array carrying
  `name`, `alias` and `ordering: home | away`. Pagination is `offset`, 100 per
  page (the adapter walks up to 5 pages).
- Markets carry `sportsMarketType`, `groupItemTitle`, `clobTokenIds`,
  `gameStartTime` and `bestAsk`.
- Only **full-match moneyline** markets (`sportsMarketType === 'moneyline'`) are
  turned into role-tagged quotes; `spreads`, `totals`,
  `child_moneyline`, `first_half_moneyline`, etc. are skipped so a half-time
  price can never be mistaken for a full-match one.
- Real prices come from the CLOB `/books` batch endpoint. For an **ask**
  (the price you pay to buy) the best level is the **lowest** price, and the
  adapter selects exactly that; `0.99`-style bookends are the worst offers and
  are never chosen.
- Non-fixture events fall back to generic YES/NO `contract_price` quotes.

## Cross-venue contract baskets

Prediction markets sell **cash flows, not decimal odds**. A $0.30 contract that
pays $1 is a 0.30 cost, not "3.33". The engine therefore never treats a contract
price as odds. Two paths exist:

1. **Per-market YES/NO** (`binary_yes_no`): `yes_ask + no_ask < payout`.
2. **Mutually-exclusive basket** (`match_winner` / `match_winner_no_draw`):
   take the **cheapest ask per outcome across all venues** and compare
   `Σ cost` against the payout.

The basket path is selected only when a quote declares a real outcome set
(roles other than `['yes','no']`). This is what lets, say, a Polymarket home
price combine with Kalshi draw and away prices into a single covered position,
while a plain YES from one market can never pair with a NO from another.

Because two venues spell the same fixture differently
(`Lyon` ↔ `Olympique Lyonnais`, `Salzburg` ↔ `FC Red Bull Salzburg`,
`Torreense` ↔ `SC União Torreense`), fixtures are merged by a name-similarity
pass: same sport, two resolvable participants, start times within 30 minutes, and
a participant match of at least 0.7. A single distinctive token (`Salzburg`)
scores 0.7 and merges but is always marked **needs review**; two different clubs
sharing a city (`Manchester United` vs `Manchester City`) score 0 and never
merge.

## Canonical event registry (Phase 1)

Migration 7 adds `canonical_event` and `canonical_event_ref`. The registry is
**off by default** (`EVENT_STATUS_ENABLED=false`): no canonical rows are
written and `GET /api/live/status` honestly reports `disabled`. Turning the flag
on records matcher event ids, a neutral `scheduled` status, the Polymarket Gamma
event/market ids, and `eventMetadata.pandascoreMatchId` when Gamma supplies it.
PandaScore is optional (`PANDASCORE_ENABLED`, `PANDASCORE_TOKEN`); Phase 1 never
calls it and reports it as disabled/degraded.

`GET /api/live/status` is authenticated, uses UTC timestamps only, and returns
`live`, `no_live`, `degraded` or `disabled` with provider health, live match
event/market counts, `liveEvents`, `noLiveMatchMarkets`, the reason and the last
provider status update. It does **not** change `eligibleSportQuote`, matching,
the engine, or the existing `isLive` discovery flag; those remain untouched
until the registry has been verified.

## Pinnacle and VBet

Left disconnected, matching your own assessment that they do not work.

## Winline: почему линии нет по HTTP (проверено 24.10.2026)

Задача была снять линию без браузера. Итог: **у Winline нет HTTP/JSON-канала
линии**, только собственный бинарный WebSocket.

Что проверено:

- `GET /stavki/sport/futbol` — 13 КБ оболочки, даже с браузерным UA и куками.
  Текст матчей появляется только после работы клиентского JS.
- `/api/cls/event/1/<id>` и `/api/cls/event/2/<id>` — **PNG-логотипы**, не
  коэффициенты.
- `/api/cls/packs/web-full.json` (1.1 МБ) — только `iconImageFiles` и
  `customIcons` (иконки видов спорта).
- `/api/xds/v2/event/<id>/6` — медиа/трансляции, не линия.
- `/api/static-data/*` — промо, настройки, кибер-конфиг; линии нет.
- JS-бандл (`main.*.js`) содержит только `/api/cls/event/` и меню; эндпоинта
  линии в нём нет.
- Линия приходит по `wss://wss.winline.ru/data_ng?client=newsite&nb=true`.
  Клиент шлёт **текстовые команды** (`lang`, `data`, `WINLINE`, `getdate`,
  плюс base64-блок), сервер отвечает **gzip-кадрами собственного бинарного
  формата** (не JSON): длина-префиксные строки, страны, турниры, записи событий.
  Схемы нет; разбор — обратная разработка приватного протокола.

Голый клиент из Node соединение открывает, но сразу получает ошибку: сервер
ждёт клиентские команды и, вероятно, заголовки сессии страницы.

Вывод: без браузера Winline подключить нельзя. Остаются два варианта:

1. **Браузерный адаптер**: наш Chromium открывает страницу, JS сам поднимает
   сокет и рисует коэффициенты, мы читаем отрисованный DOM (или перехватываем
   уже декодированные данные приложения). Цена — один Chromium (~300–500 МБ)
   и более медленный цикл; зато без обратной разработки протокола.
2. **Не подключать** Winline.

Разбор приватного бинарного протокола противоречит правилу проекта «не
придумывать API и не разбирать закрытые форматы»; браузерный контур — штатный
механизм, который уже используется для BetBy-лайва.
