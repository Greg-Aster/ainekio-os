"""HTTP, inference ownership, voicepack confinement and auto-device contracts without model downloads."""
import asyncio
import contextlib
import io
import json
import os
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import Mock, patch

import numpy as np
import soundfile as sf
import torch
import kokoro_server as server


class AsgiResponse:
    def __init__(self, status_code: int, headers: list[tuple[bytes, bytes]], content: bytes):
        self.status_code = status_code
        self.headers = {k.decode("latin1").lower(): v.decode("latin1") for k, v in headers}
        self.content = content

    def json(self):
        return json.loads(self.content.decode("utf-8"))


async def asgi_request(
    app,
    method: str,
    path: str,
    *,
    json_body: object = None,
    raw_body: Optional[bytes] = None,
) -> AsgiResponse:
    body = raw_body if raw_body is not None else (
        json.dumps(json_body).encode("utf-8") if json_body is not None else b""
    )
    headers = []
    if json_body is not None or raw_body is not None:
        headers.append((b"content-type", b"application/json"))
        headers.append((b"content-length", str(len(body)).encode("ascii")))

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method.upper(),
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": b"",
        "headers": headers,
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 9882),
    }

    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    status_code = 500
    response_headers: list[tuple[bytes, bytes]] = []
    chunks: list[bytes] = []

    async def send(message):
        nonlocal status_code, response_headers
        if message["type"] == "http.response.start":
            status_code = message["status"]
            response_headers = list(message.get("headers", []))
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body", b""))

    await app(scope, receive, send)
    return AsgiResponse(status_code, response_headers, b"".join(chunks))


class FakeModel:
    def __init__(self):
        self.started = threading.Event()
        self.release = threading.Event()
        self.release.set()
        self.active = 0
        self.max_active = 0
        self.guard = threading.Lock()
        self.calls = []
        self.audio = np.full(240, 0.1, dtype=np.float32)

    def create(self, phonemes, **options):
        with self.guard:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            self.calls.append((phonemes, options))
        try:
            self.started.set()
            if not self.release.wait(5):
                raise RuntimeError("Fixture synthesis was not released")
            time.sleep(0.02)
            return self.audio, 24000
        finally:
            with self.guard:
                self.active -= 1


class FakeFrontend:
    created_langs: list[str] = []

    def __init__(self, lang_code, **options):
        if options.get("model") is not False:
            raise AssertionError("A second speech model must never load")
        self.lang_code = lang_code
        FakeFrontend.created_langs.append(lang_code)

    def __call__(self, text, **options):
        yield SimpleNamespace(phonemes=f"phonemes:{self.lang_code}:{text}")


class KokoroServerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.previous = (
            dict(server.frontends_by_lang),
            server.default_lang_code,
            server.model,
            server.cuda_model,
            server.cpu_model,
            server.cuda_permanently_disabled,
            server.voices_dir,
            server.processing_device,
            server.requested_device,
            server.fallback_reason,
            server.server_config,
            server._contention_cache,
        )
        self.addCleanup(self.restore_state)
        FakeFrontend.created_langs = []
        self.model = FakeModel()
        self.voices_tmp = self.stack.enter_context(tempfile.TemporaryDirectory())
        server.server_config = server.ServerConfig(
            port=9882,
            lang="a",
            voices_dir=Path(self.voices_tmp),
            device="cpu",
        )
        self.stack.enter_context(patch.object(server, "detect_cuda_contention", return_value=None))
        self.stack.enter_context(patch.object(server, "load_model", return_value=self.model))
        self.stack.enter_context(patch.object(server, "KPipeline", side_effect=FakeFrontend))
        self.lifespan_cm = server.lifespan(server.app)
        await self.lifespan_cm.__aenter__()

    async def asyncTearDown(self):
        await self.lifespan_cm.__aexit__(None, None, None)

    def restore_state(self):
        (
            server.frontends_by_lang,
            server.default_lang_code,
            server.model,
            server.cuda_model,
            server.cpu_model,
            server.cuda_permanently_disabled,
            server.voices_dir,
            server.processing_device,
            server.requested_device,
            server.fallback_reason,
            server.server_config,
            server._contention_cache,
        ) = self.previous

    async def test_health_remains_responsive_during_inference(self):
        self.model.release.clear()
        synthesis = asyncio.create_task(
            asgi_request(server.app, "POST", "/synthesize", json_body={"text": "Synthetic speech."})
        )
        try:
            started = await asyncio.to_thread(self.model.started.wait, 5)
            self.assertTrue(started)
            response = await asyncio.wait_for(asgi_request(server.app, "GET", "/health"), timeout=2)
            self.assertEqual(response.status_code, 200)
            payload = response.json()
            self.assertEqual(payload["status"], "ok")
            self.assertEqual(payload["engine"], "onnx")
            self.assertNotIn("defaults", payload)
            self.assertFalse(synthesis.done())
        finally:
            self.model.release.set()
        response = await asyncio.wait_for(synthesis, timeout=5)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content[:4], b"RIFF")

    async def test_synthesize_default_route_is_removed(self):
        response = await asgi_request(
            server.app,
            "POST",
            "/synthesize-default",
            json_body={"text": "Should not exist."},
        )
        self.assertEqual(response.status_code, 404)

    async def test_concurrent_synthesis_requests_serialize_access_to_the_shared_model(self):
        responses = await asyncio.gather(
            asgi_request(server.app, "POST", "/synthesize", json_body={"text": "First speech."}),
            asgi_request(server.app, "POST", "/synthesize", json_body={"text": "Second speech."}),
        )
        for response in responses:
            self.assertEqual(response.status_code, 200)
        self.assertEqual(self.model.max_active, 1)

    async def test_request_language_voice_speed_phonemes_and_frontend_caching(self):
        # Initial startup loaded "a"
        self.assertEqual(FakeFrontend.created_langs, ["a"])

        response = await asgi_request(server.app, "POST", "/synthesize", json_body={
            "text": "Synthetic speech.", "lang_code": "i", "voice": "im_nicola", "speed": 0.9,
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.model.calls, [("phonemes:i:Synthetic speech.", {
            "voice": "im_nicola", "speed": 0.9, "is_phonemes": True,
            "trim": True, "sentence_pause": 0.2, "clause_pause": 0.08,
        })])
        samples, rate = sf.read(io.BytesIO(response.content))
        self.assertEqual(rate, 24000)
        self.assertGreater(np.abs(samples).max(), 0)

        # Switching back to "a" and then "i" must reuse cached frontends without reloading
        await asgi_request(server.app, "POST", "/synthesize", json_body={"text": "Back to English.", "lang_code": "a"})
        await asgi_request(server.app, "POST", "/synthesize", json_body={"text": "Back to Italian.", "lang_code": "i"})
        self.assertEqual(FakeFrontend.created_langs, ["a", "i"])
        self.assertEqual(sorted(server.frontends_by_lang.keys()), ["a", "i"])

    async def test_custom_pt_voicepacks_allowed_in_voices_dir_and_profile_root(self):
        # 1. Allowed inside --voices-dir
        filename = Path(self.voices_tmp) / "voice.pt"
        torch.save(torch.ones((510, 1, 256)), filename)
        response = await asgi_request(server.app, "POST", "/synthesize", json_body={
            "text": "Synthetic speech.", "custom_voicepack": str(filename), "normalize": True,
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.model.calls[0][1]["voice"].shape, (510, 1, 256))
        samples, _ = sf.read(io.BytesIO(response.content))
        self.assertAlmostEqual(float(np.abs(samples).max()), 0.707, places=3)

        # 2. Allowed inside <METAHUMAN_ROOT>/profiles/<user>/out/voices/kokoro-voicepacks/
        with tempfile.TemporaryDirectory() as fake_root:
            profile_pack_dir = Path(fake_root) / "profiles" / "alice" / "out" / "voices" / "kokoro-voicepacks"
            profile_pack_dir.mkdir(parents=True)
            profile_pack = profile_pack_dir / "alice.pt"
            torch.save(torch.ones((510, 1, 256)), profile_pack)
            with patch.dict(os.environ, {"METAHUMAN_ROOT": fake_root}):
                server.voices_dir = None
                response = await asgi_request(server.app, "POST", "/synthesize", json_body={
                    "text": "Profile voicepack.", "custom_voicepack": str(profile_pack),
                })
            self.assertEqual(response.status_code, 200)

    async def test_custom_voicepack_confinement_rejects_outside_symlink_fifo_dir_and_missing(self):
        with tempfile.TemporaryDirectory() as outside_dir:
            outside_pt = Path(outside_dir) / "secret.pt"
            torch.save(torch.ones((510, 1, 256)), outside_pt)

            # Outside allowed roots
            resp_outside = await asgi_request(server.app, "POST", "/synthesize", json_body={
                "text": "Synthetic speech.", "custom_voicepack": str(outside_pt),
            })
            self.assertEqual(resp_outside.status_code, 400)
            self.assertNotIn(outside_dir, resp_outside.json()["detail"])

            # Escaping symlink inside --voices-dir
            escape_link = Path(self.voices_tmp) / "escape.pt"
            escape_link.symlink_to(outside_pt)
            resp_symlink = await asgi_request(server.app, "POST", "/synthesize", json_body={
                "text": "Synthetic speech.", "custom_voicepack": str(escape_link),
            })
            self.assertEqual(resp_symlink.status_code, 400)
            self.assertNotIn(outside_dir, resp_symlink.json()["detail"])

            # FIFO inside --voices-dir must fail with 400 immediately without blocking
            fifo_path = Path(self.voices_tmp) / "hang.pt"
            os.mkfifo(fifo_path)
            resp_fifo = await asyncio.wait_for(
                asgi_request(server.app, "POST", "/synthesize", json_body={
                    "text": "Synthetic speech.", "custom_voicepack": str(fifo_path),
                }),
                timeout=2,
            )
            self.assertEqual(resp_fifo.status_code, 400)
            self.assertIn("regular", resp_fifo.json()["detail"])

            # Directory ending in .pt inside --voices-dir
            dir_pt = Path(self.voices_tmp) / "folder.pt"
            dir_pt.mkdir()
            resp_dir = await asgi_request(server.app, "POST", "/synthesize", json_body={
                "text": "Synthetic speech.", "custom_voicepack": str(dir_pt),
            })
            self.assertEqual(resp_dir.status_code, 400)

            # Non-.pt extension inside --voices-dir
            non_pt = Path(self.voices_tmp) / "voice.bin"
            non_pt.write_bytes(b"data")
            resp_ext = await asgi_request(server.app, "POST", "/synthesize", json_body={
                "text": "Synthetic speech.", "custom_voicepack": str(non_pt),
            })
            self.assertEqual(resp_ext.status_code, 400)

            # Missing file inside allowed root
            missing_inside = Path(self.voices_tmp) / "missing.pt"
            resp_missing = await asgi_request(server.app, "POST", "/synthesize", json_body={
                "text": "Synthetic speech.", "custom_voicepack": str(missing_inside),
            })
            self.assertEqual(resp_missing.status_code, 400)
            self.assertNotIn(self.voices_tmp, resp_missing.json()["detail"])

            # Device node (/dev/zero)
            resp_dev = await asgi_request(server.app, "POST", "/synthesize", json_body={
                "text": "Synthetic speech.", "custom_voicepack": "/dev/zero",
            })
            self.assertEqual(resp_dev.status_code, 400)

        self.assertEqual(self.model.calls, [])

    async def test_custom_voicepack_validation_runs_outside_synthesis_lock(self):
        # Hold synthesis_lock; a disallowed voicepack request must fail with 400 immediately
        # without blocking on synthesis_lock.
        with server.synthesis_lock:
            response = await asyncio.wait_for(
                asgi_request(server.app, "POST", "/synthesize", json_body={
                    "text": "Should not block.",
                    "custom_voicepack": "/outside/not-allowed.pt",
                }),
                timeout=2,
            )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.model.calls, [])

    async def test_invalid_custom_voicepack_and_nonfinite_audio_fail(self):
        filename = Path(self.voices_tmp) / "bad_shape.pt"
        torch.save(torch.ones(256), filename)
        response = await asgi_request(server.app, "POST", "/synthesize", json_body={
            "text": "Synthetic speech.", "custom_voicepack": str(filename),
        })
        self.assertEqual(response.status_code, 400)
        self.assertIn("voice styles", response.json()["detail"])

        self.model.audio = np.array([np.nan], dtype=np.float32)
        response = await asgi_request(server.app, "POST", "/synthesize", json_body={"text": "Synthetic speech."})
        self.assertEqual(response.status_code, 500)
        self.assertIn("invalid audio", response.json()["detail"])

    async def test_request_validation_rejects_empty_text_invalid_speed_and_invalid_lang(self):
        for payload in [
            {"text": ""},
            {"text": "   \n\t  "},
            {"text": "Hi", "speed": 0},
            {"text": "Hi", "speed": -0.5},
            {"text": "Hi", "speed": True},
            {"text": "Hi", "lang_code": "xx"},
            {"text": "Hi", "lang_code": "../a"},
            {"text": "Hi", "voice": "   "},
        ]:
            with self.subTest(payload=payload):
                response = await asgi_request(server.app, "POST", "/synthesize", json_body=payload)
                self.assertEqual(response.status_code, 422)

        # Non-finite JSON speeds (if sent via NaN/Infinity tokens) or direct render_speech calls
        for bad_speed in (float("nan"), float("inf"), float("-inf"), 0.0, -1.0):
            with self.subTest(bad_speed=bad_speed):
                with self.assertRaises(server.HTTPException) as ctx:
                    server.render_speech(
                        "Hi", lang_code="a", voice="af_heart", speed=bad_speed,
                        custom_voicepack=None, normalize=False,
                    )
                self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(self.model.calls, [])

    async def test_logs_text_length_instead_of_spoken_content(self):
        secret_phrase = "SUPER_PRIVATE_SPOKEN_TOKEN_12345"
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured):
            response = await asgi_request(
                server.app,
                "POST",
                "/synthesize",
                json_body={"text": secret_phrase},
            )
        self.assertEqual(response.status_code, 200)
        output = captured.getvalue()
        self.assertIn(f"text_len: {len(secret_phrase)}", output)
        self.assertNotIn(secret_phrase, output)

    async def test_inference_failure_is_visible_and_does_not_poison_next_request(self):
        with patch.object(self.model, "create", side_effect=RuntimeError("Synthetic inference failure")):
            response = await asgi_request(server.app, "POST", "/synthesize", json_body={"text": "Synthetic speech."})
            self.assertEqual(response.status_code, 500)
            self.assertIn("Synthetic inference failure", response.json()["detail"])
        ok = await asgi_request(server.app, "POST", "/synthesize", json_body={"text": "Synthetic speech."})
        self.assertEqual(ok.status_code, 200)


