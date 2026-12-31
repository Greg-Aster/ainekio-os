#!/usr/bin/env python3
"""
Localhost OpenAI-compatible forwarding proxy for Qwen Code CLI -> llama-server (router port 8080).

Responsibilities:
1. Per-request LoRA activation: injects `{"lora": [{"id": N, "scale": S}]}` into `/v1/chat/completions`
   by resolving `--lora-path` against `GET /lora-adapters?model=<model>` (zero global mutation on
   metahuman's shared llama-server).
2. Thinking & KV-cache parity: injects `chat_template_kwargs.enable_thinking` (since models.ini sets
   `reasoning = off` by default) and `cache_prompt = true` for fast multi-turn coding loops.
3. Exact wire-schema capture (`--dump-schema`): records the verbatim `tools` JSON array and system
   message structure sent by `@qwen-code/qwen-code` so Phase 1-3 training matches inference 1:1.
4. Full SSE streaming (`stream: true`) pass-through with zero buffering delay.
"""

from __future__ import annotations

import argparse
import datetime as dt
import http.client
import json
import os
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


class AdapterResolver:
    """Thread-safe cache mapping (model, adapter_path) -> llama-server integer adapter ID."""

    def __init__(self, upstream_host: str, upstream_port: int, ttl_sec: float = 60.0) -> None:
        self.upstream_host = upstream_host
        self.upstream_port = upstream_port
        self.ttl_sec = ttl_sec
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}

    def _fetch_adapters(self, model: str) -> list[dict[str, Any]]:
        path = f"/lora-adapters?model={urllib.parse.quote(model, safe='')}"
        last_err = ""
        for attempt in range(25):
            conn = http.client.HTTPConnection(self.upstream_host, self.upstream_port, timeout=180)
            try:
                try:
                    conn.request("GET", path)
                    resp = conn.getresponse()
                except (ConnectionRefusedError, http.client.RemoteDisconnected, OSError) as conn_exc:
                    if attempt < 24:
                        last_err = str(conn_exc)
                        time.sleep(1.0)
                        continue
                    raise conn_exc
                raw = resp.read().decode("utf-8", errors="replace")
                if resp.status == 503 and attempt < 24:
                    last_err = raw[:300]
                    time.sleep(1.0)
                    continue
                if resp.status != 200:
                    raise RuntimeError(f"GET {path} returned HTTP {resp.status}: {raw[:300]}")
                parsed = json.loads(raw)
                if not isinstance(parsed, list):
                    raise RuntimeError(f"GET {path} returned non-list payload")
                return parsed
            finally:
                conn.close()
        raise RuntimeError(f"GET {path} returned HTTP 503 after retries: {last_err}")

    def resolve_id(self, model: str, lora_path: str) -> int:
        target = str(Path(lora_path).resolve())
        now = time.monotonic()
        with self._lock:
            cached = self._cache.get(model)
            if cached and (now - cached[0]) < self.ttl_sec:
                for entry in cached[1]:
                    if str(Path(entry.get("path", "")).resolve()) == target:
                        return int(entry["id"])

        # Fetch outside lock (may cold-wake model on llama-server router)
        fresh = self._fetch_adapters(model)
        with self._lock:
            self._cache[model] = (time.monotonic(), fresh)
        for entry in fresh:
            if str(Path(entry.get("path", "")).resolve()) == target:
                return int(entry["id"])
        loaded_paths = [entry.get("path") for entry in fresh]
        raise KeyError(f"LoRA path {target!r} is not loaded on model {model!r}. Loaded: {loaded_paths}")

    def invalidate(self, model: str) -> None:
        with self._lock:
            self._cache.pop(model, None)


