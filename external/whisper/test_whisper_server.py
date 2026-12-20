import asyncio
import io
import json
import signal
import subprocess
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi import HTTPException, UploadFile
import whisper_server


async def asgi_get(app, path: str) -> tuple[int, dict]:
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 9883),
    }

    async def receive():
        return {"type": "http.disconnect"}

    status_code = 500
    chunks: list[bytes] = []

    async def send(message):
        nonlocal status_code
        if message["type"] == "http.response.start":
            status_code = message["status"]
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body", b""))

    await app(scope, receive, send)
    body = b"".join(chunks)
    return status_code, json.loads(body.decode("utf-8")) if body else {}


class TranscriptionHintsTest(unittest.IsolatedAsyncioTestCase):
    async def test_name_hint_reaches_recognizer_without_rewriting_result(self):
        for hotwords in (None, "Ainekio", "A name with 'quotes' and Unicode: Écho"):
            with self.subTest(hotwords=hotwords):
                model = Mock()
                model.transcribe.return_value = (
                    iter([SimpleNamespace(text="And next year.")]),
                    SimpleNamespace(language="en", language_probability=1, duration=1),
                )
                with patch.object(whisper_server, "model", model), patch.object(whisper_server, "model_ready", True):
                    response = await whisper_server.transcribe(
                        UploadFile(io.BytesIO(b"fixture audio"), filename="audio.wav"),
                        language="en", hotwords=hotwords,
                    )
                self.assertEqual(model.transcribe.call_args.kwargs["hotwords"], hotwords)
                self.assertEqual(json.loads(response.body)["text"], "And next year.")


class WhisperHealthAndRoutesTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.prev = (
            whisper_server.model,
            whisper_server.model_config,
            whisper_server.model_loading,
            whisper_server.model_ready,
            whisper_server.model_error,
        )
        self.addCleanup(self.restore)

    def restore(self):
        (
            whisper_server.model,
            whisper_server.model_config,
            whisper_server.model_loading,
            whisper_server.model_ready,
            whisper_server.model_error,
        ) = self.prev

    async def test_health_returns_503_when_loading_or_error_and_200_when_ready(self):
        whisper_server.model_config = {"model": "base.en", "device": "cpu", "compute_type": "int8"}

        whisper_server.model = None
        whisper_server.model_loading = True
        whisper_server.model_ready = False
        whisper_server.model_error = None
        status, body = await asgi_get(whisper_server.app, "/health")
        self.assertEqual(status, 503)
        self.assertEqual(body["status"], "loading")

        whisper_server.model_loading = False
        whisper_server.model_ready = False
        whisper_server.model_error = "RuntimeError: CUDA unavailable"
        status, body = await asgi_get(whisper_server.app, "/health")
        self.assertEqual(status, 503)
        self.assertEqual(body["status"], "error")
        self.assertEqual(body["error"], "RuntimeError: CUDA unavailable")

        whisper_server.model = Mock()
        whisper_server.model_ready = True
        whisper_server.model_error = None
        status, body = await asgi_get(whisper_server.app, "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ready")

    async def test_dead_config_route_is_removed(self):
        status, _ = await asgi_get(whisper_server.app, "/config")
        self.assertEqual(status, 404)


