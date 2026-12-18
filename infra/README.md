# Production deployment (AWS EC2 + Podman Compose + GHCR)

This directory contains the public demo deployment path:

```text
browser / Android / POS
        |
        v
https://tokojojo-demo.hasino.dev
        |
        v
Cloudflare Tunnel (outbound-only cloudflared container)
        |
        v
caddy (web image: SPA + /graphql + /auth/nonce proxy)
        |
        v
api (API image) ---> postgres (private data network)
```

The demo is public (no Cloudflare Access gate). The web dashboard, Android
app, and Tauri POS all use the same hostname and `/graphql` endpoint. Native
clients also need `GET /auth/nonce` on that hostname for signed requests; Caddy
must proxy both paths to the API so the SPA fallback never answers them with
`index.html`. The current `compose.prod.example.yaml` is the deployment
template; Caddyfile and
SPA assets are baked into the web image. Caddy and the API publish no host
ports. Secret values live only in external Podman secrets. This repository
provides the images, CI publishing, and runbook; provisioning EC2, Cloudflare
Tunnel/zone settings, Podman secrets, seeded-credential rotation, and Android
signing secrets remains manual operator work.

## Versions and constraints

- Images: `docker.io/library/node:26.13.1-trixie-slim`,
  `docker.io/library/caddy:2.11.9-alpine`, `docker.io/library/postgres:19`,
  `docker.io/cloudflare/cloudflared:2026.12.1`. Pin immutable tags/digests in
  production deployments.
- API/web images are built and pushed by `.github/workflows/ci.yml` to public
  GHCR packages:
  - `ghcr.io/izayoilv/tokojojo-pos-demo-api`
  - `ghcr.io/izayoilv/tokojojo-pos-demo-web`
    Tags are `latest` and `sha-<7-char-commit>`; use the immutable tag/digest for
    rollback.
- Podman Compose **1.6.0** does not implement Compose `configs:`. The Caddyfile
  is therefore versioned in `infra/Caddyfile` and baked into the web image;
  non-secret runtime settings are Compose environment values from `.env`.
- Four external Podman secrets are required:
  `postgres_password`, `password_pepper`, `paseto_active_private_key`,
  `cloudflare_tunnel_token`. Never put them in `.env`, the repository, or image
  layers.
- Default private subnets (`10.200.10.0/24` edge, `10.200.11.0/24` app,
  `10.200.12.0/24` data) deliberately avoid the AWS default VPC `172.31.0.0/16`.
- `SITE_ADDRESS` is `http://tokojojo-demo.hasino.dev` because Cloudflare
  terminates TLS; `TRUSTED_PROXY_CIDRS` defaults to the edge subnet and
  `TRUSTED_PROXIES` defaults to the app subnet.

## 1. EC2 sizing and cost assumptions

- Instance: **`t3.small`** (2 burstable vCPU, 2 GiB RAM, x86_64).
  `t3.micro` (1 GiB) is tight for PostgreSQL 19 + Node API + Caddy + cloudflared
  - Podman overhead; use it only with swap and expect OOM risk.
- Root disk: **20 GB gp3** EBS (image layers, logs, Postgres data, and backup
  dumps). Do not use instance-store disks.
- OS: **Debian 13 (trixie) amd64** official Debian cloud AMI (choose the current
  official image in the AWS console/Marketplace; verify publisher/owner is
  Debian, not a third-party remix).
- Network: public IPv4 for simple outbound access to GHCR and Cloudflare (an
  Elastic IP is optional). Security group inbound: **SSH (22) from your admin IP
  only**; no 80/443 inbound. Outbound: HTTPS (443), cloudflared (7844 TCP/UDP),
  and DNS.
- Region: `ap-southeast-1` (Singapore) is a sensible default for Batam latency.
- Rough cost assumptions: check current AWS pricing for your region. The
  instance is normally billed hourly plus 20 GB gp3 plus public IPv4; the four
  containers are small enough for `t3.small`. GHCR public packages are free
  under GitHub Packages billing (public packages free; container storage and
  bandwidth currently free), and Cloudflare Tunnel is free.

