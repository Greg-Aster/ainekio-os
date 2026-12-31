import http.server
import json
import os
import tarfile
import tempfile
import threading
import unittest
from pathlib import Path

import serverless_handler


class _LocalArtifactServer:
    def __init__(self, root: Path):
        self.root = root
        self.puts: dict[str, bytes] = {}
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                rel = self.path.lstrip("/")
                target = parent.root / rel
                if not target.is_file():
                    self.send_response(404)
                    self.end_headers()
                    return
                data = target.read_bytes()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_PUT(self):
                rel = self.path.lstrip("/")
                length = int(self.headers.get("Content-Length", "0"))
                parent.puts[rel] = self.rfile.read(length)
                self.send_response(200)
                self.end_headers()

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def url(self, rel: str) -> str:
        return f"http://127.0.0.1:{self.port}/{rel}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class ServerlessHandlerTest(unittest.TestCase):
    def test_validate_presigned_url_rejects_non_https_by_default(self):
        with self.assertRaises(ValueError):
            serverless_handler.validate_presigned_url("http://example.com/file", "datasetUrl")
        self.assertEqual(
            serverless_handler.validate_presigned_url("https://r2.example.com/a?sig=1", "datasetUrl"),
            "https://r2.example.com/a?sig=1",
        )

    def test_resolve_cached_hf_snapshot_reads_refs_main(self):
        with tempfile.TemporaryDirectory() as tmp:
            hub = Path(tmp)
            snap = hub / "models--unsloth--Qwen4-35B-A3B" / "snapshots" / "abc123"
            refs = hub / "models--unsloth--Qwen4-35B-A3B" / "refs"
            snap.mkdir(parents=True)
            refs.mkdir(parents=True)
            (snap / "config.json").write_text('{"model_type":"qwen4_moe"}', encoding="utf-8")
            (refs / "main").write_text("abc123\n", encoding="utf-8")

            found = serverless_handler.resolve_cached_hf_snapshot("unsloth/Qwen4-35B-A3B", cache_roots=[hub])
            self.assertEqual(found, snap)

    def test_safe_extract_rejects_path_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bad_tar = root / "bad.tar.gz"
            payload = root / "evil.txt"
            payload.write_text("nope", encoding="utf-8")
            with tarfile.open(bad_tar, "w:gz") as tar:
                tar.add(payload, arcname="../escaped.txt")
            with self.assertRaises(ValueError):
                serverless_handler.safe_extract_adapter_archive(bad_tar, root / "dest")

    def test_validate_job_input_enforces_per_slot_context_and_alpha_equals_rank(self):
        persona = serverless_handler.validate_job_input({
            "slot": "persona",
            "datasetUrl": "https://r2.example.com/dev",
            "evalDatasetUrl": "https://r2.example.com/eval",
            "manifestUrl": "https://r2.example.com/manifest",
            "uploadGgufUrl": "https://r2.example.com/out.gguf",
            "uploadAdapterArchiveUrl": "https://r2.example.com/out.tar.gz",
        })["trainingConfig"]
        self.assertEqual(persona["maxSeqLength"], 4096)
        self.assertEqual(persona["loraRank"], 16)
        self.assertEqual(persona["loraAlpha"], 16)
        self.assertEqual(persona["learningRate"], 5e-5)

        tool_loop = serverless_handler.validate_job_input({
            "slot": "tool-loop",
            "datasetUrl": "https://r2.example.com/dev",
            "uploadGgufUrl": "https://r2.example.com/out.gguf",
            "uploadAdapterArchiveUrl": "https://r2.example.com/out.tar.gz",
        })["trainingConfig"]
        self.assertEqual(tool_loop["maxSeqLength"], 16384)
        self.assertEqual(tool_loop["loraRank"], 32)
        self.assertEqual(tool_loop["loraAlpha"], 32)
        self.assertEqual(tool_loop["learningRate"], 3e-5)

        coder = serverless_handler.validate_job_input({
            "slot": "coder",
            "datasetUrl": "https://r2.example.com/dev",
            "uploadGgufUrl": "https://r2.example.com/out.gguf",
            "uploadAdapterArchiveUrl": "https://r2.example.com/out.tar.gz",
        })["trainingConfig"]
        self.assertEqual(coder["maxSeqLength"], 65536)
        self.assertEqual(coder["loraRank"], 32)
        self.assertEqual(coder["loraAlpha"], 32)
        self.assertEqual(coder["learningRate"], 3e-5)

    def test_execute_training_job_end_to_end_with_resume_and_cached_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hub = root / "hf-hub"
            snap = hub / "models--unsloth--Qwen4-35B-A3B" / "snapshots" / "rev1"
            snap.mkdir(parents=True)
            (snap / "config.json").write_text('{"model_type":"qwen4_moe"}', encoding="utf-8")

            llama_src = root / "llama.cpp-source"
            llama_src.mkdir()
            (llama_src / "convert_lora_to_gguf.py").write_text("# stub", encoding="utf-8")

            files_dir = root / "http-files"
            files_dir.mkdir()
            (files_dir / "dev.jsonl").write_text('{"id":"row1"}\n', encoding="utf-8")

            incumbent_dir = root / "incumbent"
            incumbent_dir.mkdir()
            (incumbent_dir / "adapter_config.json").write_text(
                json.dumps({"base_model_name_or_path": "unsloth/Qwen4-35B-A3B", "r": 32}),
                encoding="utf-8",
            )
            (incumbent_dir / "adapter_model.safetensors").write_bytes(b"incumbent-safetensors")
            resume_tar = files_dir / "resume.tar.gz"
            serverless_handler.pack_peft_adapter_archive(incumbent_dir, resume_tar)

            srv = _LocalArtifactServer(files_dir)
            recorded_cmds: list[tuple[list[str], dict | None]] = []

            def fake_runner(cmd, env=None, check=True):
                recorded_cmds.append((list(cmd), env))
                if any("train_coding_loop.py" in part for part in cmd):
                    out_dir = Path(cmd[cmd.index("--output") + 1])
                    out_dir.mkdir(parents=True, exist_ok=True)
                    (out_dir / "adapter_config.json").write_text(
                        json.dumps({"base_model_name_or_path": str(snap), "r": 32}),
                        encoding="utf-8",
                    )
                    (out_dir / "adapter_model.safetensors").write_bytes(b"new-safetensors")
                    (out_dir / "training-result.json").write_text(
                        json.dumps({
                            "trainLoss": 0.42,
                            "evalLoss": 0.45,
                            "supervisedTokens": 12345,
                            "trainingPeakAllocatedBytes": 40_000_000_000,
                            "gpu": "NVIDIA A100-SXM4-80GB",
                        }),
                        encoding="utf-8",
                    )
                elif any("convert_lora_to_gguf.py" in part for part in cmd):
                    out_file = Path(cmd[cmd.index("--outfile") + 1])
                    out_file.write_bytes(b"GGUF-F16-ADAPTER-BYTES")

            try:
                result = serverless_handler.execute_training_job(
                    {
                        "slot": "coder",
                        "baseModel": "unsloth/Qwen4-35B-A3B",
                        "datasetUrl": srv.url("dev.jsonl"),
                        "resumeAdapterUrl": srv.url("resume.tar.gz"),
                        "uploadGgufUrl": srv.url("out/adapter.F16.gguf"),
                        "uploadAdapterArchiveUrl": srv.url("out/adapter-peft.tar.gz"),
                        "trainingConfig": {"maxSteps": 10, "learningRate": 2e-5, "skipSmokeTest": True},
                    },
                    workspace_dir=root,
                    cache_roots=[hub],
                    python_bin="/usr/bin/python3",
                    llama_cpp_source=llama_src,
                    allow_http_localhost=True,
                    runner=fake_runner,
                )
            finally:
                srv.close()

            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["slot"], "coder")
            self.assertTrue(result["cacheHit"])
            self.assertTrue(result["resumedFromAdapter"])
            self.assertEqual(result["trainLoss"], 0.42)
            self.assertEqual(srv.puts["out/adapter.F16.gguf"], b"GGUF-F16-ADAPTER-BYTES")
            self.assertIn("out/adapter-peft.tar.gz", srv.puts)

            train_cmd, train_env = recorded_cmds[0]
            self.assertIn("--resume-adapter", train_cmd)
            self.assertIn("--skip-manifest", train_cmd)
            self.assertIn("--max-steps", train_cmd)
            self.assertEqual(train_env["HF_HUB_OFFLINE"], "1")
            self.assertEqual(train_env["TRANSFORMERS_OFFLINE"], "1")


if __name__ == "__main__":
    unittest.main()
