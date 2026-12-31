#!/usr/bin/env bash
# Launch MetaHuman OS bound to LAN / all interfaces (0.0.0.0) in shared exposure mode.
# Delegates via exec to ./start.sh so ./stop.sh, startup locks, and --restart-app remain compatible.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

print_status()  { echo -e "${GREEN}✓${NC} $1"; }
print_warning() { echo -e "${YELLOW}!${NC} $1"; }
print_error()   { echo -e "${RED}✗${NC} $1"; }

usage() {
  cat <<'EOF'
Usage: ./start-lan.sh [--restart-app | --help]

Starts MetaHuman OS on all network interfaces (default 0.0.0.0:4321) using
MH_EXPOSURE_MODE=shared, then delegates to ./start.sh.

Environment overrides:
  HOST                 Bind address (default: 0.0.0.0)
  PORT                 Listen port (default: 4321)
  MH_ALLOWED_HOSTS     Optional comma-separated Host header allowlist
                       (unset = allow any LAN IP/hostname in shared mode)
  MH_ALLOWED_ORIGINS   Optional comma-separated Origin allowlist
                       (unset = allow same-origin requests matching Host)
  SERVER_CERT_PATH     Optional TLS certificate path for direct HTTPS on LAN
  SERVER_KEY_PATH      Optional TLS private key path for direct HTTPS on LAN

Note: Plain HTTP over a LAN IP (http://<lan-ip>:4321) does not provide a browser
Secure Context, so browser microphone capture (getUserMedia) requires HTTPS or
./bin/remote-laptop-tunnel.sh.
EOF
}

LAUNCH_MODE="${1:-}"
if [ "$#" -gt 1 ]; then
  usage >&2
  exit 2
fi

case "$LAUNCH_MODE" in
  -h|--help)
    usage
    exit 0
    ;;
  --install-service)
    print_error "Use ./start.sh --install-service, then configure MH_EXPOSURE_MODE=shared and HOST=0.0.0.0 in ~/.config/metahuman/service.env"
    exit 2
    ;;
  ""|--restart-app)
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac

export MH_EXPOSURE_MODE="shared"
export HOST="${HOST:-0.0.0.0}"
export PORT="${PORT:-4321}"

if [ "$LAUNCH_MODE" = "--restart-app" ]; then
  exec "$REPO_ROOT/start.sh" --restart-app
fi

if [ -r "$REPO_ROOT/.env" ]; then
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?MH_EXPOSURE_MODE=(["'\'']?)local\2([[:space:]]|$|#)' "$REPO_ROOT/.env"; then
    print_warning ".env sets MH_EXPOSURE_MODE=local, which will override LAN mode inside start.sh"
  fi
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?HOST=(["'\'']?)(127\.0\.0\.1|localhost)\2([[:space:]]|$|#)' "$REPO_ROOT/.env"; then
    print_warning ".env sets HOST to loopback, which will override HOST=$HOST inside start.sh"
  fi
fi

SCHEME="http"
if [ -n "${SERVER_CERT_PATH:-}" ] && [ -n "${SERVER_KEY_PATH:-}" ]; then
  SCHEME="https"
fi

print_lan_endpoints() {
  print_status "LAN listener configured: ${HOST}:${PORT} (MH_EXPOSURE_MODE=${MH_EXPOSURE_MODE})"

  if [ "$HOST" != "0.0.0.0" ] && [ "$HOST" != "::" ]; then
    print_status "LAN URL: ${SCHEME}://${HOST}:${PORT}"
    return
  fi

  local printed=false
  if command -v ip >/dev/null 2>&1; then
    local iface cidr addr
    while read -r _ iface _ cidr _; do
      case "$iface" in
        lo|docker*|br-*|veth*|virbr*) continue ;;
      esac
      addr="${cidr%%/*}"
      if [ -n "$addr" ]; then
        print_status "LAN URL ($iface): ${SCHEME}://${addr}:${PORT}"
        printed=true
      fi
    done < <(ip -o -4 addr show scope global 2>/dev/null || true)
  fi

  if [ "$printed" = false ] && command -v hostname >/dev/null 2>&1; then
    local addr
    for addr in $(hostname -I 2>/dev/null || true); do
      case "$addr" in
        127.*|172.17.*|*:*) continue ;;
      esac
      print_status "LAN URL: ${SCHEME}://${addr}:${PORT}"
    done
  fi
}

print_lan_endpoints
exec "$REPO_ROOT/start.sh" "$@"