Provision from the AWS console or CLI using the current official Debian 13
amd64 cloud AMI; do not hardcode a stale AMI ID. Attach a key pair or cloud-init
SSH key and assign a public IPv4.

## 2. Host setup (as root)

```bash
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  podman catatonit netavark aardvark-dns nftables dbus-user-session passt \
  uidmap python3 python3-venv python3-pip openssl ca-certificates

sudo useradd --create-home --shell /bin/bash --user-group deploy
sudo loginctl enable-linger deploy
sudo install -d -o deploy -g deploy -m 755 /opt/tokojojo
sudo install -d -o deploy -g deploy -m 700 /var/backups/tokojojo

sudo python3 -m venv /opt/podman-compose-venv
sudo /opt/podman-compose-venv/bin/pip install --disable-pip-version-check \
  podman-compose==1.6.0
sudo ln -sf /opt/podman-compose-venv/bin/podman-compose /usr/local/bin/podman-compose

podman --version
podman-compose --version   # must report 1.6.0
```

Debian trixie's apt `podman-compose` is 1.3.0; the venv keeps the deployment on
1.6.0 to match CI. All container commands below run as the `deploy` user
(rootless Podman store and secrets).

## 3. Deploy files and Podman secrets

From the admin workstation at the repository root, upload the deployment files
to `/tmp` on the instance (replace `ADMIN_USER` with the Debian cloud-image SSH
user, usually `admin`, and `EC2_HOST` with the instance public IP or DNS):

```bash
scp infra/compose.prod.example.yaml \
  infra/ec2/env.production.example \
  infra/ec2/tokojojo-compose.service.example \
  infra/scripts/backup-postgres.sh \
  infra/ec2/tokojojo-backup.service.example \
  infra/ec2/tokojojo-backup.timer.example \
  "$ADMIN_USER@$EC2_HOST:/tmp/"
```

On the EC2 host as the admin user, install them for `deploy`:

```bash
sudo install -o deploy -g deploy -m 600 /tmp/compose.prod.example.yaml /opt/tokojojo/compose.yaml
sudo install -o deploy -g deploy -m 600 /tmp/env.production.example /opt/tokojojo/.env
sudo install -o deploy -g deploy -m 644 /tmp/tokojojo-compose.service.example /opt/tokojojo/tokojojo-compose.service
sudo install -o deploy -g deploy -m 644 /tmp/tokojojo-backup.service.example /opt/tokojojo/tokojojo-backup.service
sudo install -o deploy -g deploy -m 644 /tmp/tokojojo-backup.timer.example /opt/tokojojo/tokojojo-backup.timer
sudo install -o deploy -g deploy -m 755 /tmp/backup-postgres.sh /opt/tokojojo/backup-postgres.sh
rm -f /tmp/compose.prod.example.yaml /tmp/env.production.example \
  /tmp/tokojojo-compose.service.example /tmp/backup-postgres.sh \
  /tmp/tokojojo-backup.service.example /tmp/tokojojo-backup.timer.example
sudo -iu deploy
```

The non-secret `/opt/tokojojo/.env` starts from `infra/ec2/env.production.example`.
Set `PASETO_ACTIVE_KID`, `PASETO_ACTIVE_PUBLIC_KEY`, and image tags there; leave
all secrets out of it. Create the Podman secrets as the `deploy` user:

