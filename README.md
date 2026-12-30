# navikeys

A small Tor storefront that sells **prepaid, capped Venice inference keys for NAV**.

There is no chat UI and no inference proxy. The shop takes a NAV payment, creates
a Venice **Inference** key with a fixed USD cap and expiry, and shows the secret
once. The customer then calls `https://api.venice.ai/api/v1` directly with that
key.

> Experimental, no-refund service. Not affiliated with Venice.ai or Navio.
> Read the terms page and the caveats below before running this with real money.

## What it does

1. Quotes a USD amount in NAV using Hyperliquid's NAV/USDC spot mid price
   plus a volatility buffer and the pass-through Venice tax.
2. Gives the invoice a fresh Navio subaddress.
3. Watches that subaddress with a **watch-only audit wallet** (no spend key).
4. Waits for enough confirmations.
5. Creates a Venice key with:
   - `apiKeyType: "INFERENCE"`
   - a USD `consumptionLimit` with DIEM disabled (`diem: 0`)
   - `limitPeriod: "LIFETIME"`
   - a one-year (365-day) expiry, reset on each applied top-up
   - no IP allowlist and no forced model privacy
6. Encrypts the secret at rest and reveals it exactly once.
7. Deletes the ciphertext after reveal; keeps only the key ID, prefix, cap, and
   aggregate usage.

The server never stores prompts, completions, model choices, or token counts.
Customers talk to Venice directly, so **Venice sees the customer's IP** even when
the storefront was reached over Tor.

## Requirements

- Linux with Node.js 24+
- Build tools and network access for the native modules:
  `build-essential cmake pkg-config python3 git swig` (Debian/Ubuntu package
  names; SWIG is only used if the shipped wrapper must be regenerated).
  `@nav-io/navio-blsct` compiles libblsct from a pinned navio-core checkout, so
  the first install takes several minutes and needs GitHub access.
- A Venice **Admin** API key
- A Navio **audit key** from a wallet whose spend key stays offline
- A Navio ElectrumX **WebSocket** endpoint (self-hosted recommended)
- Tor (host service or sidecar) to publish the `.onion`
- Optional: Docker, only if you prefer it

This is deliberately small: one Node process, SQLite, one Tor hidden service.

## Quick start (DRY_RUN)

DRY_RUN uses mock Navio and mock Venice services. No real money moves.

```bash
npm ci
npm run verify-native
npm run typecheck
npm test

DRY_RUN=1 \
MASTER_KEY="$(openssl rand -hex 32)" \
DB_PATH=/tmp/navikeys.db \
NAVIO_WALLET_DB_PATH=/tmp/navio-wallet.db \
npm run dev
```

Open <http://127.0.0.1:3000>. Create an invoice, then simulate a payment:

```bash
curl -X POST 'http://127.0.0.1:3000/dev/pay/<invoice-id>?confs=3'
```

The issuer worker runs every few seconds. The page changes to **Key ready**;
reveal it once. Mock keys start with `VENICE_INFERENCE_DRYRUN_`. The mocks keep
state in memory, so restarting the process discards mock keys even if the SQLite
rows remain.

Production build:

```bash
npm run build
npm start          # runs dist/src/server.js
```

### Native modules

The JavaScript install scripts are required. Two packages need compiled code:

- `@nav-io/navio-blsct` builds `blsct.node` and its static `libblsct` archives
  from a pinned `navio-core` checkout. This is the slow part of `npm ci`.
- `better-sqlite3` is installed twice: once at the top level and once inside
  `navio-sdk`. Both copies need a working native binding.

`npm ci --ignore-scripts` skips those builds and leaves a tree that installs
cleanly but fails when the SDK opens its wallet database. Do not use it for a
real deployment.

`navio-sdk` bundles its own `better-sqlite3` and resolves the native addon from
the **working directory**, so the project's `postinstall` step copies the SDK
binding to:

```text
./build/Release/better_sqlite3.node
```

Do not delete `build/` or run `npm ci --ignore-scripts`. Verify everything with:

```bash
npm run verify-native
```

