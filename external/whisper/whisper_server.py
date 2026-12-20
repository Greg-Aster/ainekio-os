#!/usr/bin/env python3
"""
Whisper STT + Pipecat Smart Turn v3 FastAPI Server for MetaHuman OS.
Provides HTTP endpoints for speech-to-text transcription using faster-whisper
and optional audio-native semantic end-of-turn detection using Smart Turn v3 ONNX.
"""
import argparse
import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass
import json
import math
import os
import shutil
import signal
import subprocess
import tempfile
import threading
import wave
from pathlib import Path
from typing import Any, Optional

import numpy as np
from fastapi import FastAPI, HTTPException, UploadFile, File, Form
from fastapi.responses import JSONResponse
from pydantic import BaseModel

try:
    from faster_whisper import WhisperModel
except ImportError:
    print("Error: faster-whisper package not found")
    print("Install with: pip install faster-whisper")
    exit(1)

try:
    import onnxruntime as ort
    from transformers import WhisperFeatureExtractor
except ImportError:
    ort = None  # type: ignore[assignment]
    WhisperFeatureExtractor = None  # type: ignore[assignment,misc]


ALLOWED_AUDIO_EXTENSIONS = frozenset({".wav", ".webm", ".ogg", ".m4a", ".mp3", ".flac"})
UPLOAD_CHUNK_BYTES = 1024 * 1024  # 1 MiB streaming chunks
SMART_TURN_SAMPLE_RATE = 16000
SMART_TURN_WINDOW_SECONDS = 8
SMART_TURN_DEFAULT_THRESHOLD = 0.5
MIN_AUTO_CUDA_FREE_MIB = 1300
REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SMART_TURN_ONNX_PATH = Path(
    os.environ.get(
        "SMART_TURN_ONNX_PATH",
        str(REPO_ROOT / "out" / "voices" / "smart-turn-v3.2-cpu.onnx"),
    )
)


@dataclass(frozen=True)
class ServerConfig:
    model: str = "base.en"
    device: str = "cpu"
    compute_type: str = "int8"
    port: int = 9883
    exit_on_load_failure: bool = False


# Global model state
model: Optional[WhisperModel] = None
model_config: dict[str, Any] = {}
model_loading = False
model_ready = False
model_error: Optional[str] = None
transcribe_lock = threading.Lock()
server_config = ServerConfig()

smart_turn_session: Optional["ort.InferenceSession"] = None
smart_turn_extractor: Optional["WhisperFeatureExtractor"] = None
smart_turn_ready = False
smart_turn_lock = threading.Lock()


def parse_args(argv: Optional[list[str]] = None) -> ServerConfig:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="base.en", help="Whisper model size")
    parser.add_argument("--device", default="cpu", choices=["cpu", "cuda", "auto"], help="Device to use: cpu, cuda, or auto")
    parser.add_argument(
        "--compute-type",
        default="int8",
        choices=["int8", "float16", "float32"],
        help="Compute type: int8, float16, float32",
    )
    parser.add_argument("--port", type=int, default=9883)
    args = parser.parse_args(argv)
    return ServerConfig(
        model=args.model,
        device=args.device,
        compute_type=args.compute_type,
        port=args.port,
    )


class TranscribeResponse(BaseModel):
    text: str
    language: str
    language_probability: float
    duration: Optional[float] = None
    turn_complete: Optional[bool] = None
    turn_probability: Optional[float] = None


def _is_local_cache_miss(error: Exception) -> bool:
    """Return True only when local_files_only=True failed due to missing local cache files."""
    if isinstance(error, FileNotFoundError):
        return True
    name = type(error).__name__.lower()
    if "localentrynotfound" in name or "entrynotfound" in name:
        return True
    message = str(error).lower()
    if any(tok in message for tok in ("cuda", "cudnn", "cublas", "compute type", "out of memory", ".so")):
        return False
    return any(
        marker in message
        for marker in (
            "local_files_only",
            "cannot find the requested files in the local cache",
            "not found in local cache",
            "no such file",
            "does not appear to have a file",
            "local cache",
        )
    )


