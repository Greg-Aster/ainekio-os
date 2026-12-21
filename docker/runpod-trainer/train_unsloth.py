#!/usr/bin/env python3
"""Shared local/RunPod text trainer. Data policy belongs to Core's frozen dataset."""
import argparse
import gc
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time
import traceback

os.environ.setdefault("CUDA_DEVICE_ORDER", "PCI_BUS_ID")

QUANTIZATIONS = {"q4_k_m", "q5_k_m", "q6_k", "q8_0", "f16", "bf16", "f32"}
ALLOWED_OPTIMIZERS = {"adamw_torch", "adamw_torch_fused", "adamw_8bit", "paged_adamw_8bit", "paged_adamw_32bit", "sgd"}
# Qwen4 GGUF base checkpoints merge linear-attention inputs (attn_qkv_gate, ssm_beta_alpha)
# and hyper-connection down+inject projections (hc_*_down_inject), and llama.cpp LoRA loading
# requires 1:1 2D base tensor matches rather than 3D fused expert parameters.
QWEN4_GGUF_LORA_TARGET_MODULES = [
    "q_proj", "k_proj", "v_proj", "o_proj",
    "out_proj",
    "gate_proj", "up_proj", "down_proj",
    "key_proj", "value_proj",
    "input_mix_weight_up",
]
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
REVISION_RE = re.compile(r"^[A-Za-z0-9._/@-]{1,128}$")
_ACTIVE_CHILD = None


def is_offline():
    return str(os.environ.get("HF_HUB_OFFLINE", "")).strip().lower() in ("1", "true", "yes")


def has_complete_cached_base(cfg):
    if not isinstance(cfg, dict) or not isinstance(cfg.get("base_model"), str) or not cfg["base_model"].strip():
        return False
    base_model = cfg["base_model"].strip()
    if Path(base_model).is_dir():
        return True
    try:
        from huggingface_hub import try_to_load_from_cache
        config_file = try_to_load_from_cache(base_model, "config.json", revision=cfg.get("base_model_revision"))
    except Exception:
        return False
    if not isinstance(config_file, str) or not Path(config_file).is_file():
        return False
    snapshot = Path(config_file).parent
    if not (snapshot / "tokenizer_config.json").is_file() and not (snapshot / "tokenizer-compat" / "tokenizer_config.json").is_file():
        return False
    index = snapshot / "model.safetensors.index.json"
    if index.is_file():
        try:
            index_data = read_json(index)
        except Exception:
            return False
        weight_map = index_data.get("weight_map", {}) if isinstance(index_data, dict) else {}
        if not isinstance(weight_map, dict):
            return False
        weights = set(weight_map.values())
        return bool(weights) and all(isinstance(name, str) and (snapshot / name).is_file() for name in weights)
    return (snapshot / "model.safetensors").is_file() or (snapshot / "pytorch_model.bin").is_file()


def load_native_tokenizer(cfg, local_only=False):
    """Load the model's native tokenizer, supporting Qwen4's tokenizer-compat/ subdirectory without remote code execution."""
    from transformers import AutoTokenizer

    base_model = cfg["base_model"]
    revision = cfg.get("base_model_revision")
    base_path = Path(base_model)
    if base_path.is_dir():
        compat = base_path / "tokenizer-compat"
        if not (base_path / "tokenizer.json").is_file() and (compat / "tokenizer.json").is_file():
            return AutoTokenizer.from_pretrained(str(compat), local_files_only=local_only)
        return AutoTokenizer.from_pretrained(str(base_path), local_files_only=local_only)

    try:
        from huggingface_hub import hf_hub_download
        compat_tok = hf_hub_download(
            base_model,
            "tokenizer-compat/tokenizer.json",
            revision=revision,
            local_files_only=local_only,
        )
        if compat_tok and Path(compat_tok).is_file():
            compat_dir = Path(compat_tok).parent
            for extra in ("tokenizer_config.json", "chat_template.jinja", "vocab.json", "merges.txt"):
                try:
                    hf_hub_download(base_model, f"tokenizer-compat/{extra}", revision=revision, local_files_only=local_only)
                except Exception:
                    pass
            return AutoTokenizer.from_pretrained(str(compat_dir), local_files_only=True)
    except Exception:
        pass

    return AutoTokenizer.from_pretrained(
        base_model,
        revision=revision,
        local_files_only=local_only,
    )


def ensure_chat_template(tokenizer, cfg, model_path=None, local_only=False):
    """Ensure Qwen4 tokenizers retain their Jinja chat template across offline reload evaluation."""
    base_model = cfg["base_model"]
    base_path = Path(base_model)
    revision = cfg.get("base_model_revision")
    if getattr(tokenizer, "chat_template", None):
        if not local_only and not base_path.is_dir() and revision and "qwen4" in base_model.lower():
            try:
                from huggingface_hub import hf_hub_download
                hf_hub_download(base_model, "tokenizer-compat/chat_template.jinja", revision=revision, local_files_only=False)
            except Exception:
                pass
        return tokenizer

    candidates = []
    if model_path:
        mp = Path(model_path)
        candidates.extend([mp / "chat_template.jinja", mp / "tokenizer-compat" / "chat_template.jinja"])
    if base_path.is_dir():
        candidates.extend([base_path / "chat_template.jinja", base_path / "tokenizer-compat" / "chat_template.jinja"])
    for cand in candidates:
        if cand.is_file():
            text = cand.read_text(encoding="utf-8").strip()
            if text:
                tokenizer.chat_template = text
                return tokenizer

    if not base_path.is_dir():
        try:
            from huggingface_hub import hf_hub_download, try_to_load_from_cache
            for rev in (revision, None):
                for rel in ("chat_template.jinja", "tokenizer-compat/chat_template.jinja"):
                    try:
                        cached = (
                            try_to_load_from_cache(base_model, rel, revision=rev)
                            if local_only
                            else hf_hub_download(base_model, rel, revision=rev, local_files_only=False)
                        )
                        if isinstance(cached, str) and Path(cached).is_file():
                            text = Path(cached).read_text(encoding="utf-8").strip()
                            if text:
                                tokenizer.chat_template = text
                                return tokenizer
                    except Exception:
                        pass
        except Exception:
            pass
    return tokenizer