The check covers the root SQLite binding, the SDK's own SQLite binding, the
working-directory binding used by the bundled SDK, `navio-blsct`, and a small
mnemonic/audit-key operation.

If you do not want the toolchain on the production host, build `node_modules`
on a compatible machine (same OS, architecture, libc, and Node major version)
and copy `node_modules` plus `build/`. Native binaries are not portable across
those boundaries. The Docker path below does the build inside the image.

`navio-sdk` ships both ESM and CommonJS bundles, but its ESM bundle fails at
runtime when it opens a wallet (`Dynamic require of "fs" is not supported`).
The app therefore loads the SDK's CommonJS bundle explicitly with
`createRequire` in `src/services/navio.ts` and `scripts/make-wallet.ts`. Keep
that loading path, and smoke-test the built server (`npm run build && npm
start`), not only `tsx` development runs.

## Configuration

Copy `.env.example` to `.env` and edit it. `loadEnvFile()` reads `.env` from the
working directory; systemd uses `EnvironmentFile=` instead.

Important variables:

| Variable | Meaning |
| --- | --- |
| `DRY_RUN` | `1` uses mocks. Start here. |
| `MASTER_KEY` | 32-byte key for AES-256-GCM secret storage. Back it up. |
| `DB_PATH` | SQLite database for invoices, payments, keys, events. |
| `NAVIO_AUDIT_KEY` | 160-hex audit key (`view_secret || spend_pubkey`). |
| `NAVIO_ELECTRUM_URL` | WebSocket endpoint: `ws://host:50003` or `wss://host:50004`. |
| `NAVIO_CREATION_HEIGHT` | Wallet birthday. Required and positive on mainnet. |
| `NAVIO_WALLET_DB_PATH` | Derived audit-wallet database; rebuildable. |
| `VENICE_ADMIN_KEY` | Admin key that can create and revoke inference keys. |
| `BASE_URL` | Public `.onion` URL, logged at startup. |
| `CONTACT` | Optional contact string on the terms/privacy pages. |
| `FEEDBACK_URL` | Optional operator feedback relay URL (e.g. `http://<monitor>.onion/feedback`). |
| `FEEDBACK_TOKEN` | Bearer token for the feedback relay; required with `FEEDBACK_URL`. |
| `FEEDBACK_TIMEOUT_MS` | Feedback relay timeout (default 10000; Tor latency is higher). |
| `PRICE_FETCH_TIMEOUT_MS` | Hyperliquid request timeout (default 5000; use 15000 with Tor egress). |

For the full home-server production runbook (Debian 13, LUKS, dropbear-initramfs
LAN unlock, Tor egress for all traffic, client-authorized admin SSH onion,
systemd units, backups, monitoring, and go-live checklist), see
[`deploy/README.md`](deploy/README.md).

Safety caps:

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAX_OPEN_INVOICES` | 200 | Refuse new invoices above this. |
| `MAX_OUTSTANDING_USD_CENTS` | 5000 | Maximum unspent customer credit. |
| `MAX_ACTIVE_KEYS` | 450 | Maximum live keys. |
| `MIN_USD_CENTS` / `MAX_USD_CENTS` | 1000 / 5000 | Invoice size range ($10–$50). |

`MAX_OUTSTANDING_USD_CENTS` is contingent liability, not cash received. Caps are
limits, not reservations.

## Wallet setup

Run this on an offline or trusted machine, **not** on the public shop host:

```bash
npm run make-wallet -- --height <chain-tip> --out wallet-backup.json
```

It prints:

- the mnemonic (**spending key** — keep offline, never put it in the server env)
- the 160-hex audit key (safe to give the shop)
- the first address
- the creation height
- the derivation (`core` or `legacy`)

New wallets use 24 words and `navio-sdk` 0.6.0's navio-core-compatible `core`
derivation. Wallets created by `navio-sdk` 0.4.0 or earlier (including the
v0.1.0 production wallet) used the old `legacy` derivation; to re-derive one of
those mnemonics with `make-wallet`, pass `--derivation legacy` or you will get a
different address and audit key:

```bash
npm run make-wallet -- --height <creation-height> \
  --mnemonic-file mnemonic.txt --derivation legacy --out restored.json
