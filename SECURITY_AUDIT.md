# Security review — December 2026

This is an **internal security review** of the navikeys codebase and the
ProBook validation deployment. It is not an independent third-party audit.

## Scope

- Application code in `src/` and `public/` (HTTP routes, views, payment
  reconciliation, issuance, top-up, reissue, Venice and Navio integrations,
  pricing, SQLite schema, encryption, rate limiting, logging).
- Operational scripts and deployment templates in `scripts/` and `deploy/`.
- Dependency audit via `npm audit` and a repository secret scan.
- Live mainnet canary checks and host-level checks on the ProBook.

## Method

Manual review of every source file, deployment unit, and script; dependency
audit; secret-pattern scan; existing test suite; and live validation on the
mainnet canary (reveal-once, reissue, inference call, Venice Admin API cap
update, DIEM usage behavior, Tor egress, admin onion client auth, backup and
restore, reboot/LUKS/dropbear recovery).

## Findings

### F-01 — DIEM funding bypassed the prepaid USD cap (High, fixed)

Venice funds inference from DIEM, earned credits, bundled credits, and USD.
A live canary call with a key created with only `consumptionLimit.usd` showed
`currentPeriodUsage.diem` increasing by `0.0001` while
`currentPeriodUsage.usd` stayed at `0.0000` on an account with a DIEM
allowance. The per-key USD cap therefore did not bind for DIEM-funded calls.

**Fix:** key creation and top-up cap updates now send
`consumptionLimit: { usd: <face amount>, diem: 0 }` (`src/services/venice.ts`).
A live reissued key and a disposable test key confirmed that DIEM spend stays
zero and `currentPeriodUsage.usd` increases. A regression test was added in
`test/venice.test.ts`.

**Residual:** the Venice admin account must hold USD, bundled, or earned
credits; the shop does not monitor or top up that balance itself. The current
deployment relies on an external automatic top-off when the balance is low.

### F-02 — Reorg during the issuance window (Low, accepted residual)

Payments are reconciled against wallet outputs, and a reorg after issuance is
recorded without revoking the issued key. A deep reorg that removes a payment
during the short window while the issuer is awaiting Venice key creation can
still result in a key being issued, because the invoice is already claimed as
`ISSUING`. This requires a reorg deeper than the required 3–6 confirmations
within seconds. It is recorded here as an accepted residual risk alongside the
documented reorg-after-issuance behavior.

### F-03 — No other exploitable issues found

- `npm audit` (all and production dependencies): 0 vulnerabilities.
- Secret scan of repository files: only `REPLACE_ME` placeholders; no keys,
  mnemonics, onion private keys, or passwords committed.
- Output escaping: all dynamic page values pass through `escapeHtml`; the QR
  SVG is generated from a server-derived Navio address.
- Browser protections: strict CSP, `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy: no-referrer`, COOP/CORP, `no-store` on sensitive pages,
  and same-origin `Origin`/`Sec-Fetch-Site` checks on POSTs.
- Secrets: AES-256-GCM under `MASTER_KEY`, random 96-bit IVs, ciphertext
  cleared on reveal and revoke, keys redacted from logger config.
- Health endpoint: minimal public body; detailed metrics require a
  constant-time bearer-token check.
- Dev routes: registered only in `DRY_RUN` with mock Navio.
- Payments: idempotent by output hash, reorg-aware before issuance, block-time
  deadlines, confirmation thresholds enforced in one recomputation path, and
  serialized top-up/reissue mutations with a database-enforced single open
  top-up per key.
- Host: loopback-only services, nftables default-deny inbound, SSH key-only
  with `AllowUsers navikeys`, client-authorized admin onion (negative test
  passed), Tor-only outbound traffic for the shop, hourly encrypted backups
  with verified restore, and reboot/LUKS/dropbear recovery tested.

## Dependency update — navio-sdk 0.6.0

