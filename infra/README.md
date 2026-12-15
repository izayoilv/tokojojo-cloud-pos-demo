# Production edge and same-origin topology

This directory contains the production-shaped edge for the web dashboard. It is
an example to review and adapt, not a finished deployment. No real secrets,
tokens, private hostnames, or keys belong in this repository.

The actual public hostnames are not named in the repository docs. The names
below are placeholders:

- `dashboard.example.com` — the browser-facing dashboard origin.
- `api.example.com` — the separate API origin for native clients, if the
  deployment uses one.

Replace every `example.com` placeholder and every `<...>` value before
deploying.

## Topology

```text
Android / POS (native)                    Browser (web dashboard)
bearer PASETO, device signature           HTTPS + __Host- cookies
        |                                         |
        v                                         v
  api.example.com                        dashboard.example.com
        |                                         |
        |                              Cloudflare Access (dashboard host)
        |                                         |
        |                              Cloudflare Tunnel (outbound)
        |                                         |
        |                                         v
        |                                  Caddy :80 (private)
        |                                   |            |
        |                         /graphql  |            |  everything else
        |                                   v            v
        |                              API :3000      /srv/web (SPA)
        |                                   |
        |                                   v
        |                             PostgreSQL :5432
        |                          (private data network)
        |
        +-------------------------------> API :3000 (same process, separate
                                          ingress for native clients)
```

Only Caddy publishes host ports in `compose.prod.example.yaml`, and the default
bind is `127.0.0.1` so a host-run tunnel connector can reach it without exposing
an origin that bypasses Cloudflare Access. The API and PostgreSQL have no host
ports. For direct public TLS, change the bind and ports as described in the
compose file.

## Why the web client needs one origin

The API sets two cookies (`apps/api/src/auth/tokens.ts`):