```

Put only the audit key and creation height in the shop's env. The audit wallet
can derive every subaddress used by the shop, see incoming amounts, and detect
payments. It cannot spend.

Keep the mnemonic, derivation, passphrase if any, and creation height backed up
together. To sweep funds, restore the wallet in a spending wallet and send to
cold storage. New `core` wallets can be restored in `navio-core` /
`navio-electrum` from their mnemonic. The existing v0.1.0 wallet used the old
`legacy` derivation, which `navio-core` cannot read as a mnemonic; import its
master seed instead (`KeyManager.getMasterSeedHex()` after
`setHDSeedFromMnemonic(mnemonic, { derivation: 'legacy' })`, then
`createwallet` with `blsct=true` and that seed). A restored spending wallet may
need its subaddress pool advanced to the highest index the shop has used before
it sees older outputs.

### Why the shop tracks subaddress indices itself

The SDK's in-memory subaddress counter is not durable across a watch-only
restore. If the server crashes and rebuilds from the audit key, the SDK counter
resets and a naive `generateNewSubAddress()` would reuse addresses. This shop
allocates indices in SQLite (`settings.next_subaddress_index`), derives the
address at that index, and registers the hash ID explicitly. On startup it
re-registers every invoice subaddress, including closed invoices, so a late
payment to an older invoice can still be attributed after a restart.

Do not delete the shop database while invoices are open. Back it up.

### ElectrumX

The audit wallet needs a Navio-aware ElectrumX endpoint. Self-hosting is the
privacy-preserving choice:

- Run a synced `naviod`.
- Install the Navio fork of ElectrumX next to it.
- Enable a **WebSocket** service. The SDK speaks `ws://` / `wss://`, not the raw
  Electrum TCP/SSL protocol.
- Point `NAVIO_ELECTRUM_URL` at that service.
- Keep the port on loopback or a private network.

For a local-only setup, the simplest option is a plain WebSocket listener on
loopback:

```ini
# /etc/electrumx.conf (snippet, loopback only)
SERVICES=tcp://127.0.0.1:50001,ws://127.0.0.1:50003
```

Then set `NAVIO_ELECTRUM_URL=ws://127.0.0.1:50003` (mainnet) or
`ws://127.0.0.1:40003` (testnet). No TLS certificate is needed on loopback.

If you prefer `wss://`, add `wss://127.0.0.1:50004` to `SERVICES`.
ElectrumX then needs `SSL_CERTFILE` and `SSL_KEYFILE`. The
Node client verifies the certificate, so use a publicly trusted certificate or
point `NODE_EXTRA_CA_CERTS` at your CA. A self-signed certificate that Node does
not trust will fail the handshake.

Mainnet ElectrumX defaults are TCP/SSL/WSS `50001/50002/50004`; testnet uses
`40001/40002/40004`. The WebSocket ports are the ones that matter here.

See the Navio docs: <https://docs.nav.io/node/electrumx/>. The `.env.example`
default uses `ws://127.0.0.1:50003`; adjust it to your own ElectrumX service.

## Venice Admin key

Create an Admin key in the Venice dashboard. It is more powerful than a customer
inference key: it can create and revoke other keys. Put it only in
`VENICE_ADMIN_KEY`.

Test it with a real $0.10 key that is revoked automatically:

```bash
VENICE_ADMIN_KEY=... npm run venice-smoke
```

The script prints the key ID, status, and usage, never the secret. It also
reminds you that the shop disables DIEM per key (see below).

## Pricing and payment policy

- Rate source: Hyperliquid spot NAV/USDC mid price (`spotMetaAndAssetCtxs`
  via `api.hyperliquid.xyz/info`).
- Rate refresh: prices are cached for 60 seconds (`PRICE_CACHE_SECONDS`) and
  refreshed on the next page load or invoice creation after that. The home page
  does not auto-refresh; reload it to fetch a newer cached quote. Quotes older
  than 10 minutes (`PRICE_STALE_SECONDS`) pause new invoices. Concurrent
  requests share one in-flight fetch.