The initial review pinned `navio-sdk` 0.4.0. It was upgraded to 0.6.0 on
2026-12-23 after comparing with the current Navio projects. The 0.5.0 release
added, among other fixes, Electrum sync hash verification (the server's
transaction/output bytes must hash to the expected ids before the wallet
records them), safer wallet database imports, encrypted seed storage and
lock hardening, and blinding-key and swap-safety fixes.

For the shop's watch-only audit wallet the sync hash verification is the
directly relevant fix. The upgrade was verified with typecheck, 61/61 tests
(including fixed core/legacy derivation vectors), native binding checks, a
schema migration of a copy of the 0.4.0 canary wallet database, and background
sync against the local ElectrumX. Existing audit-key wallets keep their
derivation and data; new wallets use navio-core's `core` derivation, and
mnemonics created by 0.4.0 need `--derivation legacy`.

## Feedback relay — 0.1.2

An optional `/feedback` form was added for the 0.1.2 release. It accepts a
message (up to 4000 characters) and optional reply contact (up to 200
characters), rejects cross-site POSTs through the existing origin check, uses
a global token-bucket limit plus a honeypot, and forwards the message as JSON
with a Bearer token through Tor to the operator's monitoring dashboard. The
shop store never writes feedback messages to its database or logs their text;
the body is dropped after the outbound request. It is disabled unless both
`FEEDBACK_URL` and `FEEDBACK_TOKEN` are configured.

## CSRF / no-referrer fix — 0.1.4

The response and document `Referrer-Policy: no-referrer` causes browsers to
send `Origin: null` on same-origin form POSTs. The CSRF hook originally
compared every non-null `Origin` against `Host`, so real browser form
submissions (invoice creation, reveal, reissue, top-up, feedback) were
rejected with 403. The hook now accepts `Origin: null` only when the browser
also supplies `Sec-Fetch-Site: same-origin`; cross-site and missing-header
cases remain rejected. Regression tests cover the accepted no-referrer pair
and the rejected cross-site/null-origin variants.

## Key lifetime, top-up expiry, and customer guidance — 0.1.5

The default key lifetime (`KEY_TTL_DAYS`) is now 365 days. When a top-up is
applied, the key's expiry is reset to `KEY_TTL_DAYS` days from the top-up and
the same timestamp is sent to Venice in the key PATCH alongside the new USD cap
(and DIEM remains disabled). The key secret, key ID, and description are
unchanged; retries still re-send an absolute cap and expiry rather than adding
credit twice.

Customer-facing copy now explains that the network fee is paid by the wallet on
top of the invoice amount and that a shortfall can be sent to the same address
before the deadline. The invoice and key-reveal pages tell customers to save
their invoice link (the capability needed to return and top up), and a `/topup`
guide accepts an invoice link or ID and redirects to the invoice page.

Self-service reissue was removed from the public site in this release. Invoice
IDs are 26-character base32 values from 16 random bytes (128 bits), are not
listed or indexed anywhere, and request logging is disabled, so scraping or
enumeration is infeasible. However, the invoice link is a bearer capability:
anyone who obtains a leaked link can view that invoice and, while unrevealed,
reveal the key or top it up. Public reissue was worse because a leaked link
could revoke and replace an already-revealed key and take the remaining credit.
The `/i/:id/reissue` route and button are removed. Recovery is operator-only via
`npm run reissue -- <invoice-id>` (local host access required, confirmation
prompt, no secret printed). Top-up and reveal still rely on keeping the invoice
link private, which the UI now states explicitly.

## Out of scope / not independently verified

- Independent third-party penetration test or code audit.
- Upstream dependencies and native libraries (`naviod`, ElectrumX,
  `navio-sdk`, `@nav-io/navio-blsct`, `better-sqlite3`, Venice APIs).
- Legal, tax, and regulatory compliance.
- Operational security of the admin workstation, offline backups, and
  password manager beyond the checks noted here.

## Reporting

Report suspected vulnerabilities privately through the contact published on the
storefront (or directly to the operator). Avoid public disclosure until a fix
is deployed.

