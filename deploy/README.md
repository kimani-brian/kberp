# Production deployment reference

This is a production-shaped Compose setup for a single host. It terminates TLS
at Nginx, removes the development host ports, turns debug off, and keeps
`/metrics` behind an internal scraper. It is a reference you must adapt, not a
turn-key internet deployment: certificates, DNS, firewall rules, monitoring
alert routing and off-host backups are still your responsibility.

## Layout

| Path | Purpose |
|---|---|
| [`docker-compose.prod.yml`](docker-compose.prod.yml) | Overlay on the base Compose file: proxy, restart policies, no internal host ports |
| [`nginx/kberp.conf`](nginx/kberp.conf) | HTTPS server, redirects, WebSocket headers, login rate limit, `/metrics` block |
| [`nginx/proxy_headers.conf`](nginx/proxy_headers.conf) | Headers shared by the proxy locations |
| [`metrics/prometheus.yml`](metrics/prometheus.yml) | Internal scrape config using a token file |
| [`metrics/alerts.yml`](metrics/alerts.yml) | 5xx, p95 and outbox alerts matching the thresholds in the runbook |
| [`backup/archive-wal.sh`](backup/archive-wal.sh) | Dry-run-by-default WAL off-host copy using `rclone` |

## 1. Prepare the host

You need Docker Compose, a DNS name pointing at the host, and a TLS certificate
and key for that name. Only ports 80 and 443 should be reachable from outside;
PostgreSQL on 5433, Redis and the app on 8069 stay on the internal network.

```bash
cp .env.production.example .env.production
# Replace every REPLACE_ value with a unique, long random value.
chmod 600 .env.production
mkdir -p deploy/certs deploy/secrets
cp fullchain.pem privkey.pem deploy/certs/
chmod 600 deploy/certs/privkey.pem
```

Create the Prometheus token file with no trailing newline:

```bash
set -a; . ./.env.production; set +a
printf '%s' "$KB_METRICS_TOKEN" > deploy/secrets/kberp_metrics_token
chmod 600 deploy/secrets/kberp_metrics_token
```

Both `deploy/certs/` and `deploy/secrets/` are gitignored. Never commit them.

## 2. Validate and start

```bash
make prod-check         # rejects placeholders, default secrets and KB_DEBUG=1
make prod-up            # build and start db, redis, web, worker and proxy
make prod-init          # install schemas, XML metadata and reference data
curl -fsS https://erp.example.com/readyz
curl -fsS https://erp.example.com/health
```

`make prod-init` deliberately does not load demo data. A rehearsal environment
can use `kberp init --with-demo` through the same Compose command instead.
If a database was initially installed with demo data and must be tidied, use
the marker-based cleanup after taking a verified backup:

```bash
docker compose --env-file .env.production -f docker-compose.yml \
  -f deploy/docker-compose.prod.yml exec -T web kberp clean-demo
# add --yes to actually delete
```

It deletes only rows carrying exact demo markers: known partner names,
`PLT-001`/`SRV-001`/`TAPE-001`, the `DEMO-*` references and the seeded bank
account, agreement and asset. User-created records are left alone. A production
database should be installed with plain `kberp init` rather than cleaned after
the fact.

Check the running build hash before signing off:

```bash
make build-id
curl -fsS https://erp.example.com/readyz | python -c 'import json,sys; print(json.load(sys.stdin)["build_id"])'
```

Both values must match. The top-bar stamp is hidden when `KB_DEBUG=0`, so the
API is the source of truth in production.

## 3. Metrics

Prometheus is an optional Compose profile. It scrapes `web:8069/metrics` over
the internal network and binds its UI to `127.0.0.1:9090` only.

```bash
make prod-metrics
```

The supplied rules alert on:

- a 5xx rate above 1% for five minutes
- p95 latency above 800 ms for five minutes
- more than 500 pending outbox events for ten minutes
- any failed outbox event for ten minutes

Point your own Alertmanager at the rules or copy them into your monitoring
system. Do not publish `/metrics` through Nginx; the proxy returns 404 for it.

## 4. Backups

The base Compose file archives WAL every 60 seconds into a local volume. That
bounds loss on the host but is not a disaster-recovery copy. Ship it off-host:

```bash
KB_WAL_SOURCE=/var/lib/docker/volumes/kberp_wal-archive/_data \
KB_WAL_TARGET=remote:kberp/wal \
./deploy/backup/archive-wal.sh          # dry run
./deploy/backup/archive-wal.sh --apply  # actual copy
```

`rclone` must already have a configured remote on a different failure domain.
Take the daily logical dump described in [`docs/runbook.md`](../docs/runbook.md),
keep 14 daily and 2 monthly copies, and rehearse a restore from the remote
before relying on it. [`docs/rollback.md`](../docs/rollback.md) has the
point-in-time recovery and reconciliation steps.

## 5. Before go-live

- Run `make check` and `kberp check all` against the deployed version.
- Rotate every `REPLACE_` value, confirm `KB_DEBUG=0`, and confirm the metrics
  endpoint rejects unauthenticated requests.
- Run `make smoke-all` against the staging URL.
- Fill the browser matrix in [`docs/browser-matrix.md`](../docs/browser-matrix.md).
- Review dependencies:

  ```bash
  cd client && npm audit --audit-level=high
  python -m pip_audit --disable-pip   # install pip-audit first
  ```

- Complete the human gates in [`docs/cutover.md`](../docs/cutover.md).
  A green build does not replace the penetration test or UAT signatures.

## 6. Limitations

- The Werkzeug development server is still the process behind the proxy.
  Put a WSGI server in front of it, or extend the image, before heavy load.
- Images are built from the current checkout. Pin by digest once you have a
  release tag you trust.
- `.env.production` is read by Compose; a real secret manager should inject
  these values at deploy time.
- A single host means no application high availability. The backup and
  rollback documents assume you can restore onto a prepared host.