def _sanitize_model_error(error: Exception) -> str:
    """Produce a concise, path-free error summary safe for /health responses."""
    raw = str(error).splitlines()[0].strip() if str(error) else ""
    if not raw or "/" in raw or "\\" in raw:
        return f"Failed to load Whisper model ({type(error).__name__})"
    return f"{type(error).__name__}: {raw[:200]}"


def _load_smart_turn_model() -> None:
    """Load Pipecat Smart Turn v3 CPU ONNX semantic turn detector if available."""
    global smart_turn_session, smart_turn_extractor, smart_turn_ready
    if ort is None or WhisperFeatureExtractor is None:
        smart_turn_ready = False
        return
    if not DEFAULT_SMART_TURN_ONNX_PATH.is_file():
        print(f"ℹ Smart Turn v3 ONNX not found at {DEFAULT_SMART_TURN_ONNX_PATH}; semantic endpointing disabled")
        smart_turn_ready = False
        return
    try:
        so = ort.SessionOptions()
        so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        so.inter_op_num_threads = 1
        so.intra_op_num_threads = 2
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        session = ort.InferenceSession(
            str(DEFAULT_SMART_TURN_ONNX_PATH),
            sess_options=so,
            providers=["CPUExecutionProvider"],
        )
        extractor = WhisperFeatureExtractor(chunk_length=SMART_TURN_WINDOW_SECONDS)
        # Warm up ONNX session once so first live turn has ~12 ms latency
        warm = np.zeros(SMART_TURN_WINDOW_SECONDS * SMART_TURN_SAMPLE_RATE, dtype=np.float32)
        warm_inputs = extractor(
            warm,
            sampling_rate=SMART_TURN_SAMPLE_RATE,
            return_tensors="np",
            padding="max_length",
            max_length=SMART_TURN_WINDOW_SECONDS * SMART_TURN_SAMPLE_RATE,
            truncation=True,
            do_normalize=True,
        )
        warm_feats = np.expand_dims(warm_inputs.input_features.squeeze(0).astype(np.float32), axis=0)
        session.run(None, {"input_features": warm_feats})
        smart_turn_session = session
        smart_turn_extractor = extractor
        smart_turn_ready = True
        print(f"✓ Smart Turn v3 semantic turn detector initialized ({DEFAULT_SMART_TURN_ONNX_PATH.name})")
    except Exception as err:
        print(f"⚠ Failed to initialize Smart Turn v3 ({err}); falling back to VAD-only endpointing")
        smart_turn_session = None
        smart_turn_extractor = None
        smart_turn_ready = False


def _is_cuda_oom(error: BaseException) -> bool:
    message = str(error).lower()
    return (
        "outofmemory" in type(error).__name__.lower()
        or "out of memory" in message
        or "cudaerrormemoryallocation" in message
        or "failed to allocate memory" in message
    )


def _filter_visible_gpus(devices: list[dict[str, Any]], raw_visible: Optional[str]) -> list[dict[str, Any]]:
    ordered = sorted(devices, key=lambda d: d["physical_index"])
    if raw_visible is None:
        return [{**dev, "logical_index": pos} for pos, dev in enumerate(ordered)]
    cleaned = raw_visible.strip().lower()
    if cleaned in {"", "-1", "none", "void"}:
        return []
    visible: list[dict[str, Any]] = []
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


def _is_ctranslate2_cuda_available() -> bool:
    try:
        import ctranslate2
        return int(ctranslate2.get_cuda_device_count()) > 0
    except Exception:
        return False


