# Deep links для киберспорта — живой аудит

Сгенерировано: 2026-10-29T12:33:26.717Z

Данные: `backups/esports-link-audit.json` (полный JSON, включая metadata и linkParts каждого события).

| Площадка | Событий | Уник. URL | Generic | Проверка |
|---|---:|---:|---:|---|
| 1win | 32 | 32 | 0 | 200 https://1win.com/betting/match/sport/karmine-corp-vs-ctbc-flying-oyster-42160843<br>200 https://1win.com/betting/match/sport/top-vs-bilibili-42160789 |
| 500casino | 60 | 51 | 1 | 403 https://500.casino/sports/counter-strike/counter-strike-2/cyberclash-season-2/fire-flux-private-2727276529750011904<br>403 https://500.casino/sports/league-of-legends/league-of-legends/worlds-2026/hanwha-life-esports-g2-esports-2726633866856112132 |
| cloudbet | 14 | 14 | 0 | 200 https://www.cloudbet.com/en/sports/counter-strike/international-ta77c-pgl-bucharest/37007008<br>200 https://www.cloudbet.com/en/sports/counter-strike/international-ta77c-pgl-bucharest/37007026 |
| csgopositive | 73 | 1 | 1 | 403 https://csgopositive.com/ |
| duel | 59 | 51 | 1 | 200 https://duel.com/sports?bt-path=/counter-strike/counter-strike-2/firesports-last-chance-2026/galorys-procyon-2727220179825217555<br>200 https://duel.com/sports?bt-path=/counter-strike/counter-strike-2/cyberclash-season-2/fire-flux-private-2727276529750011904 |
| kalshi | 10 | 10 | 0 | 429 https://kalshi.com/markets/kxlolgame/kxlolgame-26oct301900g2hle<br>429 https://kalshi.com/markets/kxlolgame/kxlolgame-26oct301600lostl |
| pari | 95 | 95 | 0 | 200 https://pari.ru/sports/esports/category/esports/147613/69403807<br>200 https://pari.ru/sports/esports/category/esports/147613/69407363 |
| polymarket | 55 | 55 | 0 | 200 https://polymarket.com/event/cs2-ice-ast10-2026-10-29<br>200 https://polymarket.com/event/cs2-bb3-furia-2026-10-29 |
| riobet | 70 | 61 | 0 | 200 https://riobet.com/en/sport?bt-path=/counter-strike/counter-strike-2/cyberclash-season-2/fire-flux-private-2727276529750011904<br>200 https://riobet.com/en/sport?bt-path=/counter-strike/counter-strike-2/gamers-club-masters-vii/pain-gaming-nao-copulas-2727222231338987538 |
| roobet | 52 | 52 | 1 | 200 https://roobet.com/en/sports/counter-strike/counter-strike-2/cyberclash-season-2/fire-flux-private-2727276529750011904<br>200 https://roobet.com/en/sports/league-of-legends/league-of-legends/worlds-2026/hanwha-life-esports-g2-esports-2726633866856112132 |
| shuffle | 0 | 0 | 0 |  |
| stake | 10 | 10 | 0 | 403 https://stake.com/sports/counter-strike/international-3/pgl-masters-bucharest-2026-t2/1793271600000-mouz-aurora-gaming<br>403 https://stake.com/sports/counter-strike/international-3/pgl-masters-bucharest-2026-t2/1793282400000-betboom-team-furia-esports |
| winline | 72 | 72 | 0 | 200 https://winline.ru/stavki/sport/kibersport/dota-2/pr-universe/17036944<br>200 https://winline.ru/stavki/sport/kibersport/dota-2/pr-universe/17039159 |

## Что лежит в linkParts

### 1win

Событий: **32**, уникальных ссылок: **32**, generic: **0**.
Поля ссылки: match.slug + match.id.

Пример: **Karmine Corp - CTBC Flying Oyster** (lol, world-championship-2026)

```json
{
  "linkParts": {
    "matchSlug": "karmine-corp-vs-ctbc-flying-oyster",
    "eventId": 42160843,
    "sportSlug": "lol"
  },
  "eventId": "1win_42160843",
  "eventUrl": "https://1win.com/betting/match/sport/karmine-corp-vs-ctbc-flying-oyster-42160843",
  "startTime": "2026-10-29T20:00:00.000Z"
}
```