class WhisperUploadAndConcurrencyTest(unittest.IsolatedAsyncioTestCase):
    async def test_extension_allowlist_and_unnamed_default(self):
        model = Mock()
        model.transcribe.return_value = (
            iter([SimpleNamespace(text="ok")]),
            SimpleNamespace(language="en", language_probability=1.0, duration=0.5),
        )
        with patch.object(whisper_server, "model", model), \
             patch.object(whisper_server, "model_ready", True), \
             patch.object(whisper_server.subprocess, "run") as ffmpeg_run:
            # Unnamed upload defaults to .webm and converts inside private temp dir with -nostdin & DEVNULL
            resp = await whisper_server.transcribe(UploadFile(io.BytesIO(b"webm-bytes"), filename=""))
            self.assertEqual(resp.status_code, 200)
            ffmpeg_run.assert_called_once()
            cmd = ffmpeg_run.call_args.args[0]
            self.assertEqual(cmd[:3], ["ffmpeg", "-nostdin", "-i"])
            self.assertTrue(cmd[3].endswith("input.webm"))
            self.assertEqual(Path(cmd[3]).parent, Path(cmd[-1]).parent)
            self.assertEqual(Path(cmd[-1]).name, "converted.wav")
            self.assertEqual(ffmpeg_run.call_args.kwargs["stdin"], subprocess.DEVNULL)
            # Private temp directory must be removed after request completes
            self.assertFalse(Path(cmd[3]).parent.exists())

        for bad_name in ("evil.exe", "script.sh", "audio.txt", "../../etc/passwd"):
            with self.subTest(bad_name=bad_name):
                with patch.object(whisper_server, "model", model), patch.object(whisper_server, "model_ready", True):
                    with self.assertRaises(HTTPException) as ctx:
                        await whisper_server.transcribe(UploadFile(io.BytesIO(b"x"), filename=bad_name))
                self.assertEqual(ctx.exception.status_code, 400)

    async def test_streaming_upload_cleans_up_private_temp_dir_on_transcription_error(self):
        observed_paths: list[Path] = []

        def failing_transcribe(file_path, **_kwargs):
            p = Path(file_path)
            observed_paths.append(p)
            self.assertTrue(p.exists())
            self.assertEqual(p.stat().st_size, 2 * 1024 * 1024 + 17)
            raise RuntimeError("boom")

        model = Mock()
        model.transcribe.side_effect = failing_transcribe
        payload = b"A" * (2 * 1024 * 1024 + 17)  # multi-chunk upload (> 1 MiB)
        with patch.object(whisper_server, "model", model), patch.object(whisper_server, "model_ready", True):
            with self.assertRaises(HTTPException) as ctx:
                await whisper_server.transcribe(UploadFile(io.BytesIO(payload), filename="chunked.wav"))
        self.assertEqual(ctx.exception.status_code, 500)
        self.assertEqual(len(observed_paths), 1)
        self.assertFalse(observed_paths[0].exists())
        self.assertFalse(observed_paths[0].parent.exists())

    async def test_concurrent_transcribe_serializes_model_and_lazy_segment_iteration(self):
        active = 0
        max_active = 0
        guard = threading.Lock()

        def slow_transcribe(_path, **_kwargs):
            nonlocal active, max_active
            with guard:
                active += 1
                max_active = max(max_active, active)

            def gen():
                nonlocal active
                try:
                    time.sleep(0.05)
                    yield SimpleNamespace(text="hello")
                finally:
                    with guard:
                        active -= 1

            return gen(), SimpleNamespace(language="en", language_probability=1.0, duration=0.5)

        model = Mock()
        model.transcribe.side_effect = slow_transcribe
        with patch.object(whisper_server, "model", model), patch.object(whisper_server, "model_ready", True):
            res1, res2 = await asyncio.gather(
                whisper_server.transcribe(UploadFile(io.BytesIO(b"1"), filename="a.wav")),
                whisper_server.transcribe(UploadFile(io.BytesIO(b"2"), filename="b.wav")),
            )
        self.assertEqual(res1.status_code, 200)
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(max_active, 1)


