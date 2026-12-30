# Home-server production runbook

This is the deployment plan for a dedicated home laptop running the shop
behind Tor, with **all outbound traffic routed through Tor** and full-disk
encryption unlocked by passphrase at boot.

Target shape:

```text
                    Tor network
                        |
        +---------------+----------------+
        |                                |
  public onion :80               admin onion :22
        |                         (client auth)
        v                                v
  127.0.0.1:3000                    127.0.0.1:22
   navikeys  ──ws──>  ElectrumX  ──RPC──>  naviod
        \                                   |
         \── HTTPS via Tor HTTPTunnelPort ──+──> Venice Admin API, Hyperliquid
                                 naviod P2P ──> Tor SocksPort
```

Host services: `tor`, `naviod`, `electrumx`, `navikeys`, plus the
`navikeys-backup` and `navikeys-healthcheck` timers. Everything binds loopback;
the router has **no port forwards**.

Decisions already made:

- Home laptop, Debian 13 (trixie), headless.
- LUKS full-disk encryption, passphrase entered at boot (console or
  `dropbear-initramfs` from the LAN). No TPM auto-unlock.
- Tor egress for Venice, Hyperliquid, and Navio P2P.
- No automatic reboots after kernel updates: a reboot needs the passphrase.

> This runbook is written for the HP ProBook 6450b validation host. Tick items
> off as you go and fix anything that differs on the actual box.

## 1. Hardware

Current decision: **use the HP ProBook 6450b as-is** for the validation
launch and do not buy upgrades until there is real demand. The
HP 14-ck0065st with an SSD is the post-validation target, not a prerequisite.

The ProBook is a 2010-era Core i5 with 2–8 GB DDR3, a 2.5" SATA HDD, wired
gigabit Ethernet, and a 15-year-old battery. Debian 13 still supports this
CPU (`amd64`), and the stack is small: on the canary, naviod uses ~90 MB RAM,
ElectrumX ~45 MB, and navikeys ~110 MB. **4 GB RAM is comfortable**; 2 GB is
tight during native builds but may work with encrypted swap. Disk use is also
small: naviod ~0.7 GB, ElectrumX ~0.4 GB, and the shop database under 1 MB.

The real risks are the **old HDD** (data loss, slow builds/updates) and the
**old battery/thermals** (no UPS if it cannot hold charge; heat if the lid is
closed). The no-cost mitigations below and in sections 9–10 are required
before taking real payments.

- [ ] Back up any existing data on the ProBook first; the install wipes the
  selected disk.
- [ ] Record the hardware from the BIOS or installer shell: RAM, and
  `uname -m` / `lscpu | grep 'Model name'`. Both candidate laptops are x86_64.
- [ ] Wired Ethernet: confirm the link comes up in the installer. If it does
  not, use a Debian image/component with `non-free-firmware` or temporary USB
  tethering; do not buy a dongle before demand.
- [ ] BIOS: set SATA mode to **AHCI** (not IDE/RAID), set boot order as
  needed, disable unused radios, and enable "power on when AC is restored" if
  available. No SSD or UEFI step for now.
