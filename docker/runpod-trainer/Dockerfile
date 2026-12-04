# RunPod Trainer Image with SSH and Unsloth
# Base image provides CUDA 12.8 + PyTorch 2.8.0 on Ubuntu 24.04
FROM runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    WORKDIR=/workspace \
    VENV_DIR=/workspace/unsloth-venv \
    SSH_USER=root

WORKDIR ${WORKDIR}

# System packages and OpenSSH server
RUN apt-get update && \
    apt-get install -y --no-install-recommends openssh-server git ca-certificates ninja-build && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /var/run/sshd /output/adapter /workspace/input && \
    chmod 700 /output /output/adapter /workspace/input

# Configure sshd strictly for key-only auth with forwarding disabled
RUN mkdir -p /etc/ssh/sshd_config.d && \
    printf '%s\n' \
      'PubkeyAuthentication yes' \
      'PasswordAuthentication no' \
      'KbdInteractiveAuthentication no' \
      'ChallengeResponseAuthentication no' \
      'PermitEmptyPasswords no' \
      'PermitRootLogin prohibit-password' \
      'X11Forwarding no' \
      'AllowTcpForwarding no' \
      'AllowAgentForwarding no' \
      > /etc/ssh/sshd_config.d/00-runpod-trainer.conf

# The local setup script installs this same dependency contract.
COPY requirements.txt /workspace/requirements.txt
RUN python3 -m venv ${VENV_DIR} && \
    ${VENV_DIR}/bin/pip install --upgrade pip setuptools wheel && \
    ${VENV_DIR}/bin/pip install --no-cache-dir -r /workspace/requirements.txt && \
    ${VENV_DIR}/bin/pip check

# Training script
COPY train_unsloth.py /workspace/train_unsloth.py

# Startup script for SSH key injection and daemon
COPY start.sh /usr/local/bin/start.sh
RUN chmod +x /usr/local/bin/start.sh

EXPOSE 22

ENTRYPOINT ["/usr/local/bin/start.sh"]