- Price sanity guards: quotes whose mid price differs from the mark price by
  more than 20%, or jumps more than 20% from the previous Hyperliquid quote
  while that quote is within the stale window, are rejected (the old stored
  quote is used until it goes stale, then sales pause).
- Request timeout: `PRICE_FETCH_TIMEOUT_MS` defaults to 5000 ms. If the
  server routes outbound traffic through Tor, raise it (the production
  template uses 15000 ms).
- Buffer: 8% (`PRICE_BUFFER_BPS=800`), applied so the customer pays slightly
  more NAV than the spot conversion. This covers movement during the payment
  window.
- Tax: 0.075% (`PRICE_TAX_BPS=7.5`), included in the NAV charge on top of the
  buffered price to pass through the tax Venice charges. The key's USD cap is
  still the invoice's face amount; the tax is part of the NAV price, not added
  to the cap.
- Quote: the NAV amount and rate are fixed when the invoice is created and stay
  fixed for the whole payment window. New invoices use the latest rate.
- Payment deadline: 30 minutes (`PAYMENT_DEADLINE_HOURS=0.5`), matching
  typical crypto checkout windows. The 8% buffer covers price movement over
  that window. Adjust `PAYMENT_DEADLINE_HOURS` if you want a different window.
- Minimum invoice: $10 (`MIN_USD_CENTS=1000`); maximum $50
  (`MAX_USD_CENTS=5000`). Top-up invoices use the same range.
- Confirmation policy:
  - under $20: 3 confirmations
  - $20 and above: 6 confirmations
  - Navio targets 120-second blocks, so roughly 6 or 12 minutes.
- Partial payments are allowed: send the remainder to the same address before
  the deadline. The invoice amount must arrive in full; the sender's wallet pays
  the network fee on top. If a wallet subtracts the fee from the amount, the
  invoice page shows the shortfall to send to the same address.
- Overpayments are not refunded.
- Late or incomplete payments are marked `UNDERPAID`; no key is issued.
- Payments are final. There are no refunds for unused credit, expiry, loss,
  reissue limits, or shutdown.

## Key policy

- **Top-ups:** an invoice can be topped up from its invoice page while its key is
  active or exhausted and before it expires. The saved invoice link (or its
  invoice ID) is the only customer-side capability; there are no accounts. The
  top-up raises the key's cap by the face amount paid (new cap = current cap +
  top-up), reuses the same NAV quote/tax/buffer and payment rules, keeps the
  same key secret, and resets the key's expiry to `KEY_TTL_DAYS` days from when
  the top-up is applied (both locally and at Venice). Revoked, expired, and
  unclaimed keys cannot be topped up, and a key can have only one open top-up
  invoice at a time. While a top-up is open, the key cannot be reissued.
- One key per invoice, capped at the invoice amount.
- Lifetime cap, not monthly.
- 365-day (one-year) expiry by default, enforced by Venice. Each applied top-up
  resets the expiry to 365 days from the top-up.
- The secret is shown once. After reveal the ciphertext is deleted.
- Unrevealed secrets are deleted after 7 days. The invoice becomes `UNCLAIMED`;
  contact the operator with the invoice ID if you need help.
- Self-service reissue was removed from the public site in 0.1.5 because the
  invoice link alone is not proof of ownership and an attacker who obtained a
  leaked link could replace an already-revealed key. The operator can reissue
  locally with `npm run reissue -- <invoice-id>` after verifying the request.
  A reissue revokes the old key, creates a new key with **only the remaining
  USD credit**, keeps the existing expiry, and allows one attempt by default.
  Usage already spent is not restored.
- If issuance fails, retries back off exponentially up to 5 minutes. Orphaned
  keys with the invoice's description are revoked before a retry.
- The operator can revoke any key for abuse or operational reasons.

The model privacy tier is **not forced**. Customers can choose private or
non-private models themselves; explain the tradeoff on your own terms page if
you want. Forcing private-only would raise costs and break many models.

## DIEM caveat — handled in code