class OnnxStartupTests(unittest.TestCase):
    def test_parse_args_validates_device_and_lang(self):
        cfg = server.parse_args(["--port", "9900", "--lang", "b", "--device", "auto", "--voices-dir", "/tmp/v"])
        self.assertEqual(cfg.port, 9900)
        self.assertEqual(cfg.lang, "b")
        self.assertEqual(cfg.device, "auto")
        self.assertEqual(cfg.voices_dir, Path("/tmp/v"))

        with self.assertRaises(SystemExit):
            server.parse_args(["--lang", "invalid"])
        with self.assertRaises(SystemExit):
            server.parse_args(["--device", "metal"])

    def test_auto_mode_prefers_cuda_and_reports_cpu_fallback(self):
        with patch.object(server, "detect_cuda_contention", return_value=None), \
             patch.object(server, "load_model", return_value="gpu-model") as load:
            self.assertEqual(server.load_selected_model("auto"), ("gpu-model", "cuda", None))
        load.assert_called_once_with("cuda")

        def unavailable(device):
            if device == "cuda":
                raise RuntimeError("CUDAExecutionProvider unavailable")
            return "cpu-model"

        with patch.object(server, "detect_cuda_contention", return_value=None), \
             patch.object(server, "load_model", side_effect=unavailable) as load:
            self.assertEqual(server.load_selected_model("auto"), (
                "cpu-model", "cpu", "cuda_initialization_failed"))
        self.assertEqual([call.args[0] for call in load.call_args_list], ["cuda", "cpu"])

    def test_auto_mode_selects_cpu_without_cuda_init_when_gpu_is_contended(self):
        with patch.object(server, "detect_cuda_contention", return_value="cuda_training_active"), \
             patch.object(server, "load_model", return_value="cpu-model") as load:
            self.assertEqual(
                server.load_selected_model("auto"),
                ("cpu-model", "cpu", "cuda_training_active"),
            )
        load.assert_called_once_with("cpu")

    def test_explicit_cuda_ignores_auto_contention_probe(self):
        with patch.object(server, "detect_cuda_contention", return_value="cuda_training_active") as probe, \
             patch.object(server, "load_model", return_value="gpu-model") as load:
            self.assertEqual(server.load_selected_model("cuda"), ("gpu-model", "cuda", None))
        probe.assert_not_called()
        load.assert_called_once_with("cuda")

    def test_detect_cuda_contention_distinguishes_training_from_inference_and_vram_pressure(self):
        calls = []

        def fake_run(gpu_lines: str, proc_lines: str):
            def runner(cmd, **_kwargs):
                calls.append(list(cmd))
                if any("--query-gpu=" in arg for arg in cmd):
                    return SimpleNamespace(stdout=gpu_lines)
                return SimpleNamespace(stdout=proc_lines)
            return runner

        cmdlines = {
            2001: "llama-server --model Qwen3.5-9B.gguf -ngl 99",
            2002: "/home/greggles/blender-5.0.0-linux-x64/blender front-shell-fixes.blend",
            2003: "/home/greggles/ComfyUI/venv/bin/python /home/greggles/Ainekio/Master/gateway/depth_motion_worker.py",
        }
        proc_table = (
            "GPU-0, 1000, /home/greggles/metahuman/external/kokoro/venv/bin/python3\n"
            "GPU-0, 2001, llama-server\n"
            "GPU-1, 2002, /home/greggles/blender-5.0.0-linux-x64/blender\n"
            "GPU-1, 2003, /home/greggles/ComfyUI/venv/bin/python"
        )
        calls.clear()
        with patch.object(server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(server.os, "getpid", return_value=1000), \
             patch.object(server, "_read_process_cmdline", side_effect=lambda pid: cmdlines.get(pid, "")), \
             patch.object(server.subprocess, "run", side_effect=fake_run("0, GPU-0, 16376, 10240", proc_table)):
            self.assertIsNone(server.detect_cuda_contention(cuda_already_loaded=True))
            self.assertEqual(len(calls), 1)
            self.assertIn("--query-compute-apps=gpu_uuid,pid,process_name", calls[0])
            calls.clear()
            self.assertIsNone(server.detect_cuda_contention(cuda_already_loaded=False))
            self.assertEqual(len(calls), 2)

        gait_server_cmdline = "/home/greggles/Ainekio/build/gait-training-env/bin/python -m gateway.neural_gait.server --port 9910"
        with patch.object(server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(server.os, "getpid", return_value=1000), \
             patch.object(server, "_read_process_cmdline", return_value=gait_server_cmdline), \
             patch.object(
                 server.subprocess,
                 "run",
                 side_effect=fake_run("0, GPU-0, 8192, 8192", "GPU-0, 2010, /home/greggles/Ainekio/build/gait-training-env/bin/python"),
             ):
            self.assertIsNone(server.detect_cuda_contention(cuda_already_loaded=False))
            self.assertIsNone(server.detect_cuda_contention(cuda_already_loaded=True))

        curriculum_cmdline = "/home/greggles/ComfyUI/venv/bin/python -m experiments.freestyle.freestyle_curriculum --device cuda:0"
        calls.clear()
        with patch.object(server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(server.os, "getpid", return_value=1000), \
             patch.object(server, "_read_process_cmdline", return_value=curriculum_cmdline), \
             patch.object(
                 server.subprocess,
                 "run",
                 side_effect=fake_run("0, GPU-0, 8192, 8192", "GPU-0, 2020, /home/greggles/ComfyUI/venv/bin/python"),
             ):
            self.assertEqual(server.detect_cuda_contention(cuda_already_loaded=False), "cuda_training_active")
            self.assertEqual(server.detect_cuda_contention(cuda_already_loaded=True), "cuda_training_active")
            self.assertEqual(len(calls), 3)

        with patch.object(server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(server.os, "getpid", return_value=1000), \
             patch.object(server, "_read_process_cmdline", return_value="python -m experiments.freestyle.neural_pose.trainer"), \
             patch.object(
                 server.subprocess,
                 "run",
                 side_effect=fake_run("0, GPU-0, 8192, 8192", "GPU-0, 2021, /opt/microduck-training-env/bin/python"),
             ):
            server.selected_cuda_uuid = "GPU-0"
            self.assertEqual(server.detect_cuda_contention(cuda_already_loaded=True), "cuda_training_active")

        with patch.object(server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(server.os, "getpid", return_value=1000), \
             patch.object(server, "_read_process_cmdline", return_value="llama-server"), \
             patch.object(server.subprocess, "run", side_effect=fake_run("0, GPU-0, 8192, 1200", "GPU-0, 2001, llama-server")):
            self.assertEqual(server.detect_cuda_contention(cuda_already_loaded=False), "cuda_memory_pressure")
            self.assertIsNone(server.detect_cuda_contention(cuda_already_loaded=True))

        # Multi-GPU smallest_fit: when GPU 0 (16 GiB) is saturated or running training and GPU 1 (8 GiB)
        # has >= 1500 MiB free, auto mode selects GPU 1 (device_id=1) with kSameAsRequested arena!
        dual_gpu_lines = "0, GPU-4080, 16376, 480\n1, GPU-2070, 8192, 4500"
        with patch.object(server.shutil, "which", return_value="/usr/bin/nvidia-smi"), \
             patch.object(server.os, "getpid", return_value=1000), \
             patch.object(server, "_read_process_cmdline", return_value="python trainer.py"), \
             patch.object(server.subprocess, "run", side_effect=fake_run(dual_gpu_lines, "GPU-4080, 3001, python")):
            self.assertIsNone(server.detect_cuda_contention(cuda_already_loaded=False))
            self.assertEqual(server.selected_cuda_device_id, 1)
            self.assertEqual(server.selected_cuda_uuid, "GPU-2070")

        session = Mock()
        session.get_providers.return_value = ["CUDAExecutionProvider"]
        with patch.object(server.ort, "get_available_providers", return_value=["CUDAExecutionProvider", "CPUExecutionProvider"]), \
             patch.object(Path, "is_file", return_value=True), \
             patch.object(server.ort, "InferenceSession", return_value=session) as factory, \
             patch.object(server.Kokoro, "from_session", return_value="cuda-kokoro"):
            server.selected_cuda_device_id = 1
            self.assertEqual(server.load_model("cuda"), "cuda-kokoro")
        self.assertEqual(
            factory.call_args.kwargs["providers"],
            [("CUDAExecutionProvider", {"device_id": 1, "arena_extend_strategy": "kSameAsRequested"})],
        )

    def test_unavailable_cuda_is_not_silently_replaced_with_cpu(self):
        with patch.object(server.ort, "get_available_providers", return_value=["CPUExecutionProvider"]):
            with self.assertRaisesRegex(RuntimeError, "CUDAExecutionProvider"):
                server.load_model("cuda")

    def test_session_fallback_is_rejected(self):
        session = Mock()
        session.get_providers.return_value = ["CPUExecutionProvider"]
        with patch.object(server.ort, "get_available_providers", return_value=["CUDAExecutionProvider"]), \
             patch.object(Path, "is_file", return_value=True), \
             patch.object(server.ort, "InferenceSession", return_value=session):
            with self.assertRaisesRegex(RuntimeError, "could not activate"):
                server.load_model("cuda")

    def test_cpu_session_uses_bounded_threads_without_spinning_or_runtime_fallback(self):
        session = Mock()
        session.get_providers.return_value = ["CPUExecutionProvider"]
        with patch.dict("os.environ", {"OMP_NUM_THREADS": "2"}), \
             patch.object(Path, "is_file", return_value=True), \
             patch.object(server.ort, "InferenceSession", return_value=session) as factory, \
             patch.object(server.Kokoro, "from_session", return_value="onnx-model"):
            self.assertEqual(server.load_model("cpu"), "onnx-model")
        options = factory.call_args.kwargs["sess_options"]
        self.assertEqual(options.intra_op_num_threads, 2)
        self.assertEqual(options.inter_op_num_threads, 1)
        self.assertEqual(options.get_session_config_entry("session.intra_op.allow_spinning"), "0")
        self.assertEqual(options.get_session_config_entry("session.inter_op.allow_spinning"), "0")
        session.disable_fallback.assert_called_once()


class AutoDeviceTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.previous = (
            dict(server.frontends_by_lang),
            server.default_lang_code,
            server.model,
            server.cuda_model,
            server.cpu_model,
            server.cuda_permanently_disabled,
            server.requested_device,
            server.processing_device,
            server.fallback_reason,
            server._contention_cache,
        )
        self.addCleanup(self.restore_state)
        self.stack.enter_context(patch.object(server, "detect_cuda_contention", return_value=None))
        server.frontends_by_lang = {"a": FakeFrontend("a", model=False)}
        server.default_lang_code = "a"
        server.cuda_model = None
        server.cpu_model = None
        server.cuda_permanently_disabled = False
        server.requested_device = "auto"
        server.processing_device = "cuda"
        server.fallback_reason = None
        server._contention_cache = None

    def restore_state(self):
        (
            server.frontends_by_lang,
            server.default_lang_code,
            server.model,
            server.cuda_model,
            server.cpu_model,
            server.cuda_permanently_disabled,
            server.requested_device,
            server.processing_device,
            server.fallback_reason,
            server._contention_cache,
        ) = self.previous

    def test_cuda_inference_failure_switches_to_cpu_for_later_requests(self):
        gpu = Mock()
        gpu.create.side_effect = RuntimeError("CUDA out of memory")
        cpu = Mock()
        cpu.create.return_value = (np.full(240, 0.1, dtype=np.float32), 24000)
        server.model = gpu

        with patch.object(server, "load_model", return_value=cpu) as load:
            first = server.render_speech("First.", lang_code="a", voice="af_heart", speed=1,
                                         custom_voicepack=None, normalize=False)
            second = server.render_speech("Second.", lang_code="a", voice="af_heart", speed=1,
                                          custom_voicepack=None, normalize=False)
        self.assertEqual(first[:4], b"RIFF")
        self.assertEqual(second[:4], b"RIFF")
        load.assert_called_once_with("cpu")
        gpu.create.assert_called_once()
        self.assertEqual(cpu.create.call_count, 2)
        health = asyncio.run(server.health())
        self.assertEqual(health["requested_device"], "auto")
        self.assertEqual(health["device"], "cpu")
        self.assertEqual(health["fallback_reason"], "cuda_inference_failed")

    def test_contention_probe_runs_inside_synthesis_lock_with_ttl_memoization(self):
        gpu = Mock()
        gpu.create.return_value = (np.full(240, 0.2, dtype=np.float32), 24000)
        server.model = gpu
        lock_states = []
        now = [100.0]

        def probe_fn(*, cuda_already_loaded=False):
            lock_states.append(server.synthesis_lock.locked())
            return None

        with patch.object(server.time, "monotonic", side_effect=lambda: now[0]), \
             patch.object(server, "detect_cuda_contention", side_effect=probe_fn) as probe:
            # Two rapid chunks within 2s TTL -> single nvidia-smi probe
            server.render_speech("Chunk 1.", lang_code="a", voice="af_heart", speed=1,
                                 custom_voicepack=None, normalize=False)
            now[0] += 0.5
            server.render_speech("Chunk 2.", lang_code="a", voice="af_heart", speed=1,
                                 custom_voicepack=None, normalize=False)
            self.assertEqual(probe.call_count, 1)

            # After TTL expiry -> re-probes inside lock
            now[0] += server.CUDA_CONTENTION_CACHE_TTL_SECONDS + 0.1
            server.render_speech("Chunk 3.", lang_code="a", voice="af_heart", speed=1,
                                 custom_voicepack=None, normalize=False)
            self.assertEqual(probe.call_count, 2)

        self.assertEqual(lock_states, [True, True])

    def test_auto_mode_routes_to_cpu_during_training_and_resumes_cuda_after_training_exits(self):
        gpu = Mock()
        gpu.create.return_value = (np.full(240, 0.2, dtype=np.float32), 24000)
        cpu = Mock()
        cpu.create.return_value = (np.full(240, 0.1, dtype=np.float32), 24000)
        server.model = gpu
        now = [10.0]

        contention_sequence = ["cuda_training_active", "cuda_training_active", None]
        with patch.object(server.time, "monotonic", side_effect=lambda: now[0]), \
             patch.object(server, "detect_cuda_contention", side_effect=contention_sequence) as probe, \
             patch.object(server, "load_model", return_value=cpu) as load:
            first = server.render_speech("During training 1.", lang_code="a", voice="af_heart", speed=1,
                                         custom_voicepack=None, normalize=False)
            health_during = asyncio.run(server.health())
            now[0] += 5.0
            second = server.render_speech("During training 2.", lang_code="a", voice="af_heart", speed=1,
                                          custom_voicepack=None, normalize=False)
            now[0] += 5.0
            third = server.render_speech("After training.", lang_code="a", voice="af_heart", speed=1,
                                         custom_voicepack=None, normalize=False)
            health_after = asyncio.run(server.health())

        self.assertEqual(first[:4], b"RIFF")
        self.assertEqual(second[:4], b"RIFF")
        self.assertEqual(third[:4], b"RIFF")
        self.assertEqual(probe.call_count, 3)
        for call in probe.call_args_list:
            self.assertEqual(call.kwargs, {"cuda_already_loaded": True})
        load.assert_called_once_with("cpu")
        self.assertEqual(cpu.create.call_count, 2)
        gpu.create.assert_called_once()
        self.assertEqual(health_during["device"], "cpu")
        self.assertEqual(health_during["fallback_reason"], "cuda_training_active")
        self.assertEqual(health_after["device"], "cuda")
        self.assertIsNone(health_after["fallback_reason"])

    def test_auto_mode_started_on_cpu_during_training_promotes_to_cuda_when_training_exits(self):
        cpu = Mock()
        cpu.create.return_value = (np.full(240, 0.1, dtype=np.float32), 24000)
        gpu = Mock()
        gpu.create.return_value = (np.full(240, 0.2, dtype=np.float32), 24000)
        server.model = cpu
        server.cpu_model = cpu
        server.cuda_model = None
        server.processing_device = "cpu"
        server.fallback_reason = "cuda_training_active"
        now = [10.0]

        with patch.object(server.time, "monotonic", side_effect=lambda: now[0]), \
             patch.object(server, "detect_cuda_contention", side_effect=["cuda_training_active", None]) as probe, \
             patch.object(server, "load_model", return_value=gpu) as load:
            server.render_speech("Still training.", lang_code="a", voice="af_heart", speed=1,
                                 custom_voicepack=None, normalize=False)
            now[0] += 5.0
            server.render_speech("Training finished.", lang_code="a", voice="af_heart", speed=1,
                                 custom_voicepack=None, normalize=False)

        self.assertEqual(probe.call_count, 2)
        self.assertEqual(probe.call_args_list[0].kwargs, {"cuda_already_loaded": False})
        self.assertEqual(probe.call_args_list[1].kwargs, {"cuda_already_loaded": False})
        load.assert_called_once_with("cuda")
        cpu.create.assert_called_once()
        gpu.create.assert_called_once()
        health = asyncio.run(server.health())
        self.assertEqual(health["device"], "cuda")
        self.assertIsNone(health["fallback_reason"])

    def test_non_cuda_failure_remains_visible(self):
        server.model = Mock()
        server.model.create.side_effect = RuntimeError("Invalid voice")

        with patch.object(server, "load_model") as load:
            with self.assertRaisesRegex(RuntimeError, "Invalid voice"):
                server.render_speech("Hello.", lang_code="a", voice="af_heart", speed=1,
                                     custom_voicepack=None, normalize=False)
        load.assert_not_called()
        self.assertEqual(server.processing_device, "cuda")


if __name__ == "__main__":
    unittest.main()
