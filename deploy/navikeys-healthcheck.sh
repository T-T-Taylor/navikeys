#!/usr/bin/env bash
# Local health check with an optional push heartbeat through Tor.
#
# Installed as /opt/navikeys/deploy/navikeys-healthcheck.sh and run by
# navikeys-healthcheck.timer. Configuration lives in
# /etc/navikeys/healthcheck.env:
#   HEALTHCHECK_PING_URL=https://hc-ping.com/<uuid>
#   MAX_DISK_PERCENT=90
#
# If HEALTHCHECK_PING_URL is set, a healthy run pings it and an unhealthy run
# pings <url>/fail. Pings go through Tor's SOCKS port so the heartbeat service
# does not learn the home IP. A dead Tor or dead server shows up as a missed
# check at the heartbeat service.
set -euo pipefail

healthy=1

# Price quotes refresh lazily on page requests, so an idle shop would look
# stale after PRICE_STALE_SECONDS. Requesting / first keeps the quote warm and
# tests the Hyperliquid path (through Tor in production) on every run.
curl -fsS -m 25 http://127.0.0.1:3000/ >/dev/null 2>&1 || true

if ! curl -fsS -m 10 http://127.0.0.1:3000/healthz >/dev/null 2>&1; then
  healthy=0
fi

usage=$(df -P / | awk 'NR==2 {gsub("%", "", $5); print $5}')
if [ -n "${usage:-}" ] && [ "$usage" -ge "${MAX_DISK_PERCENT:-90}" ]; then
  healthy=0
fi
# /var is a separate volume and holds the database and backups.
usage=$(df -P /var | awk 'NR==2 {gsub("%", "", $5); print $5}')
if [ -n "${usage:-}" ] && [ "$usage" -ge "${MAX_DISK_PERCENT:-90}" ]; then
  healthy=0
fi
if [ -e /var/run/reboot-required ]; then
  echo "reboot required after a system update" >&2
  healthy=0
fi

if [ -n "${HEALTHCHECK_PING_URL:-}" ]; then
  if [ "$healthy" -eq 1 ]; then
    url="$HEALTHCHECK_PING_URL"
  else
    url="${HEALTHCHECK_PING_URL%/}/fail"
  fi
  curl -fsS -m 20 --socks5-hostname 127.0.0.1:9050 "$url" >/dev/null 2>&1 || true
fi

if [ "$healthy" -ne 1 ]; then
  echo "navikeys healthcheck FAILED" >&2
  exit 1
fi
echo "ok"