- [ ] No router port forwards. Wired Ethernet is primary; a Wi-Fi fallback
  profile may be configured with NetworkManager (name the Wi-Fi interface in
  the firewall's LAN SSH rule) but must keep a **higher route metric** than
  Ethernet so wired stays preferred while attached. Optionally reserve the
  LAN address for dropbear unlock. On the current ProBook the interfaces are
  `enp0s25` (direct Ethernet/ICS, `192.168.137.0/24`) and `wlo1`
  (home Wi-Fi, `192.168.0.0/24`); both LAN SSH rules are in
  `deploy/nftables.conf`.
- [ ] Dedicate the machine to the shop; do not dual-boot or use it as a
  desktop.
- [ ] Keep it on AC power. On the ProBook keep the **lid open or elevated and
  ventilated** so the HDD does not bake in a closed chassis; the screen can
  blank. `deploy/lid.conf` prevents suspend even if the lid is closed. Enable
  battery charge limiting in BIOS if available. Inspect the battery for
  swelling; if swollen, remove it before powering on and run on AC only.
- [ ] Accept the availability limits of a no-spend launch: if the old battery
  is dead, a power outage stops the shop and needs the LUKS passphrase at the
  LAN/console when power returns. Do not buy a UPS until demand justifies it.
- [ ] Keep everything needed to rebuild off the ProBook: offline wallet backup,
  `MASTER_KEY` escrow, LUKS passphrase, age backup key, and the repository.
- [ ] After Debian is installed (section 2), check the HDD with SMART before
  going live. If SMART is FAILED, or pending/uncorrectable sectors are
  non-zero, do not use that disk for real payments — switch to the
  HP 14-ck0065st as-is and check its HDD. That is a swap, not an upgrade.
  A **stable** nonzero reallocated-sector count is acceptable only for the
  validation launch, with overall SMART `PASSED`, zero pending/uncorrectable
  sectors, offsite backups, and weekly SMART checks; if the count grows or
  SMART warns, move to the HP 14 immediately. (Current ProBook: 24
  reallocated sectors, 0 pending/uncorrectable, overall `PASSED`.)

### Upgrade trigger (after demand is proven)

Do not buy anything until the validation period shows demand (suggested
trigger: **10 paid invoices or $200 in credit sold**, whichever comes first).
Then move to the **HP 14-ck0065st + 2.5" SATA SSD** (or M.2 SSD) rather than
spending on the ProBook; it is newer, faster, and has a better battery. Add RAM
only if the ProBook is actually short — 4 GB is plenty for runtime; 2 GB is
the only case worth checking. If the ProBook HDD fails before demand, use the
HP 14 as-is with its existing HDD rather than buying parts.

## 2. Debian 13 install

- [ ] Download the Debian 13 `amd64` netinst ISO and verify its SHA256 and
  signature against <https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/>.
- [ ] Install:
  - hostname e.g. `navikeys`, no root login (use the first user as admin),
    create the admin account **`navikeys`** (matches `sshd-hardening.conf`).
  - guided partitioning: **entire disk, encrypted LVM** (LUKS2, strong
    passphrase stored in your password manager, never on the server). This
    also encrypts swap.
  - software: **SSH server** and **standard system utilities** only. No
    desktop environment. If a desktop was installed by mistake, disable
    `gdm3` and the desktop daemons. Before purging desktop metapackages with
    `--auto-remove`, mark critical packages manual first (`sudo`, `network-manager`,
    `wpa_supplicant`, `openssh-server`, firmware): if they were pulled in only
    as dependencies, autoremove would remove them too.
  - wired network only (a Wi-Fi fallback can be added later as in section 1).
- [ ] Record the LUKS passphrase in your password manager. There is no
  recovery if it is lost.
- [ ] Copy this repository onto the server over SSH (for example with `rsync`
  from the admin machine into `/home/navikeys/navikeys-src/`, excluding
  `.env`, `data/`, `*.db*`, and any canary wallet/DB) and run the `deploy/...`
  commands below from that directory. Section 8 installs the app itself into
  `/opt/navikeys`; never copy the canary `.env`, database, or wallet.
- [ ] First boot: log in on the console, then update:

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y unattended-upgrades chrony nftables tor \
  dropbear-initramfs cryptsetup-initramfs age curl sqlite3 ca-certificates \
  smartmontools lm-sensors \
  git build-essential cmake pkg-config swig python3 python3-venv python3-dev \
  libssl-dev libsqlite3-dev libevent-dev libboost-dev libzmq3-dev ninja-build
sudo timedatectl set-timezone UTC
sudo systemctl enable --now chrony
```

- [ ] Check the ProBook HDD and swap **before** going further:

```bash
lsblk -d -o NAME,MODEL,SIZE,ROTA
sudo smartctl -H /dev/sda
sudo smartctl -a /dev/sda | grep -iE 'Reallocated|Pending|Uncorrectable|Temperature'
sudo systemctl enable --now smartd
swapon --show
```

  Stop and switch to the HP 14's HDD (reinstall) if SMART is not `PASSED` or
  pending/uncorrectable sectors are non-zero (see the validation exception
  for a stable nonzero reallocated count above). `swapon --show` should list
  the encrypted swap created by guided partitioning; if it is empty, add an
  encrypted swap volume before building or running the services.

Install **Node.js 24** (the distro package may be older). Either use
NodeSource's 24.x repository (provides `/usr/bin/node`) or extract the
official `node-v24.x.y-linux-x64.tar.xz` after checking `SHASUMS256.txt`, and
point the units at that binary. Confirm with `node --version` (must be
v24.0.0 or later).

- [ ] Configure unattended security upgrades but **disable automatic
  reboot**, because a reboot stops at the LUKS prompt:

```bash
sudo dpkg-reconfigure -plow unattended-upgrades   # choose Yes
grep -R "Automatic-Reboot" /etc/apt/apt.conf.d/   # keep it false
```

Check `/var/run/reboot-required` periodically and reboot only when you can
unlock the disk. On a 24/7 box, unattended-upgrades may need `chrony` time
sync working first.

- [ ] Disable suspend/lid sleep and install the lid drop-in:

```bash
sudo mkdir -p /etc/systemd/logind.conf.d
sudo install -m 644 deploy/lid.conf /etc/systemd/logind.conf.d/lid.conf
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
```

The drop-in takes effect on the next reboot (or after `systemd-logind`
restarts, which can disturb your session).

## 3. Encrypted boot unlock from the LAN

Skip this if you are happy to attach a keyboard and monitor after a reboot.
Otherwise install `dropbear-initramfs` so the laptop runs a tiny SSH server
before unlocking; it only runs on the LAN and only allows `cryptroot-unlock`.

- [ ] On your admin laptop, ensure you have an SSH public key
  (`~/.ssh/id_ed25519.pub`).
- [ ] On the server:

```bash
sudo install -d -m 700 /etc/dropbear/initramfs
sudo tee /etc/dropbear/initramfs/authorized_keys >/dev/null <<'EOF'
ssh-ed25519 AAAA...REPLACE_WITH_ADMIN_LAPTOP_PUBKEY...
EOF
sudo chmod 600 /etc/dropbear/initramfs/authorized_keys

# Newer dropbear-initramfs (Debian 12+) uses this file and directory.
sudo tee /etc/dropbear/initramfs/dropbear.conf >/dev/null <<'EOF'
DROPBEAR_OPTIONS="-p 2222 -s -j -k -I 300 -c cryptroot-unlock"
EOF

# Let the initramfs get a LAN address via DHCP (or use a static ip=... line).
grep -q '^IP=' /etc/initramfs-tools/initramfs.conf || echo 'IP=dhcp' | sudo tee -a /etc/initramfs-tools/initramfs.conf
sudo update-initramfs -u
```

- [ ] Test on the next reboot **with a keyboard/monitor nearby as fallback**:
  from the LAN, `ssh -p 2222 -o UserKnownHostsFile=~/.ssh/known_hosts_initramfs root@<lan-ip>`
  then run `cryptroot-unlock` and type the passphrase (it is not echoed).
  Use a separate known-hosts file because the initramfs host key is not the
  running system's host key. The initramfs DHCP lease can differ from the
  running system's address (observed on the ProBook: `.161` in initramfs,
  `.151` after boot), so scan the LAN for port 2222 if the usual IP does not
  answer.
- [ ] Remove the temporary authorized key if you ever lose the admin laptop;
  keep a copy of the unlock private key backed up (it is a password-equivalent
  for disk unlock).

## 4. Base hardening

- [ ] Add your admin laptop's public key to `/home/navikeys/.ssh/authorized_keys`
  and confirm you can log in with it.
- [ ] Install the SSH drop-in, test the config while keeping the current
  session open:

```bash
sudo install -m 644 deploy/sshd-hardening.conf /etc/ssh/sshd_config.d/10-navikeys.conf
sudo sshd -t && sudo systemctl reload ssh
```

  Adjust `AllowUsers` if your admin user is not `navikeys`. Password logins
  and root logins are now disabled.
- [ ] Firewall: copy `deploy/nftables.conf` to `/etc/nftables.conf`. If you
  want LAN SSH as a fallback, uncomment the LAN rule and set your interface
  (`ip -br link`) and subnet; otherwise leave it commented and use the Tor
  admin onion. Then:

```bash
sudo nft -c -f /etc/nftables.conf
sudo systemctl enable --now nftables
sudo nft list ruleset
```

- [ ] Harden kernel defaults:

```bash
sudo install -m 644 deploy/90-navikeys-hardening.conf /etc/sysctl.d/90-navikeys-hardening.conf
sudo sysctl --system
```

  The systemd units also use `IPAddressDeny=any` with
  `IPAddressAllow=localhost` so the shop, naviod, and ElectrumX fail closed if
  a proxy setting is lost instead of leaking the home IP directly.

- [ ] Confirm no public ports are reachable from the internet (the router
  has no port forwards; `ss -lntp` should show only loopback/LAN binds).

## 5. Tor and the admin onion

- [ ] Check `/etc/tor/torrc` for existing `SocksPort`/`HTTPTunnelPort` lines,
  then append `deploy/torrc.snippet` (it opens loopback SOCKS 9050 and HTTP
  tunnel 8118, the public storefront onion, and the admin SSH onion).
- [ ] `sudo systemctl restart tor` and check `sudo journalctl -u tor -n 50`.
- [ ] Record the two onion addresses:

```bash
sudo cat /var/lib/tor/navikeys/hostname
sudo cat /var/lib/tor/navikeys-admin-ssh/hostname
```

  Put the first in `BASE_URL` later. Do not share the admin onion.

### Admin SSH onion with client authorization

Generate the client keypair on the **admin laptop**, not the server. Only the
`.auth` public-key file goes to the server.

```bash
# On the admin laptop
openssl genpkey -algorithm x25519 -out admin-ssh.prv.pem
openssl pkey -in admin-ssh.prv.pem -pubout -out admin-ssh.pub.pem
pub=$(grep -v ' PUBLIC KEY' admin-ssh.pub.pem | base64 -d | tail -c 32 | base32 | tr -d '=\n')
prv=$(grep -v ' PRIVATE KEY' admin-ssh.prv.pem | base64 -d | tail -c 32 | base32 | tr -d '=\n')
echo "public: $pub"
```

- [ ] On the server, install the public half:

```bash
sudo install -d -m 700 -o debian-tor -g debian-tor /var/lib/tor/navikeys-admin-ssh/authorized_clients
echo "descriptor:x25519:$pub" | sudo tee /var/lib/tor/navikeys-admin-ssh/authorized_clients/laptop.auth >/dev/null
sudo chown debian-tor:debian-tor /var/lib/tor/navikeys-admin-ssh/authorized_clients/laptop.auth
sudo chmod 600 /var/lib/tor/navikeys-admin-ssh/authorized_clients/laptop.auth
sudo systemctl reload tor
```

- [ ] On the admin laptop (system Tor), create a `ClientOnionAuthDir` with
  mode 700 owned by the Tor user (Debian: `debian-tor`), add
  `ClientOnionAuthDir /var/lib/tor/onion_auth` to its `torrc`, and write
  `/var/lib/tor/onion_auth/navikeys-admin.auth_private` containing:

```text
<56-char admin onion without .onion>:descriptor:x25519:<prv>
```

  Reload Tor on the laptop, then connect from the admin laptop (install
  `netcat-openbsd`):

```bash
ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:9050 %h %p' navikeys@<admin-onion>
```

- [ ] Verify that connecting **without** the client key fails (it should).
  Delete the temporary PEM files from the laptop after saving the private key
  in your password manager; never copy it to the server.
- [ ] If you ever remove every file from `authorized_clients/`, the admin
  onion becomes public to anyone with the address. Keep at least one valid
  `.auth` file on a live service.

### Tor egress

`deploy/navikeys.env.example` sets `NODE_USE_ENV_PROXY=1`,
`HTTPS_PROXY`/`HTTP_PROXY=http://127.0.0.1:8118`, `NO_PROXY=127.0.0.1,localhost`,
and `PRICE_FETCH_TIMEOUT_MS=15000`. `deploy/navio.conf.example` sets
`proxy=127.0.0.1:9050` for naviod. Neither API is reachable without Tor
proxying on this setup; if Tor is down, price fetches fail and the shop pauses
new invoices after the stale window rather than leaking clearnet traffic.

## 6. Navio node (`naviod`)

- [ ] Download a pinned `naviod`/`navio-cli` release from
  <https://github.com/nav-io/navio-core/releases>. Verify `SHA256SUMS` and its
  signature before installing to `/usr/local/bin/` (mode 755). The canary ran
  v0.2.3.
- [ ] Create the service user and directories:

```bash
sudo useradd --system --home /var/lib/naviod --shell /usr/sbin/nologin navio
sudo install -d -m 750 -o root -g navio /etc/navio
sudo install -m 640 -o root -g navio /dev/null /etc/navio/navio.conf
```

- [ ] Fill `/etc/navio/navio.conf` from `deploy/navio.conf.example`; generate
  `rpcpassword` with `openssl rand -hex 32` and keep it matching the
  `DAEMON_URL` you will put in ElectrumX's env. The config sets RPC to
  loopback, `disablewallet=1`, `txindex=1`, and routes P2P through Tor
  (`listen=0`, `listenonion=0`).
- [ ] Install and start the unit, then watch initial sync through Tor:

```bash
sudo install -m 644 deploy/naviod.service /etc/systemd/system/naviod.service
sudo systemctl daemon-reload
sudo systemctl enable --now naviod
sudo journalctl -u naviod -f
sudo -u navio navio-cli -conf=/etc/navio/navio.conf getblockchaininfo
```

  Wait until `initialblockdownload` is false and the height matches the
  network tip before starting ElectrumX. Tor sync is slower than clearnet;
  the chain is small today but expect this to take a while. If sync stalls,
  check `journalctl -u tor` and that port 9050 is listening.

## 7. ElectrumX

Pin the working Navio fork commit (the canary was on `88c3e7e7`):

```bash
sudo git clone https://github.com/nav-io/electrumx.git /opt/electrumx
cd /opt/electrumx
sudo git checkout 88c3e7e7d7480a9966f1e2d66e0c943861dbab60
sudo python3 -m venv venv
sudo ./venv/bin/pip install --upgrade pip
sudo ./venv/bin/pip install -r requirements.txt
sudo useradd --system --home /var/lib/electrumx --shell /usr/sbin/nologin electrumx
sudo chown -R electrumx:electrumx /opt/electrumx
sudo install -d -m 750 -o root -g electrumx /etc/electrumx
sudo install -m 640 -o root -g electrumx deploy/electrumx.env.example /etc/electrumx/electrumx.env
sudo editor /etc/electrumx/electrumx.env   # set DAEMON_URL password
sudo install -m 644 deploy/electrumx.service /etc/systemd/system/electrumx.service
sudo systemctl daemon-reload
sudo systemctl enable --now electrumx
sudo journalctl -u electrumx -f
```

Wait for the log to show it is caught up and listening on `ws://127.0.0.1:50003`.
Keep it loopback-only; `deploy/electrumx.env.example` already does that.

## 8. Navikeys install and secret ceremony

Do the wallet and key generation **offline** (not on the server):

- [ ] On an offline/trusted machine with the project checked out and
  `npm ci` completed, get the current Navio chain tip (`navio-cli getblockcount`)
  and run:

```bash
npm run make-wallet -- --height <tip> --out wallet-backup.json
```

  This prints the 24-word spending mnemonic (never put it on the server).
  New wallets use the navio-core-compatible `core` derivation and store
  `derivation` in the JSON. The existing v0.1.0 production wallet was created
  with `navio-sdk` 0.4.0's `legacy` derivation; re-derive it with
  `--derivation legacy` and confirm `address0` and `auditKey` match the offline
  backup. `navio-core` cannot restore that legacy phrase as a mnemonic; if you
  ever need to sweep with `navio-core`, import its legacy master seed instead.
  Back up `wallet-backup.json` offline in two safe places and verify you can
  restore from it. Copy **only** the audit key and creation height to the
  server.
- [ ] Generate a fresh production `MASTER_KEY` (`openssl rand -hex 32`) and
  store it in your password manager/sealed offline backup, separate from the
  database backups.
- [ ] Create a fresh Venice **Admin** API key for production and a random
  `HEALTH_TOKEN` (`openssl rand -hex 24`). Current deployment decision: reuse
  the existing canary Admin key; rotate it if compromised.
- [ ] On the server, install the app under a dedicated service account
  **`navsvc`** (separate from the `navikeys` admin login):

```bash
sudo useradd --system --home /opt/navikeys --shell /usr/sbin/nologin navsvc
sudo install -d -m 750 -o root -g navsvc /etc/navikeys
sudo install -d -m 700 -o navsvc -g navsvc /var/lib/navikeys
sudo git clone <your-repo> /opt/navikeys   # or rsync the project excluding data/
cd /opt/navikeys
# Build as navsvc, then make the deployed code root-owned and read-only to it.
sudo chown -R navsvc:navsvc /opt/navikeys
sudo -u navsvc -H env JOBS=1 npm ci
sudo -u navsvc -H npm run verify-native
sudo -u navsvc npm test
sudo -u navsvc npm run build
sudo chown -R root:root /opt/navikeys
sudo chmod -R go-w /opt/navikeys
```

  `npm ci` is the slowest step on the ProBook's HDD (expect tens of minutes).
  `JOBS=1` keeps native builds from exhausting memory on a 2–4 GB machine.
  Run `npm run verify-native` before continuing; a failed native check means
  do not deploy that build. Do not leave `/opt/navikeys` owned by the service
  account.

  If the repo has no remote yet, copy it with `rsync -a --exclude data
  --exclude .env --exclude '*.db*'`. Never copy the canary wallet, canary DB,
  or canary `.env`.
- [ ] Create `/etc/navikeys/navikeys.env` from `deploy/navikeys.env.example`
  (mode 600 root:root), filling in the onion URL, audit key, creation height
  (the current tip at wallet creation, not the block of the first payment),
  Venice admin key (current decision: existing canary Admin key), `MASTER_KEY`,
  and `HEALTH_TOKEN`. Double-check that `NAVIO_AUDIT_KEY` is the 160-hex
  **audit key**, never the mnemonic.
- [ ] Install and start the service:

```bash
sudo install -m 644 deploy/navikeys.service /etc/systemd/system/navikeys.service
sudo systemctl daemon-reload
sudo systemctl enable --now navikeys
sudo journalctl -u navikeys -f
```

- [ ] Smoke checks:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/healthz
# detailed view without printing the token into shell history:
token=$(sudo sed -n 's/^HEALTH_TOKEN=//p' /etc/navikeys/navikeys.env)
curl -s -H "Authorization: Bearer $token" http://127.0.0.1:3000/healthz | jq
unset token
```

  Expect HTTP 200, `ok: true`, `mode: live`, Navio ready, and a fresh
  `hyperliquid` price source. View the storefront from another machine using
  Tor Browser at the `.onion` address. Check the logs for errors; a
  `hyperliquid (stored)` price means the Tor price fetch has not succeeded
  yet.

- [ ] Before going live, do the canary checks from the main README on a
  small invoice (reveal-once, inference call, and confirm
  `currentPeriodUsage.usd` rises while `diem` stays 0). Operator reissue can
  be tested with `npm run reissue -- <invoice-id>`. A paid top-up test is
  still needed. Check the Venice admin account balance
  (`GET /api/v1/billing/balance`) covers `MAX_OUTSTANDING_USD_CENTS`, because
  keys are created with `diem: 0` and cannot spend DIEM. Wait for the security
  audit before advertising the shop.

## 9. Backups and restore

The database backup holds invoices and AES-GCM-encrypted secrets. It is
useless without `MASTER_KEY`, so escrow the key separately offline.

- [ ] Offline: `age-keygen -o backup-key.txt`. Store the private key offline
  in two safe places. Put only the public `age1...` line in
  `/etc/navikeys/backup-recipient.txt` (mode 644 root:root).
- [ ] On the server:

```bash
sudo install -m 640 -o root -g navsvc deploy/backup.env.example /etc/navikeys/backup.env
sudo install -d -m 700 -o navsvc -g navsvc /var/backups/navikeys
sudo install -m 644 deploy/navikeys-backup.service /etc/systemd/system/
sudo install -m 644 deploy/navikeys-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now navikeys-backup.timer
sudo systemctl start navikeys-backup.service
sudo journalctl -u navikeys-backup -n 20
sudo ls -l /var/backups/navikeys/
```

  Backups land in `/var/backups/navikeys/` as `navikeys-YYYYMMDD-HHMMSS.db.age`,
  mode 600, hourly with the newest 168 kept (7 days). The unit runs with
  `--require-encryption`, loads only `DB_PATH` plus
  `/etc/navikeys/backup.env` (not the full production env), and fails closed
  rather than leaving a plaintext backup if `age` fails.
- [ ] Copy the `.age` files **off the laptop**. On the ProBook this is a hard
  go-live requirement, not optional: otherwise the only copy of the database
  sits on a 15-year-old HDD. Use whichever no-cost option you already have —
  the admin laptop, a USB drive kept elsewhere, or an offsite host over Tor
  (for example `rclone` through `HTTPS_PROXY=http://127.0.0.1:8118`, or a
  second machine you control). The files are tiny (~180 KB); automate a pull
  at least hourly and alert on staleness. The admin laptop should pull the
  newest `.age` file into `/home/ttayl/navikeys-admin/offsite-backups/` and
  keep the offline copies of `backup-key.txt`, `wallet-backup.json`,
  `prod-secrets.env`, monitor tokens, and both Tor hidden-service keys
  separate from the laptop. Test that you can decrypt a backup on an offline
  machine that has `backup-key.txt`:

