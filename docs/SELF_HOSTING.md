# Self-hosting Merdienz

This guide runs Merdienz on a machine you control with Docker Compose. It is the supported self-hosted path. The `selfhosted` tier has no plan limits.

## What you need

- A Linux host with Docker Engine and the Compose plugin. About 1 vCPU and 1 GB of RAM is enough for small installs.
- A domain name pointing at the host, if people will reach the dashboard over the internet.
- A reverse proxy that terminates TLS (for example nginx, Caddy, or Traefik) on the same host.

## 1. Get the code and create `.env`

```bash
git clone <repository-url> merdienz
cd merdienz
cp .env.example .env
chmod 600 .env
```

Edit `.env`. A minimal self-hosted file looks like this (generate your own values; never reuse these placeholders):

```bash
POSTGRES_PASSWORD=change-me-to-a-long-random-value
# Required by the self-hosted app even if you do not run the optional second probe (32 bytes or more).
# PROBE_B_HMAC_SECRET is not needed; the optional probe-b container reuses PROBE_B_SECRET.
PROBE_B_SECRET=change-me-to-a-different-long-random-value
COOKIE_SECRET=change-me-to-a-third-long-random-value
# The https:// origin people will type, once TLS is in front.
PUBLIC_URL=https://status.example.com
# Mail stays off until you configure a transport.
MAIL_TRANSPORT=none
```

One way to make random values: `openssl rand -hex 32`.

Compose sets `MERDIENZ_MODE=selfhosted` for you. Do not commit `.env`.

## 2. Start the stack

```bash
docker compose up --build -d
docker compose ps
curl -fsS http://127.0.0.1:4840/health
```

The app port is published on loopback only (`127.0.0.1:4840`). Postgres stays on an internal Compose network and is not published.

## 3. Create the first account

There is no default administrator and no default password. On first start the app writes a one-time setup token to a mode `0600` file inside the container and logs only the file path:

```bash
docker compose logs app | grep -i setup
docker compose exec app cat <path-from-the-log>
```

Submit the token with your email and a password (12 characters or more) at `https://<your-domain>/setup`, or:

```bash
curl -s -H 'content-type: application/json' \
  -d '{"token":"<setup-token>","email":"you@example.com","password":"choose-a-long-password"}' \
  http://127.0.0.1:4840/setup
```

The response includes an API key, shown once.

## 4. Put TLS in front

Point the reverse proxy at `http://127.0.0.1:4840` and terminate TLS there. A minimal nginx server block:

```nginx
server {
  listen 443 ssl http2;
  server_name status.example.com;
  ssl_certificate     /etc/ssl/status.example.com/fullchain.pem;
  ssl_certificate_key /etc/ssl/status.example.com/privkey.pem;
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  location / {
    proxy_pass http://127.0.0.1:4840;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
  }
}
```

Set `PUBLIC_URL` to that origin and restart with `docker compose up -d`. If the proxy must run on another host, change the published port in `docker-compose.yml` deliberately and restrict who can reach it.

## Optional settings

| Variable | Default | Purpose |
|---|---|---|
| `ALLOW_PRIVATE_TARGETS` | off | Set to exactly `true` to monitor loopback or private-network URLs. |
| `MAIL_TRANSPORT` | `none` | `smtp` sends alert email; see the README for SMTP settings, and [Authenticated SMTP](#authenticated-smtp) below when the relay needs a login. |
| `MAIL_FROM` | unset (`alerts@localhost` in Compose) | Required when `MAIL_TRANSPORT=smtp`. Set it to an address on a domain you have authorized with your SMTP provider. Compose already sets `MERDIENZ_MODE=selfhosted`. The Compose default `alerts@localhost` is valid for local smtp, but use a real domain for mail that leaves the host. SPF, DKIM, and DMARC are configured at your mail provider; the app does not sign DKIM. |
| `DOMAIN_EXPIRY_LOOKUP` | `off` | `rdap` turns on domain registration expiry checks. |
| `SEO_CHECKS` | `on` | `off` turns off the daily basic SEO checks. |
| `HEARTBEAT_URL` | unset | A URL Merdienz pings after each cycle, so an outside watcher notices if it stops. |

### Authenticated SMTP

The app does not read an `SMTP_PASS` variable. When `SMTP_USER` is set, it reads the SMTP password only from the file named by `MERDIENZ_SMTP_PASSWORD_FILE` (inside the container this defaults to `/run/secrets/smtp-password`). Mount that file with the optional override `docker-compose.smtp.yml`:

```bash
mkdir -p secrets
printf '%s' 'your-smtp-password' > secrets/smtp-password
chmod 600 secrets/smtp-password
sudo chown 1000:1000 secrets/smtp-password   # only if your user is not uid 1000
```

In `.env`:

```bash
MAIL_TRANSPORT=smtp
MAIL_FROM=alerts@example.com
SMTP_HOST=smtp.example.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=alerts@example.com
# Optional host path of the password file (default ./secrets/smtp-password)
# SMTP_PASSWORD_FILE=./secrets/smtp-password
```

Then start with both files:

```bash
docker compose -f docker-compose.yml -f docker-compose.smtp.yml up --build -d
```

### Optional second probe

The optional `probe-b` Compose profile runs a second probe for two-location confirmation. It needs `./tls/cert.pem`, `./tls/key.pem`, and a certificate pin. Secrets:

- `PROBE_B_SECRET` (32 bytes or more) is already in `.env`, because the self-hosted app requires it even without probe B.
- `PROBE_B_HMAC_SECRET` is optional. Leave it unset and the `probe-b` container reuses `PROBE_B_SECRET`; if you set it, it must be exactly the same value.
- Set `PROBE_B_URL=https://172.28.0.10:7801/internal/probe` and `PROBE_B_SPKI_SHA256`, then run `docker compose --profile probe-b up --build -d`.

See the README for the certificate pin.

## Upgrades and backups

- Upgrade: `git pull`, then `docker compose up --build -d`. Migrations run at start.
- Back up the Postgres volume regularly, for example with `docker compose exec postgres pg_dump -U merdienz merdienz > backup.sql`, and keep backups somewhere other than the host. Treat backups and `.env` as secrets.

## Security notes

- Keep the host patched and the Compose images up to date.
- Do not expose port 4840 or Postgres directly to the internet.
- Report vulnerabilities privately; see [SECURITY.md](../SECURITY.md).