def is_local_gguf_packed(cfg):
    return (
        isinstance(cfg, dict)
        and cfg.get("gguf_packed") is True
        and isinstance(cfg.get("gguf_file"), str)
        and bool(cfg["gguf_file"].strip())
    )


def enforce_local_gguf_cuda_pinning(cfg):
    os.environ["CUDA_DEVICE_ORDER"] = "PCI_BUS_ID"
    if is_local_gguf_packed(cfg):
        os.environ.setdefault("CUDA_VISIBLE_DEVICES", "0")


def use_local_files_only(cfg):
    if isinstance(cfg, dict) and cfg.get("local_files_only") is True:
        return True
    if is_local_gguf_packed(cfg) and Path(cfg["gguf_file"]).is_file():
        return True
    return is_offline() or has_complete_cached_base(cfg)


def enable_offline_mode():
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    constants = sys.modules.get("huggingface_hub.constants")
    if constants is not None and hasattr(constants, "HF_HUB_OFFLINE"):
        constants.HF_HUB_OFFLINE = True


def run_checked_subprocess(command):
    global _ACTIVE_CHILD
    process = subprocess.Popen(command)
    _ACTIVE_CHILD = process
    try:
        returncode = process.wait()
    except BaseException:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        raise
    finally:
        if _ACTIVE_CHILD is process:
            _ACTIVE_CHILD = None
    if returncode != 0:
        raise subprocess.CalledProcessError(returncode, command)


def digest(path):
    hasher = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


def read_json(path):
    def invalid_constant(value):
        raise ValueError("Non-finite JSON value: " + value)
    return json.loads(Path(path).read_text(encoding="utf-8"), parse_constant=invalid_constant)


