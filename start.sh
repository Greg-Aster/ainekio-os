#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"
SERVER_ENTRY="$REPO_ROOT/apps/site/dist/server/entry.mjs"
RUNTIME_CHECK="$REPO_ROOT/apps/site/dist/server/check-runtime.mjs"
NODE_VERSION_FILE="$REPO_ROOT/.nvmrc"
NODE_VERSION_CHECK="$REPO_ROOT/scripts/check-node-runtime.mjs"
LOG_DIR="$REPO_ROOT/logs"
RUN_LOG_DIR="$LOG_DIR/run"
START_LOCK_FILE="$RUN_LOG_DIR/start.lock"
SERVER_LOG="$LOG_DIR/server.log"
LAUNCHER_PID_FILE="$RUN_LOG_DIR/web-launcher.pid"

STARTED=false
CLEANING_UP=false
START_LOCK_HELD=false
APP_ONLY=false
APP_RESTART=false
WEB_PID=""
SERVICES_PID=""

LAUNCH_MODE="${1:-}"
if [ "$#" -gt 1 ]; then
  echo "Usage: ./start.sh [--restart-app | --install-service]" >&2
  exit 2
fi
case "$LAUNCH_MODE" in
  ""|--restart-app|--install-service) ;;
  *) echo "Usage: ./start.sh [--restart-app | --install-service]" >&2; exit 2 ;;
esac

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

print_status()  { echo -e "${GREEN}✓${NC} $1"; }
print_warning() { echo -e "${YELLOW}!${NC} $1"; }
print_error()   { echo -e "${RED}✗${NC} $1"; }
command_exists() { command -v "$1" >/dev/null 2>&1; }

append_csv_setting() {
  local current="$1" value="$2"
  case ",$current," in
    *,"$value",*) printf '%s' "$current" ;;
    *,) printf '%s' "$value" ;;
    *) printf '%s,%s' "$current" "$value" ;;
  esac
}

configure_exposure_mode() {
  local tunnel_config="$REPO_ROOT/etc/cloudflare.json"
  local tunnel_hostname=""

  if [ -z "${MH_EXPOSURE_MODE+x}" ] && [ -r "$tunnel_config" ]; then
    tunnel_hostname="$(
      node -e '
        const fs = require("node:fs")
        try {
          const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
          if (config.enabled === true && config.autoStart === true) {
            const raw = String(config.hostname || "").trim()
            if (raw && !/[\s\x00-\x1f\x7f]/.test(raw)) {
              const url = new URL(raw.includes("://") ? raw : `https://${raw}`)
              const host = url.host.toLowerCase()
              const validHost = url.hostname.startsWith("[") && url.hostname.endsWith("]")
                ? url.hostname.length > 2
                : url.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
              if (
                url.protocol === "https:"
                && validHost
                && !url.username
                && !url.password
                && url.pathname === "/"
                && !url.search
                && !url.hash
              ) process.stdout.write(host)
            }
          }
        } catch {}
      ' "$tunnel_config"
    )"
  fi

  if [ -n "$tunnel_hostname" ]; then
    export MH_EXPOSURE_MODE="shared"
    export MH_EXPOSURE_SOURCE="cloudflare-tunnel"
    export HOST="${HOST:-127.0.0.1}"
    case ",${MH_ALLOWED_HOSTS:-}," in
      *,"$tunnel_hostname",*) ;;
      *)
        export MH_TUNNEL_ADDED_HOSTS
        MH_TUNNEL_ADDED_HOSTS="$(append_csv_setting "${MH_TUNNEL_ADDED_HOSTS:-}" "$tunnel_hostname")"
        ;;
    esac
    export MH_ALLOWED_HOSTS
    MH_ALLOWED_HOSTS="$(append_csv_setting "${MH_ALLOWED_HOSTS:-}" "$tunnel_hostname")"
    case ",${MH_ALLOWED_ORIGINS:-}," in
      *,"https://$tunnel_hostname",*) ;;
      *)
        export MH_TUNNEL_ADDED_ORIGINS
        MH_TUNNEL_ADDED_ORIGINS="$(append_csv_setting "${MH_TUNNEL_ADDED_ORIGINS:-}" "https://$tunnel_hostname")"
        ;;
    esac
    export MH_ALLOWED_ORIGINS
    MH_ALLOWED_ORIGINS="$(append_csv_setting "${MH_ALLOWED_ORIGINS:-}" "https://$tunnel_hostname")"
    print_warning "Cloudflare tunnel enabled; shared request mode is active on the loopback listener"
    return
  fi

  export MH_EXPOSURE_MODE="${MH_EXPOSURE_MODE:-local}"
  if [ "$MH_EXPOSURE_MODE" = "shared" ]; then
    export HOST="${HOST:-0.0.0.0}"
    print_warning "Shared exposure mode enabled; configure MH_ALLOWED_HOSTS and MH_ALLOWED_ORIGINS for browser access"
  else
    export HOST="${HOST:-127.0.0.1}"
  fi
}