| Cookie                    | Flags                                                                |
| ------------------------- | -------------------------------------------------------------------- |
| `__Host-tokojojo_session` | `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, no `Domain`          |
| `__Host-tokojojo_csrf`    | JavaScript-readable, `Secure`, `SameSite=Lax`, `Path=/`, no `Domain` |

The `__Host-` prefix requires `Secure`, `Path=/`, and no `Domain` attribute. That
makes both cookies host-only: the browser sends them only to the host that set
them. JavaScript on `dashboard.example.com` cannot read a CSRF cookie set by
`api.example.com`, and a cross-site request will not carry the session cookie.

The web app therefore calls `/graphql` on its own origin. Caddy proxies that path
to the API on the private network. The API's same-origin check compares the
browser `Origin` host with the request `Host` header, so Caddy must preserve the
browser-facing `Host` (the default `reverse_proxy` behavior; do not rewrite it).
Rewriting `Host` to `api:3000` makes the API reject browser mutations as
cross-origin with HTTP 403.

`CORS_ORIGINS` stays empty in the same-origin production topology. The API
always accepts a same-origin request by comparing `Origin` and `Host`; CORS is
only needed for an explicitly configured cross-origin browser client, which this
cookie design does not support.

## Native clients use a separate API host

Android and the Tauri POS authenticate with PASETO bearer tokens, refresh tokens,
and device signatures. They do not use the browser session or CSRF cookies, so
they are not affected by the host-only cookie rule. They can use a separate
`api.example.com` ingress that reaches the same API process.

If Cloudflare Access protects the native API hostname, native clients need an
Access service token or another machine-to-machine policy; the app's own PASETO
and device checks are separate from Access. Do not route native clients through
the dashboard host just to reuse its Access session.

## Cloudflare Tunnel and Access

- Apply the Access application to the whole dashboard hostname, including
  `/graphql`. If Access protects only the static page, the API endpoint on the
  same host is still reachable unless another rule blocks it.
- The tunnel preserves the public `Host` and supplies the real client address in
  `CF-Connecting-IP` (and `X-Forwarded-For`). Caddy trusts only the connector
  CIDR, then overwrites both headers before forwarding to the API. The API sees
  the real browser IP for rate limits, not the connector IP.
- Do not publish Caddy directly when the tunnel is the intended ingress. A
  directly reachable origin bypasses Access and can receive spoofed forwarding
  headers from clients.
- TLS terminates at Cloudflare for tunneled traffic. The browser still sees
  HTTPS, so the API's `Secure` cookies are stored and sent. Caddy-to-API traffic
  can stay HTTP inside the private compose network.
- Bypass Cloudflare caching for `/graphql`, and do not transform or strip the
  `Host`, `Origin`, `Cookie`, `Set-Cookie`, or `X-CSRF-Token` headers.
- Access adds its own host-only cookie. It does not replace the API session
  cookie; both are needed for the dashboard and the API respectively.
- Because Access covers the whole dashboard hostname, an external `/healthz`
  request needs an Access bypass policy or a service token. For an internal
  check, hit Caddy on the host loopback port or via `podman exec`, as shown in
  the verification checklist.

## Files

| File                        | Purpose                                                     |
| --------------------------- | ----------------------------------------------------------- |
| `Caddyfile`                 | Static SPA, `/graphql` proxy, security headers, body limit  |
| `check-csp-hash.mjs`        | Verifies the Caddy CSP hash matches `apps/web/index.html`   |
| `compose.prod.example.yaml` | Caddy + API + PostgreSQL example with a private API network |
| `README.md`                 | Topology, cookie rationale, environment table, verification |

The Caddyfile expects the built web bundle at `/srv/web` and the API at
`api:3000` by default. The compose example bind-mounts
`${WEB_DIST_PATH:-../apps/web/dist}` into `/srv/web`. The `:Z` mount labels are
for SELinux hosts; adjust them only if your runtime does not support
relabeling.

`node infra/check-csp-hash.mjs` recomputes the SHA-256 hash of every inline
script in `apps/web/index.html` and compares it with the CSP in `Caddyfile`.
Run it after changing the theme bootstrap; otherwise that script is blocked in
production without an obvious application error. The checker does not run in CI
yet: `.github/workflows/ci.yml` has no `infra` path filter and none of its
existing jobs watch `infra/**` or `apps/web/index.html`, so an infra-only pull
request skips every job. Wiring it needs a dedicated filter and job as a
follow-up.

Apply database migrations as a one-off task before the first API start; this
example does not run them automatically. Seeding is refused by default in
production. If you deliberately use the development seed as a one-off, set
`SEED_ALLOW=1` only for that task and replace every seeded credential before the
deployment is reachable.

## Environment

| Variable                     | Used by | Required | Notes                                                                                                                                                                                                                                                              |
| ---------------------------- | ------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SITE_ADDRESS`               | Caddy   | yes      | `http://dashboard.example.com` for the Cloudflare Tunnel topology (TLS terminates at Cloudflare), or `https://dashboard.example.com` for direct TLS. `https://` behind a tunnel causes redirect/certificate failures. Never leave the local default in production. |
| `API_UPSTREAM`               | Caddy   | yes      | Private API address, for example `api:3000`. Never the public API host.                                                                                                                                                                                            |
| `WEB_ROOT`                   | Caddy   | no       | Built web bundle path; default `/srv/web`.                                                                                                                                                                                                                         |
| `TRUSTED_PROXY_CIDRS`        | Caddy   | tunnel   | Space-separated IP/CIDR list (commas are rejected by Caddy's static module; the API's `TRUSTED_PROXIES` is comma-separated). The default trusts nobody; with the tunnel profile, cover `EDGE_SUBNET`.                                                              |
| `CADDY_IMAGE`                | Compose | no       | Caddy image; default `caddy:2.11.9-alpine`. Operators may pin the index digest `sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0`.                                                                                                          |
| `CADDY_BIND_ADDRESS`         | Compose | no       | Host bind for Caddy; default `127.0.0.1`. Use `0.0.0.0` only for direct public TLS.                                                                                                                                                                                |
| `CADDY_HTTP_PORT`            | Compose | no       | Host HTTP port; default `8080`.                                                                                                                                                                                                                                    |
| `CADDY_HTTPS_PORT`           | Compose | no       | Host HTTPS port; default `8443`.                                                                                                                                                                                                                                   |
| `WEB_DIST_PATH`              | Compose | no       | Built web asset directory; default `../apps/web/dist`.                                                                                                                                                                                                             |
| `API_IMAGE`                  | Compose | yes      | Built API image.                                                                                                                                                                                                                                                   |
| `POSTGRES_IMAGE`             | Compose | no       | PostgreSQL image; default `postgres:19`.                                                                                                                                                                                                                           |
| `POSTGRES_DB`                | Compose | no       | Database name; default `tokojojo`.                                                                                                                                                                                                                                 |
| `POSTGRES_USER`              | Compose | no       | Database user; default `tokojojo`.                                                                                                                                                                                                                                 |
| `POSTGRES_PASSWORD`          | Compose | yes      | Database password placeholder; generate a new secret.                                                                                                                                                                                                              |
| `DATABASE_URL`               | API     | yes      | Full PostgreSQL URL using the private `postgres` hostname.                                                                                                                                                                                                         |
| `PASSWORD_PEPPER`            | API     | yes      | 32-byte random secret placeholder; never reuse the development value.                                                                                                                                                                                              |
| `PASSWORD_PEPPER_VERSION`    | API     | no       | Positive integer; default `1`.                                                                                                                                                                                                                                     |
| `PASETO_ACTIVE_KID`          | API     | yes      | Active signing-key id.                                                                                                                                                                                                                                             |
| `PASETO_ACTIVE_PRIVATE_KEY`  | API     | yes      | Base64url raw 32-byte Ed25519 seed, injected as a deployment secret.                                                                                                                                                                                               |
| `PASETO_ACTIVE_PUBLIC_KEY`   | API     | yes      | Matching base64url raw 32-byte public key.                                                                                                                                                                                                                         |
| `PASETO_PREVIOUS_KID`        | API     | rotation | Previous key id while old tokens are still valid.                                                                                                                                                                                                                  |
| `PASETO_PREVIOUS_PUBLIC_KEY` | API     | rotation | Previous public key only; never keep an old private key here.                                                                                                                                                                                                      |
| `TRUSTED_PROXIES`            | API     | yes      | Caddy's app-network CIDR; defaults to `APP_SUBNET`. An explicit value must still include the app subnet.                                                                                                                                                           |
| `CORS_ORIGINS`               | API     | no       | Leave empty for same-origin web.                                                                                                                                                                                                                                   |
| `JSON_BODY_LIMIT`            | API     | no       | Express JSON limit; default `1mb`. Keep Caddy's 1,048,576-byte limit in sync.                                                                                                                                                                                      |
| `EDGE_SUBNET`                | Compose | no       | Tunnel connector network; default `172.31.0.0/24`.                                                                                                                                                                                                                 |
| `APP_SUBNET`                 | Compose | no       | Caddy-to-API network; default `172.30.0.0/24`. Also the default source for `TRUSTED_PROXIES`.                                                                                                                                                                      |
| `CLOUDFLARE_TUNNEL_TOKEN`    | Compose | yes      | Tunnel token secret; required even when the tunnel profile is off, passed as the connector's `TUNNEL_TOKEN` environment, not argv.                                                                                                                                 |
| `CLOUDFLARED_IMAGE`          | Compose | no       | Cloudflare connector image; default `cloudflare/cloudflared:2026.12.0`. May pin index digest `sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254`.                                                                                            |

The connector receives `CLOUDFLARE_TUNNEL_TOKEN` as `TUNNEL_TOKEN`, so the
secret is absent from its argv/process list. `podman inspect` and
`podman-compose --env-file /dev/null config` still print environment values; for
stronger isolation,
mount a secret and set cloudflared's `TUNNEL_TOKEN_FILE` (or `--token-file`) in
a future change. That secret-file path is not implemented in this example.

The API refuses to start in production without the pepper and PASETO keys. Do not
copy values from a developer `.env`; generate production secrets separately.

## Production environment example

Do not commit a filled copy. The compose file never reads `.env.example`; export
these values in the deployment environment or a secret manager.

```dotenv
# Non-secret deployment values (Cloudflare Tunnel topology: TLS terminates at
# Cloudflare, so Caddy receives HTTP from the connector).
API_IMAGE=CHANGE_ME_BEFORE_DEPLOY
SITE_ADDRESS=http://dashboard.example.com

# Secrets: replace every CHANGE_ME_BEFORE_DEPLOY value.
POSTGRES_PASSWORD=CHANGE_ME_BEFORE_DEPLOY
DATABASE_URL=postgresql://tokojojo:CHANGE_ME_BEFORE_DEPLOY@postgres:5432/tokojojo
PASSWORD_PEPPER=CHANGE_ME_BEFORE_DEPLOY
PASETO_ACTIVE_KID=CHANGE_ME_BEFORE_DEPLOY
PASETO_ACTIVE_PRIVATE_KEY=CHANGE_ME_BEFORE_DEPLOY
PASETO_ACTIVE_PUBLIC_KEY=CHANGE_ME_BEFORE_DEPLOY
# Passed to the connector as TUNNEL_TOKEN, not on its argv.
CLOUDFLARE_TUNNEL_TOKEN=CHANGE_ME_BEFORE_DEPLOY
```

`podman-compose --env-file /dev/null -f infra/compose.prod.example.yaml config`
fails while any required secret is unset. With podman-compose 1.6.0 this
surfaces as a Python traceback whose final line is
`ValueError: required variable <NAME> is missing a value: <message>`; the
`set ... before starting` text is at the end of that line, not a clean
standalone error. Setting every value to a placeholder only proves
interpolation; replace the placeholders before starting the stack.

Podman-compose 1.6.0 loads a `.env` file from both the compose-file directory
and the current working directory, and shell environment values override
`.env`. A stray `.env` can therefore satisfy the `${NAME:?}` required-secret
checks and silently supply values to `config` or `up`. Verified with a
temporary working directory containing dummy `DATABASE_URL`, `PASSWORD_PEPPER`,
and `POSTGRES_PASSWORD`: plain `config` succeeded from that directory,
`--env-file /dev/null` failed at `required variable DATABASE_URL is missing a
value`, and a shell `DATABASE_URL` overrode the `.env` value. Production
commands must pass `--env-file /dev/null` and supply intended values through
the shell environment or a secret manager (or run from a clean directory with
no `.env`; the explicit flag is the safer guard). The example does not read the
development values in the repository-root `.env.example`.

## Direct TLS (tanpa tunnel)

Use direct TLS when browsers reach Caddy without a Cloudflare Tunnel or another
upstream TLS terminator. Caddy then owns the certificate and listens on the
public HTTP/HTTPS ports:

```dotenv
SITE_ADDRESS=https://<host>
CADDY_BIND_ADDRESS=0.0.0.0
CADDY_HTTP_PORT=80
CADDY_HTTPS_PORT=443
# Placeholder no-trust sentinel (same as compose/Caddyfile default); replace
# with a real proxy CIDR or remove this line when Caddy is directly exposed.
TRUSTED_PROXY_CIDRS=192.0.2.1/32
```

`TRUSTED_PROXY_CIDRS` stays at the default sentinel (`192.0.2.1/32`), so
forwarded headers from direct clients are ignored; add a proxy CIDR only if a
separate load balancer sits in front of Caddy. Direct exposure also requires
DNS for `<host>` to point at this host and firewall rules that allow ports 80
and 443.

Do not use `SITE_ADDRESS=https://...` in the Cloudflare Tunnel topology. There
TLS terminates at Cloudflare, the browser still sees HTTPS, and the outbound
connector reaches Caddy over HTTP on port 80. A `https://` site address makes
Caddy try to obtain/verify a certificate for a host it does not terminate, or
redirect the connector's HTTP traffic to an HTTPS listener that the tunnel does
not publish; that produces redirect loops or certificate verification failures.
The Production environment example above is for the tunnel topology; replace it
with this direct-TLS block only when Caddy is the TLS endpoint.

## TRUSTED_PROXIES limits

`parseTrustedProxies` accepts a comma-separated list of:

- an exact IP address;
- an IPv4 CIDR such as `172.30.0.0/24`;
- the literal `loopback` for `127.0.0.0/8` and `::1`.

IPv6 CIDRs are not implemented and never match. The API only reads
`CF-Connecting-IP` and `X-Forwarded-For` when the direct peer is in the trusted
list. It prefers `CF-Connecting-IP`, then the first valid `X-Forwarded-For`
entry, otherwise the socket address. Caddy must overwrite both headers, never
append a client-supplied value. The Caddyfile does this with `{client_ip}` and
`header_up`; the API's own trusted list contains only Caddy's app-network CIDR.

Caddy's `TRUSTED_PROXY_CIDRS` uses a different delimiter: `trusted_proxies
static` expects a space-separated list, for example
`TRUSTED_PROXY_CIDRS="172.31.0.0/24 10.0.0.0/8"`. A comma-separated value is
rejected by Caddy 2.11.9 validation (`parsing CIDR expression: ... unexpected
character`), so quote the space-separated list in the environment. The API's
`TRUSTED_PROXIES` remains comma-separated as described above.

The compose example defaults `TRUSTED_PROXIES` to `${APP_SUBNET}`. Keep the
API's list equal to, or a superset of, the app subnet that contains Caddy. A
mismatch fails closed for header trust: forwarded headers are ignored and every
client shares Caddy's socket address in the rate limiters. An explicit
`TRUSTED_PROXIES` override is the operator's responsibility.

If Caddy is directly exposed to the internet, leave `TRUSTED_PROXY_CIDRS` at the
no-trust sentinel. Only trust the connector/load-balancer CIDR when Caddy is not
reachable around it. When the tunnel profile is enabled, `TRUSTED_PROXY_CIDRS`
must cover `EDGE_SUBNET`; that second coupling stays manual because the default
sentinel intentionally trusts nobody for direct exposure.

## Verification checklist

```bash
# 1. Build the SPA, check the pinned CSP hash, and validate the edge config.
pnpm --filter @tokojojo/web build
node infra/check-csp-hash.mjs
caddy validate --config infra/Caddyfile --adapter caddyfile

# 2. Check the compose model with placeholders in the shell environment, not a
#    stray working-directory or compose-directory .env.
podman-compose --env-file /dev/null -f infra/compose.prod.example.yaml config

# 3. Health check. The public dashboard hostname is behind Cloudflare Access, so
#    https://dashboard.example.com/healthz needs an Access bypass policy or a
#    service token. Internal alternatives (default tunnel port mapping 8080->80):
curl -fsS -H 'Host: dashboard.example.com' http://127.0.0.1:8080/healthz | jq .
podman exec <caddy-container> wget -qO- --header='Host: dashboard.example.com' http://127.0.0.1/healthz | jq .
# If /healthz is intentionally bypassed from Access, the public check is:
# curl -fsS https://dashboard.example.com/healthz | jq .

# 4. Login through the proxy. Inspect the two Set-Cookie headers.
curl -i -c /tmp/tokojojo.cookies \
  -H 'Content-Type: application/json' \
  -H 'X-Client-Platform: WEB' \
  --data '{"query":"mutation { login(input: { username: \"owner\", password: \"<dev-only-password>\" }) { user { id username } } }"}' \
  https://dashboard.example.com/graphql

# 5. A mutation with the CSRF cookie value succeeds.
CSRF=$(awk '$6 == "__Host-tokojojo_csrf" { print $7 }' /tmp/tokojojo.cookies)
curl -i -b /tmp/tokojojo.cookies \
  -H 'Content-Type: application/json' \
  -H "X-CSRF-Token: $CSRF" \
  --data '{"query":"mutation { logout }"}' \
  https://dashboard.example.com/graphql

# 6. The same mutation without X-CSRF-Token returns FORBIDDEN.
curl -i -b /tmp/tokojojo.cookies \
  -H 'Content-Type: application/json' \
  --data '{"query":"mutation { logout }"}' \
  https://dashboard.example.com/graphql

# 7. A different Origin is rejected with HTTP 403 and the JSON error shape.
curl -i -b /tmp/tokojojo.cookies \
  -H 'Origin: https://attacker.example' \
  -H 'Content-Type: application/json' \
  --data '{"query":"mutation { logout }"}' \
  https://dashboard.example.com/graphql

# 8. Spoofed forwarding headers do not change the IP the API uses.
curl -i -H 'CF-Connecting-IP: 203.0.113.10' \
  -H 'X-Forwarded-For: 203.0.113.10' \
  https://dashboard.example.com/healthz

# 9. SPA fallback and static assets.
curl -fsS https://dashboard.example.com/some/client/route | grep -q '<div id="root">'
ASSET=$(curl -fsS https://dashboard.example.com/ | grep -oE '/assets/[^" ]+\.js' | head -1)
curl -fsSI "https://dashboard.example.com${ASSET}" | grep -i cache-control
curl -sS -o /dev/null -w '%{http_code}\n' https://dashboard.example.com/assets/missing.js
```

For step 8, confirm the API log/rate-limit key shows the real connector-observed
client address, not `203.0.113.10`. Locally, the equivalent check is the `ip`
column of the newest `sessions` row after logging in with spoofed headers. If
Caddy is reached directly without a trusted proxy, the socket address wins. If it
is behind the tunnel, `TRUSTED_PROXY_CIDRS` must match the connector and the
connector must be the only path to Caddy.

Over plain HTTP, the API still emits `Secure` cookies. Browsers will not store
them for an `http://` origin; curl may store a `Secure` cookie but will not send
it over plain HTTP. Use HTTPS (or a local TLS test) when verifying the cookie
flow.

## Open deployment questions

- Fill in the real dashboard and native API hostnames and DNS records; the repo
  docs do not name them.
- Decide whether `/healthz` should be public, Access-protected, or reachable only
  from the private network.
- Choose the API image build/publish process; this example only references an
  `API_IMAGE`.
- Decide how the PostgreSQL backup job runs and where its credentials live.
- Confirm whether the native API host is outside Cloudflare Access or uses Access
  service tokens.
