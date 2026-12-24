#!/usr/bin/env bash
# Canonical shutdown dispatcher; each service owns its process and state cleanup.
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"
RUN_LOG_DIR="$REPO_ROOT/logs/run"
status=0
stopped_any=false

read_proc_cmdline() {
  local file="/proc/$1/cmdline"
  [ -r "$file" ] || return 0
  { tr '\0' ' ' < "$file"; } 2>/dev/null || true
}

process_running() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  local state
  state="$(ps -o stat= -p "$pid" 2>/dev/null)" || return 1
  [[ "$state" != Z* ]]
}

dir_has_entries() {
  local dir="$1"
  [ -d "$dir" ] || return 1
  local entry
  entry="$(find "$dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || true)"
  [ -n "$entry" ]
}

terminal_active() {
  [ -e "$RUN_LOG_DIR/terminal/service.sock" ] \
    || [ -f "$RUN_LOG_DIR/locks/agent-terminal.lock" ] \
    || dir_has_entries "$RUN_LOG_DIR/terminal/processes" \
    || dir_has_entries "$RUN_LOG_DIR/terminal/jobs"
}

agents_active() {
  local registry="$REPO_ROOT/logs/agents/running.json"
  [ -f "$registry" ] || return 1
  local pid
  while read -r pid; do
    [ -n "$pid" ] || continue
    if process_running "$pid"; then
      return 0
    fi
  done < <(grep -oE '"pid"[[:space:]]*:[[:space:]]*[0-9]+' "$registry" 2>/dev/null | grep -oE '[0-9]+' || true)
  return 1
}

voice_active() {
  [ -f "$RUN_LOG_DIR/kokoro-server.pid" ] \
    || [ -f "$RUN_LOG_DIR/whisper-server.pid" ] \
    || pgrep -f -- "$REPO_ROOT/external/(kokoro/kokoro_server\.py|whisper/whisper_server\.py)" >/dev/null 2>&1
}

cloudflare_active() {
  [ -f "$RUN_LOG_DIR/cloudflare-tunnel.pid" ]
}

event_bus_active() {
  [ -f "$RUN_LOG_DIR/event-bus.pid" ] \
    || pgrep -f -- "$REPO_ROOT/packages/core/src/infrastructure/event-bus/server\.ts" >/dev/null 2>&1
}

stop_service() {
  local name="$1"
  shift
  stopped_any=true
  if "$@"; then
    echo "$name stopped"
  else
    echo "$name failed to stop" >&2
    status=1
  fi
}

stop_services() {
  # Stop work producers before their transports and model services,
  # invoking each owner only when its runtime state or process is present.
  if terminal_active; then
    stop_service "Terminal sessions" "$REPO_ROOT/bin/mh" terminal stop
  fi
  if agents_active; then
    stop_service "Agents" "$REPO_ROOT/bin/mh" agent stop --all
  fi
  if voice_active; then
    stop_service "Voice services" "$REPO_ROOT/bin/stop-voice-server"
  fi
  if cloudflare_active; then
    stop_service "Cloudflare tunnel" node --import tsx --input-type=module -e '
import { stopTunnel } from "./packages/core/src/cloudflare-tunnel.ts";
if (!await stopTunnel()) process.exitCode = 1;
'
  fi
  if event_bus_active; then
    stop_service "Event bus" "$REPO_ROOT/bin/stop-event-bus"
  fi
}

is_repo_launcher() {
  local pid="$1"
  process_running "$pid" || return 1
  local command cwd
  command="$(read_proc_cmdline "$pid")"
  cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
  [[ "$command" == *"$REPO_ROOT/start.sh"* ]] \
    || [[ "$cwd" == "$REPO_ROOT" && "$command" =~ (^|[[:space:]])([^[:space:]]*/)?start\.sh([[:space:]]|$) ]]
}

