# Personal Artideck Cloud

Run a single-owner Artideck library on Cloudflare Workers. D1 stores addresses, versions, manifests, references, comments, tokens and spaces. A private R2 bucket holds SHA-256-addressed files and snapshot payloads. The optional SQLite Durable Object connects signed-in viewers to the owner's running hubs. All package dependencies are local to this directory.

The [wire notes](docs/protocol.md) cover the observed 2.3.18 CLI and daemon traffic and the Swift contracts. This is an independent server. Use it with projects and machines you control. Every valid owner credential can administer every space and reach connected hubs.

For a self-hosted deployment, see [Node.js, Docker and Caddy on a Tailnet](docs/self-host.md). It uses the same API and Relay with SQLite and filesystem blobs. Run `npm run e2e:node` to check this runtime with the real CLI.

## Local setup

Use Node 22.19 or newer and npm. From the repository root, create a local secret file once. Keep it out of version control.

```sh
cd cloud
npm ci
umask 077
test -f .dev.vars || printf 'AUTH_TOKEN=%s\nCONTENT_SIGNING_KEY=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .dev.vars
npm run migrate
npm run dev -- --ip 127.0.0.1 --port 8787
```

Open [the library](http://127.0.0.1:8787/) and sign in with AUTH_TOKEN from .dev.vars. The default leaves CONTENT_ORIGIN unset so API and sandboxed content share the loopback origin. Stop the server with Ctrl+C. To enable the local live bridge, use the same migration and start the alternate configuration.

```sh
npm run dev:relay -- --ip 127.0.0.1 --port 8787
```

Run the following checks from this directory. Miniflare creates fresh local bindings on a random loopback port. No Cloudflare login is required.

```sh
npm run typecheck
npm test
npm run test:swift
npm run e2e
npm run e2e -- --free
npx wrangler deploy --dry-run --outdir dist/free
npx wrangler deploy -c wrangler.relay.jsonc --dry-run --outdir dist/relay
```

The Swift check uses macOS, Swift 6 and the sibling iOS package. It compiles the actual ArtideckKit sources and runs the client against a local Worker. The two end-to-end commands require the managed CLI at `~/.local/bin/adeck` version 2.3.18. They create a temporary project, home, XDG directories, server state and credentials under /tmp, set isolated hub ports and a loopback origin, disable telemetry and update checks, and stop the hub on exit. The CLI can download the matching daemon release from GitHub into the temporary server home. Each run checks a real document with an ask, multiple pages, key creation, rotation and revocation, public and private publication, list, detail, source, byte-for-byte download, unpublish, delete and logout. The relay run also checks presence, ping, meta, state, a live comment and document events.

## Deploy the snapshot server

Enable [R2](https://developers.cloudflare.com/r2/get-started/) in your Cloudflare account. The default configuration needs Workers, D1 and R2 only. Keep the bucket private. Review usage and storage charges for your account before deployment.

```sh
cd cloud
npx wrangler login
npx wrangler d1 create artideck
npx wrangler r2 bucket create artideck-blobs
```

Replace the all-zero database_id in both Wrangler files with the returned UUID. If Wrangler offers to add a new binding, keep the existing DB declaration and update its UUID. Change the bucket name in both files if needed. Use one unique Worker name consistently. Configure the domains below before deploying if you have them.

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
npx wrangler secret put CONTENT_SIGNING_KEY
npx wrangler secret put AUTH_TOKEN
```

Supply two different high-entropy values at the secret prompts, for example separate outputs of `openssl rand -hex 32`. Save the personal token in your password manager. Use production values distinct from local ones. Missing credentials deny owner access. Missing CONTENT_SIGNING_KEY prevents granting a snapshot. See [D1 commands](https://developers.cloudflare.com/d1/cli-commands/) and [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

### Separate content domain

For production attach two custom domains to the **same Worker**. In the chosen configuration replace the empty vars object and add routes at the top level. Use hostnames in your Cloudflare zone.

```json
{
  "workers_dev": false,
  "routes": [
    { "pattern": "deck.example.com", "custom_domain": true },
    { "pattern": "content.example.com", "custom_domain": true }
  ],
  "vars": { "CONTENT_ORIGIN": "https://content.example.com" }
}
```

Use the deck domain for the CLI, API and dashboard. When configured, only the content host serves grants and that host refuses account, UI and relay routes. Do not set CONTENT_ORIGIN equal to the dashboard origin. Grant URLs and share links authorize reading, so keep them out of logs and shared caches. The Worker uses a CSP sandbox and a sandboxed iframe for HTML. A strict policy blocks third-party scripts, fonts and network access. Bundle local dependencies in snapshots.

### Enable live relay

For a paid deployment with the relay use the alternate config on every deploy. The files share the Worker name, database and bucket. Keep custom domains and vars in sync. For a first deployment with this config, use the same secret commands with `-c wrangler.relay.jsonc` after deploying.

```sh
npx wrangler d1 migrations apply DB --remote -c wrangler.relay.jsonc
npx wrangler deploy -c wrangler.relay.jsonc
```

The alternate config adds the RELAY binding and the first SQLite class migration. Cloudflare also [allows SQLite Durable Objects on Workers Free](https://developers.cloudflare.com/durable-objects/platform/pricing/) subject to quotas. The default config has no Durable Object dependency. An unbound relay returns 503 to authenticated upgrades. The [Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) keeps socket attachments and the routing table available between events.

## Connect the CLI and T3 Code

For a disposable check use the isolated end-to-end commands above. The following commands are for an intentional, persistent installation. Set the origin **before starting the hub**, in the environment of both the CLI and any application launching it. A running hub retains its startup settings. Stop it before switching services when no other sessions depend on it. Use `http://127.0.0.1:8787` for local development or the deployed HTTPS origin without a trailing slash.

```sh
export RYUGI_CLOUD_ORIGIN=https://deck.example.com
printf '%s\n' "$ARTIDECK_PERSONAL_TOKEN" | adeck publish --login --with-token
cd /path/to/project
adeck start
adeck check --artifact document/plan
adeck publish --artifact document/plan --private
adeck publish --artifact document/plan --key --expires 7d
adeck publish --list
adeck config --auto-publish on --project
```

Supply ARTIDECK_PERSONAL_TOKEN through your secret manager. The example assumes an existing document/plan. Auto-publish is a hub setting. Check the effective status with `adeck publish --list --artifact document/plan --json`. The isolated test verifies that setting. A standalone file edit and check stayed in the waiting phase during observation, so use explicit publication when a snapshot is needed immediately. Turn off the setting with `adeck config --auto-publish off --project`.

From the checkout root, `adeck integration add ./integrations/t3code` installs the separate [T3 integration](../docs/README.t3code.md). Start or check the artifact inside the intended T3 thread. Live comments go to the running hub. T3 feedback delivery depends on the local integration and its thread context. Snapshot-only comments remain in D1. The Worker never runs T3 or sends messages to threads.

## Operation and scope

- The library supports search, project, space and type filters, copy, key management and permanent deletion. The reader renders common LiteXML blocks and asks, raw table rows, sandboxed HTML and individual artboard pages, comments and sources. It does not run the native editor, evaluate formulas or reconstruct artboard layout and props.
- The static token stays valid across logout. Rotate the secret to invalidate it. D1 token digests use lowercase hexadecimal SHA-256. Browser sessions last seven days and app tokens 90 days. Logout deletes the presented D1 credential. Already connected sockets remain open until disconnected.
- An iOS build needs the custom origin and matching HTTPS callback association. ArtideckKit's DEBUG build reads ARTIDECK_ORIGIN. The stock release hardcodes its service. The installed app and universal links were not exercised.
- Each deployment has one trust domain. Extra spaces are organizational labels for that owner. There is no hosted team administration, billing, profile publishing, device pairing, terminal relay, inbox, offline synchronization or trash. List cursors use update time and ID. The Swift library client reads one page of up to 100 items. The semantic reader returns complete documents and manifests, without hosted outline, block or section pagination.
- Expired artifacts immediately return 410. An hourly cron removes expired rows and tokens and collects up to 500 unreferenced R2 objects older than a day per invocation. Objects shared by any retained version survive. Deleted rows return 404. All versions of a retained artifact count toward storage. Uploads and manifest processing are bounded by Worker memory, D1 and request limits. Use small snapshots and monitor storage.