## Status

Internal review complete. An independent third-party audit is still
recommended before scaling beyond the validation launch.

---

# Hardening audit — December 30, 2026 (release 0.1.6)

This is a second **internal** audit covering the application, the live
ProBook host, and the admin-PC monitor. It is not an independent third-party
audit. Scope: every source file and script, live systemd/Tor/SSH/nftables/
filesystem configuration, dependency audit (`npm audit`: 0 vulnerabilities),
repository history secret scan, and the monitor server/dashboard.

## Findings fixed

### A-01 — Offsite backups had gone stale; monitor secrets lacked a backup (High, operational)

Hourly encrypted backups were current on the ProBook, but the admin-PC copy
under `offsite-backups/` was last refreshed on December 23. A disk failure
would have lost all later invoices/key state. The monitor's tokens and Tor
hidden-service key were also not in the encrypted offsite backup set.

**Fix:** the admin PC now runs a pinned-host-key `pull-offsite.sh` loop every
30 minutes, which copies only `.age` files over SSH (using the password only
for the remote `sudo` prompt), validates the age header, keeps four days
locally, and logs without secrets. The newest backup was pulled immediately,
and an encrypted `monitor-secrets-*.tar.gz.age` bundle (monitor env, hidden
service key, state, scripts) was created in `offsite-backups/`. The offline
copies of the age private key, wallet mnemonic, `MASTER_KEY`, and monitor
bundle still must be kept on separate physical media by the operator.

### A-02 — Tor-only egress was configuration-only (High, privacy)

Node and naviod were configured to use Tor's loopback proxies, but the host
had no enforcement if a proxy variable was lost or a code path connected
directly: direct clearnet connections would have used the home IP.

**Fix:** `navikeys.service`, `naviod.service`, `electrumx.service`, and
`navikeys-healthcheck.service` now set `IPAddressDeny=any` with
`IPAddressAllow=localhost`. The kernel rejects any non-loopback socket from
those services even if Tor/proxy settings are wrong; Tor itself and OS
maintenance services still need direct egress.

### A-03 — Backup job inherited every production secret; encryption was optional (Medium)

`navikeys-backup.service` loaded the full `navikeys.env` and then spawned
`age`, giving the backup script and `age` the Venice admin key, `MASTER_KEY`,
health/feedback tokens, and audit key. Running `backup-db` without a
recipient silently produced plaintext backups; a failed `age` run left the
plaintext copy on disk.

**Fix:** the unit now loads only `DB_PATH` plus `backup.env` (the public age
recipient), runs `backup-db --require-encryption`, and `--require-encryption`
fails before writing when no recipient is configured and deletes plaintext on
encryption failure. `src/config.ts` also requires `https://` for
`VENICE_API_BASE` and minimum token lengths in live mode.

### A-04 — Restoring an older database could reuse Navio subaddress indices (Medium)

The subaddress cursor lived only in `invoices`/`settings`. After restoring a
backup, new invoices could be assigned indices that belonged to invoices lost
in the restore; existing on-chain outputs for those old subaddresses could
then be counted toward a new invoice.

**Fix:** invoice subaddress indices are now random unused 31-bit values
instead of a sequential cursor in the database. A restored or fresh DB will
not replay lost indices in practice. The SDK derivation and BLSCT key
serialization were verified at the top of the 31-bit range.

### A-05 — Monitor dashboard was reachable via DNS rebinding and had no POST origin check (Medium)

The loopback-only dashboard accepted any `Host` header, and its delete
endpoint accepted cross-site POSTs. A malicious website could resolve its own
hostname to 127.0.0.1 and read feedback or trigger deletes in a browser on the
admin PC.

**Fix:** the dashboard now rejects any Host other than
`localhost:3090`/`127.0.0.1:3090`/`[::1]:3090` and rejects POSTs with a
cross-site `Sec-Fetch-Site` or mismatched `Origin`. It remains a local,
single-user dashboard without login; JSON endpoints also now send
`X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`.