```bash
umask 077
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

openssl rand -hex 32 > "$tmp/postgres_password"
openssl rand -hex 32 > "$tmp/password_pepper"

openssl genpkey -algorithm ED25519 -out "$tmp/paseto.pem"
openssl pkey -in "$tmp/paseto.pem" -outform DER \
  | tail -c 32 | base64 -w0 | tr '+/' '-_' | tr -d '=' \
  > "$tmp/paseto_active_private_key"
openssl pkey -in "$tmp/paseto.pem" -pubout -outform DER \
  | tail -c 32 | base64 -w0 | tr '+/' '-_' | tr -d '=' \
  > "$tmp/paseto_public"
sed -i "s|^PASETO_ACTIVE_PUBLIC_KEY=.*|PASETO_ACTIVE_PUBLIC_KEY=$(cat "$tmp/paseto_public")|" \
  /opt/tokojojo/.env

# Read the tunnel token from the Cloudflare dashboard (remotely managed tunnel)
vi "$tmp/cloudflare_tunnel_token"

podman secret create --replace postgres_password "$tmp/postgres_password"
podman secret create --replace password_pepper "$tmp/password_pepper"
podman secret create --replace paseto_active_private_key "$tmp/paseto_active_private_key"
podman secret create --replace cloudflare_tunnel_token "$tmp/cloudflare_tunnel_token"
```

Secrets are mounted at `/run/secrets/<name>` and read by the containers; the API
entrypoint derives `DATABASE_URL` from `postgres_password`, `POSTGRES_USER`, and
`POSTGRES_DB`. Generate hex secrets so the URL needs no extra escaping.

## 4. Cloudflare Tunnel (demo hostname)

In the Cloudflare dashboard for `hasino.dev`:

1. Create a remotely managed tunnel and copy its token to the Podman secret
   above (never into `.env` or a command argument).
2. Add a public hostname `tokojojo-demo.hasino.dev` routed to
   `http://caddy:80`.
3. Leave Cloudflare Access disabled for this public demo. Do not enable caching
   or header transforms on `/graphql` or `/auth/nonce`; preserve `Host`,
   `Origin`, `Cookie`, `Set-Cookie`, and `X-CSRF-Token`.
4. Do not publish Caddy ports on the host; Cloudflare Tunnel is the only ingress.

`cloudflared` reads `TUNNEL_TOKEN_FILE=/run/secrets/cloudflare_tunnel_token` and
connects outbound to Cloudflare.

## 5. First start, migrations, and seed

```bash
cd /opt/tokojojo
podman-compose --env-file .env -f compose.yaml pull
podman-compose --env-file .env -f compose.yaml up -d postgres
# wait for postgres healthy, then run the one-off migration through the API image
podman-compose --env-file .env -f compose.yaml run --rm api \
  ./node_modules/.bin/drizzle-kit migrate
# Demo seed only; production seed refuses without SEED_ALLOW=1
podman-compose --env-file .env -f compose.yaml run --rm -e SEED_ALLOW=1 api \
  node --import tsx src/db/seed.ts
podman-compose --env-file .env -f compose.yaml up -d
```

Rotate the seeded accounts immediately after seeding and before sharing the
public URL. Once the stack and tunnel are up, log in at
`https://tokojojo-demo.hasino.dev` as `owner` / `tokojojo_dev` (the seed
password), open Users, and use the reset-password action for `admin`, `kasir`,
`gudang`, and finally `owner` (resetting `owner` revokes the current session;
log in again with the temporary owner password). Save the one-time temporary
passwords in a password manager. Never reuse `.env.example` development
passwords or pepper in this deployment.

Install the example systemd user unit so the stack starts on boot after the
`deploy` user's linger session is active. If the shell does not set
`XDG_RUNTIME_DIR`, export `XDG_RUNTIME_DIR="/run/user/$(id -u)"` before the
`systemctl --user` commands:

```bash
mkdir -p ~/.config/systemd/user
cp /opt/tokojojo/tokojojo-compose.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now tokojojo-compose.service
```

Check status:

```bash
systemctl --user status tokojojo-compose.service --no-pager
podman-compose --env-file /opt/tokojojo/.env -f /opt/tokojojo/compose.yaml ps
```

## 6. Verification

