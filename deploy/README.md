# Project756 — production deployment

Дата: 2026-11-03.

## Схема

```text
https://756arb.xyz
  → Cloudflare (TLS, DNS)
  → named tunnel project756
  → Caddy 127.0.0.1:8080
  → C:\Project756\packages\frontend\dist
  → /api/* → Fastify 127.0.0.1:4000
```

Админка `127.0.0.1:4001` в туннель не входит. Порты 4000, 4001, 5173 и 8080
слушают только loopback.

## Службы Windows

| Служба | Назначение | Запуск |
|---|---|---|
| `Project756Caddy` | статика `dist` и reverse proxy `/api` | автоматически |
| `Cloudflared` | именованный туннель `project756` | автоматически, после Caddy |

Обе службы работают от `LocalSystem`; настроен перезапуск при сбое.
Управление требует прав администратора:

```powershell
Get-Service Project756Caddy,Cloudflared
Restart-Service Project756Caddy
Restart-Service Cloudflared
```

## Файлы

- `deploy/Caddyfile` — Caddy: loopback `:8080`, статика, `/api`, HTTP→HTTPS,
  HSTS. Access-логи намеренно отключены, чтобы не писать заголовки и cookies.
- `deploy/cloudflared.yml` — ingress `756arb.xyz` → `http://127.0.0.1:8080`.
- `deploy/install-services.ps1` — идемпотентная установка/переустановка служб
  (запускать elevated PowerShell).
- `C:\Windows\System32\config\systemprofile\.cloudflared\` — рабочая копия
  конфигурации и credentials для службы `Cloudflared`.
- `C:\ProgramData\Project756\bin\` — бинарники Caddy и cloudflared для служб.

Туннель: `project756`, ID `c8f9c07f-a080-440e-9449-85c5fe2371bd`.
DNS-маршрут: `756arb.xyz` → `<tunnel-id>.cfargotunnel.com` (proxied).

## Production auth

В `.env.local.cmd` добавлены:

```text
AUTH_COOKIE_SECURE=true
CORS_ORIGIN=https://756arb.xyz
```

Поэтому вход через публичный HTTPS ставит cookie с `Secure; HttpOnly; SameSite=Lax`.
Локальный вход через `http://127.0.0.1:5173` после этого не работает: браузер
не отправляет Secure-cookie по HTTP. Для входа используйте `https://756arb.xyz`.
Локальная админка `http://127.0.0.1:4001` использует отдельную non-Secure cookie
и продолжает работать.

## Backend/frontend

Caddy и туннель запускаются автоматически. Backend и Vite dev по-прежнему
запускаются через `start.cmd`; после перезагрузки ПК их нужно поднять снова.
Для работы браузерных источников backend должен работать в пользовательской
сессии, а не в Session 0 службы.

```bat
cd /d C:\Project756
start.cmd
```

## Эксплуатация

- Проверка: `https://756arb.xyz/api/health`; без входа `/api/arbitrage` → 401.
- `status.cmd` использует локальный `admin-token.txt`; токен перевыпущен
  2026-11-03 и старый больше недействителен.
- `initial-admin-password.txt` содержит устаревший начальный пароль. Пароль
  администратора уже изменён вручную; файл можно удалить.
- `config/referrals.json` пока пуст — на onboarding отображается
  «ссылка не настроена».
- Домен зарегистрирован до **2027-11-02**. Автопродление нужно проверить/включить
  в панели NameSilo: через RDAP этот параметр не виден.

## Известные ограничения источников

- `Stake` — degraded: страница не отдаёт prematch-строки, вероятен релогин
  или изменение антибот-защиты.
- `Shuffle` — не опрашивается (нет подходящей киберспортивной линии).
- `Pinnacle`, `VBet` — не подключены по условиям проекта.
- `Gamdom` — удалён из проекта 08.11.2026.
