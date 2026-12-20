#!/usr/bin/env python3
"""
Kokoro TTS FastAPI Server for MetaHuman OS
Provides HTTP endpoints for text-to-speech synthesis
"""
import argparse
from contextlib import asynccontextmanager
from dataclasses import dataclass
import gc
import io
import math
import os
import shutil
import stat
import subprocess
import time
from pathlib import Path
from threading import Lock
from typing import Optional

import soundfile as sf
import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, field_validator

from kokoro import KPipeline
from kokoro_onnx import Kokoro


VALID_LANG_CODES = frozenset({"a", "b", "e", "f", "h", "i", "j", "p", "z"})
CUDA_CONTENTION_CACHE_TTL_SECONDS = 2.0


@dataclass(frozen=True)
class ServerConfig:
    port: int = 9882
    lang: str = "a"
    voices_dir: Optional[Path] = None
    device: str = "cpu"


# KPipeline is used only for pronunciation; ONNX owns all model inference.
frontends_by_lang: dict[str, KPipeline] = {}
default_lang_code: str = "a"
model: Optional[Kokoro] = None
cuda_model: Optional[Kokoro] = None
cpu_model: Optional[Kokoro] = None
cuda_permanently_disabled = False
MODEL_DIR = Path(__file__).resolve().parent / "models"
synthesis_lock = Lock()
voices_dir: Optional[Path] = None
processing_device = "cpu"
requested_device = "cpu"
selected_cuda_device_id: int = 0
selected_cuda_uuid: Optional[str] = None
fallback_reason: Optional[str] = None
server_config = ServerConfig()
_contention_cache: Optional[tuple[float, bool, Optional[str]]] = None


def parse_args(argv: Optional[list[str]] = None) -> ServerConfig:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lang", default="a", choices=sorted(VALID_LANG_CODES), help="Default language code")
    parser.add_argument("--voices-dir", type=Path, default=None, help="Additional allowed custom voicepacks directory")
    parser.add_argument("--port", type=int, default=9882)
    parser.add_argument("--device", default="cpu", choices=["cpu", "cuda", "auto"])
    args = parser.parse_args(argv)
    return ServerConfig(
        port=args.port,
        lang=args.lang,
        voices_dir=args.voices_dir,
        device=args.device,
    )


def _get_metahuman_root() -> Path:
    env_root = os.environ.get("METAHUMAN_ROOT", "").strip()
    if env_root:
        return Path(os.path.realpath(env_root))
    return Path(os.path.realpath(Path(__file__).resolve().parents[2]))


def _is_allowed_voicepack_path(real_path: Path) -> bool:
    if real_path.suffix.lower() != ".pt":
        return False

    if voices_dir is not None:
        real_voices_dir = Path(os.path.realpath(voices_dir))
        if real_path != real_voices_dir and real_path.is_relative_to(real_voices_dir):
            return True

    real_profiles_dir = Path(os.path.realpath(_get_metahuman_root() / "profiles"))
    if real_path.is_relative_to(real_profiles_dir):
        rel_parts = real_path.relative_to(real_profiles_dir).parts
        if (
            len(rel_parts) >= 5
            and rel_parts[0] not in ("", ".", "..")
            and rel_parts[1:4] == ("out", "voices", "kokoro-voicepacks")
        ):
            return True

    return False


_ORT_CUDA_DLLS_PRELOADED = False


def _preload_ort_cuda_dlls() -> None:
    """Resolve wheel-bundled CUDA 12 / cuDNN 9 shared libraries in site-packages/nvidia/*/lib."""
    global _ORT_CUDA_DLLS_PRELOADED
    if _ORT_CUDA_DLLS_PRELOADED:
        return
    _ORT_CUDA_DLLS_PRELOADED = True
    preload = getattr(ort, "preload_dlls", None)
    if callable(preload):
        try:
            preload(cuda=True, cudnn=True)
        except TypeError:
            try:
                preload()
            except Exception:
                pass
        except Exception:
            pass


