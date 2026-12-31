#!/usr/bin/env python3
"""
RunPod Serverless LoRA Training Handler for MetaHuman / Ainekio OS.

Supports all 3 canonical Qwen4-35B-A3B LoRA slots (`persona`, `tool-loop`, `coder`)
using RunPod's native Cached Models (`/runpod-volume/huggingface-cache/hub/`) with
strict offline loading (`HF_HUB_OFFLINE=1`) so zero billable GPU seconds are spent
downloading the 70 GB base checkpoint.

Artifact I/O uses short-lived presigned HTTPS URLs (Cloudflare R2 / S3) so no
long-lived storage credentials ever enter the remote GPU container.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ALLOWED_SLOTS = ("persona", "tool-loop", "coder")
DEFAULT_BASE_MODEL = "unsloth/Qwen4-35B-A3B"
DEFAULT_HF_CACHE_ROOT = "/runpod-volume/huggingface-cache/hub"
DEFAULT_LLAMA_CPP_SOURCE = "/workspace/llama.cpp-source"
DEFAULT_VENV_PYTHON = "/workspace/unsloth-venv/bin/python"
STREAM_CHUNK_BYTES = 1024 * 1024

PER_SLOT_DEFAULT_MAX_SEQ_LEN: dict[str, int] = {
    "persona": 4096,
    "tool-loop": 16384,
    "coder": 65536,
}
PER_SLOT_DEFAULT_LORA_RANK: dict[str, int] = {
    "persona": 16,
    "tool-loop": 32,
    "coder": 32,
}
PER_SLOT_DEFAULT_LEARNING_RATE: dict[str, float] = {
    "persona": 5.0e-5,
    "tool-loop": 3.0e-5,
    "coder": 3.0e-5,
}


def sha256_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(STREAM_CHUNK_BYTES), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def validate_presigned_url(url: Any, field_name: str, *, allow_http_localhost: bool = False) -> str:
    if not isinstance(url, str) or not url.strip():
        raise ValueError(f"{field_name} must be a non-empty URL string")
    parsed = urllib.parse.urlparse(url.strip())
    if parsed.scheme == "https" and parsed.netloc:
        return url.strip()
    if allow_http_localhost and parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost"}:
        return url.strip()
    raise ValueError(f"{field_name} must be an https:// presigned URL")


def resolve_cached_hf_snapshot(base_model: str, cache_roots: list[Path] | None = None) -> Path | None:
    """Locate a RunPod Cached Model snapshot directory for `org/name`."""
    normalized = base_model.strip().strip("/")
    if not normalized or "/" not in normalized:
        return None
    cache_dir_name = f"models--{normalized.replace('/', '--')}"
    roots = cache_roots if cache_roots is not None else [
        Path(os.environ.get("RUNPOD_HF_CACHE_ROOT", DEFAULT_HF_CACHE_ROOT)),
        Path(os.environ.get("HF_HUB_CACHE", Path.home() / ".cache" / "huggingface" / "hub")),
    ]
    for root in roots:
        snapshots_dir = root / cache_dir_name / "snapshots"
        if not snapshots_dir.is_dir():
            continue
        ref_main = root / cache_dir_name / "refs" / "main"
        if ref_main.is_file():
            rev = ref_main.read_text(encoding="utf-8").strip()
            candidate = snapshots_dir / rev
            if (candidate / "config.json").is_file():
                return candidate
        candidates = sorted(
            [p for p in snapshots_dir.iterdir() if p.is_dir() and (p / "config.json").is_file()],
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        if candidates:
            return candidates[0]
    return None


def download_to_file(url: str, dest: Path, *, gunzip_if_gz: bool = False) -> int:
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=300) as resp:
        is_gz = gunzip_if_gz and (
            url.split("?", 1)[0].endswith(".gz")
            or resp.headers.get("Content-Encoding", "").lower() == "gzip"
        )
        if is_gz:
            raw_gz = dest.with_suffix(dest.suffix + ".gz")
            with raw_gz.open("wb") as out:
                shutil.copyfileobj(resp, out, length=STREAM_CHUNK_BYTES)
            with gzip.open(raw_gz, "rb") as gz_in, dest.open("wb") as out:
                shutil.copyfileobj(gz_in, out, length=STREAM_CHUNK_BYTES)
            raw_gz.unlink(missing_ok=True)
        else:
            with dest.open("wb") as out:
                shutil.copyfileobj(resp, out, length=STREAM_CHUNK_BYTES)
    return dest.stat().st_size


def upload_file_put(file_path: Path, url: str, content_type: str = "application/octet-stream") -> int:
    size = file_path.stat().st_size
    with file_path.open("rb") as handle:
        req = urllib.request.Request(
            url,
            data=handle,
            method="PUT",
            headers={
                "Content-Type": content_type,
                "Content-Length": str(size),
            },
        )
        with urllib.request.urlopen(req, timeout=600) as resp:
            if not (200 <= resp.status < 300):
                raise RuntimeError(f"Presigned PUT failed with HTTP {resp.status}")
    return size


def safe_extract_adapter_archive(archive_path: Path, target_dir: Path) -> Path:
    """Safely extract a PEFT adapter tar.gz archive (rejecting path traversal & symlinks)."""
    target_dir.mkdir(parents=True, exist_ok=True)
    resolved_target = target_dir.resolve()
    with tarfile.open(archive_path, "r:gz") as tar:
        for member in tar.getmembers():
            if member.issym() or member.islnk() or member.isdev():
                raise ValueError(f"Refusing unsafe tar member type: {member.name}")
            member_path = (resolved_target / member.name).resolve()
            if resolved_target != member_path and resolved_target not in member_path.parents:
                raise ValueError(f"Refusing path traversal tar member: {member.name}")
        tar.extractall(resolved_target)

    if (resolved_target / "adapter_config.json").is_file():
        return resolved_target
    if (resolved_target / "adapter" / "adapter_config.json").is_file():
        return resolved_target / "adapter"
    raise FileNotFoundError(f"Extracted archive missing adapter_config.json in {resolved_target}")


def pack_peft_adapter_archive(adapter_dir: Path, archive_path: Path) -> Path:
    include_names = (
        "adapter_config.json",
        "adapter_model.safetensors",
        "chat_template.jinja",
        "tokenizer_config.json",
        "tokenizer.json",
        "training-result.json",
    )
    with tarfile.open(archive_path, "w:gz") as tar:
        for name in include_names:
            candidate = adapter_dir / name
            if candidate.is_file():
                tar.add(candidate, arcname=name)
    return archive_path


def convert_adapter_to_f16_gguf(
    adapter_dir: Path,
    base_snapshot_dir: Path,
    output_gguf: Path,
    *,
    python_bin: str = sys.executable,
    llama_cpp_source: Path | None = None,
    runner=subprocess.run,
) -> Path:
    source = llama_cpp_source or Path(os.environ.get("LLAMA_CPP_SOURCE", DEFAULT_LLAMA_CPP_SOURCE))
    converter = source / "convert_lora_to_gguf.py"
    if not converter.is_file():
        raise FileNotFoundError(f"Missing llama.cpp LoRA converter: {converter}")
    cfg_file = base_snapshot_dir / "config.json"
    if not cfg_file.is_file():
        raise FileNotFoundError(f"Missing cached base config.json: {cfg_file}")

    with tempfile.TemporaryDirectory(prefix="lora-base-cfg-") as cfg_tmp:
        shutil.copy2(cfg_file, Path(cfg_tmp) / "config.json")
        runner(
            [
                python_bin,
                str(converter),
                str(adapter_dir),
                "--base",
                cfg_tmp,
                "--outtype",
                "f16",
                "--outfile",
                str(output_gguf),
            ],
            check=True,
        )
    if not output_gguf.is_file():
        raise FileNotFoundError(f"GGUF export completed without creating {output_gguf}")
    return output_gguf


def validate_job_input(raw: Any, *, allow_http_localhost: bool = False) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("Job input must be a JSON object")
    slot = raw.get("slot")
    if slot not in ALLOWED_SLOTS:
        raise ValueError(f"slot must be one of {ALLOWED_SLOTS}")
    base_model = str(raw.get("baseModel") or DEFAULT_BASE_MODEL).strip()
    if "/" not in base_model or ".." in base_model:
        raise ValueError("baseModel must be a valid HuggingFace repo id (org/model)")

    dataset_url = validate_presigned_url(raw.get("datasetUrl"), "datasetUrl", allow_http_localhost=allow_http_localhost)
    upload_gguf_url = validate_presigned_url(raw.get("uploadGgufUrl"), "uploadGgufUrl", allow_http_localhost=allow_http_localhost)
    upload_adapter_archive_url = validate_presigned_url(
        raw.get("uploadAdapterArchiveUrl"),
        "uploadAdapterArchiveUrl",
        allow_http_localhost=allow_http_localhost,
    )

    eval_dataset_url = (
        validate_presigned_url(raw["evalDatasetUrl"], "evalDatasetUrl", allow_http_localhost=allow_http_localhost)
        if raw.get("evalDatasetUrl")
        else None
    )
    manifest_url = (
        validate_presigned_url(raw["manifestUrl"], "manifestUrl", allow_http_localhost=allow_http_localhost)
        if raw.get("manifestUrl")
        else None
    )
    resume_adapter_url = (
        validate_presigned_url(raw["resumeAdapterUrl"], "resumeAdapterUrl", allow_http_localhost=allow_http_localhost)
        if raw.get("resumeAdapterUrl")
        else None
    )
    if slot == "persona" and (not manifest_url or not eval_dataset_url):
        raise ValueError("persona slot requires manifestUrl and evalDatasetUrl")

    tc = raw.get("trainingConfig") if isinstance(raw.get("trainingConfig"), dict) else {}
    resolved_rank = int(tc.get("loraRank", PER_SLOT_DEFAULT_LORA_RANK[slot]))
    default_lr = 2.0e-5 if resume_adapter_url else PER_SLOT_DEFAULT_LEARNING_RATE[slot]
    return {
        "slot": slot,
        "baseModel": base_model,
        "datasetUrl": dataset_url,
        "evalDatasetUrl": eval_dataset_url,
        "manifestUrl": manifest_url,
        "resumeAdapterUrl": resume_adapter_url,
        "uploadGgufUrl": upload_gguf_url,
        "uploadAdapterArchiveUrl": upload_adapter_archive_url,
        "trainingConfig": {
            "loraRank": resolved_rank,
            "loraAlpha": int(tc.get("loraAlpha", resolved_rank)),
            "learningRate": float(tc.get("learningRate", default_lr)),
            "epochs": float(tc.get("epochs", 1.0)),
            "maxSteps": int(tc.get("maxSteps", -1)),
            "maxSeqLength": int(tc.get("maxSeqLength", PER_SLOT_DEFAULT_MAX_SEQ_LEN[slot])),
            "batchSize": int(tc.get("batchSize", 1)),
            "gradAccum": int(tc.get("gradAccum", 8)),
            "seed": int(tc.get("seed", 42)),
            "loadIn4bit": bool(tc.get("loadIn4bit", True)),
            "skipSmokeTest": bool(tc.get("skipSmokeTest", False)),
        },
    }


def execute_training_job(
    raw_input: dict[str, Any],
    *,
    workspace_dir: Path | None = None,
    cache_roots: list[Path] | None = None,
    python_bin: str | None = None,
    llama_cpp_source: Path | None = None,
    allow_http_localhost: bool = False,
    runner=subprocess.run,
) -> dict[str, Any]:
    started = time.time()
    job = validate_job_input(raw_input, allow_http_localhost=allow_http_localhost)
    slot = job["slot"]
    tc = job["trainingConfig"]
    ws = workspace_dir or Path("/workspace")
    py = python_bin or (DEFAULT_VENV_PYTHON if Path(DEFAULT_VENV_PYTHON).is_file() else sys.executable)

    cached_snapshot = resolve_cached_hf_snapshot(job["baseModel"], cache_roots=cache_roots)
    if cached_snapshot is None:
        raise RuntimeError(
            f"Cached model snapshot not found for {job['baseModel']} under "
            f"{os.environ.get('RUNPOD_HF_CACHE_ROOT', DEFAULT_HF_CACHE_ROOT)}; "
            "attach this repo as the RunPod Serverless Cached Model to avoid billed downloads."
        )

    hf_hub_cache = cached_snapshot.parent.parent.parent
    child_env = os.environ.copy()
    child_env["HF_HUB_CACHE"] = str(hf_hub_cache)
    child_env["HF_HOME"] = str(hf_hub_cache.parent)
    child_env["HF_HUB_OFFLINE"] = "1"
    child_env["TRANSFORMERS_OFFLINE"] = "1"

    with tempfile.TemporaryDirectory(prefix=f"mh-serverless-{slot}-") as work_tmp:
        work_root = Path(work_tmp)
        input_dir = work_root / "input"
        output_dir = work_root / "output"
        input_dir.mkdir(parents=True, exist_ok=True)
        output_dir.mkdir(parents=True, exist_ok=True)

        dataset_path = input_dir / "development.jsonl"
        download_to_file(job["datasetUrl"], dataset_path, gunzip_if_gz=True)

        eval_path: Path | None = None
        if job["evalDatasetUrl"]:
            eval_path = input_dir / "evaluation.jsonl"
            download_to_file(job["evalDatasetUrl"], eval_path, gunzip_if_gz=True)

        manifest_path: Path | None = None
        if job["manifestUrl"]:
            manifest_path = input_dir / "manifest.json"
            download_to_file(job["manifestUrl"], manifest_path)

        resume_dir: Path | None = None
        if job["resumeAdapterUrl"]:
            archive_file = input_dir / "resume-adapter.tar.gz"
            download_to_file(job["resumeAdapterUrl"], archive_file)
            resume_dir = safe_extract_adapter_archive(archive_file, input_dir / "resume-adapter")

        if slot == "persona":
            cfg_path = input_dir / "training-config.json"
            persona_cfg: dict[str, Any] = {
                "base_model": str(cached_snapshot),
                "training_mode": "lora",
                "num_train_epochs": max(1, int(round(tc["epochs"]))),
                "per_device_train_batch_size": tc["batchSize"],
                "gradient_accumulation_steps": tc["gradAccum"],
                "max_seq_length": tc["maxSeqLength"],
                "learning_rate": tc["learningRate"],
                "lora_rank": tc["loraRank"],
                "lora_alpha": tc["loraAlpha"],
                "lora_dropout": 0,
                "load_in_4bit": tc["loadIn4bit"],
                "load_in_16bit": not tc["loadIn4bit"],
                "dtype": "bfloat16",
                "optimizer": "paged_adamw_8bit",
                "seed": tc["seed"],
                "gguf_conversion": {"enabled": False, "quantization_type": "Q4_K_M", "artifact": "adapter"},
            }
            if tc["maxSteps"] > 0:
                persona_cfg["max_steps"] = tc["maxSteps"]
            if resume_dir is not None:
                persona_cfg["resume_adapter_path"] = str(resume_dir)
            cfg_path.write_text(json.dumps(persona_cfg, indent=2) + "\n", encoding="utf-8")

            cmd = [
                py,
                str(ws / "train_unsloth.py"),
                "--data", str(dataset_path),
                "--eval-data", str(eval_path),
                "--manifest", str(manifest_path),
                "--config", str(cfg_path),
                "--output", str(output_dir),
                "--skip-gguf",
            ]
            runner(cmd, env=child_env, check=True)
            adapter_dir = output_dir / "adapter" if (output_dir / "adapter" / "adapter_config.json").is_file() else output_dir
        else:
            cmd = [
                py,
                str(ws / "train_coding_loop.py"),
                "--data", str(dataset_path),
                "--output", str(output_dir),
                "--base-model", str(cached_snapshot),
                "--max-seq-cap", str(tc["maxSeqLength"]),
                "--lora-rank", str(tc["loraRank"]),
                "--lora-alpha", str(tc["loraAlpha"]),
                "--epochs", str(tc["epochs"]),
                "--learning-rate", str(tc["learningRate"]),
                "--batch-size", str(tc["batchSize"]),
                "--grad-accum", str(tc["gradAccum"]),
                "--seed", str(tc["seed"]),
                "--skip-manifest",
            ]
            if eval_path is not None:
                cmd.extend(["--eval-data", str(eval_path)])
            if tc["maxSteps"] > 0:
                cmd.extend(["--max-steps", str(tc["maxSteps"])])
            if tc["skipSmokeTest"]:
                cmd.append("--skip-smoke-test")
            if resume_dir is not None:
                cmd.extend(["--resume-adapter", str(resume_dir)])
            runner(cmd, env=child_env, check=True)
            adapter_dir = output_dir

        # Normalize base_model_name_or_path back to canonical HF repo ID before export & archiving.
        adapter_cfg_file = adapter_dir / "adapter_config.json"
        if adapter_cfg_file.is_file():
            acfg = json.loads(adapter_cfg_file.read_text(encoding="utf-8"))
            if acfg.get("base_model_name_or_path") != job["baseModel"]:
                acfg["base_model_name_or_path"] = job["baseModel"]
                adapter_cfg_file.write_text(json.dumps(acfg, indent=2) + "\n", encoding="utf-8")

        gguf_path = work_root / "adapter.F16.gguf"
        convert_adapter_to_f16_gguf(
            adapter_dir,
            cached_snapshot,
            gguf_path,
            python_bin=py,
            llama_cpp_source=llama_cpp_source,
            runner=runner,
        )

        peft_archive_path = work_root / "adapter-peft.tar.gz"
        pack_peft_adapter_archive(adapter_dir, peft_archive_path)

        gguf_bytes = upload_file_put(gguf_path, job["uploadGgufUrl"], "application/octet-stream")
        archive_bytes = upload_file_put(peft_archive_path, job["uploadAdapterArchiveUrl"], "application/gzip")

        train_result: dict[str, Any] = {}
        result_json = output_dir / "training-result.json"
        if result_json.is_file():
            train_result = json.loads(result_json.read_text(encoding="utf-8"))

        return {
            "status": "completed",
            "slot": slot,
            "baseModel": job["baseModel"],
            "cachedSnapshot": str(cached_snapshot),
            "cacheHit": True,
            "resumedFromAdapter": bool(resume_dir is not None),
            "durationSeconds": round(time.time() - started, 2),
            "trainLoss": train_result.get("trainLoss"),
            "evalLoss": train_result.get("evalLoss"),
            "supervisedTokens": train_result.get("supervisedTokens"),
            "peakAllocatedBytes": train_result.get("trainingPeakAllocatedBytes"),
            "gpu": train_result.get("gpu"),
            "ggufBytes": gguf_bytes,
            "ggufSha256": sha256_file(gguf_path),
            "adapterArchiveBytes": archive_bytes,
            "adapterArchiveSha256": sha256_file(peft_archive_path),
        }


def handler(event: dict[str, Any]) -> dict[str, Any]:
    job_input = event.get("input") if isinstance(event, dict) else None
    return execute_training_job(job_input)


if __name__ == "__main__":
    import runpod

    runpod.serverless.start({"handler": handler})