```bash
# Internal health through Caddy without exposing host ports
container="$(podman ps --filter label=com.docker.compose.service=caddy --format '{{.Names}}' | head -1)"
podman exec "$container" wget -qO- --header='Host: tokojojo-demo.hasino.dev' \
  http://127.0.0.1/healthz

# Public checks once the tunnel route is active
curl -fsS https://tokojojo-demo.hasino.dev/ | grep -q '<div id="root">'
curl -sS -o /dev/null -w '%{http_code}\n' https://tokojojo-demo.hasino.dev/assets/missing.js  # expect 404
# Native nonce endpoint must return API JSON, never the SPA index.html
curl -sS -D - -o /dev/null \
  -H 'X-Device-Id: 00000000-0000-4000-8000-000000000000' \
  -H 'X-Device-Key-Id: check' \
  https://tokojojo-demo.hasino.dev/auth/nonce | grep -qi '^content-type: application/json'

# Web login + CSRF mutation
curl -i -c /tmp/tokojojo.cookies \
  -H 'Content-Type: application/json' \
  -H 'X-Client-Platform: WEB' \
  --data '{"query":"mutation { login(input: { username: \"owner\", password: \"<rotated-password>\" }) { user { id username } } }"}' \
  https://tokojojo-demo.hasino.dev/graphql
CSRF=$(awk '$6 == "__Host-tokojojo_csrf" { print $7 }' /tmp/tokojojo.cookies)
curl -i -b /tmp/tokojojo.cookies \
  -H 'Content-Type: application/json' \
  -H "X-CSRF-Token: $CSRF" \
  --data '{"query":"mutation { logout }"}' \
  https://tokojojo-demo.hasino.dev/graphql
```

Verify native clients against the same host:

- **Android**: download the latest signed `tokojojo-android-*.apk` workflow
  artifact (or `v*` Release asset); the APK is built with
  `https://tokojojo-demo.hasino.dev`. Enroll the device in the app, then
  approve it as OWNER/ADMIN in the web dashboard. If signing secrets are not
  configured, the `android-artifact` job skips the APK with a warning; tag
  builds fail without signing secrets. See `apps/android/README.md`.
- **POS**: download a `v*` Release bundle or build/install the `.deb`/AppImage.
  Create a `CREDENTIALS_DIRECTORY` with `tokojojo-device-pepper` (32 random
  bytes) and `tokojojo-config`:

  ```json
  { "api_base_url": "https://tokojojo-demo.hasino.dev/graphql" }
  ```

  Run the POS with `CREDENTIALS_DIRECTORY` pointing at that directory (or pass
  the files as systemd credentials for the kiosk). The POS release build does
  not bake an API URL into the binary.

Before creating a `v*` tag, align the Android `versionCode`/`versionName` and
the POS Tauri/Cargo/package versions with the release version; tag runs attach
the built artifacts to the GitHub Release for that tag.

Also confirm the API proxy keeps the real client IP by checking the sessions
rate-limit/audit behavior; `TRUSTED_PROXY_CIDRS` must match the edge subnet and
`TRUSTED_PROXIES` must include the app subnet. For a production edge hardening,
remove the optional public `/healthz` Caddy route if you do not want it public.

### One-time Android signing setup (admin workstation)

Signed demo APKs are produced by the `android-artifact` CI job from four
repository secrets. Generate the upload keystore once on an admin workstation
and keep the keystore and passwords backed up offline; never commit them:

```bash
keytool -genkeypair -v -keystore release.jks -alias tokojojo-demo \
  -keyalg RSA -keysize 4096 -validity 10000
keytool -list -v -keystore release.jks -alias tokojojo-demo

base64 -w0 release.jks | gh secret set ANDROID_KEYSTORE_BASE64 \
  -R izayoilv/tokojojo-cloud-pos-demo
gh secret set ANDROID_KEYSTORE_PASSWORD -R izayoilv/tokojojo-cloud-pos-demo
gh secret set ANDROID_KEY_ALIAS -R izayoilv/tokojojo-cloud-pos-demo \
  --body 'tokojojo-demo'
gh secret set ANDROID_KEY_PASSWORD -R izayoilv/tokojojo-cloud-pos-demo
```