def load_model(device: str, *, device_id: Optional[int] = None) -> Kokoro:
    if device == "cuda":
        _preload_ort_cuda_dlls()
    provider_name = {"cpu": "CPUExecutionProvider", "cuda": "CUDAExecutionProvider"}[device]
    if provider_name not in ort.get_available_providers():
        raise RuntimeError(f"Kokoro {device} requires ONNX Runtime provider {provider_name}; run bin/install-kokoro.sh --device {device}")
    model_path = MODEL_DIR / "kokoro-v1.0.onnx"
    voices_path = MODEL_DIR / "voices-v1.0.bin"
    if not model_path.is_file() or not voices_path.is_file():
        raise RuntimeError("Kokoro ONNX assets are missing; run bin/install-kokoro.sh")
    default_threads = str(min(8, max(2, (os.cpu_count() or 4) // 2)))
    threads = int(os.environ.get("OMP_NUM_THREADS", default_threads))
    if threads < 1:
        raise ValueError("OMP_NUM_THREADS must be a positive integer")
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.add_session_config_entry("session.inter_op.allow_spinning", "0")
    if device == "cuda":
        resolved_id = selected_cuda_device_id if device_id is None else int(device_id)
        providers: list[object] = [
            (
                "CUDAExecutionProvider",
                {
                    "device_id": resolved_id,
                    "arena_extend_strategy": "kSameAsRequested",
                },
            )
        ]
    else:
        providers = ["CPUExecutionProvider"]
    session = ort.InferenceSession(str(model_path), sess_options=options, providers=providers)
    if session.get_providers()[0] != provider_name:
        raise RuntimeError(f"Kokoro could not activate the requested {provider_name}")
    session.disable_fallback()
    return Kokoro.from_session(session, str(voices_path))


MIN_AUTO_CUDA_FREE_MIB = 1500
SERVER_PROCESS_MARKERS = (
    ".server",
    "/server.py",
    "_server.py",
)
TRAINING_SCRIPT_MARKERS = (
    ".trainer",
    "/trainer.py",
    "_trainer.py",
    "/train.py",
    "_train.py",
    "train_",
    "continue_training",
    "freestyle_curriculum",
    "stand_curriculum",
    "legacy_curriculum",
    "_curriculum",
    "unsloth",
)


def _read_process_cmdline(pid: int) -> str:
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
        return raw.replace(b"\x00", b" ").decode("utf-8", errors="ignore").strip()
    except OSError:
        return ""


def _is_training_process(pid: int, process_name: str) -> bool:
    cmdline = _read_process_cmdline(pid).lower()
    haystack = f"{process_name.lower()} {cmdline}".strip()
    if any(marker in haystack for marker in SERVER_PROCESS_MARKERS):
        return False
    tokens = cmdline.split() if cmdline else []
    for token in tokens:
        name = Path(token).name
        if name in {"server.py", "service.py"} or name.endswith(("_server.py", ".server")):
            return False
        if name in {"train.py", "trainer.py"}:
            return True
    if any(marker in haystack for marker in TRAINING_SCRIPT_MARKERS):
        return True
    return "training-env" in haystack


def _filter_visible_gpus(devices: list[dict], raw_visible: Optional[str]) -> list[dict]:
    ordered = sorted(devices, key=lambda d: d["physical_index"])
    if raw_visible is None:
        return [{**dev, "logical_index": pos} for pos, dev in enumerate(ordered)]
    cleaned = raw_visible.strip().lower()
    if cleaned in {"", "-1", "none", "void"}:
        return []
    visible: list[dict] = []
    seen: set[int] = set()
    for raw_token in raw_visible.split(","):
        token = raw_token.strip()
        if not token:
            continue
        if token.lower() in {"-1", "none", "void"}:
            break
        matched = None
        if token.isdigit():
            idx = int(token)
            matched = next((d for d in ordered if d["physical_index"] == idx), None)
        else:
            low = token.lower()
            matched = next(
                (d for d in ordered if d["uuid"] and (d["uuid"].lower() == low or d["uuid"].lower().startswith(low))),
                None,
            )
        if matched is not None and matched["physical_index"] not in seen:
            seen.add(matched["physical_index"])
            visible.append({**matched, "logical_index": len(visible)})
    return visible


def _parse_gpu_inventory_lines(gpu_out: str, raw_visible: Optional[str] = None) -> list[dict]:
    parsed: list[dict] = []
    for pos, raw_line in enumerate(gpu_out.splitlines()):
        line = raw_line.strip()
        if not line:
            continue
        parts = [p.strip() for p in line.split(",")]
        try:
            if len(parts) >= 4:
                idx = int(parts[0])
                uuid = parts[1]
                total_mib = float(parts[2])
                free_mib = float(parts[3])
            elif len(parts) == 1:
                idx = pos
                uuid = f"GPU-{pos}"
                free_mib = float(parts[0])
                total_mib = free_mib
            else:
                continue
        except ValueError:
            continue
        if idx >= 0 and math.isfinite(total_mib) and math.isfinite(free_mib):
            parsed.append(
                {
                    "physical_index": idx,
                    "logical_index": idx,
                    "uuid": uuid,
                    "total_mib": total_mib,
                    "free_mib": free_mib,
                }
            )
    return _filter_visible_gpus(parsed, raw_visible)


def select_smallest_fit_cuda_device(
    *,
    cuda_already_loaded: bool = False,
    min_free_mib: int = MIN_AUTO_CUDA_FREE_MIB,
) -> tuple[Optional[int], Optional[str], Optional[str]]:
    """Scan all visible GPUs via smallest_fit without initializing CUDA."""
    global selected_cuda_device_id, selected_cuda_uuid

    raw_visible = os.environ.get("CUDA_VISIBLE_DEVICES")
    if raw_visible is not None and raw_visible.strip().lower() in {"", "-1", "none", "void"}:
        return None, None, "cuda_hidden_by_env"

    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return selected_cuda_device_id, selected_cuda_uuid, None

    contended_uuids: set[str] = set()
    global_training_active = False
    try:
        proc_out = subprocess.run(
            [
                nvidia_smi,
                "--query-compute-apps=gpu_uuid,pid,process_name",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        ).stdout.strip()
    except Exception:
        proc_out = ""

    current_pid = os.getpid()
    for line in proc_out.splitlines():
        entry = line.strip()
        if not entry:
            continue
        fields = [field.strip() for field in entry.split(",")]
        if len(fields) >= 3:
            gpu_uuid = fields[0].lower()
            pid_str, proc_name = fields[1], fields[2]
        elif len(fields) == 2:
            gpu_uuid = "*"
            pid_str, proc_name = fields[0], fields[1]
        else:
            continue
        try:
            pid = int(pid_str)
        except ValueError:
            continue
        if pid == current_pid:
            continue
        if _is_training_process(pid, proc_name):
            if gpu_uuid == "*":
                global_training_active = True
            else:
                contended_uuids.add(gpu_uuid)

    if cuda_already_loaded:
        if global_training_active:
            return None, None, "cuda_training_active"
        if selected_cuda_uuid and selected_cuda_uuid.lower() in contended_uuids:
            return None, None, "cuda_training_active"
        if selected_cuda_uuid is None and contended_uuids:
            return None, None, "cuda_training_active"
        return selected_cuda_device_id, selected_cuda_uuid, None

    try:
        gpu_out = subprocess.run(
            [
                nvidia_smi,
                "--query-gpu=index,uuid,memory.total,memory.free",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        ).stdout.strip()
    except Exception:
        if global_training_active or contended_uuids:
            return None, None, "cuda_training_active"
        return selected_cuda_device_id, selected_cuda_uuid, None

    devices = _parse_gpu_inventory_lines(gpu_out, raw_visible)
    if not devices:
        if global_training_active or contended_uuids:
            return None, None, "cuda_training_active"
        return None, None, "no_nvidia_gpu"

    if global_training_active:
        return None, None, "cuda_training_active"

    uncontended = [d for d in devices if d["uuid"].lower() not in contended_uuids]
    if not uncontended:
        return None, None, "cuda_training_active"

    qualifying = [d for d in uncontended if d["free_mib"] >= float(min_free_mib)]
    if not qualifying:
        return None, None, "cuda_memory_pressure"

    chosen = min(qualifying, key=lambda d: (d["total_mib"], d["free_mib"], -d["physical_index"]))
    selected_cuda_device_id = int(chosen["logical_index"])
    selected_cuda_uuid = str(chosen["uuid"])
    return selected_cuda_device_id, selected_cuda_uuid, None


def detect_cuda_contention(*, cuda_already_loaded: bool = False) -> Optional[str]:
    """Detect GPU contention and resolve smallest-fit GPU without initializing CUDA."""
    _, _, reason = select_smallest_fit_cuda_device(cuda_already_loaded=cuda_already_loaded)
    return reason


def _probe_cuda_contention_cached(*, cuda_already_loaded: bool) -> Optional[str]:
    """Memoize GPU contention checks briefly across rapid consecutive speech chunks."""
    global _contention_cache
    now = time.monotonic()
    if (
        _contention_cache is not None
        and CUDA_CONTENTION_CACHE_TTL_SECONDS > 0
        and _contention_cache[1] == cuda_already_loaded
        and (now - _contention_cache[0]) < CUDA_CONTENTION_CACHE_TTL_SECONDS
    ):
        return _contention_cache[2]

    result = detect_cuda_contention(cuda_already_loaded=cuda_already_loaded)
    _contention_cache = (now, cuda_already_loaded, result)
    return result


def load_selected_model(device: str) -> tuple[Kokoro, str, Optional[str]]:
    if device != "auto":
        return load_model(device), device, None

    contention = detect_cuda_contention(cuda_already_loaded=False)
    if contention is not None:
        print(f"[Kokoro Server] GPU busy ({contention}); using CPU in auto mode")
        return load_model("cpu"), "cpu", contention

    try:
        return load_model("cuda"), "cuda", None
    except Exception as error:
        print(f"[Kokoro Server] CUDA unavailable; using CPU: {error}")
        fallback_cpu = load_model("cpu")
        return fallback_cpu, "cpu", "cuda_initialization_failed"


def is_cuda_runtime_failure(error: Exception) -> bool:
    message = str(error).lower()
    return "cuda" in message or "cudnn" in message or "out of memory" in message


def load_frontend(lang_code: str) -> KPipeline:
    if lang_code not in VALID_LANG_CODES:
        raise ValueError(f"Unsupported lang_code: {lang_code}")
    return KPipeline(lang_code=lang_code, model=False, repo_id="hexgrad/Kokoro-82M")


def load_custom_voicepack(filename: str) -> np.ndarray:
    if not isinstance(filename, str) or not filename.strip() or "\x00" in filename:
        raise ValueError("Invalid custom voicepack path")

    real_path = Path(os.path.realpath(filename.strip()))
    if not _is_allowed_voicepack_path(real_path):
        raise ValueError("Custom voicepack path is not allowed")

    open_flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(real_path, open_flags)
    except FileNotFoundError:
        raise ValueError("Custom voicepack not found") from None
    except OSError:
        raise ValueError("Custom voicepack must be a readable regular .pt file") from None

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("Custom voicepack must be a regular .pt file")
    except Exception:
        os.close(fd)
        raise

    import torch
    try:
        with os.fdopen(fd, "rb") as stream:
            pack = torch.load(stream, map_location="cpu", weights_only=True)
    except Exception:
        raise ValueError("Failed to load custom Kokoro voicepack") from None

    if not isinstance(pack, torch.Tensor):
        raise ValueError("Custom Kokoro voicepack must contain a tensor")
    style = pack.detach().cpu().numpy().astype(np.float32)
    if style.ndim != 3 or style.shape[1:] != (1, 256) or style.shape[0] < 510 or not np.isfinite(style).all():
        raise ValueError("Custom Kokoro voicepack must contain finite voice styles shaped (510 or more, 1, 256)")
    return style


class SynthesizeRequest(BaseModel):
    text: str
    lang_code: str = "a"
    voice: str = "af_heart"
    speed: float = 1.0
    custom_voicepack: Optional[str] = None
    normalize: bool = False

    @field_validator("text")
    @classmethod
    def validate_text(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("text must be a non-empty string")
        return stripped

    @field_validator("lang_code")
    @classmethod
    def validate_lang_code(cls, value: str) -> str:
        if value not in VALID_LANG_CODES:
            raise ValueError(f"lang_code must be one of {sorted(VALID_LANG_CODES)}")
        return value

    @field_validator("voice")
    @classmethod
    def validate_voice(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("voice must be a non-empty string")
        return stripped

    @field_validator("speed", mode="before")
    @classmethod
    def reject_bool_speed(cls, value: object) -> object:
        if isinstance(value, bool):
            raise ValueError("speed must be a finite positive number")
        return value

    @field_validator("speed")
    @classmethod
    def validate_speed(cls, value: float) -> float:
        if not math.isfinite(value) or value <= 0:
            raise ValueError("speed must be a finite positive number")
        return value


def initialize_server(config: ServerConfig) -> None:
    """Initialize one ONNX model and the initial pronunciation-only frontend."""
    global frontends_by_lang, default_lang_code, model, cuda_model, cpu_model
    global cuda_permanently_disabled, voices_dir, processing_device, requested_device
    global fallback_reason, _contention_cache

    if config.lang not in VALID_LANG_CODES:
        raise ValueError(f"Unsupported lang_code: {config.lang}")

    voices_dir = config.voices_dir
    requested_device = config.device
    default_lang_code = config.lang
    _contention_cache = None

    model, processing_device, fallback_reason = load_selected_model(requested_device)
    cuda_model = model if processing_device == "cuda" else None
    cpu_model = model if processing_device == "cpu" else None
    cuda_permanently_disabled = (
        requested_device == "auto"
        and fallback_reason in {"cuda_initialization_failed", "cuda_memory_pressure"}
    )
    frontends_by_lang = {default_lang_code: load_frontend(default_lang_code)}
    print(f"✓ Kokoro ONNX initialized (lang_code={default_lang_code}, device={processing_device})")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    initialize_server(server_config)
    yield


app = FastAPI(title="Kokoro TTS Server", lifespan=lifespan)


@app.get("/health")
async def health():
    """Health check endpoint"""
    if not frontends_by_lang or model is None:
        raise HTTPException(status_code=503, detail="Pipeline not initialized")

    return {
        "status": "ok",
        "engine": "onnx",
        "device": processing_device,
        "selected_device": f"cuda:{selected_cuda_device_id}" if processing_device == "cuda" else "cpu",
        "gpu_index": selected_cuda_device_id if processing_device == "cuda" else None,
        "requested_device": requested_device,
        "fallback_reason": fallback_reason,
        "lang": default_lang_code,
        "loaded_langs": sorted(frontends_by_lang.keys()),
        "voices_dir": str(voices_dir) if voices_dir else None,
    }


def _apply_auto_device_selection(contention: Optional[str]) -> None:
    """Switch auto-mode inference between cached CUDA and CPU models around active training."""
    global model, cuda_model, cpu_model, cuda_permanently_disabled, processing_device, fallback_reason
    if processing_device == "cuda" and cuda_model is None:
        cuda_model = model
    if processing_device == "cpu" and cpu_model is None:
        cpu_model = model

    if contention is not None:
        if cpu_model is None:
            cpu_model = load_model("cpu")
        if processing_device != "cpu" or fallback_reason != contention:
            print(f"[Kokoro Server] GPU busy ({contention}); routing auto mode to CPU while active")
        model = cpu_model
        processing_device = "cpu"
        fallback_reason = contention
        if contention == "cuda_memory_pressure" and cuda_model is None:
            cuda_permanently_disabled = True
        return

    if cuda_model is None:
        try:
            cuda_model = load_model("cuda")
        except Exception as error:
            print(f"[Kokoro Server] CUDA unavailable after contention cleared; keeping CPU: {error}")
            cuda_permanently_disabled = True
            fallback_reason = "cuda_initialization_failed"
            return

    if processing_device != "cuda" or fallback_reason is not None:
        print("[Kokoro Server] GPU training finished; resuming CUDA in auto mode")
    model = cuda_model
    processing_device = "cuda"
    fallback_reason = None


def render_speech(
    text: str,
    *,
    lang_code: str,
    voice: str,
    speed: float,
    custom_voicepack: Optional[str],
    normalize: bool,
) -> bytes:
    global frontends_by_lang, model, cuda_model, cpu_model
    global cuda_permanently_disabled, processing_device, fallback_reason, _contention_cache

    if not frontends_by_lang or model is None:
        raise HTTPException(status_code=503, detail="Pipeline not initialized")

    if not isinstance(text, str) or not text.strip():
        raise HTTPException(status_code=400, detail="text must be a non-empty string")
    if lang_code not in VALID_LANG_CODES:
        raise HTTPException(status_code=400, detail=f"Unsupported lang_code: {lang_code}")
    if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not math.isfinite(speed) or speed <= 0:
        raise HTTPException(status_code=400, detail="speed must be a finite positive number")

    print("[Kokoro Server] Synthesize request:")
    print(f"  text_len: {len(text)}")
    print(f"  voice: {voice}")
    print(f"  custom_voicepack: {custom_voicepack is not None}")
    print(f"  lang_code: {lang_code}")
    print(f"  speed: {speed}")
    print(f"  normalize: {normalize}")

    # Validate and load custom voicepack outside synthesis_lock so invalid files
    # cannot block or deadlock concurrent inference and always return HTTP 400.
    if custom_voicepack:
        try:
            voice_to_use: object = load_custom_voicepack(custom_voicepack)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from None
    else:
        voice_to_use = voice

    # Keep contention probing, device selection, pronunciation, and inference serialized
    # while /health stays responsive.
    with synthesis_lock:
        if (
            requested_device == "auto"
            and not cuda_permanently_disabled
            and (processing_device == "cuda" or fallback_reason == "cuda_training_active")
        ):
            contention = _probe_cuda_contention_cached(
                cuda_already_loaded=(cuda_model is not None or processing_device == "cuda")
            )
            _apply_auto_device_selection(contention)

        frontend = frontends_by_lang.get(lang_code)
        if frontend is None:
            frontend = load_frontend(lang_code)
            frontends_by_lang[lang_code] = frontend

        audio_chunks = []
        for result in frontend(text, split_pattern=None):
            try:
                audio, sample_rate = model.create(
                    result.phonemes, voice=voice_to_use, speed=speed,
                    is_phonemes=True, trim=True, sentence_pause=0.2, clause_pause=0.08,
                )
            except Exception as error:
                if requested_device != "auto" or processing_device != "cuda" or not is_cuda_runtime_failure(error):
                    raise
                print(f"[Kokoro Server] CUDA inference failed; using CPU until restart: {error}")
                cuda_permanently_disabled = True
                cuda_model = None
                _contention_cache = None
                if cpu_model is None:
                    cpu_model = load_model("cpu")
                model = cpu_model
                processing_device = "cpu"
                fallback_reason = "cuda_inference_failed"
                gc.collect()
                audio, sample_rate = model.create(
                    result.phonemes, voice=voice_to_use, speed=speed,
                    is_phonemes=True, trim=True, sentence_pause=0.2, clause_pause=0.08,
                )
            if sample_rate != 24000 or not len(audio) or not np.isfinite(audio).all():
                raise ValueError("Kokoro ONNX produced invalid audio")
            audio_chunks.append(audio)
    if not audio_chunks:
        raise ValueError("Kokoro produced no audio")

    audio = np.concatenate(audio_chunks) if len(audio_chunks) > 1 else audio_chunks[0]
    if normalize:
        max_val = np.abs(audio).max()
        if max_val > 0:
            target_peak = 0.707
            gain = target_peak / max_val
            audio = audio * gain
            print(f"[Kokoro Server] Applied normalization: gain={gain:.3f}x")

    buffer = io.BytesIO()
    sf.write(buffer, audio, 24000, format="WAV")
    buffer.seek(0)
    print(f"[Kokoro Server] Successfully generated {len(audio)} samples")
    return buffer.read()


@app.post("/synthesize")
def synthesize(request: SynthesizeRequest):
    """Synthesize speech using request-provided settings."""
    try:
        audio = render_speech(
            request.text,
            lang_code=request.lang_code,
            voice=request.voice,
            speed=request.speed,
            custom_voicepack=request.custom_voicepack,
            normalize=request.normalize,
        )
        return Response(content=audio, media_type="audio/wav")

    except HTTPException:
        raise
    except Exception as e:
        import traceback
        print(f"[Kokoro Server] ERROR: {e}")
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Synthesis failed: {str(e)}")


if __name__ == "__main__":
    import uvicorn

    server_config = parse_args()
    uvicorn.run(
        app,
        host="127.0.0.1",
        port=server_config.port,
        log_level="info",
    )