```bash
age -d -i backup-key.txt navikeys-YYYYMMDD-HHMMSS.db.age > /tmp/restore-test.db
sqlite3 /tmp/restore-test.db 'PRAGMA integrity_check; SELECT COUNT(*) FROM invoices;'
```

- [ ] Restore drill: stop `navikeys`, put the decrypted DB at
  `DB_PATH` owned by `navsvc` (mode 600), make sure `MASTER_KEY` in
  `/etc/navikeys/navikeys.env` matches the backup, and start the service.
  The derived audit-wallet database (`navio-wallet.db`) is rebuildable from
  `NAVIO_AUDIT_KEY` + `NAVIO_CREATION_HEIGHT`; allow it to rescan. New
  invoices use random 31-bit subaddress indices, so restoring an older DB
  cannot reuse an index from a lost invoice and miscredit its old on-chain
  outputs. Never delete the shop DB while invoices are open.
- [ ] Also back up (encrypted, offline) the `.onion` private keys if you want
  to keep the same addresses after a disk loss: `/var/lib/tor/navikeys/` and
  `/var/lib/tor/navikeys-admin-ssh/`. Do not restore the admin onion's
  `authorized_clients/` blindly to a new host without reviewing it.

## 10. Monitoring

- [ ] Create a check at a push-heartbeat service (healthchecks.io or
  self-hosted) with a 15-minute period, alerting on missed and failed pings.
  Put its ping URL in `/etc/navikeys/healthcheck.env` (mode 600 root:root)
  from `deploy/healthcheck.env.example`.