### A-06 — Reissue could over-issue credit when Venice usage lookup failed (Medium, operator-only)

The operator reissue CLI caught a failed `getKey` read, logged a warning, and
continued with the local cached usage, which could create a replacement key
with more remaining credit than the old key actually had.

**Fix:** `KeyService.reissue` now aborts with HTTP 502 and makes no changes if
it cannot read the current key usage from Venice. Regression test added.

### A-07 — Service user owned its own code; core dumps and kernel defaults were not hardened (Medium)

`/opt/navikeys` was owned by `navsvc`; systemd units lacked
`LimitCORE=0`, `ProtectKernelLogs`, `ProtectProc`/`ProcSubset`,
`RestrictRealtime`, `RestrictSUIDSGID`, and native syscall architecture
restrictions. Kernel defaults had `kptr_restrict=0` and `ptrace_scope=0`, and
ICMP redirects were accepted.

**Fix:** `/opt/navikeys` is root-owned and not group/world-writable; units
were hardened and verified to still run Node, better-sqlite3, curl, and
health checks. `deploy/90-navikeys-hardening.conf` sets kptr/dmesg/ptrace/
protected-link/redirect defaults. Core dumps are disabled for the shop,
backup, and healthcheck units.

### A-08 — Password-like value and setup scripts in the admin login's home (Medium, operational)

A password-like 10-character string was in `/home/navikeys/.bash_history`, and
the temporary `fix*.sh` setup scripts were still in the home directory. It
did not match the current sudo password, but may have been an earlier or
reused credential.

**Fix:** shell history was cleared and setup scripts removed. **Operator
action:** rotate any password that may have matched that string (console,
sudo, Venice dashboard) and avoid typing secrets at a shell prompt.

### A-09 — Healthcheck missed `/var` usage and pending reboot requirements (Low)

The healthcheck only checked `/` usage, while the database and backups live
on the separate `/var` volume, and it did not flag
`/var/run/reboot-required` after kernel updates.

**Fix:** the healthcheck now checks both `/` and `/var` at 90% (configurable)
and marks the heartbeat failed if a reboot is required.

## Residual risks and recommendations

- **Price-manipulation window (business/financial, open):** Hyperliquid's NAV
  spot book is thin. Mid and mark are compared and a 20% step guard is used,
  while the customer buffer is 8%; a manipulated print within the guard could
  still sell credit below cost in bursts. Consider lowering the guard
  (for example to 10%) or adding a second independent price source, and keep
  `MAX_OUTSTANDING_USD_CENTS` low until then.
- **Global invoice limiter is also a DoS surface (availability, accepted):**
  a single actor can consume the 20/hour global invoice/top-up bucket and
  pause sales, and persistent creation grows the invoice/subaddress table.
  Tor hidden-service PoW/max-streams or per-circuit rate limiting would be
  the next step if abuse appears.
- **Monitor is single-instance and local-only:** if the admin PC sleeps or
  the monitor process exits, no alert occurs until it is seen. `boot.sh`
  starts it once and Windows reboot/logon autostart has not been reboot-
  tested. Add a supervisor/restart loop and consider an independent push
  channel if alerts while the PC is off are required.
- **Offline custody is still an operator task:** verify separate offline
  copies of the age private key, wallet mnemonic/derivation/height,
  `MASTER_KEY`, and the new monitor-secrets archive. Do not store them only
  on the admin PC alongside the offsite backups.
- **Bearer invoice links:** anyone with an invoice link can view/top up that
  invoice and, if unrevealed, reveal the key. Public reissue is gone; keep
  link privacy guidance.
- **Disk health:** SMART still reports 24 reallocated sectors, 0 pending, 0
  uncorrectable. Weekly checks continue; replace the HDD or move to the HP 14
  if the count grows or SMART warns.
- **Independent third-party audit** is still recommended before scaling.
