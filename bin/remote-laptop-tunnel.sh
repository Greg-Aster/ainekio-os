#!/usr/bin/env bash
# Forward MetaHuman / Ainekio OS and Body Control + Simulator ports to laptop loopback
# so http://localhost:4321 and http://127.0.0.1:8792 run inside a browser Secure Context
# (working getUserMedia mic, AudioWorklet, navigator.locks multi-tab SSE, and Owner Terminal).
set -euo pipefail

BIND_HOST="127.0.0.1"
INCLUDE_SIM=true
DRY_RUN=false
SSH_TARGET=""
declare -a EXTRA_FORWARDS=()

usage() {
  cat <<'EOF'
Usage: ./bin/remote-laptop-tunnel.sh [options] <user@host>

Opens an SSH loopback port-forwarding tunnel (-N -T) so a remote laptop can
access MetaHuman / Ainekio OS, Body Control, and Simulator on localhost/127.0.0.1
with full browser Secure Context (window.isSecureContext === true) and zero TLS certs.

Default forwards (laptop -> remote host 127.0.0.1):
  4321 -> 4321   MetaHuman / Ainekio OS UI & API (http://localhost:4321)
  8790 -> 8790   Body Control /robot WebSocket gateway (ws://127.0.0.1:8790/robot)
  8791 -> 8791   Body Control Dashboard & HTTP API (http://127.0.0.1:8791)
  8792 -> 8792   Ainekio 3D Simulator UI (http://127.0.0.1:8792)

Options:
  --no-sim                 Skip forwarding simulator port 8792
  --bind <127.0.0.1>       Local bind address (default: 127.0.0.1)
  --port <LOCAL:REMOTE>    Additional TCP port pair to forward to remote 127.0.0.1
  --dry-run                Print the resolved ssh command and exit without connecting
  -h, --help               Show this help
EOF
}

validate_port_pair() {
  local pair="$1"
  if [[ ! "$pair" =~ ^[0-9]{1,5}:[0-9]{1,5}$ ]]; then
    echo "Invalid --port '$pair' (expected LOCAL:REMOTE numeric ports, e.g. 8080:8080)" >&2
    exit 2
  fi
  local local_port="${pair%%:*}"
  local remote_port="${pair##*:}"
  if (( local_port < 1 || local_port > 65535 || remote_port < 1 || remote_port > 65535 )); then
    echo "Port out of range in '$pair' (must be 1..65535)" >&2
    exit 2
  fi
}

while (( $# > 0 )); do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --no-sim)
      INCLUDE_SIM=false
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --bind)
      if (( $# < 2 )) || [[ -z "${2:-}" ]]; then
        echo "--bind requires an address" >&2
        exit 2
      fi
      BIND_HOST="$2"
      shift 2
      ;;
    --port)
      if (( $# < 2 )) || [[ -z "${2:-}" ]]; then
        echo "--port requires LOCAL:REMOTE" >&2
        exit 2
      fi
      validate_port_pair "$2"
      EXTRA_FORWARDS+=("$2")
      shift 2
      ;;
    --*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    -*)
      echo "Invalid SSH target '$1' (must not start with '-')" >&2
      exit 2
      ;;
    *)
      if [[ -n "$SSH_TARGET" ]]; then
        echo "Unexpected extra argument: $1" >&2
        usage >&2
        exit 2
      fi
      SSH_TARGET="$1"
      shift
      ;;
  esac
done

if [[ -z "$SSH_TARGET" ]]; then
  echo "Missing <user@host> SSH target." >&2
  usage >&2
  exit 2
fi

if [[ "$SSH_TARGET" == -* ]] || [[ "$SSH_TARGET" =~ [[:space:][:cntrl:]] ]] || [[ ! "$SSH_TARGET" =~ ^[A-Za-z0-9._%+@-]+(:[0-9]{1,5})?$ ]]; then
  echo "Invalid SSH target: $SSH_TARGET" >&2
  exit 2
fi

if [[ "$BIND_HOST" == -* ]] || [[ "$BIND_HOST" =~ [[:space:][:cntrl:]] ]]; then
  echo "Invalid --bind address: $BIND_HOST" >&2
  exit 2
fi

SSH_HOST="$SSH_TARGET"
SSH_PORT_ARGS=()
if [[ "$SSH_TARGET" =~ ^(.+):([0-9]{1,5})$ ]] && [[ "${BASH_REMATCH[1]}" != *:* ]]; then
  SSH_HOST="${BASH_REMATCH[1]}"
  SSH_PORT_ARGS=(-p "${BASH_REMATCH[2]}")
fi

declare -a PORT_PAIRS=("4321:4321" "8790:8790" "8791:8791")
if [[ "$INCLUDE_SIM" == true ]]; then
  PORT_PAIRS+=("8792:8792")
fi
if (( ${#EXTRA_FORWARDS[@]} > 0 )); then
  PORT_PAIRS+=("${EXTRA_FORWARDS[@]}")
fi

declare -a FORWARD_ARGS=()
for pair in "${PORT_PAIRS[@]}"; do
  local_port="${pair%%:*}"
  remote_port="${pair##*:}"
  FORWARD_ARGS+=(-L "${BIND_HOST}:${local_port}:127.0.0.1:${remote_port}")
done

declare -a CMD=(
  ssh
  -N
  -T
  -o ExitOnForwardFailure=yes
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=3
  "${SSH_PORT_ARGS[@]}"
  "${FORWARD_ARGS[@]}"
  --
  "$SSH_HOST"
)

if [[ "$DRY_RUN" == true ]]; then
  printf '%q ' "${CMD[@]}"
  printf '\n'
  exit 0
fi

echo "Tunneling laptop loopback (${BIND_HOST}) -> ${SSH_TARGET}:"
echo "  Ainekio OS (Secure Context) : http://localhost:4321"
echo "  Body Control Dashboard      : http://127.0.0.1:8791"
echo "  Body Control /robot WS      : ws://127.0.0.1:8790/robot"
if [[ "$INCLUDE_SIM" == true ]]; then
  echo "  Ainekio 3D Simulator        : http://127.0.0.1:8792"
fi
echo "Press Ctrl+C to close tunnel."

exec "${CMD[@]}"