### 500casino

Событий: **60**, уникальных ссылок: **51**, generic: **1**.
Поля ссылки: sportSlug + categorySlug + tournamentSlug + eventSlug + eventId (BetBy).

Пример: **Fire Flux - Private** (counter-strike, CyberClash Season 2)

```json
{
  "linkParts": {
    "sportSlug": "counter-strike",
    "categorySlug": "counter-strike-2",
    "tournamentSlug": "cyberclash-season-2",
    "eventSlug": "fire-flux-private",
    "eventId": "2727276529750011904"
  },
  "eventId": "betby_500casino_2727276529750011904",
  "eventUrl": "https://500.casino/sports/counter-strike/counter-strike-2/cyberclash-season-2/fire-flux-private-2727276529750011904",
  "startTime": "2026-10-29T13:00:00.000Z"
}
```

### cloudbet

Событий: **14**, уникальных ссылок: **14**, generic: **0**.
Поля ссылки: sportKey + competitionKey + eventId.

Пример: **Aurora - MOUZ** (cs2, PGL Bucharest)

```json
{
  "linkParts": {
    "sportKey": "counter-strike",
    "competitionKey": "counter-strike-international-ta77c-pgl-bucharest",
    "eventId": 37007008
  },
  "eventId": "cloudbet_37007008",
  "eventUrl": "https://www.cloudbet.com/en/sports/counter-strike/international-ta77c-pgl-bucharest/37007008",
  "startTime": "2026-10-29T14:15:00.000Z"
}
```

### csgopositive

Событий: **73**, уникальных ссылок: **1**, generic: **1**.
Поля ссылки: eventId only — у сайта нет страницы события.

Пример: **Vitality - Natus Vincere** (csgo_event, PGL Bucharest)

```json
{
  "linkParts": {
    "eventId": "234012",
    "game": "cs2"
  },
  "eventId": "csgopositive_234012",
  "eventUrl": "https://csgopositive.com/",
  "startTime": "2026-10-29T13:18:51.000Z"
}
```

### duel

Событий: **59**, уникальных ссылок: **51**, generic: **1**.
Поля ссылки: sportSlug + categorySlug + tournamentSlug + eventSlug + eventId (BetBy, bt-path).

Пример: **Galorys - Procyon** (counter-strike, FiReSPORTS Last Chance 2026)

```json
{
  "linkParts": {
    "sportSlug": "counter-strike",
    "categorySlug": "counter-strike-2",
    "tournamentSlug": "firesports-last-chance-2026",
    "eventSlug": "galorys-procyon",
    "eventId": "2727220179825217555"
  },
  "eventId": "betby_duel_2727220179825217555",
  "eventUrl": "https://duel.com/sports?bt-path=/counter-strike/counter-strike-2/firesports-last-chance-2026/galorys-procyon-2727220179825217555",
  "startTime": "2026-10-29T19:30:00.000Z"
}
```

### kalshi

Событий: **10**, уникальных ссылок: **10**, generic: **0**.
Поля ссылки: series ticker + event ticker.

Пример: **G2 Esports vs. Hanwha Life Esports** (—, League of Legends)

```json
{
  "linkParts": null,
  "eventId": "KXLOLGAME-26OCT301900G2HLE",
  "eventUrl": "https://kalshi.com/markets/kxlolgame/kxlolgame-26oct301900g2hle",
  "startTime": "2026-10-30T23:00:00.000Z"
}
```

### pari

Событий: **95**, уникальных ссылок: **95**, generic: **0**.
Поля ссылки: sportAlias + categorySlug + tournamentId (event.sportId) + eventId.

Пример: **MOUZ - Aurora** (—, Counter-Strike. PGL Masters Bucharest. Playoffs. Bo3)

```json
{
  "linkParts": {
    "sportAlias": "esports",
    "categorySlug": "esports",
    "tournamentId": 147613,
    "eventId": 69403807
  },
  "eventId": "pari_69403807",
  "eventUrl": "https://pari.ru/sports/esports/category/esports/147613/69403807",
  "startTime": "2026-10-29T14:00:00.000Z"
}
```