def select_smallest_fit_cuda_device(
    min_free_mib: int = MIN_AUTO_CUDA_FREE_MIB,
    *,
    pin_visibility: bool = False,
) -> tuple[Optional[int], Optional[int], Optional[str], Optional[float], Optional[str]]:
    """Select the smallest-fit visible GPU with >= min_free_mib free without opening a CUDA context.

    Returns (runtime_device_index, reported_gpu_index, gpu_uuid, free_mib, fallback_reason).
    """
    raw_visible = os.environ.get("CUDA_VISIBLE_DEVICES")
    if raw_visible is not None and raw_visible.strip().lower() in {"", "-1", "none", "void"}:
        return None, None, None, None, "cuda_hidden_by_env"

    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return None, None, None, None, "no_nvidia_gpu"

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
        return None, None, None, None, "no_nvidia_gpu"

    parsed: list[dict[str, Any]] = []
    for line in gpu_out.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 4:
            continue
        try:
            idx = int(parts[0])
            uuid = parts[1]
            total_mib = float(parts[2])
            free_mib = float(parts[3])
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

    devices = _filter_visible_gpus(parsed, raw_visible)
    if not devices:
        return None, None, None, None, "no_nvidia_gpu"

    qualifying = [d for d in devices if d["free_mib"] >= float(min_free_mib)]
    if not qualifying:
        best_free = max((d["free_mib"] for d in devices), default=None)
        return None, None, None, best_free, "insufficient_free_vram"

    chosen = min(qualifying, key=lambda d: (d["total_mib"], d["free_mib"], -d["physical_index"]))
    reported_idx = int(chosen["physical_index"]) if raw_visible is None else int(chosen["logical_index"])
    runtime_idx = int(chosen["logical_index"])
    if pin_visibility and raw_visible is None:
        # Pin CUDA_VISIBLE_DEVICES before ctranslate2 initializes CUDA so CTranslate2
        # never allocates a ~240 MiB primary context on GPU 0 when offloading to GPU 1.
        os.environ["CUDA_VISIBLE_DEVICES"] = str(chosen["physical_index"])
        runtime_idx = 0

    if not _is_ctranslate2_cuda_available():
        return None, None, None, None, "cuda_runtime_unavailable"

    return runtime_idx, reported_idx, str(chosen["uuid"]), float(chosen["free_mib"]), None


def _instantiate_whisper_model(
    model_name: str,
    *,
    device: str,
    compute_type: str,
    device_index: Optional[int] = None,
) -> WhisperModel:
    extra_kwargs: dict[str, Any] = {}
    if device == "cuda" and device_index is not None:
        extra_kwargs["device_index"] = int(device_index)
    try:
        return WhisperModel(
            model_name,
            device=device,
            compute_type=compute_type,
            local_files_only=True,
            **extra_kwargs,
        )
    except Exception as local_err:
        if not _is_local_cache_miss(local_err):
            raise
        try:
            return WhisperModel(model_name, device=device, compute_type=compute_type, **extra_kwargs)
        except Exception as hub_err:
            err_text = str(hub_err).lower()
            if any(tok in err_text for tok in ("401", "unauthorized", "expired", "oauth", "token")):
                print("⚠ Stored HuggingFace token rejected; retrying anonymous download (use_auth_token=False)...")
                return WhisperModel(
                    model_name,
                    device=device,
                    compute_type=compute_type,
                    use_auth_token=False,
                    **extra_kwargs,
                )
            raise


