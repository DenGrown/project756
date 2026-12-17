# Запуск Project756

## Требования

- Windows 10/11;
- Node.js 22.5+ (рекомендуется 24.x);
- Git;
- Chromium для Playwright.

```powershell
npm ci
npx playwright install chromium
copy .env.example .env.local.cmd
```

## Команды

| Команда | Назначение |
|---|---|
| `npm run typecheck` | Проверка TypeScript |
| `npm test` | Тесты backend |
| `npm run build` | Сборка backend и frontend |
| `npm run dev:backend` | API на `127.0.0.1:4000` |
| `npm run dev:frontend` | UI на `127.0.0.1:5173` |
| `start.cmd` | Запуск backend и frontend |
| `stop.cmd` | Остановка процессов проекта |
| `status.cmd` | Статус API/источников |
| `admin.cmd` | Локальная админка на `127.0.0.1:4001` |

Админка `4001` доступна только локально. Не публикуйте её через туннель.

## Переменные окружения

Основные параметры находятся в `start.cmd`, пример — в `.env.example`.

| Переменная | Назначение |
|---|---|
| `ENABLED_SPORTS` | Дисциплины сбора; по умолчанию `esports` |
| `ENABLED_SOURCES` | Список источников |
| `COLLECTOR_MODE` | `hub` — API управляет воркерами |
| `LIVE_SUPERVISOR_ENABLED` | Включает live-воркеры |
| `LIVE_REFRESH_MS` | Целевой интервал live-цикла |
| `SCRAPE_LIVE_<SOURCE>` | Включение live для отдельной площадки |
| `SOURCE_PROXY_<SOURCE>` | Прокси для источника |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Telegram-уведомления |

Секреты храните в `.env.local.cmd`, этот файл не коммитится.

## Логи

- `logs/backend.log`
- `logs/frontend.log`

Если порт `4000` занят, сначала выполните `stop.cmd`.

## Live и свежесть

Live-контур отделён от prematch:

- prematch и live используют разные снимки;
- устаревшие live-котировки не попадают в публичную ленту;
- если источник не отдаёт live-рынки, он остаётся prematch-источником;
- статус live зависит от фактического состояния события, а не только от времени старта.

Подробности по источникам: [SOURCES.md](SOURCES.md), [COLLECTORS.md](COLLECTORS.md).