The two `gh secret set` commands without `--body` prompt for the value so it
does not enter shell history. Use the same password for the keystore and key,
or set them separately as prompted. On macOS use
`base64 -i release.jks | tr -d '\n' | gh secret set ANDROID_KEYSTORE_BASE64 -R ...`.

## 7. Daily backup, restore, and demo reset

The backup script and unit files are already installed under `/opt/tokojojo/`
from section 3. As the `deploy` user, install the units into the user systemd
directory and enable the timer:

```bash
mkdir -p ~/.config/systemd/user
install -m 644 /opt/tokojojo/tokojojo-backup.service \
  ~/.config/systemd/user/tokojojo-backup.service
install -m 644 /opt/tokojojo/tokojojo-backup.timer \
  ~/.config/systemd/user/tokojojo-backup.timer
systemctl --user daemon-reload
systemctl --user enable --now tokojojo-backup.timer
systemctl --user list-timers tokojojo-backup.timer --no-pager
```

The timer runs daily at `02:30` UTC with `Persistent=true`. To run it manually:
`systemctl --user start tokojojo-backup.service`. The script writes compressed
`pg_dump` files to `/var/backups/tokojojo`, keeps 7 days by default, and never
prints secrets. For a cron alternative, run
`/opt/tokojojo/backup-postgres.sh` as `deploy` at `30 2 * * *`.

Take a backup before resetting the demo or before the demo starts, and copy
the latest dump off-host:

```bash
cd /opt/tokojojo
systemctl --user start tokojojo-backup.service
# Or run the script directly:
/opt/tokojojo/backup-postgres.sh
ls -lh /var/backups/tokojojo/
```

Restore procedure (stop API first so no writes occur during restore):

```bash
cd /opt/tokojojo
podman-compose --env-file .env -f compose.yaml stop api
podman-compose --env-file .env -f compose.yaml exec -T postgres \
  pg_restore -U tokojojo -d tokojojo --clean --if-exists --no-owner \
  < /var/backups/tokojojo/tokojojo-<timestamp>.dump
podman-compose --env-file .env -f compose.yaml up -d api
```

For stronger durability, snapshot the EBS volume and copy dumps off-host (S3
or another server) — off-host backup is a follow-up production need, not built
in here.

### Reset data demo

Reset is destructive and only for the disposable demo database. It stops the
API, drops the whole database (sales, returns, devices, sessions, custom users,
products, categories, customers, and ledger rows), recreates it empty, runs
migrations, and seeds fresh demo data. Back up first if any existing data must
be kept.

```bash
cd /opt/tokojojo
podman-compose --env-file .env -f compose.yaml stop api
podman-compose --env-file .env -f compose.yaml exec -T postgres \
  psql -U tokojojo -d postgres -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE IF EXISTS tokojojo WITH (FORCE);' \
  -c 'CREATE DATABASE tokojojo OWNER tokojojo;'
podman-compose --env-file .env -f compose.yaml run --rm api \
  ./node_modules/.bin/drizzle-kit migrate
podman-compose --env-file .env -f compose.yaml run --rm -e SEED_ALLOW=1 api \
  node --import tsx src/db/seed.ts
podman-compose --env-file .env -f compose.yaml up -d
```

Verify the reset with the freshly seeded `owner` / `tokojojo_dev` account,
product count `6`, and non-zero stock value:

```bash
BASE_URL=https://tokojojo-demo.hasino.dev
rm -f /tmp/tokojojo-reset.cookies
curl -fsS -c /tmp/tokojojo-reset.cookies \
  -H 'Content-Type: application/json' \
  -H 'X-Client-Platform: WEB' \
  --data '{"query":"mutation { login(input: { username: \"owner\", password: \"tokojojo_dev\" }) { user { username role } } }"}' \
  "$BASE_URL/graphql"
CSRF="$(awk '$6 == "__Host-tokojojo_csrf" { print $7 }' /tmp/tokojojo-reset.cookies)"
curl -fsS -b /tmp/tokojojo-reset.cookies \
  -H 'Content-Type: application/json' \
  -H "X-CSRF-Token: $CSRF" \
  --data '{"query":"{ products(page: { page: 1, pageSize: 100 }) { pageInfo { total } } stockSummary { totalValue } }"}' \
  "$BASE_URL/graphql"
curl -fsS -b /tmp/tokojojo-reset.cookies \
  -H 'Content-Type: application/json' \
  -H "X-CSRF-Token: $CSRF" \
  --data '{"query":"mutation { logout }"}' "$BASE_URL/graphql" >/dev/null
rm -f /tmp/tokojojo-reset.cookies
```