def _load_whisper_model(config: ServerConfig, *, pin_visibility: bool = False) -> None:
    global model, model_config, model_loading, model_ready, model_error
    requested = config.device
    fallback_reason: Optional[str] = None
    runtime_gpu_index: Optional[int] = None
    reported_gpu_index: Optional[int] = None
    gpu_uuid: Optional[str] = None
    free_mib: Optional[float] = None

    if requested == "auto":
        (
            runtime_gpu_index,
            reported_gpu_index,
            gpu_uuid,
            free_mib,
            fallback_reason,
        ) = select_smallest_fit_cuda_device(pin_visibility=pin_visibility)
        if runtime_gpu_index is not None:
            actual_device = "cuda"
            compute_type = "float16" if config.compute_type == "int8" else config.compute_type
        else:
            actual_device = "cpu"
            compute_type = "int8" if config.compute_type == "float16" else config.compute_type
        print(
            "[Whisper Server] "
            + json.dumps(
                {
                    "policy": "auto",
                    "selected_device": f"cuda:{reported_gpu_index}" if actual_device == "cuda" else "cpu",
                    "gpu_uuid": gpu_uuid,
                    "free_mib": round(free_mib, 1) if free_mib is not None else None,
                    "min_free_mib": MIN_AUTO_CUDA_FREE_MIB,
                    "fallback_reason": fallback_reason,
                }
            )
        )
    else:
        actual_device = requested
        compute_type = "float16" if actual_device == "cuda" and config.compute_type == "int8" else config.compute_type

    model_config = {
        "model": config.model,
        "device": actual_device,
        "requested_device": requested,
        "selected_device": (
            f"cuda:{reported_gpu_index}"
            if actual_device == "cuda" and reported_gpu_index is not None
            else actual_device
        ),
        "gpu_index": reported_gpu_index,
        "fallback_reason": fallback_reason,
        "compute_type": compute_type,
    }
    print(f"⏳ Loading Whisper model '{config.model}' on {model_config['selected_device']} with {compute_type}...")
    try:
        try:
            model = _instantiate_whisper_model(
                config.model,
                device=actual_device,
                compute_type=compute_type,
                device_index=runtime_gpu_index,
            )
        except Exception as init_err:
            if requested != "auto" or actual_device != "cuda":
                raise
            print(f"⚠ Whisper CUDA initialization failed on cuda:{reported_gpu_index} ({init_err}); falling back to CPU int8")
            actual_device = "cpu"
            compute_type = "int8"
            runtime_gpu_index = None
            reported_gpu_index = None
            fallback_reason = "cuda_initialization_failed"
            model_config.update(
                device="cpu",
                selected_device="cpu",
                gpu_index=None,
                fallback_reason=fallback_reason,
                compute_type=compute_type,
            )
            model = _instantiate_whisper_model(
                config.model,
                device="cpu",
                compute_type=compute_type,
            )
        _load_smart_turn_model()
        model_error = None
        model_ready = True
        print(
            f"✓ Whisper model initialized (model={config.model}, device={model_config['selected_device']}, compute_type={compute_type})"
        )
    except Exception as e:
        print(f"✗ Failed to load Whisper model: {e}")
        model = None
        model_ready = False
        model_error = _sanitize_model_error(e)
        if config.exit_on_load_failure:
            os.kill(os.getpid(), signal.SIGTERM)
    finally:
        model_loading = False


def start_model_loading(config: ServerConfig) -> threading.Thread:
    global model, model_config, model_loading, model_ready, model_error

    device = config.device
    compute_type = "float16" if device == "cuda" and config.compute_type == "int8" else config.compute_type
    model_config = {
        "model": config.model,
        "device": device,
        "requested_device": device,
        "selected_device": device,
        "gpu_index": None,
        "fallback_reason": None,
        "compute_type": compute_type,
    }

    # Mark loading before starting the thread so early /health probes never see a false error state.
    model = None
    model_error = None
    model_loading = True
    model_ready = False

    thread = threading.Thread(target=_load_whisper_model, args=(config,), kwargs={"pin_visibility": True}, daemon=True)
    thread.start()
    print("🚀 Whisper server started, model loading in background...")
    return thread


@asynccontextmanager
async def lifespan(_app: FastAPI):
    start_model_loading(server_config)
    yield


app = FastAPI(title="Whisper STT Server", lifespan=lifespan)