def write_json(path, value):
    path = Path(path)
    if path.is_symlink():
        raise ValueError(f"Refusing to write through symlink: {path.name}")
    temporary = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(temporary, flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            os.chmod(temporary, 0o600)
            json.dump(value, handle, ensure_ascii=False, allow_nan=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def log(stage, message):
    print(f"[train_unsloth] {stage}: {message}", flush=True)


def validate_generation_evaluation(evaluation):
    if not isinstance(evaluation, dict):
        raise ValueError("generationEvaluation must be an object")
    cases = evaluation.get("cases")
    if not isinstance(cases, list) or not cases or len(cases) > 64:
        raise ValueError("generationEvaluation.cases must be a non-empty list of at most 64 cases")
    for index, case in enumerate(cases):
        if not isinstance(case, dict) or not isinstance(case.get("id"), str) or not case["id"].strip():
            raise ValueError(f"generationEvaluation.cases[{index}].id must be a non-empty string")
        messages = case.get("messages")
        if not isinstance(messages, list) or not messages:
            raise ValueError(f"generationEvaluation.cases[{index}].messages must be a non-empty list")
        for msg in messages:
            if not isinstance(msg, dict) or msg.get("role") not in ("system", "user", "assistant"):
                raise ValueError(f"generationEvaluation.cases[{index}] contains an invalid message role")
            if not isinstance(msg.get("content"), str) or not msg["content"].strip():
                raise ValueError(f"generationEvaluation.cases[{index}] contains empty message content")
    if type(evaluation.get("maxNewTokens")) is not int or not 1 <= evaluation["maxNewTokens"] <= 8192:
        raise ValueError("generationEvaluation.maxNewTokens must be an integer from 1 through 8192")
    temp = evaluation.get("temperature")
    if type(temp) not in (int, float) or not math.isfinite(temp) or not 0 <= temp <= 2:
        raise ValueError("generationEvaluation.temperature must be finite between 0 and 2")
    top_p = evaluation.get("topP")
    if type(top_p) not in (int, float) or not math.isfinite(top_p) or not 0 < top_p <= 1:
        raise ValueError("generationEvaluation.topP must be finite between 0 and 1")
    if type(evaluation.get("topK")) is not int or not 0 <= evaluation["topK"] <= 1000:
        raise ValueError("generationEvaluation.topK must be an integer from 0 through 1000")
    rep = evaluation.get("repeatPenalty")
    if type(rep) not in (int, float) or not math.isfinite(rep) or not 0.5 <= rep <= 2.5:
        raise ValueError("generationEvaluation.repeatPenalty must be finite between 0.5 and 2.5")


def validate_config(cfg):
    if not isinstance(cfg, dict) or not isinstance(cfg.get("base_model"), str) or not cfg["base_model"].strip():
        raise ValueError("config.base_model is required")
    base_model = cfg["base_model"].strip()
    if len(base_model) > 300 or base_model.startswith("-") or CONTROL_CHARS_RE.search(base_model) or ".." in Path(base_model).parts:
        raise ValueError("config.base_model contains unsafe characters or path traversal")
    revision = cfg.get("base_model_revision")
    if revision is not None:
        if not isinstance(revision, str) or revision.startswith("-") or not REVISION_RE.match(revision) or ".." in revision:
            raise ValueError("config.base_model_revision must be a safe revision identifier")
    mode = cfg.get("training_mode", "lora")
    if mode not in ("lora", "full", "full_finetune"):
        raise ValueError("training_mode must be lora or full_finetune")
    for name, minimum, maximum in (
        ("num_train_epochs", 1, 50), ("per_device_train_batch_size", 1, 128),
        ("gradient_accumulation_steps", 1, 1024), ("max_seq_length", 128, 262144),
    ):
        if name == "max_seq_length" and cfg.get("require_exact_messages"):
            continue  # Measured from complete specialist examples before loading weights.
        if type(cfg.get(name)) is not int or not minimum <= cfg[name] <= maximum:
            raise ValueError(f"{name} must be an integer from {minimum} through {maximum}")
    if "per_device_eval_batch_size" in cfg and (
        type(cfg["per_device_eval_batch_size"]) is not int or not 1 <= cfg["per_device_eval_batch_size"] <= 128
    ):
        raise ValueError("per_device_eval_batch_size must be an integer from 1 through 128")
    if "save_total_limit" in cfg and (
        type(cfg["save_total_limit"]) is not int or not 1 <= cfg["save_total_limit"] <= 100
    ):
        raise ValueError("save_total_limit must be an integer from 1 through 100")
    if "max_steps" in cfg and cfg["max_steps"] is not None:
        if type(cfg["max_steps"]) is not int or not (-1 == cfg["max_steps"] or 1 <= cfg["max_steps"] <= 100000):
            raise ValueError("max_steps must be -1 or an integer from 1 through 100000")
    if "resume_adapter_path" in cfg and cfg["resume_adapter_path"] is not None:
        resume_val = cfg["resume_adapter_path"]
        if not isinstance(resume_val, str) or not resume_val.strip() or CONTROL_CHARS_RE.search(resume_val) or ".." in Path(resume_val).parts:
            raise ValueError("resume_adapter_path must be a safe non-empty path")
        if mode != "lora":
            raise ValueError("resume_adapter_path requires LoRA training mode")
    if "seed" in cfg and (type(cfg["seed"]) is not int or not 0 <= cfg["seed"] <= 2**31 - 1):
        raise ValueError("seed must be a non-negative 32-bit integer")
    if "optimizer" in cfg and cfg["optimizer"] not in ALLOWED_OPTIMIZERS:
        raise ValueError("Unsupported optimizer")
    rate = cfg.get("learning_rate")
    if type(rate) not in (int, float) or not math.isfinite(rate) or not 0 < rate <= 1:
        raise ValueError("learning_rate must be finite and greater than zero, at most one")
    if mode == "lora":
        for name in ("lora_rank", "lora_alpha"):
            if type(cfg.get(name)) is not int or not 1 <= cfg[name] <= 4096:
                raise ValueError(f"{name} must be a positive integer no greater than 4096")
        if "lora_dropout" in cfg:
            dropout = cfg["lora_dropout"]
            if type(dropout) not in (int, float) or not math.isfinite(dropout) or not 0 <= dropout < 1:
                raise ValueError("lora_dropout must be finite in [0, 1)")
    for name in ("load_in_4bit", "load_in_16bit"):
        if type(cfg.get(name)) is not bool:
            raise ValueError(f"{name} must be explicitly configured")
    gguf_packed = cfg.get("gguf_packed", False)
    if type(gguf_packed) is not bool:
        raise ValueError("gguf_packed must be a boolean")
    gguf_file = cfg.get("gguf_file")
    if gguf_file is not None:
        if (
            not isinstance(gguf_file, str)
            or not gguf_file.strip()
            or len(gguf_file) > 1024
            or gguf_file.startswith("-")
            or CONTROL_CHARS_RE.search(gguf_file)
            or ".." in Path(gguf_file).parts
            or not gguf_file.strip().lower().endswith(".gguf")
        ):
            raise ValueError("gguf_file must be a safe non-empty .gguf file path")
    if gguf_packed:
        if mode != "lora":
            raise ValueError("gguf_packed requires LoRA training mode")
        if not isinstance(gguf_file, str) or not gguf_file.strip():
            raise ValueError("gguf_packed=true requires gguf_file")
        if cfg["load_in_4bit"] and cfg["load_in_16bit"]:
            raise ValueError("load_in_4bit and load_in_16bit cannot both be true")
    elif cfg["load_in_4bit"] == cfg["load_in_16bit"]:
        raise ValueError("Choose exactly one of load_in_4bit and load_in_16bit")
    for bool_opt in ("offload_embedding", "local_files_only"):
        if bool_opt in cfg and type(cfg[bool_opt]) is not bool:
            raise ValueError(f"{bool_opt} must be a boolean")
    if mode != "lora" and cfg["load_in_4bit"]:
        raise ValueError("Full fine-tuning requires unquantized weights")
    if cfg.get("dtype", "bfloat16") not in ("bfloat16", "float16", "float32"):
        raise ValueError("dtype must be bfloat16, float16, or float32")
    if cfg.get("chat_template", "native") not in ("auto", "native"):
        raise ValueError("Manual chat templates are retired; use the model's native template")
    if cfg.get("force_eager_attention"):
        raise ValueError("Runtime attention monkey-patches are retired")
    if cfg.get("train_on_responses_only", True) is not True:
        raise ValueError("Training always supervises the final response only")
    conversion = cfg.get("gguf_conversion", {"enabled": False})
    if not isinstance(conversion, dict) or type(conversion.get("enabled")) is not bool:
        raise ValueError("gguf_conversion.enabled must be a boolean")
    if conversion["enabled"] and str(conversion.get("quantization_type", "")).lower() not in QUANTIZATIONS:
        raise ValueError("Unsupported or missing GGUF quantization_type")
    if conversion.get("artifact", "model") not in ("model", "adapter"):
        raise ValueError("GGUF artifact must be model or adapter")
    if conversion.get("artifact") == "adapter" and mode != "lora":
        raise ValueError("Adapter GGUF export requires LoRA training")
    if cfg.get("require_exact_messages") and cfg.get("owner") != "environment-action-selector":
        raise ValueError("Exact system/user/output records belong to the Action Selector's development pipeline")
    if cfg.get("generationEvaluation") is not None:
        validate_generation_evaluation(cfg["generationEvaluation"])
    return cfg


def row_messages(row, exact=False):
    if not isinstance(row, dict):
        raise ValueError("Each dataset row must be an object")
    if exact:
        # A maintained caller uses this explicit contract; no generic legacy
        # instruction/input formatter or invented system prompt is accepted.
        if any(not isinstance(row.get(key), str) or not row[key].strip() for key in ("system", "user", "output")):
            raise ValueError("Action Selector records require exact system, user and output strings")
        messages = [
            {"role": "system", "content": row["system"]},
            {"role": "user", "content": row["user"]},
            {"role": "assistant", "content": row["output"]},
        ]
    else:
        messages = row.get("messages")
    if not isinstance(messages, list) or len(messages) < 2:
        raise ValueError("Each row requires chronological messages")
    roles = []
    for index, message in enumerate(messages):
        if not isinstance(message, dict) or message.get("role") not in ("system", "user", "assistant"):
            raise ValueError("Only text system, user and assistant messages are supported")
        if not isinstance(message.get("content"), str) or not message["content"].strip():
            raise ValueError("Message content must be a non-empty string")
        if message["role"] == "system" and index != 0:
            raise ValueError("A system message must be first")
        roles.append(message["role"])
    dialogue = roles[1:] if roles[0] == "system" else roles
    if dialogue != ["user" if index % 2 == 0 else "assistant" for index in range(len(dialogue))] or dialogue[-1] != "assistant":
        raise ValueError("Messages must alternate user/assistant and end in an assistant target")
    return messages


def read_rows(path, exact=False):
    rows = []
    for index, line in enumerate(Path(path).read_text(encoding="utf-8").splitlines()):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
            row_messages(row, exact)
        except (ValueError, TypeError) as error:
            raise ValueError(f"{Path(path).name} row {index + 1}: {error}") from error
        rows.append(row)
    if not rows:
        raise ValueError(f"{Path(path).name} has no examples")
    return rows


def verify_manifest(manifest_path, data_path, eval_path, cfg):
    manifest = read_json(manifest_path)
    if manifest.get("version") != 2 or manifest.get("supervision") != "final-assistant-only":
        raise ValueError("A version 2 response-only dataset manifest is required")
    if manifest.get("baseModel") != cfg["base_model"]:
        raise ValueError("The trainer base model differs from the frozen dataset")
    snapshot = {key: value for key, value in manifest.items() if key != "datasetId"}
    expected = hashlib.sha256(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()).hexdigest()
    if manifest.get("datasetId") != expected:
        raise ValueError("Dataset manifest identity does not match its contents")
    identities = []
    for name, file_path in (("train", data_path), ("evaluation", eval_path)):
        if not file_path:
            raise ValueError("An independent evaluation dataset is required")
        section = manifest.get(name, {})
        if digest(file_path) != section.get("sha256"):
            raise ValueError(f"{name} dataset checksum does not match the frozen manifest")
        rows = read_rows(file_path)
        if len(rows) != section.get("count"):
            raise ValueError(f"{name} dataset count does not match the frozen manifest")
        ids = set()
        for row in rows:
            metadata = row.get("metadata", {})
            sources = metadata.get("sourceIds", [])
            if not sources or set(metadata.get("sourceHashes", {})) != set(sources):
                raise ValueError("Every example requires its exact source identities and hashes")
            settings = manifest.get("settings", {})
            objective = settings.get("objectivesByMode", {}).get(metadata.get("mode"), settings.get("objective"))
            if metadata.get("objective") != objective:
                raise ValueError("Example objective differs from its manifest")
            if metadata.get("targetAuthor") != ("assistant" if objective == "assistant-continuation" else "human"):
                raise ValueError("Example target author differs from its objective")
            if any(manifest.get("sourceHashes", {}).get(source) != metadata["sourceHashes"][source] for source in sources):
                raise ValueError("Example provenance differs from its manifest")
            context = next((message["content"] for message in row["messages"] if message["role"] == "system"), None)
            expected_context = manifest.get("systemPromptsBySample", {}).get(row.get("id"),
                manifest.get("systemPromptsByObjective", {}).get(objective, manifest.get("systemPrompt")))
            if context != expected_context:
                raise ValueError("Example persona context differs from its manifest")
            ids.update(sources)
        if sorted(ids) != section.get("sourceIds"):
            raise ValueError(f"{name} source identities differ from the manifest")
        identities.append(ids)
    if identities[0].intersection(identities[1]):
        raise ValueError("Training and evaluation share source identities")
    return manifest


def tokenize_row(tokenizer, row, max_length, exact=False):
    messages = row_messages(row, exact)
    if not tokenizer.chat_template:
        raise ValueError("The selected tokenizer has no native chat template")
    # Tokenize the native template once. The prompt includes the native generation
    # header; only its continuation and native end-of-turn tokens receive loss.
    full = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=False, enable_thinking=False)
    prefix = tokenizer.apply_chat_template(messages[:-1], tokenize=False, add_generation_prompt=True, enable_thinking=False)
    ids = tokenizer(full, add_special_tokens=False)["input_ids"]
    prompt_ids = tokenizer(prefix, add_special_tokens=False)["input_ids"]
    if not full.startswith(prefix) or ids[:len(prompt_ids)] != prompt_ids:
        raise ValueError("The native template has no exact final-response token boundary for this example")
    if max_length is not None and len(ids) > max_length:
        raise ValueError(f"Example has {len(ids)} tokens, exceeding max_seq_length={max_length}; increase the limit or curate a shorter example")
    if len(prompt_ids) >= len(ids):
        raise ValueError("The final response has no supervised tokens")
    if tokenizer.eos_token_id is None or tokenizer.eos_token_id not in ids[len(prompt_ids):]:
        raise ValueError("The native response does not contain the tokenizer's end-of-turn token")
    return {
        "input_ids": ids, "attention_mask": [1] * len(ids),
        "labels": [-100] * len(prompt_ids) + ids[len(prompt_ids):],
    }


def tokenize_rows(tokenizer, rows, cfg):
    output = []
    for index, row in enumerate(rows):
        try:
            output.append(tokenize_row(tokenizer, row, cfg["max_seq_length"], cfg.get("require_exact_messages", False)))
        except ValueError as error:
            raise ValueError(f"Example {row.get('id', index + 1)}: {error}") from error
    return output


def prepare_sequences(tokenizer, rows, eval_rows, cfg):
    """Specialist capacity follows complete native examples, not a preset ceiling."""
    measured = {**cfg, "max_seq_length": None} if cfg.get("require_exact_messages") else cfg
    training = tokenize_rows(tokenizer, rows, measured)
    evaluation = tokenize_rows(tokenizer, eval_rows, measured)
    effective = {**cfg}
    if cfg.get("require_exact_messages"):
        effective["max_seq_length"] = max(len(row["input_ids"]) for row in training + evaluation)
    return effective, training, evaluation


def finite_loss(metrics):
    value = metrics.get("eval_loss")
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError("Evaluation did not return a finite non-negative loss")
    return float(value)


def artifact_files(output):
    output = Path(output)
    names = ["adapter_config.json", "unsloth_gguf.json", "config.json", "tokenizer_config.json", "tokenizer.json",
             "tokenizer.model", "tiktoken.model", "spiece.model", "vocab.json", "vocab.txt", "merges.txt", "added_tokens.json",
             "special_tokens_map.json", "chat_template.jinja", "generation_config.json",
             "baseline-generation.json", "candidate-generation.json"]
    files = [output / name for name in names if (output / name).is_file()]
    files += sorted(output.glob("*.safetensors"))
    files += sorted(output.glob("*.safetensors.index.json"))
    if not any(file.suffix == ".safetensors" for file in files):
        raise ValueError("Training produced no safetensors weights")
    if not (output / "tokenizer_config.json").is_file():
        raise ValueError("Training produced no tokenizer configuration")
    return {file.name: digest(file) for file in files}


def gguf_artifact(directory, quantization):
    files = [
        file for file in Path(directory).rglob("*.gguf")
        if quantization.lower() in file.name.lower() and file.is_file() and not file.is_symlink()
    ]
    if len(files) != 1:
        raise ValueError(f"Expected exactly one fresh {quantization} GGUF artifact; found {len(files)}")
    with files[0].open("rb") as handle:
        if handle.read(4) != b"GGUF":
            raise ValueError("Converted artifact has no GGUF header")
    return files[0]


def export_gguf(model, tokenizer, cfg, output):
    conversion = cfg["gguf_conversion"]
    conversion_dir = Path(output) / "gguf-conversion"
    conversion_dir.mkdir(mode=0o700)
    try:
        if conversion.get("artifact", "model") == "adapter":
            from huggingface_hub import snapshot_download
            from unsloth_zoo.llama_cpp import LLAMA_CPP_DEFAULT_DIR, install_llama_cpp

            base = Path(cfg["base_model"])
            if not base.is_dir():
                base = Path(snapshot_download(
                    cfg["base_model"],
                    revision=cfg.get("base_model_revision"),
                    local_files_only=True,
                    allow_patterns=["config.json", "generation_config.json", "tokenizer*", "tokenizer-compat/*", "chat_template*", "special_tokens_map.json", "vocab*", "merges.txt"],
                ))
            index_json = base / "model.safetensors.index.json"
            missing_indexed_shards = False
            if index_json.is_file():
                try:
                    weight_map = read_json(index_json).get("weight_map", {})
                    missing_indexed_shards = any(not (base / shard).is_file() for shard in set(weight_map.values()))
                except Exception:
                    missing_indexed_shards = True
            if missing_indexed_shards:
                base_config_dir = conversion_dir / "base-config"
                base_config_dir.mkdir(mode=0o700)
                for item in base.iterdir():
                    if item.name == "model.safetensors.index.json" or item.name.endswith((".safetensors", ".bin")):
                        continue
                    target = base_config_dir / item.name
                    if item.is_dir():
                        shutil.copytree(item, target)
                    elif item.is_file():
                        shutil.copy2(item, target)
                base = base_config_dir
            preinstalled_source = Path(os.environ.get("LLAMA_CPP_SOURCE", "/workspace/llama.cpp-source"))
            source = preinstalled_source if (preinstalled_source / "convert_lora_to_gguf.py").is_file() else Path(LLAMA_CPP_DEFAULT_DIR).with_name("llama.cpp-source")
            converter = source / "convert_lora_to_gguf.py"
            qwen4_converter = source / "conversion" / "qwen4exp.py"
            needs_qwen4 = "qwen4" in cfg["base_model"].lower()
            has_qwen4_moe = qwen4_converter.is_file() and "Qwen4MoeForConditionalGeneration" in qwen4_converter.read_text(encoding="utf-8")
            if not converter.is_file():
                install_llama_cpp(llama_cpp_folder=str(source), just_clone_repo=True)
            elif needs_qwen4 and not has_qwen4_moe:
                subprocess.run(["git", "-C", str(source), "pull", "--ff-only"], check=True)
            subprocess.run([sys.executable, str(converter), str(output), "--base", str(base),
                            "--outtype", "f16", "--outfile", str(conversion_dir / "adapter.F16.gguf")], check=True)
            converted = gguf_artifact(conversion_dir, "f16")
            if model is not None:
                from unsloth.models.gguf_packed import fuse_hf_lora_gguf_halves
                fused_count = fuse_hf_lora_gguf_halves(str(converted), model, sibling=False)
                if fused_count:
                    log("GGUF_FUSE", f"Fused {fused_count} split GGUF LoRA tensor pairs in {converted.name}")
            destination = Path(output) / "adapter.gguf"
        else:
            quantization = conversion["quantization_type"].lower()
            model.save_pretrained_gguf(str(conversion_dir), tokenizer, quantization_method=quantization)
            converted = gguf_artifact(conversion_dir, quantization)
            destination = Path(output) / "model.gguf"
        shutil.move(str(converted), destination)
        os.chmod(destination, 0o600)
        return destination
    finally:
        # Conversion intermediates belong only to this newly created run.
        shutil.rmtree(conversion_dir, ignore_errors=True)


def load_runtime(cfg, model_path=None, training=False):
    enforce_local_gguf_cuda_pinning(cfg)
    packed_gguf = is_local_gguf_packed(cfg)
    local_only = use_local_files_only(cfg)
    if local_only:
        enable_offline_mode()
    if packed_gguf:
        gguf_path = Path(cfg["gguf_file"]).expanduser().resolve()
        if not gguf_path.is_file():
            raise FileNotFoundError(f"Configured gguf_file does not exist: {gguf_path}")
        resolved_gguf_dir = str(gguf_path.parent)
        resolved_gguf_name = gguf_path.name
    else:
        resolved_gguf_dir = None
        resolved_gguf_name = None
    # Import Unsloth before Transformers/Torch as required by its supported API.
    from unsloth import FastModel
    import torch
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable; repair the environment with bin/setup-local-training")
    dtype = getattr(torch, cfg.get("dtype", "bfloat16"))
    if dtype == torch.bfloat16 and not torch.cuda.is_bf16_supported():
        raise RuntimeError("This GPU does not support the configured bfloat16 training dtype")
    adapter_path = (
        model_path
        if model_path and not packed_gguf and cfg.get("training_mode", "lora") == "lora"
        else None
    )
    extra_load_kwargs = {}
    if local_only:
        extra_load_kwargs["local_files_only"] = True
    if packed_gguf:
        extra_load_kwargs["gguf_file"] = resolved_gguf_name
        extra_load_kwargs["gguf_packed"] = True
        extra_load_kwargs["offload_embedding"] = bool(cfg.get("offload_embedding", True))
        extra_load_kwargs["offload_layers"] = cfg.get("offload_layers", "auto")
    elif isinstance(cfg.get("offload_embedding"), bool):
        extra_load_kwargs["offload_embedding"] = cfg["offload_embedding"]
    resolved_model_name = (
        str(model_path) if (packed_gguf and model_path)
        else resolved_gguf_dir if packed_gguf
        else str(cfg["base_model"] if adapter_path else model_path or cfg["base_model"])
    )
    resolved_revision = (
        None
        if packed_gguf
        else (cfg.get("base_model_revision") if model_path is None or adapter_path else None)
    )
    model, tokenizer = FastModel.from_pretrained(
        model_name=resolved_model_name,
        revision=resolved_revision,
        max_seq_length=cfg["max_seq_length"], dtype=dtype,
        load_in_4bit=False if packed_gguf else cfg["load_in_4bit"],
        load_in_16bit=False if packed_gguf else cfg["load_in_16bit"],
        full_finetuning=training and cfg.get("training_mode", "lora") != "lora",
        use_gradient_checkpointing="unsloth", text_only=True,
        **extra_load_kwargs,
    )
    if packed_gguf and model_path and not training:
        for param in model.parameters():
            param.requires_grad_(False)
        model.eval()
    if adapter_path:
        # Unsloth's adapter-path loader drops the base revision. Load the exact
        # base first, then attach the persisted adapter through PEFT.
        from peft import PeftModel
        model = PeftModel.from_pretrained(
            model, str(adapter_path), is_trainable=False,
            **({"local_files_only": True} if local_only else {}),
        )
    if training and cfg.get("training_mode", "lora") == "lora":
        conversion = cfg.get("gguf_conversion", {})
        qwen4_gguf_adapter = (
            "qwen4" in cfg["base_model"].lower()
            and isinstance(conversion, dict)
            and conversion.get("enabled") is True
            and conversion.get("artifact") == "adapter"
        )
        peft_extra = (
            {"target_modules": list(QWEN4_GGUF_LORA_TARGET_MODULES), "target_parameters": []}
            if qwen4_gguf_adapter
            else {}
        )
        resume_adapter = cfg.get("resume_adapter_path")
        if resume_adapter:
            from peft import PeftModel
            resume_path = Path(resume_adapter).resolve()
            if not (resume_path / "adapter_config.json").is_file() or not (resume_path / "adapter_model.safetensors").is_file():
                raise FileNotFoundError(
                    f"resume_adapter_path must contain adapter_config.json and adapter_model.safetensors: {resume_path}"
                )
            log("RESUME_ADAPTER", f"Loading trainable incumbent LoRA weights from {resume_path}")
            model = PeftModel.from_pretrained(model, str(resume_path), is_trainable=True)
            if hasattr(model, "enable_input_require_grads"):
                model.enable_input_require_grads()
        else:
            model = FastModel.get_peft_model(
                model, r=cfg["lora_rank"], lora_alpha=cfg["lora_alpha"],
                lora_dropout=cfg.get("lora_dropout", 0),
                finetune_vision_layers=False, finetune_language_layers=True,
                finetune_attention_modules=True, finetune_mlp_modules=True,
                use_gradient_checkpointing="unsloth", random_state=cfg.get("seed", 42),
                **peft_extra,
            )
    if cfg.get("base_model_revision") and training and cfg.get("training_mode", "lora") == "lora":
        model.peft_config["default"].revision = cfg["base_model_revision"]
    ensure_chat_template(tokenizer, cfg, model_path=model_path, local_only=local_only)
    if tokenizer.pad_token_id is None:
        raise ValueError("The selected tokenizer must declare a padding token")
    tokenizer.padding_side = "right"
    return model, tokenizer, torch


def make_trainer(model, tokenizer, cfg, output, training, evaluation):
    from datasets import Dataset
    from transformers import Trainer, TrainingArguments, DataCollatorForSeq2Seq
    development = cfg.get("require_exact_messages", False) and bool(evaluation)
    arguments = TrainingArguments(
        output_dir=str(output),
        num_train_epochs=cfg["num_train_epochs"],
        max_steps=cfg["max_steps"] if isinstance(cfg.get("max_steps"), int) and cfg["max_steps"] > 0 else -1,
        per_device_train_batch_size=cfg["per_device_train_batch_size"],
        per_device_eval_batch_size=cfg.get("per_device_eval_batch_size", 1),
        gradient_accumulation_steps=cfg["gradient_accumulation_steps"],
        learning_rate=cfg["learning_rate"],
        bf16=cfg.get("dtype", "bfloat16") == "bfloat16",
        fp16=cfg.get("dtype", "bfloat16") == "float16",
        logging_steps=1, save_strategy="epoch" if training else "no",
        # The Action Selector's development folds select checkpoints by loss.
        # Personalization's independent evaluation never selects a checkpoint.
        eval_strategy="epoch" if development and training else "no",
        load_best_model_at_end=development and bool(training),
        metric_for_best_model="eval_loss" if development else None,
        greater_is_better=False if development else None,
        save_total_limit=cfg.get("save_total_limit", cfg["num_train_epochs"] if development else 1),
        torch_compile=False, optim=cfg.get("optimizer", "adamw_8bit" if is_local_gguf_packed(cfg) else "adamw_torch"),
        **({"bf16_full_eval": cfg.get("dtype", "bfloat16") == "bfloat16", "fp16_full_eval": cfg.get("dtype", "bfloat16") == "float16"} if is_local_gguf_packed(cfg) and not training else {}),
        seed=cfg.get("seed", 42), data_seed=cfg.get("seed", 42),
        report_to="none", remove_unused_columns=True,
    )
    return Trainer(
        model=model, args=arguments, processing_class=tokenizer,
        train_dataset=Dataset.from_list(training) if training else None,
        eval_dataset=Dataset.from_list(evaluation) if evaluation else None,
        # Precomputed labels are preserved; examples are never packed together.
        data_collator=DataCollatorForSeq2Seq(tokenizer=tokenizer, label_pad_token_id=-100),
    )


def generate_evaluation(model, tokenizer, torch, cfg, output, name):
    evaluation = cfg.get("generationEvaluation")
    if not evaluation:
        return
    from unsloth import FastModel
    underlying = model.get_base_model() if hasattr(model, "get_base_model") else model
    model.config.architectures = [type(underlying).__name__]
    FastModel.for_inference(model)
    records = []
    for case in evaluation["cases"]:
        text = tokenizer.apply_chat_template(case["messages"], tokenize=False,
            add_generation_prompt=True, enable_thinking=False)
        encoded = tokenizer(text, add_special_tokens=False, return_tensors="pt")
        encoded = {key: value.to(model.device) for key, value in encoded.items()}
        torch.manual_seed(cfg.get("seed", 42))
        torch.cuda.reset_peak_memory_stats()
        torch.cuda.synchronize()
        started = time.perf_counter()
        with torch.inference_mode():
            generated = model.generate(**encoded, max_new_tokens=evaluation["maxNewTokens"],
                do_sample=evaluation["temperature"] > 0, temperature=evaluation["temperature"],
                top_p=evaluation["topP"], top_k=evaluation["topK"], repetition_penalty=evaluation["repeatPenalty"],
                eos_token_id=tokenizer.eos_token_id, pad_token_id=tokenizer.pad_token_id)
        torch.cuda.synchronize()
        prompt_tokens = encoded["input_ids"].shape[1]
        continuation = generated[0, prompt_tokens:]
        records.append({"id": case["id"], "messages": case["messages"],
            "output": tokenizer.decode(continuation, skip_special_tokens=True),
            "promptTokens": prompt_tokens, "outputTokens": len(continuation),
            "latencySeconds": time.perf_counter() - started,
            "peakAllocatedBytes": torch.cuda.max_memory_allocated(),
            "endedWithEos": bool(len(continuation) and continuation[-1].item() == tokenizer.eos_token_id)})
        write_json(Path(output) / name, {"backend": "native-unsloth", "cases": records})
    FastModel.for_training(model)


def pinned_base_artifacts(cfg):
    from huggingface_hub import try_to_load_from_cache
    config_file = try_to_load_from_cache(cfg["base_model"], "config.json", revision=cfg["base_model_revision"])
    if not isinstance(config_file, str) or not Path(config_file).is_file():
        raise ValueError(
            f"Pinned base model {cfg['base_model']}@{cfg['base_model_revision']} config.json is not present in the local cache"
        )
    snapshot = Path(config_file).parent
    index = snapshot / "model.safetensors.index.json"
    weights = set(read_json(index)["weight_map"].values()) if index.is_file() else {"model.safetensors"}
    # Unsloth's Qwen4 frozen-table loader streams/binds ple_embedding.ngram_embedding shards without
    # copying all 128 GB onto GPU; hash every cached shard present on disk plus config & tokenizer metadata.
    cached_weights = {w for w in weights if (snapshot / w).is_file()}
    packed_gguf_path = Path(cfg["gguf_file"]).expanduser().resolve() if is_local_gguf_packed(cfg) else None
    if not cached_weights and (packed_gguf_path is None or not packed_gguf_path.is_file()):
        raise ValueError(f"Pinned base model {cfg['base_model']}@{cfg['base_model_revision']} has no cached weight files")
    files = cached_weights | {"config.json"}
    files.update(name for name in (
        "model.safetensors.index.json", "tokenizer.json", "tokenizer_config.json", "chat_template.jinja",
        "tokenizer-compat/tokenizer.json", "tokenizer-compat/tokenizer_config.json", "tokenizer-compat/chat_template.jinja",
    ) if (snapshot / name).is_file())
    artifacts = {name: digest(snapshot / name) for name in sorted(files)}
    if not cached_weights and packed_gguf_path is not None:
        artifacts[packed_gguf_path.name] = digest(packed_gguf_path)
    return artifacts


def evaluate_artifact(args, cfg):
    rows = read_rows(args.eval_data, cfg.get("require_exact_messages", False))
    model, tokenizer, torch = load_runtime(cfg, args.output)
    tokens = tokenize_rows(tokenizer, rows, cfg)
    trainer = make_trainer(model, tokenizer, cfg, args.output, [], tokens)
    loss = finite_loss(trainer.evaluate())
    generate_evaluation(model, tokenizer, torch, cfg, args.output, "candidate-generation.json")
    write_json(Path(args.output) / "artifact-evaluation.json", {
        "version": 1, "loss": loss, "evaluationSha256": digest(args.eval_data),
        "artifacts": artifact_files(args.output), "count": len(rows),
    })


def run_training(args, cfg, manifest):
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(output, 0o700)
    if any(output.iterdir()):
        raise ValueError("The candidate output directory must be empty; use a new run")
    started = time.time()
    result = {
        "version": 1, "status": "running", "baseModel": cfg["base_model"],
        "trainingMode": cfg.get("training_mode", "lora"),
        "datasetId": manifest["datasetId"] if manifest else None,
        "configSha256": digest(args.config), "evaluationPolicy": "development" if cfg.get("require_exact_messages") else "independent",
        "activation": "not-activated",
    }
    write_json(output / "training-result.json", result)
    try:
        rows = read_rows(args.data, cfg.get("require_exact_messages", False))
        eval_rows = read_rows(args.eval_data, cfg.get("require_exact_messages", False)) if args.eval_data else []
        effective_config = Path(args.config).resolve()
        if cfg.get("require_exact_messages"):
            local_only = use_local_files_only(cfg)
            if local_only:
                enable_offline_mode()
            # Import Unsloth before Transformers. Tokenization does not allocate model weights.
            import unsloth
            native_tokenizer = load_native_tokenizer(cfg, local_only=local_only)
            cfg, training, evaluation = prepare_sequences(native_tokenizer, rows, eval_rows, cfg)
            effective_config = output / "effective-training-config.json"
            write_json(effective_config, cfg)
            result["effectiveConfigSha256"] = digest(effective_config)
            result["maxSequenceTokens"] = cfg["max_seq_length"]
            log("CAPACITY", f"{cfg['max_seq_length']} tokens; complete native training/validation examples")
        model, tokenizer, torch = load_runtime(cfg, training=True)
        if not cfg.get("require_exact_messages"):
            training = tokenize_rows(tokenizer, rows, cfg)
            evaluation = tokenize_rows(tokenizer, eval_rows, cfg)
        result.update({
            "trainingSamples": len(training), "evaluationSamples": len(evaluation),
            "supervisedTokens": sum(sum(label != -100 for label in row["labels"]) for row in training),
            "templateSha256": hashlib.sha256(tokenizer.get_chat_template().encode()).hexdigest(),
            "templateOptions": {"enable_thinking": False}, "supervision": "final-assistant-only",
            "baseRevision": getattr(model.config, "_commit_hash", None),
            "packages": {name: importlib.metadata.version(name) for name in ("torch", "unsloth", "transformers", "peft")},
        })
        if cfg.get("base_model_revision"):
            result["baseArtifacts"] = pinned_base_artifacts(cfg)
            result["requestedBaseRevision"] = cfg["base_model_revision"]
        trainer = make_trainer(model, tokenizer, cfg, output, training, evaluation)
        baseline = finite_loss(trainer.evaluate()) if evaluation else None
        generate_evaluation(model, tokenizer, torch, cfg, output, "baseline-generation.json")
        log("TRAINING", f"{len(training)} examples, {result['supervisedTokens']} supervised tokens")
        torch.cuda.reset_peak_memory_stats()
        trainer.train()
        result.update({"trainingPeakAllocatedBytes": torch.cuda.max_memory_allocated(),
            "trainingPeakReservedBytes": torch.cuda.max_memory_reserved(), "gpu": torch.cuda.get_device_name()})
        trainer.save_model(str(output))
        tokenizer.save_pretrained(output)
        artifacts = artifact_files(output)
        conversion = cfg.get("gguf_conversion", {"enabled": False})
        if conversion["enabled"] and not args.skip_gguf:
            destination = export_gguf(model, tokenizer, cfg, output)
            artifacts[destination.name] = digest(destination)
        result["artifacts"] = artifacts
        if cfg.get("generationEvaluation"):
            result["artifacts"]["baseline-generation.json"] = digest(output / "baseline-generation.json")
        # Reload the serialized candidate in a fresh process; in-memory loss is
        # not evidence that the exported weights can actually be loaded.
        del trainer, model, tokenizer
        gc.collect()
        torch.cuda.empty_cache()
        candidate = None
        if eval_rows:
            run_checked_subprocess([
                sys.executable, str(Path(__file__).resolve()),
                "--config", str(effective_config), "--output", str(output),
                "--eval-data", str(Path(args.eval_data).resolve()), "--evaluate-artifact",
            ])
            report = read_json(output / "artifact-evaluation.json")
            if report["evaluationSha256"] != digest(args.eval_data) or report["artifacts"] != artifact_files(output):
                raise ValueError("Reload evaluation does not describe these exact candidate files")
            candidate = finite_loss({"eval_loss": report["loss"]})
            result["artifacts"]["artifact-evaluation.json"] = digest(output / "artifact-evaluation.json")
            if cfg.get("generationEvaluation"):
                result["artifacts"]["candidate-generation.json"] = digest(output / "candidate-generation.json")
        result.update({
            "status": "candidate", "baselineLoss": baseline, "candidateLoss": candidate,
            "qualityGate": "passed" if candidate is not None and baseline is not None and candidate <= baseline else
                "failed" if candidate is not None else "external-evaluation-required",
            "durationSeconds": time.time() - started,
            "servingValidation": "required",
        })
        write_json(output / "training-result.json", result)
        log("CANDIDATE", f"Saved candidate; quality gate={result['qualityGate']}; activation requires serving validation and review")
    except BaseException as error:
        result.update({"status": "failed", "error": str(error), "durationSeconds": time.time() - started})
        write_json(output / "training-result.json", result)
        raise


def check_environment():
    """The same pinned import/CUDA preflight is used locally and before remote data upload."""
    from importlib.metadata import version
    requirements = Path(__file__).with_name("requirements.txt")
    if not requirements.is_file():
        legacy_requirements = Path(__file__).with_name("trainer-requirements.txt")
        if legacy_requirements.is_file():
            requirements = legacy_requirements
    for raw_line in requirements.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line:
            continue
        if "==" not in line:
            raise ValueError(f"Unpinned requirement in {requirements.name}: {line}")
        package, expected = (part.strip() for part in line.split("==", 1))
        installed = version(package).split("+")[0]
        if installed != expected:
            raise ValueError(f"{package}: expected {expected}, found {installed}; rebuild the training environment")
    import unsloth
    import torch
    if not torch.cuda.is_available():
        raise ValueError("CUDA is unavailable in the training environment")
    log("ENVIRONMENT", "Pinned packages and CUDA imports passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", help="Frozen training JSONL")
    parser.add_argument("--eval-data", help="Independent evaluation JSONL (development fold for the Action Selector)")
    parser.add_argument("--manifest", help="Version 2 dataset manifest")
    parser.add_argument("--config", help="Training configuration JSON")
    parser.add_argument("--output", help="Fresh candidate directory")
    parser.add_argument("--check-environment", action="store_true", help="Check pinned dependencies and CUDA without loading model weights")
    parser.add_argument("--skip-gguf", action="store_true", help="Produce safetensors only")
    parser.add_argument("--validate-only", action="store_true", help="Validate dataset provenance and native token labels without loading model weights")
    parser.add_argument("--evaluate-artifact", action="store_true", help="Evaluate serialized candidate weights in a fresh process")
    args = parser.parse_args()
    if args.check_environment:
        check_environment()
        return
    if not args.config or not args.output:
        parser.error("Training and artifact evaluation require --config and --output")
    cfg = validate_config(read_json(args.config))
    enforce_local_gguf_cuda_pinning(cfg)
    if args.evaluate_artifact:
        if args.validate_only or not args.eval_data or not (Path(args.output) / "training-result.json").is_file():
            parser.error("Artifact evaluation requires an existing candidate and --eval-data")
        evaluate_artifact(args, cfg)
        return
    if not args.data:
        parser.error("--data is required")
    manifest = None
    if not cfg.get("require_exact_messages", False):
        if not args.manifest or not args.eval_data:
            parser.error("Personalization requires --manifest and --eval-data")
        manifest = verify_manifest(args.manifest, args.data, args.eval_data, cfg)
    if args.validate_only:
        local_only = use_local_files_only(cfg)
        if local_only:
            enable_offline_mode()
        tokenizer = load_native_tokenizer(cfg, local_only=local_only)
        cfg, rows, evaluation = prepare_sequences(tokenizer,
            read_rows(args.data, cfg.get("require_exact_messages", False)),
            read_rows(args.eval_data, cfg.get("require_exact_messages", False)) if args.eval_data else [], cfg)
        log("VALIDATED", f"{len(rows)} training and {len(evaluation)} evaluation examples; "
            f"{cfg['max_seq_length']} tokens; final response labels only")
        return
    if use_local_files_only(cfg):
        enable_offline_mode()
    check_environment()
    run_training(args, cfg, manifest)


def _handle_termination(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, _handle_termination)
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc()
        sys.exit(1)