activate_repo_node_runtime() {
  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  local requested_version=""

  if command_exists node && node "$NODE_VERSION_CHECK" 2>/dev/null; then
    return
  fi

  if [ ! -r "$NODE_VERSION_FILE" ]; then
    print_error "Node.js version file is missing: $NODE_VERSION_FILE"
    exit 1
  fi

  requested_version="$(tr -d '[:space:]' < "$NODE_VERSION_FILE")"
  if [ ! -s "$nvm_dir/nvm.sh" ]; then
    print_error "MetaHuman OS requires Node.js >=22.3.0 <23"
    if command_exists node; then
      print_warning "Found $(node --version) at $(command -v node)"
    else
      print_warning "Node.js was not found on PATH"
    fi
    print_warning "Install Node.js $requested_version or install NVM at $nvm_dir"
    exit 1
  fi

  print_warning "Activating MetaHuman OS Node.js $requested_version with NVM"
  set +u
  # shellcheck disable=SC1090
  source "$nvm_dir/nvm.sh"
  set -u

  if ! nvm use --silent "$requested_version" >/dev/null; then
    print_error "Node.js $requested_version is not installed in NVM"
    print_warning "Run: nvm install $requested_version"
    exit 1
  fi

  hash -r
  node "$NODE_VERSION_CHECK"
}

process_command() {
  if [ -r "/proc/$1/cmdline" ]; then
    tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null || true
  fi
}