@app.get("/health")
async def health():
    """Health check endpoint - returns 200 when ready, 503 when loading or failed."""
    if model_ready and model is not None:
        return {
            "status": "ready",
            "model": model_config.get("model", "unknown"),
            "device": model_config.get("device", "unknown"),
            "requested_device": model_config.get("requested_device", model_config.get("device", "unknown")),
            "selected_device": model_config.get("selected_device", model_config.get("device", "unknown")),
            "gpu_index": model_config.get("gpu_index"),
            "fallback_reason": model_config.get("fallback_reason"),
            "compute_type": model_config.get("compute_type", "unknown"),
            "smart_turn_ready": smart_turn_ready,
        }
    if model_loading:
        return JSONResponse(
            status_code=503,
            content={
                "status": "loading",
                "message": "Model is loading in background, please wait...",
                "model": model_config.get("model", "unknown"),
                "device": model_config.get("device", "unknown"),
                "compute_type": model_config.get("compute_type", "unknown"),
                "smart_turn_ready": smart_turn_ready,
            },
        )
    return JSONResponse(
        status_code=503,
        content={
            "status": "error",
            "message": "Model failed to load",
            "error": model_error or "Model not initialized",
            "model": model_config.get("model", "unknown"),
            "smart_turn_ready": smart_turn_ready,
        },
    )


def _resolve_audio_extension(filename: Optional[str]) -> str:
    if not filename or not filename.strip():
        return ".webm"
    suffix = Path(filename.strip()).suffix.lower()
    if suffix not in ALLOWED_AUDIO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="Unsupported audio file extension")
    return suffix


def _read_16khz_mono_wav_float32(wav_path: Path) -> Optional[np.ndarray]:
    """Fast-path reader for 16 kHz mono 16-bit PCM WAV files without spawning ffmpeg."""
    try:
        with wave.open(str(wav_path), "rb") as wf:
            if wf.getnchannels() != 1 or wf.getsampwidth() != 2 or wf.getframerate() != SMART_TURN_SAMPLE_RATE:
                return None
            raw = wf.readframes(wf.getnframes())
        if not raw:
            return np.zeros(0, dtype=np.float32)
        return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    except Exception:
        return None


def predict_smart_turn_endpoint(
    audio_16khz: np.ndarray,
    threshold: float = SMART_TURN_DEFAULT_THRESHOLD,
) -> tuple[bool, float]:
    """
    Evaluate Pipecat Smart Turn v3 semantic completion on 16 kHz mono float32 audio.
    Matches pipecat-ai/smart-turn inference.py + audio_utils.py (left-zero-padded to 8s).
    """
    if not smart_turn_ready or smart_turn_session is None or smart_turn_extractor is None:
        return True, 1.0
    if audio_16khz.size == 0:
        return True, 1.0

    max_samples = SMART_TURN_WINDOW_SECONDS * SMART_TURN_SAMPLE_RATE
    if audio_16khz.shape[0] > max_samples:
        window = audio_16khz[-max_samples:]
    elif audio_16khz.shape[0] < max_samples:
        pad = max_samples - audio_16khz.shape[0]
        window = np.pad(audio_16khz, (pad, 0), mode="constant", constant_values=0.0)
    else:
        window = audio_16khz

    inputs = smart_turn_extractor(
        window,
        sampling_rate=SMART_TURN_SAMPLE_RATE,
        return_tensors="np",
        padding="max_length",
        max_length=max_samples,
        truncation=True,
        do_normalize=True,
    )
    input_features = np.expand_dims(
        inputs.input_features.squeeze(0).astype(np.float32),
        axis=0,
    )
    with smart_turn_lock:
        outputs = smart_turn_session.run(None, {"input_features": input_features})
    probability = float(outputs[0][0].item())
    return bool(probability >= threshold), probability