- [ ] Install the timer:

```bash
sudo install -m 644 deploy/navikeys-healthcheck.service /etc/systemd/system/
sudo install -m 644 deploy/navikeys-healthcheck.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now navikeys-healthcheck.timer
sudo systemctl start navikeys-healthcheck.service
sudo journalctl -u navikeys-healthcheck -n 20
```

  Every 5 minutes it requests `/` to warm the quote, checks `/healthz` and
  disk usage on `/` and `/var` (<90% default), flags a pending
  `/var/run/reboot-required`, and pings the heartbeat through Tor. If the
  laptop, Tor, or the shop is down, the missed ping alerts you. A failed ping
  goes to `<url>/fail`.
- [ ] Watch `/var/run/reboot-required`, battery condition, and disk space
  during periodic logins. On the ProBook, check SMART weekly:

```bash
sudo smartctl -H /dev/sda
sudo smartctl -a /dev/sda | grep -iE 'Reallocated|Pending|Uncorrectable|Temperature'
sudo journalctl -u smartd -n 20
```

  If reallocated/pending sectors grow or SMART warns, stop taking payments
  and move to the HP 14. Consider a local `systemd` timer to log if a reboot
  is pending, but do not auto-reboot.

## 11. Go-live checklist

- [ ] Debian updates applied; SSH password auth off; nftables active; no port
  forwards on the router.
