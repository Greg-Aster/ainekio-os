#!/usr/bin/env bash
set -euo pipefail

# RunPod Serverless mode: when deployed on a RunPod Serverless endpoint (or explicitly
# opted in via RUNPOD_SERVERLESS=1), run the serverless worker directly instead of sshd.
if [[ "${RUNPOD_SERVERLESS:-0}" == "1" || -n "${RUNPOD_ENDPOINT_ID:-}" ]]; then
  echo "[start] Launching MetaHuman RunPod Serverless LoRA handler..."
  exec "${VENV_DIR:-/workspace/unsloth-venv}/bin/python" -u /workspace/serverless_handler.py
fi

echo "[start] Configuring SSH for ${SSH_USER:-root}"

USER_NAME="${SSH_USER:-root}"
USER_HOME=$(getent passwd "$USER_NAME" | cut -d: -f6)
if [[ -z "$USER_HOME" ]]; then
  echo "[start] ERROR: User $USER_NAME not found"
  exit 1
fi

mkdir -p "$USER_HOME/.ssh"
touch "$USER_HOME/.ssh/authorized_keys"
chmod 700 "$USER_HOME/.ssh"
chmod 600 "$USER_HOME/.ssh/authorized_keys"
chown -R "$USER_NAME:$USER_NAME" "$USER_HOME/.ssh"

if [[ -n "${SSH_PUBLIC_KEY:-}" ]]; then
  # Reject multiline input, leading options (e.g. command=...), or invalid key types.
  if [[ "$SSH_PUBLIC_KEY" == *$'\n'* || "$SSH_PUBLIC_KEY" == *$'\r'* ]]; then
    echo "[start] ERROR: SSH_PUBLIC_KEY must be a single line"
    exit 1
  fi
  if [[ ! "$SSH_PUBLIC_KEY" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)[[:space:]][A-Za-z0-9+/=]+([[:space:]][^[:cntrl:]]*)?$ ]]; then
    echo "[start] ERROR: SSH_PUBLIC_KEY is not a valid OpenSSH public key"
    exit 1
  fi
  if ! grep -qxF -- "$SSH_PUBLIC_KEY" "$USER_HOME/.ssh/authorized_keys"; then
    printf '%s\n' "$SSH_PUBLIC_KEY" >> "$USER_HOME/.ssh/authorized_keys"
    chmod 600 "$USER_HOME/.ssh/authorized_keys"
    echo "[start] Added SSH public key for $USER_NAME"
  else
    echo "[start] SSH public key already present"
  fi
else
  echo "[start] WARNING: SSH_PUBLIC_KEY env not provided; key-only login may fail."
fi

# Ensure output and input dirs exist with owner-only permissions
mkdir -p /output/adapter /workspace/input
chmod 700 /output /output/adapter /workspace/input

# Generate any missing SSH host keys (idempotent)
ssh-keygen -A

echo "[start] Starting sshd..."
exec /usr/sbin/sshd -D -e