def _ensure_16khz_wav(input_path: Path, work_dir: Path, file_ext: str) -> Path:
    if file_ext in {".webm", ".ogg", ".m4a"}:
        wav_path = work_dir / "converted.wav"
        try:
            subprocess.run(
                ["ffmpeg", "-nostdin", "-i", str(input_path), "-ar", "16000", "-ac", "1", "-y", str(wav_path)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
            return wav_path
        except (subprocess.CalledProcessError, FileNotFoundError) as e:
            print(f"Warning: ffmpeg conversion failed ({e}), trying original file")
    return input_path


def _transcribe_audio_file(
    input_path: Path,
    work_dir: Path,
    file_ext: str,
    language: str,
    hotwords: Optional[str],
    check_turn: bool = False,
) -> dict:
    """Run optional Smart Turn v3 endpoint check and serialized Whisper inference."""
    final_path = _ensure_16khz_wav(input_path, work_dir, file_ext)

    turn_complete = True
    turn_probability: Optional[float] = None
    if check_turn and smart_turn_ready:
        samples = _read_16khz_mono_wav_float32(final_path)
        if samples is not None and samples.size > 0:
            turn_complete, turn_probability = predict_smart_turn_endpoint(samples)
            if not turn_complete:
                return {
                    "text": "",
                    "language": language,
                    "language_probability": 1.0,
                    "duration": float(samples.shape[0]) / SMART_TURN_SAMPLE_RATE,
                    "turn_complete": False,
                    "turn_probability": turn_probability,
                }

    # Serialize both model.transcribe and lazy segment iteration against the shared WhisperModel.
    global model, model_config
    with transcribe_lock:
        try:
            segments, info = model.transcribe(
                str(final_path),
                language=language,
                hotwords=hotwords,
                beam_size=5,
                vad_filter=True,
                vad_parameters=dict(
                    min_silence_duration_ms=400,
                ),
            )
            text_segments = [segment.text.strip() for segment in segments]
        except Exception as err:
            if (
                model_config.get("requested_device") == "auto"
                and model_config.get("device") == "cuda"
                and _is_cuda_oom(err)
            ):
                print(f"⚠ Whisper CUDA OOM during transcription ({err}); switching to CPU int8")
                model = _instantiate_whisper_model(
                    str(model_config.get("model") or server_config.model),
                    device="cpu",
                    compute_type="int8",
                )
                model_config.update(
                    device="cpu",
                    selected_device="cpu",
                    gpu_index=None,
                    fallback_reason="cuda_inference_oom",
                    compute_type="int8",
                )
                segments, info = model.transcribe(
                    str(final_path),
                    language=language,
                    hotwords=hotwords,
                    beam_size=5,
                    vad_filter=True,
                    vad_parameters=dict(
                        min_silence_duration_ms=400,
                    ),
                )
                text_segments = [segment.text.strip() for segment in segments]
            else:
                raise

    full_text = " ".join(text_segments)
    payload: dict = {
        "text": full_text,
        "language": info.language,
        "language_probability": info.language_probability,
        "duration": info.duration,
    }
    if check_turn:
        payload["turn_complete"] = True
        payload["turn_probability"] = turn_probability if turn_probability is not None else 1.0
    return payload


@app.post("/transcribe")
async def transcribe(
    file: UploadFile = File(...),
    language: str = "en",
    hotwords: Optional[str] = Form(None),
    check_turn: bool = Form(False),
):
    """Stream uploaded audio to a private per-request temp dir and transcribe off the event loop."""
    if not model_ready or model is None:
        if model_loading:
            raise HTTPException(status_code=503, detail="Model is still loading, please wait...")
        raise HTTPException(status_code=503, detail=model_error or "Model not initialized")

    resolved_hotwords = hotwords if isinstance(hotwords, str) else None
    resolved_check_turn = check_turn is True
    file_ext = _resolve_audio_extension(file.filename)

    tmp_dir = tempfile.TemporaryDirectory(prefix="whisper-")
    try:
        work_dir = Path(tmp_dir.name)
        input_path = work_dir / f"input{file_ext}"
        with open(input_path, "wb") as output_stream:
            while chunk := await file.read(UPLOAD_CHUNK_BYTES):
                await asyncio.to_thread(output_stream.write, chunk)

        result = await asyncio.to_thread(
            _transcribe_audio_file,
            input_path,
            work_dir,
            file_ext,
            language,
            resolved_hotwords,
            resolved_check_turn,
        )
        return JSONResponse(content=result)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        await file.close()
        tmp_dir.cleanup()


if __name__ == "__main__":
    import uvicorn

    parsed = parse_args()
    server_config = ServerConfig(
        model=parsed.model,
        device=parsed.device,
        compute_type=parsed.compute_type,
        port=parsed.port,
        exit_on_load_failure=True,
    )
    uvicorn.run(app, host="127.0.0.1", port=server_config.port)