Venice can fund inference from DIEM, earned credits, bundled credits, and USD
credits. The documented funding order is **DIEM → earned → bundled → USD**. Venice
documents that a key's USD `consumptionLimit` counts USD, bundled, and earned
credits together, while DIEM is a separate bucket.

A live canary test (December 2026) confirmed that a DIEM-funded request
increments `currentPeriodUsage.diem` but leaves `currentPeriodUsage.usd` at
`0.0000`. A key with only a USD limit would therefore bypass its prepaid cap
whenever the admin account has a DIEM allowance.

The shop prevents that by creating every key with
`consumptionLimit: { usd: <face amount>, diem: 0 }` and including `diem: 0` on
every top-up cap update. That forces usage through USD/bundled/earned credits,
which count together under the USD cap.

Consequences to check before selling keys:

1. The Venice **admin account must hold USD/bundled/earned credits**. Staked
   DIEM alone will not fund customer requests. Check the account balance with
   the Admin key (`GET /api/v1/billing/balance`); on the current deployment
   automatic top-off is enabled when the balance gets low, but the shop itself
   does not monitor it.
2. Test a small key call before go-live and confirm `currentPeriodUsage.usd`
   rises and `currentPeriodUsage.diem` stays at zero.
3. Do not remove `diem: 0` without redesigning the cap: a per-key DIEM limit
   alone allows up to the cap in DIEM *and* the cap in USD/bundled credits.

Do not skip this check just because the API accepted the cap.

## Tor

`deploy/torrc.snippet` contains a minimal hidden-service block:

```text
HiddenServiceDir /var/lib/tor/navikeys/
HiddenServicePort 80 127.0.0.1:3000
```

After restarting Tor:

```bash
sudo cat /var/lib/tor/navikeys/hostname
```

Put that address in `BASE_URL`. Bind the app to `127.0.0.1`; do not expose the
Node port to the internet. The storefront loads no third-party assets and sends
no cookies.

In production, route outbound traffic through Tor as well: naviod uses
`proxy=127.0.0.1:9050` (SOCKS5) and the app uses Node 24's
`NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY=http://127.0.0.1:8118` pointing at
Tor's `HTTPTunnelPort`. Without that, Venice, Hyperliquid, and Navio peers see
your home IP even though customers only see the `.onion`. See
[`deploy/README.md`](deploy/README.md) for the complete Tor, firewall, and
client-authorized admin SSH setup.

## systemd

See `deploy/navikeys.service`. For a complete production install on a home
server, follow [`deploy/README.md`](deploy/README.md) (it covers Debian, LUKS,
Tor, naviod, ElectrumX, backups, and monitoring). A typical install:

```bash
sudo useradd --system --home /opt/navikeys --shell /usr/sbin/nologin navsvc
sudo mkdir -p /opt/navikeys /etc/navikeys /var/lib/navikeys
sudo chown -R navsvc:navsvc /opt/navikeys /var/lib/navikeys
sudo chmod 700 /var/lib/navikeys

# copy the project to /opt/navikeys, then:
# (install build-essential cmake pkg-config python3 git swig first)
cd /opt/navikeys
sudo -u navsvc -H npm ci
sudo -u navsvc -H npm run verify-native
sudo -u navsvc npm test
sudo -u navsvc npm run build

sudo install -m 600 /dev/null /etc/navikeys/navikeys.env
sudo editor /etc/navikeys/navikeys.env   # paste the production env
sudo install -m 644 deploy/navikeys.service /etc/systemd/system/navikeys.service
sudo systemctl daemon-reload
sudo systemctl enable --now navikeys
sudo journalctl -u navikeys -f
```

The unit assumes Node is at `/usr/bin/node`. Change `ExecStart` if yours is
elsewhere.

## Docker (optional)

The systemd path is the primary deployment. Docker is provided for convenience:

```bash
docker build -t navikeys .
docker compose up -d
```

`compose.yaml` binds the app to `127.0.0.1:3000` and keeps the SQLite data in a
named volume. Point host Tor at that port, or add a Tor sidecar yourself. The
container does not include Tor.