Expected result: login returns `owner` / `OWNER`, `products.pageInfo.total` is
`6`, and `stockSummary.totalValue` is `12612800` (non-zero; fresh seed has
opening stock valued at each product's `avg_cost`). Rotate the seeded accounts
again before sharing the URL (section 5). A fresh seed has no sales, so Dashboard
and sales-report HPP/margin remain zero until a sale exists.

Rerunning the seed command is **not** a reset. The seed only upserts fixed seed
rows and leaves existing transactions, devices, customers, and extra
products/categories intact. It also overwrites the seeded `owner`, `admin`,
`kasir`, and `gudang` password hashes back to `tokojojo_dev` and reactivates
them, so do not run it in the middle of a demo. Seed product `avg_cost` values
are written on insert; `ON CONFLICT (id) DO UPDATE` intentionally does not
update `avg_cost`, so a database seeded before these cost values existed keeps
its old values until it is reset or a purchase updates the product average
cost.

## 8. Updates and rollback

After the first successful `publish` run on `main`, make both GHCR packages
public in the repository owner's GitHub package settings (GitHub -> Packages ->
the package -> Package settings -> Change visibility -> Public). Then confirm
EC2 can pull anonymously as `deploy`:

```bash
podman pull ghcr.io/izayoilv/tokojojo-pos-demo-api:latest
podman pull ghcr.io/izayoilv/tokojojo-pos-demo-web:latest
```

For each update:

```bash
cd /opt/tokojojo
```

1. Set `API_IMAGE` and `WEB_IMAGE` in `/opt/tokojojo/.env` to the desired
   immutable `sha-<short>` tags (or a GHCR digest).
2. `podman-compose --env-file .env -f compose.yaml pull`
3. Run the one-off migration command from section 5 if the release includes a
   migration.
4. `podman-compose --env-file .env -f compose.yaml up -d`

Rollback: set `API_IMAGE`/`WEB_IMAGE` back to the previous immutable tags, then
run `podman-compose --env-file .env -f compose.yaml pull` and
`podman-compose --env-file .env -f compose.yaml up -d`. Database migrations are
forward-only; there is no downgrade guarantee. Restore the pre-update dump if a
migration must be reverted.

## 9. Security checklist and demo vs production

- [ ] EC2 security group allows SSH only from the admin IP; no 80/443 inbound.
- [ ] No host ports published for Caddy/API/Postgres/cloudflared.
- [ ] Four Podman secrets created for the `deploy` user; `.env` has no secrets.
- [ ] Seeded OWNER/demo credentials rotated before sharing the URL.
- [ ] Android keystore/passwords stored only as GitHub Actions secrets; never
      committed. POS pepper/config never committed.
- [ ] `Caddyfile` CSP hash, native proxy routes (`/graphql`, `/auth/nonce`),
      and Caddy validation pass in CI; `infra` compose validation passes.
- [ ] Daily backup runs and a restore has been tested; EBS volume snapshot
      policy decided.
- [ ] GHCR packages are public and EC2 can pull without registry credentials.
- [ ] `/healthz` exposure accepted for the public demo (or removed from Caddy).

Demo-only differences from a production service: public/no Cloudflare Access,
single instance/no HA, local-only backup retention, public GHCR packages,
manual pull-and-up deployment (no CD/auto-deploy), seeded demo data, and no
app-store publishing. The production deployment direction remains one instance
behind Cloudflare Tunnel with Podman secrets and forward-only migrations.