class ProxyState:
    def __init__(self, args: argparse.Namespace) -> None:
        parsed = urllib.parse.urlparse(args.upstream)
        if parsed.scheme != "http" or not parsed.hostname:
            raise ValueError(f"Upstream must be an http:// URL, got {args.upstream!r}")
        self.upstream_url = args.upstream.rstrip("/")
        self.upstream_host = parsed.hostname
        self.upstream_port = parsed.port or 80
        self.default_model = args.default_model
        self.force_model = bool(args.force_model)
        self.coder_registry = args.coder_registry
        self.lora_path = args.lora_path
        self.lora_id = args.lora_id
        self.lora_scale = float(args.lora_scale)
        self.enable_thinking = args.enable_thinking  # "true" | "false" | "passthrough"
        self.dump_schema_path = Path(args.dump_schema).resolve() if args.dump_schema else None
        self.resolver = AdapterResolver(self.upstream_host, self.upstream_port)
        self.schema_lock = threading.Lock()
        self.best_tool_count = -1
        self.requests_forwarded = 0

        if self.dump_schema_path and self.dump_schema_path.is_file():
            try:
                existing = json.loads(self.dump_schema_path.read_text(encoding="utf-8"))
                self.best_tool_count = int(existing.get("tool_count", -1))
            except Exception:
                pass

    def maybe_capture_schema(self, payload: dict[str, Any]) -> None:
        if not self.dump_schema_path:
            return
        tools = payload.get("tools")
        if not isinstance(tools, list) or not tools:
            return
        with self.schema_lock:
            if len(tools) <= self.best_tool_count:
                return
            messages = payload.get("messages") or []
            sys_msgs = [m for m in messages if isinstance(m, dict) and m.get("role") == "system"]
            first_user = next((m for m in messages if isinstance(m, dict) and m.get("role") == "user"), None)
            tool_names = [
                t.get("function", {}).get("name", t.get("name", "unknown"))
                for t in tools
                if isinstance(t, dict)
            ]
            snapshot = {
                "captured_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
                "model": payload.get("model"),
                "request_top_level_keys": sorted(payload.keys()),
                "tool_count": len(tools),
                "tool_names": tool_names,
                "system_messages": sys_msgs,
                "sample_first_user_message": first_user,
                "tools": tools,
            }
            self.dump_schema_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self.dump_schema_path.with_suffix(".json.tmp")
            tmp_path.write_text(json.dumps(snapshot, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            tmp_path.replace(self.dump_schema_path)
            self.best_tool_count = len(tools)
            print(
                f"[lora_proxy] Captured wire schema ({len(tools)} tools: {tool_names}) -> {self.dump_schema_path}",
                flush=True,
            )

    def selected_adapter(self) -> tuple[str | None, float]:
        if not self.coder_registry:
            return self.lora_path, self.lora_scale
        registry = json.loads(self.coder_registry.read_text(encoding="utf-8"))
        coder = registry["models"][registry["defaults"]["coder"]]
        if coder["model"] != self.default_model:
            raise RuntimeError(f"Configured coder model {coder['model']!r} != proxy default {self.default_model!r}")
        adapters = coder.get("options", {}).get("lora") or []
        if len(adapters) == 0:
            return None, 0.0
        if len(adapters) != 1:
            raise RuntimeError("Expected at most one coder adapter for the configured base model")
        return adapters[0]["path"], float(adapters[0]["scale"])

    def mutate_chat_completions(self, payload: dict[str, Any]) -> dict[str, Any]:
        # Capture unmodified client wire schema BEFORE injecting llama.cpp fields
        self.maybe_capture_schema(payload)

        mutated = dict(payload)
        if (self.force_model or not mutated.get("model")) and self.default_model:
            mutated["model"] = self.default_model
        model = str(mutated.get("model") or self.default_model)

        # Prompt KV caching
        mutated.setdefault("cache_prompt", True)

        # Thinking control (models.ini defaults reasoning = off)
        if self.enable_thinking in ("true", "false"):
            want_thinking = self.enable_thinking == "true"
            kwargs = dict(mutated.get("chat_template_kwargs") or {})
            kwargs["enable_thinking"] = want_thinking
            mutated["chat_template_kwargs"] = kwargs

        # Per-request LoRA injection
        adapter, scale = self.selected_adapter()
        if scale != 0.0 and (self.lora_id is not None or adapter):
            resolved_id = (
                int(self.lora_id)
                if self.lora_id is not None
                else self.resolver.resolve_id(model, str(adapter))
            )
            mutated["lora"] = [{"id": resolved_id, "scale": scale}]

        return mutated


def make_handler(state: ProxyState) -> type[BaseHTTPRequestHandler]:
    class LoraProxyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            sys.stderr.write(f"[lora_proxy] {self.address_string()} - {fmt % args}\n")

        def _send_json(self, status: int, obj: dict[str, Any]) -> None:
            body = (json.dumps(obj, indent=2) + "\n").encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_request_body(self) -> bytes:
            if "chunked" in (self.headers.get("Transfer-Encoding", "")).lower():
                chunks: list[bytes] = []
                while True:
                    line = self.rfile.readline().strip()
                    size = int(line.split(b";", 1)[0], 16)
                    if size == 0:
                        self.rfile.readline()
                        break
                    chunks.append(self.rfile.read(size))
                    self.rfile.read(2)
                return b"".join(chunks)
            length = int(self.headers.get("Content-Length", "0") or "0")
            return self.rfile.read(length) if length > 0 else b""

        def _forward(self, method: str) -> None:
            if method == "GET" and self.path.split("?", 1)[0] == "/proxy-status":
                try:
                    adapter, scale = state.selected_adapter()
                except (OSError, ValueError, TypeError, KeyError, RuntimeError) as exc:
                    self._send_json(503, {"ok": False, "error": str(exc)})
                    return
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "upstream": state.upstream_url,
                        "default_model": state.default_model,
                        "lora_path": adapter,
                        "lora_id": state.lora_id,
                        "lora_scale": scale,
                        "enable_thinking": state.enable_thinking,
                        "dump_schema_path": str(state.dump_schema_path) if state.dump_schema_path else None,
                        "captured_tool_count": state.best_tool_count,
                        "requests_forwarded": state.requests_forwarded,
                    },
                )
                return

            raw_body = self._read_request_body()
            route_only = self.path.split("?", 1)[0].rstrip("/")
            model_for_invalidation: str | None = None

            if method == "POST" and route_only.endswith("/chat/completions") and raw_body:
                try:
                    parsed = json.loads(raw_body.decode("utf-8"))
                    if isinstance(parsed, dict):
                        mutated = state.mutate_chat_completions(parsed)
                        model_for_invalidation = str(mutated.get("model") or "")
                        raw_body = json.dumps(mutated, ensure_ascii=False).encode("utf-8")
                except KeyError as exc:
                    self._send_json(502, {"error": {"message": str(exc), "type": "lora_not_loaded"}})
                    return
                except (OSError, RuntimeError) as exc:
                    self._send_json(
                        503,
                        {
                            "error": {
                                "message": f"Upstream llama-cpp.service (127.0.0.1:8080) unavailable: {exc}",
                                "type": "upstream_unavailable",
                            }
                        },
                    )
                    return
                except Exception as exc:
                    self._send_json(400, {"error": {"message": f"Proxy payload error: {exc}", "type": "proxy_error"}})
                    return

            upstream_conn: http.client.HTTPConnection | None = None
            try:
                fwd_headers: dict[str, str] = {}
                hop_by_hop = {
                    "host",
                    "content-length",
                    "transfer-encoding",
                    "connection",
                    "keep-alive",
                    "proxy-authenticate",
                    "proxy-authorization",
                    "te",
                    "trailers",
                    "upgrade",
                }
                for k, v in self.headers.items():
                    if k.lower() not in hop_by_hop:
                        fwd_headers[k] = v
                fwd_headers["Host"] = f"{state.upstream_host}:{state.upstream_port}"
                fwd_headers["Connection"] = "close"
                if raw_body:
                    fwd_headers["Content-Length"] = str(len(raw_body))

                resp = None
                for attempt in range(25):
                    if upstream_conn is not None:
                        upstream_conn.close()
                    upstream_conn = http.client.HTTPConnection(state.upstream_host, state.upstream_port, timeout=600)
                    try:
                        upstream_conn.request(
                            method, self.path, body=raw_body if raw_body else None, headers=fwd_headers
                        )
                        resp = upstream_conn.getresponse()
                    except (ConnectionRefusedError, http.client.RemoteDisconnected, OSError) as conn_exc:
                        if attempt < 24:
                            time.sleep(1.0)
                            continue
                        raise conn_exc
                    if resp.status == 503 and attempt < 24:
                        resp.read()
                        time.sleep(1.0)
                        continue
                    break
                assert resp is not None
                state.requests_forwarded += 1

                if resp.status >= 400 and model_for_invalidation:
                    state.resolver.invalidate(model_for_invalidation)

                self.send_response(resp.status, resp.reason)
                is_chunked = False
                resp_content_len: int | None = None
                for hk, hv in resp.getheaders():
                    hkl = hk.lower()
                    if hkl in ("connection", "keep-alive", "transfer-encoding"):
                        if hkl == "transfer-encoding" and "chunked" in hv.lower():
                            is_chunked = True
                        continue
                    if hkl == "content-length":
                        resp_content_len = int(hv)
                    self.send_header(hk, hv)

                if is_chunked or resp_content_len is None:
                    self.send_header("Connection", "close")
                    self.end_headers()
                    while True:
                        # Use read1 so SSE tokens flush immediately as packets arrive
                        chunk = resp.read1(4096) if hasattr(resp, "read1") else resp.read(256)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        self.wfile.flush()
                else:
                    self.send_header("Connection", "close")
                    self.end_headers()
                    remaining = resp_content_len
                    while remaining > 0:
                        chunk = resp.read(min(65536, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        self.wfile.flush()
                        remaining -= len(chunk)
            except BrokenPipeError:
                pass
            except Exception as exc:
                if model_for_invalidation:
                    state.resolver.invalidate(model_for_invalidation)
                try:
                    self._send_json(502, {"error": {"message": f"Upstream llama-server error: {exc}"}})
                except Exception:
                    pass
            finally:
                if upstream_conn is not None:
                    upstream_conn.close()

        def do_GET(self) -> None:
            self._forward("GET")

        def do_POST(self) -> None:
            self._forward("POST")

        def do_OPTIONS(self) -> None:
            self._forward("OPTIONS")

    return LoraProxyHandler


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (must stay localhost)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("CODING_PROXY_PORT", "48416")))
    parser.add_argument("--upstream", default=os.environ.get("LLAMA_ROUTER_URL", "http://127.0.0.1:8080"))
    parser.add_argument("--default-model", default="qwen4-35b-a3b")
    parser.add_argument("--force-model", action="store_true", help="Rewrite incoming model ID to --default-model (for isolated candidate eval)")
    parser.add_argument("--coder-registry", type=Path, help="Follow the profile default coder on each request")
    parser.add_argument("--lora-path", default=os.environ.get("CODING_LORA_PATH"), help="Path to GGUF LoRA adapter")
    parser.add_argument("--lora-id", type=int, default=None, help="Explicit integer LoRA ID on llama-server")
    parser.add_argument("--lora-scale", type=float, default=float(os.environ.get("CODING_LORA_SCALE", "0.0")))
    parser.add_argument(
        "--enable-thinking",
        choices=("true", "false", "passthrough"),
        default=os.environ.get("CODING_ENABLE_THINKING", "true"),
    )
    parser.add_argument(
        "--dump-schema",
        default=str(Path(__file__).resolve().parents[3] / "out/coding-lora/qwen_wire_schema.json"),
        help="Capture verbatim Qwen Code CLI wire tools & system prompt JSON",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError(f"Refusing to bind non-loopback address {args.host!r}")
    if args.coder_registry and (args.lora_id is not None or args.lora_path):
        parser.error("Choose a coder registry or an explicit adapter")
    state = ProxyState(args)
    adapter, scale = state.selected_adapter()
    server = ThreadingHTTPServer((args.host, args.port), make_handler(state))
    print(
        f"[lora_proxy] Listening on http://{args.host}:{args.port}/v1 -> {state.upstream_url} "
        f"(model={state.default_model}, lora_path={adapter}, lora_id={state.lora_id}, "
        f"lora_scale={scale}, enable_thinking={state.enable_thinking})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[lora_proxy] Shutting down.", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