Build notes:

- The build stage uses the full `node:24-bookworm` image because it needs the
  native toolchain. The runtime stage stays on `bookworm-slim`.
- It runs a normal `npm ci`, which compiles `navio-blsct` and both
  `better-sqlite3` copies, links the SDK's bundled SQLite binding into
  `build/Release`, then runs `verify-native`.
- The first build downloads and compiles navio-core, so give it time and disk.
- Data lives in `/app/data`; mount it and back it up.

## Operations

Health check:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/healthz
```

`/healthz` returns HTTP 200 when the service is ready and 503 when the database,
price feed, or Navio watcher is unavailable. By default the body contains only
`ok`, `mode`, and `version`. Set `HEALTH_TOKEN` and send
`Authorization: Bearer <token>` to include DB status, price freshness, Navio
height/readiness, open invoices, active keys, and outstanding credit. Keep the
token out of logs and command history.

Price quotes refresh lazily on page requests, so an idle live shop reports the
stored quote as stale (`ok: false`, 503) once `PRICE_STALE_SECONDS` passes with
no traffic. The included `deploy/navikeys-healthcheck.sh` requests `/` first
to refresh the quote before checking `/healthz`, so monitoring also verifies
the Hyperliquid path (through Tor in production).

One-off reconciliation:

```bash
npm run reconcile
```

Syncs Venice usage, revokes expired keys, and deletes unrevealed secrets past
retention. It does not open the Navio wallet, so it is safe to run while the
server is up. The server already runs this every 15 minutes; the CLI is for
after configuration changes or incident response. Invoice expiry needs the
chain watcher and is handled by the running server, which also scans for
payments that arrived while it was down.

Revoke a key:

```bash
npm run revoke -- <invoice-id|venice-key-id> --yes
```

Retry a failed issuance:

```bash
npm run retry-issuance -- <invoice-id>
```

Only `PAID` or `FAILED` invoices can be retried. The script never prints the key
secret.

### Backups

Back up:

- the SQLite database (`DB_PATH`) — contains invoices and encrypted secrets
- `MASTER_KEY` — separately, ideally in a password manager or sealed backup
- the Navio mnemonic, derivation, and creation height — offline
- the `.onion` hostname/private key if you want to keep the same address

Use SQLite's backup command or stop the service for a consistent copy:

```bash
sqlite3 /var/lib/navikeys/navikeys.db ".backup '/var/backups/navikeys-$(date +%F).db'"
```

Or use the built-in online backup script, which verifies the copy and can
encrypt it with age (`BACKUP_AGE_RECIPIENT_FILE` / `--age-recipient-file`):

```bash
npm run backup-db -- --out-dir /var/backups/navikeys --keep 168
```

Add `--require-encryption` to fail closed unless the backup is age-encrypted.
`deploy/navikeys-backup.service` and `.timer` run it hourly with 7 days of
local retention, `--require-encryption`, and without loading the full
production environment; copy the encrypted backups off the machine as well —
see [`deploy/README.md`](deploy/README.md) for age key handling and restore
drills.

If you lose `MASTER_KEY`, unrevealed secrets cannot be decrypted. If you lose the
database, you lose the invoice/key mapping. The Navio wallet database is
rebuildable from the audit key and creation height.

### Logs

Request logging is disabled, so normal logs do not contain client IPs or user
agents. Errors may include invoice IDs, Venice key IDs, and upstream messages.
Do not enable verbose request logging on a public hidden service.

## Security model

- **Audit wallet only.** The server can see payments but cannot spend. The
  mnemonic never touches the shop host. `navio-sdk` 0.6.0 verifies Electrum
  transaction and output data against their hashes during sync.
- **Encrypted secrets.** Key secrets are sealed with AES-256-GCM under
  `MASTER_KEY`, revealed once, then deleted from the database.
- **No prompts.** The server is not in the inference path.
- **Feedback relay (optional).** Messages from `/feedback` are validated,
  rate-limited, and forwarded through Tor to the operator's dashboard. The
  shop does not store feedback bodies or log their contents.
- **Same-origin POST checks.** Browser POSTs with a cross-site `Origin` or
  `Sec-Fetch-Site` are rejected. There are no cookies or sessions.
- **Tor.** Keep the Node port on loopback, keep the host patched, and do not add
  a reverse proxy that logs IPs.
- **Venice admin key.** Treat it like a password. It can create and revoke keys.
- **Rate limit.** Invoice creation is token-bucketed in memory.
- **Serialized key mutations.** Top-up creation, top-up application, and reissue
  take a short-lived database lease per invoice, and the database enforces at
  most one open top-up invoice per key. This also serializes manual CLI
  operations against the running server.
- **Payment reconciliation.** Each wallet scan compares our payment rows with
  the wallet's current output set. Reorged-out outputs stop counting and
  unissued invoices are re-evaluated; a reorg after issuance is logged without
  automatically revoking the key. Deadline checks use the block timestamp when
  available, falling back to local detection time.
- **Safe orphan cleanup.** Issuance retries and reissues abort and back off if
  orphaned Venice keys cannot be listed and revoked; they do not create another
  key while cleanup is unverified.
- **DIEM-specific cap fix.** Live canary testing showed DIEM spend did not
  increment the USD usage counter, so keys are created and topped up with
  `diem: 0` to force all usage through USD/bundled/earned credits under the USD
  cap. See [`SECURITY_AUDIT.md`](SECURITY_AUDIT.md).

Residual risks:

- Tor and Navio hide network identity, but timing and payment existence can
  still leak metadata.
- Venice sees the customer's IP when the key is used.
- A compromised host can read `MASTER_KEY` and unrevealed secrets.
- A compromised Venice admin key can revoke keys or create more.
- Navio reorgs before issuance are reconciled against wallet outputs; a reorg
  after issuance is logged but does not automatically revoke the issued key.
- The 8% buffer is a policy choice, not a guarantee against a fast market.
- Price sanity guards reduce but do not eliminate thin-market or upstream-API
  manipulation risk.
- A paid top-up that cannot be applied because the key expired, was revoked, or
  became unclaimed before application is marked `FAILED` and is not refunded
  automatically.

## Limits / known gaps

- No refunds of any kind.
- No self-service recovery if a customer loses their revealed key; contact the
  operator with the invoice ID.
- Self-service reissue is disabled; operator reissue is manual and gives only
  remaining credit.
- Unrevealed secrets expire after 7 days. Operator reissue gives only remaining
  credit.
- No customer accounts, email, or support tickets beyond `CONTACT`.
- DIEM funding is blocked per key with `diem: 0` so the USD cap binds; the
  admin account must hold enough USD/bundled/earned credits, and the shop does
  not itself monitor or top up the Venice account balance.
- This repository has had an internal security review (see
  [`SECURITY_AUDIT.md`](SECURITY_AUDIT.md)) but not an independent third-party
  audit. Run it at your own risk.
- You are responsible for complying with the laws and platform terms that apply
  to you and your customers.

## Tests

```bash
npm run typecheck
npm test
```

The suite covers pricing/buffer/tax behavior, stale rates, price sanity guards
and request deduplication, invoice allocation, partial/top-up payments,
confirmations, duplicate outputs, reorg reconciliation, deadline/block-time
handling, idempotent issuance, orphan-cleanup failures, reveal-once, reissue
credit, top-up and reissue concurrency, expiry, underpayment, unclaimed
secrets, page states, health-token gating, database backups, Electrum URL
validation, limits, DRY_RUN routes, CSRF checks, and 404s. `npm run
verify-native` separately checks
every native binding, including the one the bundled SDK actually loads.

## Verifying a release

From a clean checkout with Node.js 24+ and the native build prerequisites:

```bash
./scripts/verify-release.sh
```

It runs `npm ci` (lockfile-pinned), native binding checks, typecheck, the full
test suite, and the production build, then prints the SHA-256 of
`package-lock.json` and an aggregate hash of `dist/`. Compare those hashes and
the source commit with whatever deployment you are verifying.

## License

MIT — see [`LICENSE`](LICENSE).
