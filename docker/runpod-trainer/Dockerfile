# RunPod Trainer Image with SSH and Unsloth (supports Qwen3.5 + Qwen4-35B-A3B MoE LoRA + GGUF export)
# Base image provides CUDA 12.8 + PyTorch 2.8.0 on Ubuntu 24.04
FROM runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    WORKDIR=/workspace \
    VENV_DIR=/workspace/unsloth-venv \
    LLAMA_CPP_SOURCE=/workspace/llama.cpp-source \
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

# Pre-clone latest llama.cpp conversion scripts (includes conversion/qwen4exp.py for Qwen4-35B-A3B LoRA -> GGUF)
RUN git clone --depth 1 https://github.com/ggml-org/llama.cpp.git ${LLAMA_CPP_SOURCE}

# The local setup script and remote preflight install this same dependency contract.
# Note: unsloth 2026.12.6 requires transformers >=5.26.0 at runtime for Qwen4-MoE while carrying
# a legacy <=5.18.0 wheel metadata cap, so transformers==5.27.0 is pinned explicitly after initial install.
COPY requirements.txt /workspace/requirements.txt
RUN python3 -m venv ${VENV_DIR} && \
    ${VENV_DIR}/bin/pip install --upgrade pip setuptools wheel && \
    grep -v -E '^(transformers|huggingface_hub|datasets|tokenizers|safetensors|regex|kernels)==' /workspace/requirements.txt > /tmp/base-requirements.txt && \
    ${VENV_DIR}/bin/pip install --no-cache-dir -r /tmp/base-requirements.txt && \
    ${VENV_DIR}/bin/pip install --no-cache-dir $(grep -E '^(transformers|huggingface_hub|datasets|tokenizers|safetensors|regex|kernels)==' /workspace/requirements.txt) && \
    ${VENV_DIR}/bin/pip install --no-cache-dir --no-deps flash-linear-attention==0.6.1 fla-core==0.6.1 && \
    ${VENV_DIR}/bin/pip install --no-cache-dir --no-deps "https://github.com/Dao-AILab/causal-conv1d/releases/download/v1.7.0/causal_conv1d-1.7.0%2Bcu12torch2.8cxx11abiTRUE-cp312-cp312-linux_x86_64.whl" && \
    ${VENV_DIR}/bin/pip install --no-cache-dir runpod==1.7.13 && \
    rm -f /tmp/base-requirements.txt

# Training scripts, Serverless handler, & build-time import smoke verification
COPY train_unsloth.py /workspace/train_unsloth.py
COPY train_coding_loop.py /workspace/train_coding_loop.py
COPY serverless_handler.py /workspace/serverless_handler.py
RUN ${VENV_DIR}/bin/python -c "import transformers, unsloth, peft, gguf, runpod; from transformers.models.qwen4_moe import Qwen4MoeConfig; print('Verified Qwen4Moe serverless trainer stack:', transformers.__version__, unsloth.__version__)"

# Startup script for SSH key injection and daemon
COPY start.sh /usr/local/bin/start.sh
RUN chmod +x /usr/local/bin/start.sh

EXPOSE 22

ENTRYPOINT ["/usr/local/bin/start.sh"]