class WhisperStartupAndCliTest(unittest.TestCase):
    def setUp(self):
        self.prev = (
            whisper_server.model,
            whisper_server.model_config,
            whisper_server.model_loading,
            whisper_server.model_ready,
            whisper_server.model_error,
        )
        self.addCleanup(self.restore)

    def restore(self):
        (
            whisper_server.model,
            whisper_server.model_config,
            whisper_server.model_loading,
            whisper_server.model_ready,
            whisper_server.model_error,
        ) = self.prev

    def test_parse_args_enforces_device_and_compute_type_choices(self):
        cfg = whisper_server.parse_args(["--model", "small.en", "--device", "auto", "--compute-type", "float16", "--port", "9901"])
        self.assertEqual(cfg.model, "small.en")
        self.assertEqual(cfg.device, "auto")
        self.assertEqual(cfg.compute_type, "float16")
        self.assertEqual(cfg.port, 9901)

        with self.assertRaises(SystemExit):
            whisper_server.parse_args(["--device", "tpu"])
        with self.assertRaises(SystemExit):
            whisper_server.parse_args(["--compute-type", "bf16"])

    def test_local_files_only_retry_only_on_cache_miss_not_cuda_error(self):
        cfg = whisper_server.ServerConfig(model="base.en", device="cuda", compute_type="float16", exit_on_load_failure=False)

        # CUDA error must NOT trigger HuggingFace download retry, and must store sanitized model_error
        with patch.object(whisper_server, "WhisperModel", side_effect=RuntimeError("CUDA failed: /usr/lib/libcublas.so")) as wm:
            whisper_server._load_whisper_model(cfg)
        self.assertEqual(wm.call_count, 1)
        self.assertFalse(whisper_server.model_ready)
        self.assertFalse(whisper_server.model_loading)
        self.assertIsNotNone(whisper_server.model_error)
        self.assertNotIn("/usr/lib", whisper_server.model_error)

        # Local cache miss DOES retry without local_files_only
        fake_model = Mock()
        with patch.object(
            whisper_server,
            "WhisperModel",
            side_effect=[FileNotFoundError("not in local cache"), fake_model],
        ) as wm:
            whisper_server._load_whisper_model(cfg)
        self.assertEqual(wm.call_count, 2)
        self.assertTrue(whisper_server.model_ready)
        self.assertIsNone(whisper_server.model_error)

    def test_fatal_load_failure_signals_clean_exit_when_configured(self):
        cfg = whisper_server.ServerConfig(model="base.en", device="cpu", compute_type="int8", exit_on_load_failure=True)
        with patch.object(whisper_server, "WhisperModel", side_effect=RuntimeError("unsupported compute type")), \
             patch.object(whisper_server.os, "kill") as kill_mock:
            whisper_server._load_whisper_model(cfg)
        kill_mock.assert_called_once_with(whisper_server.os.getpid(), signal.SIGTERM)
        self.assertFalse(whisper_server.model_ready)
        self.assertIn("RuntimeError", whisper_server.model_error)

    def test_auto_mode_selects_smallest_fit_gpu_and_falls_back_to_cpu_int8(self):
        cfg = whisper_server.ServerConfig(
            model="base.en",
            device="auto",
            compute_type="int8",
            exit_on_load_failure=False,
        )
        dual_gpu_out = "0, GPU-4080, 16376, 15928\n1, GPU-2070, 8192, 4500\n"
        fake_gpu_model = Mock()
        with patch.object(whisper_server, "_is_ctranslate2_cuda_available", return_value=True), \
             patch.object(whisper_server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(whisper_server.subprocess, "run", return_value=SimpleNamespace(stdout=dual_gpu_out)), \
             patch.object(whisper_server, "_load_smart_turn_model"), \
             patch.object(whisper_server, "WhisperModel", return_value=fake_gpu_model) as wm:
            whisper_server._load_whisper_model(cfg)
        wm.assert_called_once_with(
            "base.en",
            device="cuda",
            compute_type="float16",
            local_files_only=True,
            device_index=1,
        )
        self.assertTrue(whisper_server.model_ready)
        self.assertEqual(whisper_server.model_config["device"], "cuda")
        self.assertEqual(whisper_server.model_config["requested_device"], "auto")
        self.assertEqual(whisper_server.model_config["selected_device"], "cuda:1")
        self.assertEqual(whisper_server.model_config["gpu_index"], 1)
        self.assertEqual(whisper_server.model_config["compute_type"], "float16")
        self.assertIsNone(whisper_server.model_config["fallback_reason"])

        # Insufficient free VRAM (< 1300 MiB) on all GPUs -> clean CPU int8 fallback
        low_vram_out = "0, GPU-4080, 16376, 480\n1, GPU-2070, 8192, 900\n"
        fake_cpu_model = Mock()
        with patch.object(whisper_server, "_is_ctranslate2_cuda_available", return_value=True), \
             patch.object(whisper_server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(whisper_server.subprocess, "run", return_value=SimpleNamespace(stdout=low_vram_out)), \
             patch.object(whisper_server, "_load_smart_turn_model"), \
             patch.object(whisper_server, "WhisperModel", return_value=fake_cpu_model) as wm:
            whisper_server._load_whisper_model(cfg)
        wm.assert_called_once_with(
            "base.en",
            device="cpu",
            compute_type="int8",
            local_files_only=True,
        )
        self.assertEqual(whisper_server.model_config["device"], "cpu")
        self.assertEqual(whisper_server.model_config["fallback_reason"], "insufficient_free_vram")

        # CUDA initialization failure in auto mode falls back cleanly to CPU int8
        with patch.object(whisper_server, "_is_ctranslate2_cuda_available", return_value=True), \
             patch.object(whisper_server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(whisper_server.subprocess, "run", return_value=SimpleNamespace(stdout=dual_gpu_out)), \
             patch.object(whisper_server, "_load_smart_turn_model"), \
             patch.object(
                 whisper_server,
                 "WhisperModel",
                 side_effect=[RuntimeError("CUDA error: out of memory"), fake_cpu_model],
             ) as wm:
            whisper_server._load_whisper_model(cfg)
        self.assertEqual(wm.call_count, 2)
        self.assertEqual(whisper_server.model_config["device"], "cpu")
        self.assertEqual(whisper_server.model_config["fallback_reason"], "cuda_initialization_failed")


class SmartTurnEndpointTest(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def _make_16khz_wav(samples_count: int = 8000) -> bytes:
        import wave
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            wf.writeframes(b"\x10\x00" * samples_count)
        return buf.getvalue()

    async def test_check_turn_incomplete_skips_whisper_and_complete_transcribes(self):
        wav_bytes = self._make_16khz_wav(8000)
        model = Mock()
        model.transcribe.return_value = (
            iter([SimpleNamespace(text="Turn left now.")]),
            SimpleNamespace(language="en", language_probability=1.0, duration=0.5),
        )
        with patch.object(whisper_server, "model", model), \
             patch.object(whisper_server, "model_ready", True), \
             patch.object(whisper_server, "smart_turn_ready", True), \
             patch.object(whisper_server, "predict_smart_turn_endpoint", return_value=(False, 0.21)):
            incomplete = await whisper_server.transcribe(
                UploadFile(io.BytesIO(wav_bytes), filename="turn.wav"),
                language="en",
                hotwords=None,
                check_turn=True,
            )
        incomplete_body = json.loads(incomplete.body)
        self.assertFalse(incomplete_body["turn_complete"])
        self.assertAlmostEqual(incomplete_body["turn_probability"], 0.21)
        self.assertEqual(incomplete_body["text"], "")
        model.transcribe.assert_not_called()

        with patch.object(whisper_server, "model", model), \
             patch.object(whisper_server, "model_ready", True), \
             patch.object(whisper_server, "smart_turn_ready", True), \
             patch.object(whisper_server, "predict_smart_turn_endpoint", return_value=(True, 0.89)):
            complete = await whisper_server.transcribe(
                UploadFile(io.BytesIO(wav_bytes), filename="turn.wav"),
                language="en",
                hotwords=None,
                check_turn=True,
            )
        complete_body = json.loads(complete.body)
        self.assertTrue(complete_body["turn_complete"])
        self.assertAlmostEqual(complete_body["turn_probability"], 0.89)
        self.assertEqual(complete_body["text"], "Turn left now.")
        model.transcribe.assert_called_once()


if __name__ == "__main__":
    unittest.main()