### polymarket

Событий: **55**, уникальных ссылок: **55**, generic: **0**.
Поля ссылки: event slug.

Пример: **Inner Circle Esports vs Astralis** (—, CS2)

```json
{
  "linkParts": null,
  "eventId": "1274027",
  "eventUrl": "https://polymarket.com/event/cs2-ice-ast10-2026-10-29",
  "startTime": "2026-10-29 13:30:00+00"
}
```

### riobet

Событий: **70**, уникальных ссылок: **61**, generic: **0**.
Поля ссылки: sportSlug + categorySlug + tournamentSlug + eventSlug + eventId (BetBy, bt-path).

Пример: **Fire Flux - Private** (counter-strike, CyberClash Season 2)

```json
{
  "linkParts": {
    "sportSlug": "counter-strike",
    "categorySlug": "counter-strike-2",
    "tournamentSlug": "cyberclash-season-2",
    "eventSlug": "fire-flux-private",
    "eventId": "2727276529750011904"
  },
  "eventId": "betby_riobet_2727276529750011904",
  "eventUrl": "https://riobet.com/en/sport?bt-path=/counter-strike/counter-strike-2/cyberclash-season-2/fire-flux-private-2727276529750011904",
  "startTime": "2026-10-29T13:00:00.000Z"
}
```

### roobet

Событий: **52**, уникальных ссылок: **52**, generic: **1**.
Поля ссылки: sportSlug + categorySlug + tournamentSlug + eventSlug + eventId (BetBy).

Пример: **Fire Flux - Private** (counter-strike, CyberClash Season 2)

```json
{
  "linkParts": {
    "sportSlug": "counter-strike",
    "categorySlug": "counter-strike-2",
    "tournamentSlug": "cyberclash-season-2",
    "eventSlug": "fire-flux-private",
    "eventId": "2727276529750011904"
  },
  "eventId": "betby_roobet_2727276529750011904",
  "eventUrl": "https://roobet.com/en/sports/counter-strike/counter-strike-2/cyberclash-season-2/fire-flux-private-2727276529750011904",
  "startTime": "2026-10-29T13:00:00.000Z"
}
```

### shuffle

Сейчас нет esports-котировок. Поля: league path + fixture slug (футбол; esports не настроен).

### stake

Событий: **10**, уникальных ссылок: **10**, generic: **0**.
Поля ссылки: game + league + eventId.

Пример: **MOUZ - Aurora Gaming** (cs2, international-3 / pgl-masters-bucharest-2026-t2)

```json
{
  "linkParts": {
    "sportKey": "counter-strike",
    "league": "international-3 / pgl-masters-bucharest-2026-t2",
    "eventId": "1793271600000"
  },
  "eventId": "stake_1793271600000",
  "eventUrl": "https://stake.com/sports/counter-strike/international-3/pgl-masters-bucharest-2026-t2/1793271600000-mouz-aurora-gaming",
  "startTime": "2026-10-29T14:00:00.000Z"
}
```

### winline

Событий: **72**, уникальных ссылок: **72**, generic: **0**.
Поля ссылки: section ("game | league") + eventId.

Пример: **PARIVISION - TEAM YANDEX** (dota-2, —)

```json
{
  "linkParts": {
    "section": "DOTA 2 | PR Universe",
    "game": "dota-2",
    "eventId": "17036944"
  },
  "eventId": "winline_17036944",
  "eventUrl": "https://winline.ru/stavki/sport/kibersport/dota-2/pr-universe/17036944",
  "startTime": "2026-10-29T15:00:00.000Z"
}
```


## Исключения

- **CSGOPositive** — у сайта нет страницы события: `/event/<id>` и `/match/<id>` отдают 404. В metadata есть `csgoEventId`, но ссылка только на главную.
- **Shuffle** — киберспорт в адаптере не настроен (читаются только футбольные лиги); для футбола ссылка теперь `/sports/<league>/<fixture>`.
- **Stake / Winline** — ссылки проверяются в браузерном контуре; HTTP может ответить 403 (Kasada/SPA), это не признак неверного URL.
