# Deployment

Пример публикации Project756 на Windows-машине через Caddy и Cloudflare Tunnel.

## Схема

```text
https://<DOMAIN>
  → Cloudflare
  → named Cloudflare Tunnel
  → Caddy 127.0.0.1:8080
  → frontend dist + /api/* → Fastify 127.0.0.1:4000
```

Локальная админка `127.0.0.1:4001` в туннель не входит.

## Caddy

Файл `Caddyfile` содержит пример статики и reverse proxy:

```caddyfile
http://:8080 {
    bind 127.0.0.1
    root * C:/Project756/packages/frontend/dist
    try_files {path} /index.html
    file_server
}
```

Перед использованием поправьте путь к `dist` и настройки заголовков под свою среду.

## Cloudflare Tunnel

1. Создайте named tunnel в Cloudflare.
2. Установите `cloudflared`.
3. Скопируйте `cloudflared.example.yml` в локальный конфиг и подставьте:
   - `<TUNNEL_UUID>`;
   - путь к credentials JSON;
   - `<DOMAIN>`.
4. Направьте туннель на `http://127.0.0.1:8080`.
5. Настройте DNS-маршрут в Cloudflare.

Файл credentials и tunnel ID не коммитьте в репозиторий.

## Переменные production

```text
AUTH_COOKIE_SECURE=true
CORS_ORIGIN=https://<DOMAIN>
```

Если `AUTH_COOKIE_SECURE=true`, вход через локальный HTTP может не работать — используйте HTTPS-домен.

## Проверка

- `https://<DOMAIN>/api/health` → 200;
- `https://<DOMAIN>/api/arbitrage` без входа → 401;
- порты `4000`, `4001`, `5173`, `8080` слушают только loopback;
- админка `4001` недоступна из интернета.
