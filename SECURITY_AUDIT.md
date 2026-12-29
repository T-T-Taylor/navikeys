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
