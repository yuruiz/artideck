# Self-host Artideck on a Tailnet

Run **one** Node process for the personal library. It runs the same Hono routes, signed content grants, Relay protocol and hourly retention job as the Worker. SQLite and blob files live under `/data`. Relay connections live in memory and reconnect after a restart. Multiple replicas would split the connected hubs and viewers.

## Build and check

From `cloud/`, use Node 22.19+, 24 or 26 with npm. The bundle includes Hono and `ws`. SQLite is built into Node. No compiler, external database or Cloudflare account is needed at runtime.

```sh
npm ci
npm run typecheck
npm test
npm run build:node
```

To try it directly, set `AUTH_TOKEN` and `CONTENT_SIGNING_KEY` to two independent random secrets, for example two separate outputs of `openssl rand -hex 32`. Keep them in a secret manager. For a local check with disposable storage, run the following with both secrets exported. Stop with Ctrl+C.

```sh
(
  set -eu
  data=$(mktemp -d)
  trap 'rm -rf "$data"' EXIT
  HOST=127.0.0.1 DATA_DIR="$data" npm run start:node
)
```

Use `http://127.0.0.1:8787/` and leave the origin variables unset for this check. `npm run e2e:node` runs the [isolated CLI test](../README.md#local-setup) using the managed `adeck` 2.3.18 installation, temporary state and a separate random loopback listener.

## OrbStack and Docker Compose

Build from this directory. For an SSD-backed OrbStack installation, use the stack's guarded Docker wrapper for the build and Compose commands. Give the wrapper absolute paths if it changes directories.

```sh
docker build -t artideck-cloud:local -f "$PWD/Dockerfile" "$PWD"
```

Provision a dedicated persistent directory on the mounted SSD writable by UID 501 and GID 20. Set `ARTIDECK_DATA` to its absolute path. Check the volume is mounted before creating the directory and before starting the stack. The bind mount below disables automatic directory creation. Keep the stack's SSD guard in place. Give Compose the two secrets through its deployment environment. Keep secret files outside the source and image.

Add this service to the existing stack. The gateway must also join the same internal `artideck-backend` network. If the stack already declares that network, reuse its Compose key.

```yaml
services:
  artideck-cloud:
    image: artideck-cloud:local
    user: "501:20"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    tmpfs:
      - /tmp:rw,noexec,nosuid,nodev,size=32m
    volumes:
      - type: bind
        source: ${ARTIDECK_DATA:?set ARTIDECK_DATA}
        target: /data
        bind:
          create_host_path: false
    environment:
      AUTH_TOKEN: ${AUTH_TOKEN:?set AUTH_TOKEN}
      CONTENT_SIGNING_KEY: ${CONTENT_SIGNING_KEY:?set CONTENT_SIGNING_KEY}
      PUBLIC_ORIGIN: https://deck.example.com
      CONTENT_ORIGIN: https://content.example.com
      TRUST_PROXY: "1"
    networks: [artideck-backend]
    stop_grace_period: 15s

networks:
  artideck-backend:
    external: true
    name: artideck-backend
```

Keep port 8787 private. There is no host port mapping. The image checks `GET /healthz` on loopback and expects HTTP 200. The probe reports process availability and does not check storage capacity.

## Caddy and the two origins

Point both names at the Tailnet gateway in private DNS. Restrict ingress to the Tailnet at the gateway and apply Tailnet access rules. Use the gateway's existing TLS configuration and certificates for **both** names. The following fragment assumes that network access and certificate issuance are already configured. Hostname routing alone does not restrict clients to the Tailnet.

```caddyfile
deck.example.com, content.example.com {
    reverse_proxy artideck-cloud:8787
}
```

Keep the original `Host` and Caddy's `X-Forwarded-Proto: https` on HTTP and WebSocket requests. Avoid logging request paths and queries containing grants or share keys. Keep both hosts out of shared caches. Bind the API and content names to distinct hostnames. The content host serves signed files with a sandbox CSP and refuses library, authentication and Relay requests.

| Variable | Behavior |
| --- | --- |
| `HOST`, `PORT` | Default to `0.0.0.0` and `8787`. The image health check uses the configured port on 127.0.0.1. |
| `DATA_DIR` | Defaults to `/data`. Mount the whole directory on a local filesystem with SQLite locking support. |
| `AUTH_TOKEN` | Required owner token unless `DISABLE_AUTH=1`. A valid owner can reach all connected hubs. |
| `DISABLE_AUTH` | Only the exact string `1` grants owner access without credentials. Leave unset by default. See [Private networks without sign-in](#private-networks-without-sign-in). |
| `CONTENT_SIGNING_KEY` | Required secret for file grants. Changing it invalidates outstanding grants. |
| `PUBLIC_ORIGIN` | Optional canonical app origin. Set it in production to reject other hosts except the configured content host and allow loopback health probes. |
| `CONTENT_ORIGIN` | Optional canonical file origin. If omitted, signed files use the app origin. Use a separate HTTPS host for deployment. |
| `TRUST_PROXY` | Defaults to `0`. With `1`, use the proxy's forwarded scheme and original Host. Configured origins pin the scheme for matching hosts. Enable only behind a trusted proxy on an isolated network. |

After startup, check Docker health, then open the app domain from an authorized Tailnet device. Sign in with the owner token. Check that the file domain refuses `/api/me` with 404. Follow [Connect the CLI and T3 Code](../README.md#connect-the-cli-and-t3-code) using `RYUGI_CLOUD_ORIGIN=https://deck.example.com`. Use the app domain for all client configuration. A public artifact is readable by anyone who can reach the gateway.

## Private networks without sign-in

**Use `DISABLE_AUTH=1` only on a private Tailnet or LAN behind access control lists (ACLs).** Anyone who can reach the app gets full owner access, including reading private artifacts, deleting publications and connecting to hubs through Relay. Restrict both hostnames and the backend port to trusted devices before enabling it. Keep authentication enabled on public endpoints and Cloudflare Workers.

In the Compose example, replace the entire `AUTH_TOKEN` line with `DISABLE_AUTH: "1"` and recreate the service. Keep `CONTENT_SIGNING_KEY` secret and set `PUBLIC_ORIGIN` to the app's exact HTTPS origin. The server still checks the browser's `Origin` header and rejects cross-origin writes and WebSocket upgrades with HTTP 403. Clients can omit that header, so network ACLs remain essential.

The library and private viewer open directly, with no sign-in form or **Sign out** button. The CLI still expects a nonempty token. Set the private origin for both the CLI and the hub before starting the hub, then use any placeholder token.

```sh
export RYUGI_CLOUD_ORIGIN=https://deck.example.com
echo ok | adeck publish --login --with-token
```

To restore authentication, remove `DISABLE_AUTH`, supply `AUTH_TOKEN` and recreate the service. Sign in again with the real token. Placeholder tokens grant no access once authentication resumes.

## Persistence and recovery

The server applies `0001_init.sql` transactionally on the first start and records the schema version in SQLite. Keep `cloud.sqlite`, its WAL files and `blobs/` together. Stop the service before copying or restoring the directory. Keep backups private and retain the two secrets separately. Restore ownership before restarting. The database includes session and app token digests. Rotating the static token leaves existing sessions valid until logout or expiry.

Every hour the server removes expired artifacts and tokens and reclaims up to 500 unreferenced blobs older than one day. Retained versions still reference their files. The Node adapter caps each HTTP request body at 100 MiB. Monitor disk use and memory, especially for large publications. SIGINT and SIGTERM stop new requests, close Relay sockets, finish pending retention work and close SQLite.