is_repo_process() {
  local pid="$1" cmd="" cwd=""
  [ "$pid" != "$$" ] || return 1
  cmd="$(process_command "$pid")"
  cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
  case "$cmd" in *"$REPO_ROOT"*) return 0 ;; esac
  case "$cwd" in "$REPO_ROOT"|"$REPO_ROOT"/*) return 0 ;; esac
  return 1
}

release_start_lock() {
  if [ "$START_LOCK_HELD" != true ]; then
    return 0
  fi
  flock -u 9 2>/dev/null || true
  exec 9>&-
  START_LOCK_HELD=false
  return 0
}

acquire_start_lock() {
  if ! command_exists flock; then
    print_error "The flock command is required for safe MetaHuman startup locking"
    exit 1
  fi
  exec 9>"$START_LOCK_FILE"
  if ! flock -n 9; then
    exec 9>&-
    print_error "Another MetaHuman OS launcher is starting or running"
    print_warning "Use ./stop.sh before starting another MetaHuman OS launcher"
    exit 1
  fi
  START_LOCK_HELD=true
}

check_port_available() {
  if command_exists lsof && lsof -n -i ":$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    print_error "Port $PORT is already in use"
    lsof -n -i ":$PORT" -sTCP:LISTEN
    print_warning "Use ./stop.sh if MetaHuman OS is already running"
    exit 1
  elif command_exists curl && curl --max-time 2 --silent --output /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null; then
    print_error "MetaHuman OS is already responding on port $PORT"
    print_warning "Use ./stop.sh before starting another server"
    exit 1
  fi
}

verify_site_runtime() {
  if [ ! -f "$SERVER_ENTRY" ] || [ ! -f "$RUNTIME_CHECK" ]; then
    print_error "A verified production server build is required"
    echo "Run: pnpm --dir apps/site build"
    return 1
  fi
  node "$RUNTIME_CHECK" "$REPO_ROOT"
}

cleanup() {
  local exit_code=$?
  set +e
  if [ "$STARTED" = true ] && [ "$CLEANING_UP" != true ]; then
    CLEANING_UP=true
    trap '' INT TERM HUP USR2
    if [ -n "${SERVICES_PID:-}" ]; then
      local child
      for child in $(jobs -pr); do
        if [ "$child" = "$SERVICES_PID" ]; then kill -TERM "$child" 2>/dev/null || true; fi
      done
      wait "$SERVICES_PID" 2>/dev/null || true
    fi
    if [ -n "${WEB_PID:-}" ]; then
      kill -TERM "$WEB_PID" 2>/dev/null || true
      wait "$WEB_PID" 2>/dev/null || true
    fi
    if [ -n "${LAUNCHER_PID_FILE:-}" ]; then rm -f "$LAUNCHER_PID_FILE"; fi
    if [ "${APP_ONLY:-false}" = true ]; then
      print_status "MetaHuman application stopped; background services unchanged"
    elif "$REPO_ROOT/stop.sh" --services-only >> "$RUN_LOG_DIR/startup-shutdown.log" 2>&1; then
      print_status "MetaHuman services stopped"
    else
      print_warning "Some MetaHuman services failed to stop. See $RUN_LOG_DIR/startup-shutdown.log"
    fi
  fi
  release_start_lock
  if [ "$exit_code" -ne 0 ] && [ "$exit_code" -ne 130 ] && [ "$exit_code" -ne 143 ] \
    && [ "${SIGNAL_EXIT:-false}" != true ] && [ "${SHLVL:-2}" -le 1 ] \
    && [ -t 0 ] && [ -t 1 ] && [ "${LAUNCH_MODE:-}" != "--restart-app" ]; then
    echo
    read -r -p "MetaHuman OS exited with status $exit_code. Press Enter to close..." _ || true
  fi
}

start_background_services() {
  (exec 9>&-; exec "$REPO_ROOT/bin/start-services") &
  SERVICES_PID=$!
}

request_app_restart() {
  verify_site_runtime || return 0
  APP_RESTART=true
  if [ -n "$WEB_PID" ]; then kill -TERM "$WEB_PID"; fi
}

run_web_server() {
  local status=0
  while true; do
    APP_RESTART=false
    (exec 9>&-; exec node "$(readlink -f "$SERVER_ENTRY")") > >(exec 9>&-; tee "$SERVER_LOG") 2>&1 &
    WEB_PID=$!
    status=0
    wait "$WEB_PID" || status=$?
    if [ "$APP_RESTART" != true ]; then return "$status"; fi
    wait "$WEB_PID" 2>/dev/null || true
    WEB_PID=""
    print_status "Restarting application; background services unchanged"
  done
}

trap cleanup EXIT
trap 'SIGNAL_EXIT=true; cleanup; exit 130' INT
trap 'SIGNAL_EXIT=true; cleanup; exit 143' TERM HUP
trap request_app_restart USR1
# stop.sh sends USR2 so the launcher stops the web child without duplicating service shutdown.
trap 'APP_ONLY=true; SIGNAL_EXIT=true; cleanup; exit 0' USR2

install_systemd_user_service() {
  if ! command_exists python3; then
    print_error "python3 is required for ./start.sh --install-service"
    exit 1
  fi
  python3 - "$REPO_ROOT" <<'PY'
import os
from pathlib import Path
import sys
import tempfile

root = Path(sys.argv[1]).resolve()
if any(ch in str(root) for ch in ("\n", "\r", "\0")):
    raise SystemExit("Repository path must not contain control characters")

config_home = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
unit = config_home / "systemd/user/metahuman.service"
env_dir = config_home / "metahuman"
env_example = env_dir / "service.env.example"
marker = "# Generated by start.sh --install-service\n"

def escape_unit_value(value: Path) -> str:
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$")

def quote_exec(value: Path) -> str:
    return '"' + escape_unit_value(value) + '"'

template_path = root / "etc/systemd/metahuman.service"
template = template_path.read_text(encoding="utf-8")
content = (
    marker
    + template.replace(
        "WorkingDirectory=%h/metahuman",
        "WorkingDirectory=" + str(root).replace("%", "%%"),
    ).replace(
        "ExecStart=%h/metahuman/start.sh",
        "ExecStart=" + quote_exec(root / "start.sh"),
    ).replace(
        "ExecStop=%h/metahuman/stop.sh",
        "ExecStop=" + quote_exec(root / "stop.sh"),
    )
)

if unit.is_symlink() or (unit.exists() and not unit.read_text(encoding="utf-8").startswith(marker)):
    raise SystemExit(f"Existing unmanaged unit preserved: {unit}")

unit.parent.mkdir(parents=True, exist_ok=True)
with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=unit.parent, delete=False) as handle:
    temporary = Path(handle.name)
    handle.write(content)
try:
    temporary.chmod(0o644)
    temporary.replace(unit)
finally:
    temporary.unlink(missing_ok=True)

env_dir.mkdir(parents=True, exist_ok=True)
env_example.write_text(
    "# Copy to service.env to override MetaHuman / Ainekio OS systemd --user settings.\n"
    "# Default local mode binds 127.0.0.1:4321 (ideal for ./bin/remote-laptop-tunnel.sh).\n"
    "# MH_EXPOSURE_MODE=local\n"
    "# HOST=127.0.0.1\n"
    "# PORT=4321\n"
    "#\n"
    "# For Tailscale Serve / Caddy HTTPS LAN reverse proxy:\n"
    "# MH_EXPOSURE_MODE=shared\n"
    "# HOST=127.0.0.1\n"
    "# MH_ALLOWED_HOSTS=dndiy.tailnet.ts.net\n"
    "# MH_ALLOWED_ORIGINS=https://dndiy.tailnet.ts.net\n",
    encoding="utf-8",
)

print(f"Installed {unit}")
print(f"Wrote example environment template: {env_example}")
print("Service remains stopped/disabled unless already managed separately.")
print("Next: systemctl --user daemon-reload && loginctl enable-linger \"$USER\"")
print("When ready: systemctl --user enable --now metahuman.service")
PY
}

if [ "$LAUNCH_MODE" = --install-service ]; then
  install_systemd_user_service
  exit 0
fi

if [ "$LAUNCH_MODE" = --restart-app ]; then
  if [ ! -r "$LAUNCHER_PID_FILE" ]; then
    print_error "MetaHuman OS launcher is not running (missing $LAUNCHER_PID_FILE)"
    exit 1
  fi
  launcher_pid="$(cat "$LAUNCHER_PID_FILE")"
  if ! is_repo_process "$launcher_pid" || [[ "$(process_command "$launcher_pid")" != *start.sh* ]]; then
    print_error "No repository launcher owns the saved application PID"
    exit 1
  fi
  kill -USR1 "$launcher_pid"
  print_status "Application restart requested"
  exit 0
fi

echo -e "${BLUE}================================${NC}"
echo -e "${BLUE}  MetaHuman OS                  ${NC}"
echo -e "${BLUE}================================${NC}"
echo

if [ -f "$REPO_ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$REPO_ROOT/.env"
  set +a
fi

export PORT="${PORT:-4321}"

activate_repo_node_runtime

if ! command_exists pnpm; then
  print_error "pnpm is required to start MetaHuman OS background services"
  print_warning "Enable the repository-pinned pnpm release with: corepack enable pnpm"
  exit 1
fi

mkdir -p "$LOG_DIR" "$RUN_LOG_DIR"
acquire_start_lock
check_port_available
verify_site_runtime
configure_exposure_mode

STARTED=true
print_status "Starting background services"
start_background_services
printf '%s\n' "$$" > "$LAUNCHER_PID_FILE"

print_status "Starting web server"
print_status "Exposure mode: $MH_EXPOSURE_MODE"
print_status "Web interface: http://localhost:$PORT"
print_warning "Use ./stop.sh to stop MetaHuman services"
echo

cd "$REPO_ROOT/apps/site"
run_web_server