stop_application_pid() {
  local pid="$1"
  local signal attempt
  for signal in TERM KILL; do
    process_running "$pid" || return 0
    kill "-$signal" "$pid" 2>/dev/null || { process_running "$pid" && return 1 || return 0; }
    for attempt in {1..50}; do
      process_running "$pid" || return 0
      sleep 0.1
    done
  done
  echo "Application process $pid has not stopped" >&2
  return 1
}

stop_application() {
  local launcher_file="$RUN_LOG_DIR/web-launcher.pid"
  local pid command cwd matches code attempt launcher_pid=""
  local app_stopped=false app_failed=false

  if [ -f "$launcher_file" ]; then
    pid="$(cat "$launcher_file" 2>/dev/null || true)"
    if is_repo_launcher "$pid"; then
      # The launcher cancels unfinished starts and releases its web child.
      # This dispatcher remains the sole caller of service shutdown.
      if kill -USR2 "$pid" 2>/dev/null; then
        launcher_pid="$pid"
        app_stopped=true
      elif process_running "$pid"; then
        app_failed=true
        status=1
      fi
    else
      rm -f "$launcher_file"
    fi
  fi

  if [ -n "$launcher_pid" ]; then
    # Do not send TERM as well: it can arrive before the launcher handles USR2.
    for attempt in {1..50}; do
      process_running "$launcher_pid" || break
      sleep 0.1
    done
    if process_running "$launcher_pid"; then
      if ! stop_application_pid "$launcher_pid"; then
        app_failed=true
        status=1
      fi
    fi
  fi

  # The application owner also handles directly launched Astro dev servers and
  # production children whose launcher exited. Service processes are excluded.
  code=0
  matches="$(pgrep -f -- 'astro/astro.js.*dev|astro/bin/astro.js.*dev|apps/site/(dist|build/releases/[^/]+)/server/entry.mjs')" || code=$?
  if [ "$code" -gt 1 ]; then
    echo "Application process lookup failed" >&2
    status=1
    return
  fi
  while read -r pid; do
    [ -n "$pid" ] || continue
    [ "$pid" = "$$" ] && continue
    command="$(read_proc_cmdline "$pid")"
    cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
    if [[ "$command" == *"$REPO_ROOT/"* || "$cwd" == "$REPO_ROOT/apps/site" ]]; then
      app_stopped=true
      if ! stop_application_pid "$pid"; then
        app_failed=true
        status=1
      fi
    fi
  done <<< "$matches"

  if [ "$app_stopped" = true ]; then
    stopped_any=true
    if [ "$app_failed" = false ]; then
      echo "Application stopped"
    fi
  fi
}

ensure_node_runtime() {
  if command -v node >/dev/null 2>&1; then
    if [ ! -f "$REPO_ROOT/scripts/check-node-runtime.mjs" ] || node "$REPO_ROOT/scripts/check-node-runtime.mjs" 2>/dev/null; then
      return 0
    fi
  fi
  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [ -r "$REPO_ROOT/.nvmrc" ] && [ -s "$nvm_dir/nvm.sh" ]; then
    local requested_version
    requested_version="$(tr -d '[:space:]' < "$REPO_ROOT/.nvmrc")"
    # shellcheck disable=SC1090
    source "$nvm_dir/nvm.sh"
    nvm use --silent "$requested_version" >/dev/null 2>&1 || true
    hash -r
  fi
}

case "${1:-}" in
  --services-only)
    ensure_node_runtime
    stop_services
    ;;
  "")
    ensure_node_runtime
    stop_application
    stop_services
    ;;
  *) echo "Usage: ./stop.sh [--services-only]" >&2; exit 2 ;;
esac

if [ "$status" -ne 0 ]; then
  echo "MetaHuman shutdown incomplete" >&2
elif [ "$stopped_any" = true ]; then
  echo "MetaHuman shutdown complete"
else
  echo "MetaHuman is not running"
fi
exit "$status"
