# Security Policy

## Reporting a vulnerability

Do not open a public issue for vulnerabilities or accidentally committed secrets.

Use GitHub Security Advisories in the repository or contact the repository owner privately.
Include:

- affected version or commit;
- reproduction steps;
- expected and actual behavior;
- impact;
- suggested fix, if available.

## Secrets

The repository must not contain:

- Telegram bot tokens or chat IDs;
- proxy credentials;
- admin passwords or machine tokens;
- cookies or browser profiles;
- SQLite databases;
- private keys or Cloudflare tunnel credentials.

Keep local values in `.env.local.cmd`, excluded by `.gitignore`.

If a secret was exposed, rotate it immediately. Removing a file from the latest commit does not remove it from the full Git history; rewrite history or create a clean repository if needed.