- [ ] LUKS passphrase backed up; dropbear LAN unlock tested; reboot works
  unattended only up to the unlock prompt.
- [ ] Tor shows both onions; admin onion rejects clients without the key.
- [ ] `naviod` synced through Tor; `electrumx` caught up on loopback.
- [ ] Production wallet generated offline, mnemonic, derivation and creation
  height backed up and restore verified; server has only the audit key;
  spending key never touched the server.
- [ ] Fresh `MASTER_KEY` generated for production. Venice admin key: operator
  decision is to keep the current canary Admin key; rotate it if compromised.
- [ ] `/healthz` 200 with `ok: true`, mode `live`, fresh price source;
  storefront loads over Tor Browser from another network.
- [ ] HDD SMART is `PASSED`, pending/uncorrectable sectors are 0, and
  reallocated sectors are stable under the validation policy above; battery
  is not swollen; ProBook is ventilated with the lid open or elevated.
- [ ] Backup timer runs hourly, an `.age` copy exists **off the laptop**,
  it decrypts on an offline machine, and the restore drill is done;
  `MASTER_KEY` escrow verified.
- [ ] Heartbeat check alerts when the service is stopped (test it once).
- [ ] Price fetch and Venice calls verified through Tor (no clearnet egress
  in `ss -tnp` on the host except Tor/NTP).
- [ ] Small live invoice tested end-to-end after the audit (reveal-once,
  paid top-up, inference call); confirm `currentPeriodUsage.usd` rises
  and `currentPeriodUsage.diem` stays 0. Venice admin account balance covers
  outstanding credit; the current deployment relies on automatic top-off when
  the balance gets low.
- [ ] Open items from the audit closed.

## 12. Reboots, upgrades, incident notes

- **Reboot/kernel update:** wait until you can reach the LAN (or console),
  reboot, unlock with `cryptroot-unlock`, confirm services come back and
  `/healthz` is 200. A power loss behaves the same way once the battery is
  exhausted.
- **App upgrade:** build in a staging directory as `navsvc`, run tests, then
  install the new tree root-owned (`chown -R root:root /opt/navikeys`), back
  up the DB first if the release changes the schema, and
  `systemctl restart navikeys`. Read the release notes for migrations.
  Upgrading from navikeys 0.1.0 to the `navio-sdk` 0.6.0 build migrates
  `navio-wallet.db` on first open (schema upgrade, new tables,
  `secure_delete`); back up both SQLite databases first and verify `/healthz`,
  chain sync, and existing invoices afterward.
- **Tor or ElectrumX down:** the shop returns 503 when not ready; invoices
  already paid are reconciled from chain data when RPC returns. Do not bypass
  Tor to "fix" price fetches unless you consciously accept the IP leak.
- **Suspected host compromise:** stop services, revoke all Venice keys from a
  clean admin session, rotate the Venice admin key, do not reuse `MASTER_KEY`,
  and move any spendable NAV from the offline wallet to a fresh wallet. Treat
  unrevealed secrets as exposed. Reinstall the OS from scratch rather than
  cleaning.
- **Lost/forgotten secrets:** losing `MASTER_KEY` makes unrevealed customer
  secrets unrecoverable; losing the database loses the invoice/key mapping;
  losing the spending mnemonic loses funds in the shop wallet.
