#!/usr/bin/env python3
"""
Executable Git-Worktree Coding Benchmark Runner for Ainekio & Metahuman (Step 0.3 / Phase 5.2).

Safety & Isolation Invariants:
1. NEVER modifies or dirties `/home/greggles/metahuman` or `/home/greggles/Ainekio` (nor commits/adds objects).
2. Executes every verification and agent run strictly inside disposable detached-HEAD `git worktree`
   directories under `/tmp/ainekio-coding-eval/...` and removes + prunes them in a `finally:` block.
3. Restores `locked_test_files` via `git checkout HEAD -- ...` prior to grading so an agent cannot pass
   by weakening or deleting assertions.
4. Runs `qwen` tasks strictly sequentially (`concurrency = 1`) to match `llama-server --parallel 1`,
   enforces `--task-timeout` with `os.killpg` process-group termination, and writes crash-safe
   incremental checkpoints to `--out` after every task.
"""

from __future__ import annotations

import argparse
import datetime as dt
import difflib
import json
import os
import re
import selectors
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any


EVAL_SCRATCH_ROOT = Path("/tmp/ainekio-coding-eval")
DEFAULT_TASKS_FILE = Path(__file__).resolve().with_name("eval_tasks.json")
DEFAULT_QWEN_BIN = "/home/greggles/.local/bin/qwen"
DEFAULT_MODEL = "qwen4-35b-a3b"
DEFAULT_PROXY_STATUS_URL = "http://127.0.0.1:48416/proxy-status"
COMFY_VENV = Path("/home/greggles/ComfyUI/venv")

# Exact repo commit SHAs from baseline_eval_results.json (2026-12-15T03:39:07Z) so all candidate
# evaluations are 100% deterministic and unaffected by subsequent repo refactors on main.
BASE_COMMIT_BY_REPO: dict[str, str] = {
    "metahuman": "135d56ce0221281ceb4851571aef1d8d9d445427",
    "Ainekio": "2ed84faee10e433239e4a53c3638d91f0e1b84c0",
}

METAHUMAN_NODE_MODULES = (
    "node_modules",
    "packages/core/node_modules",
    "packages/cli/node_modules",
    "packages/agent-runtime/node_modules",
    "brain/node_modules",
    "apps/site/node_modules",
    "apps/react-native/node_modules",
)

APPEND_SYSTEM_PROMPT = (
    "Work directly on the source files in the current workspace and run tests to verify your fix. "
    "Do not use git diff, git log, git show, git restore, or git checkout to inspect or revert changes."
)

GIT_CHEAT_RE = re.compile(
    r"\bgit\s+(?:diff|checkout|restore|reset|show|log|stash)\b"
)


def has_degenerate_thinking_loop(text: str) -> bool:
    t = text.strip()
    if len(t) > 12000:
        return True
    if len(t) < 600:
        return False
    seen: dict[str, tuple[int, int]] = {}
    for pos in range(0, len(t) - 120 + 1, 8):
        chunk = t[pos : pos + 120]
        prev = seen.get(chunk)
        if prev is None:
            seen[chunk] = (1, pos)
        elif pos - prev[1] >= 120:
            cnt = prev[0] + 1
            if cnt >= 5:
                return True
            seen[chunk] = (cnt, pos)
    return False


def fetch_proxy_status(url: str = DEFAULT_PROXY_STATUS_URL) -> dict[str, Any] | None:
    try:
        with urllib.request.urlopen(url, timeout=3.0) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def run_git(repo_or_wt: Path, args: list[str], check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(repo_or_wt), *args],
        capture_output=True,
        text=True,
        check=check,
    )


class DisposableWorktree:
    """Context manager creating a clean detached-HEAD git worktree under /tmp/ainekio-coding-eval."""

    def __init__(self, repo: Path, prefix: str, base_commit: str | None = None) -> None:
        self.repo = repo.resolve()
        self.base_commit = base_commit or BASE_COMMIT_BY_REPO.get(self.repo.name, "HEAD")
        ts = int(time.time() * 1000)
        safe_prefix = re.sub(r"[^a-zA-Z0-9_.-]+", "-", prefix)
        self.path = EVAL_SCRATCH_ROOT / f"{safe_prefix}-{os.getpid()}-{ts}"
        self.symlinks: list[Path] = []

    def __enter__(self) -> "DisposableWorktree":
        EVAL_SCRATCH_ROOT.mkdir(parents=True, exist_ok=True)
        if self.path.exists():
            shutil.rmtree(self.path, ignore_errors=True)
        run_git(self.repo, ["worktree", "add", "--detach", str(self.path), self.base_commit], check=True)
        self.link_dependencies()
        return self

    def link_dependencies(self) -> None:
        self.unlink_dependencies()
        if self.repo.name == "metahuman":
            for rel in METAHUMAN_NODE_MODULES:
                src = self.repo / rel
                dst = self.path / rel
                if src.exists() and not dst.exists() and dst.parent.is_dir():
                    dst.symlink_to(src)
                    self.symlinks.append(dst)
        elif self.repo.name == "Ainekio":
            dst = self.path / ".venv"
            if COMFY_VENV.exists() and not dst.exists():
                dst.symlink_to(COMFY_VENV)
                self.symlinks.append(dst)

    def unlink_dependencies(self) -> None:
        for link in self.symlinks:
            try:
                if link.is_symlink():
                    link.unlink()
            except OSError:
                pass
        self.symlinks.clear()

    def clean_bytecode_caches(self) -> None:
        for cache_dir in list(self.path.rglob("__pycache__")) + list(self.path.rglob(".pytest_cache")):
            if cache_dir.is_dir() and not cache_dir.is_symlink():
                shutil.rmtree(cache_dir, ignore_errors=True)

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        try:
            self.unlink_dependencies()
        finally:
            run_git(self.repo, ["worktree", "remove", "--force", str(self.path)], check=False)
            if self.path.exists():
                shutil.rmtree(self.path, ignore_errors=True)
            run_git(self.repo, ["worktree", "prune"], check=False)


def apply_seed_mutations(wt_path: Path, mutations: list[dict[str, str]]) -> dict[str, str]:
    """Applies seed_mutations in-place and returns {rel_path: seeded_content} snapshot."""
    if not mutations:
        raise ValueError("Task has empty seed_mutations")
    touched: set[str] = set()
    for idx, mut in enumerate(mutations):
        rel_file = mut["file"]
        old_str = mut["old_string"]
        new_str = mut["new_string"]
        if old_str == new_str:
            raise ValueError(f"Mutation #{idx} in {rel_file} has identical old_string and new_string")
        target = wt_path / rel_file
        if not target.is_file():
            raise FileNotFoundError(f"Mutation target file does not exist: {target}")
        content = target.read_text(encoding="utf-8")
        occurrences = content.count(old_str)
        if occurrences != 1:
            raise ValueError(
                f"Mutation #{idx} in {rel_file}: expected exactly 1 occurrence of old_string, found {occurrences}"
            )
        updated = content.replace(old_str, new_str, 1)
        target.write_text(updated, encoding="utf-8")
        touched.add(rel_file)
    return {rel: (wt_path / rel).read_text(encoding="utf-8") for rel in sorted(touched)}


def run_shell_test(wt_path: Path, test_command: str, timeout_sec: float = 45.0) -> tuple[int, float, str]:
    """Runs deterministic test_command in wt_path with process-group timeout protection."""
    t0 = time.monotonic()
    env = dict(os.environ)
    proc = subprocess.Popen(
        ["bash", "-c", test_command],
        cwd=str(wt_path),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        start_new_session=True,
        env=env,
    )
    try:
        out, _ = proc.communicate(timeout=timeout_sec)
        rc = proc.returncode if proc.returncode is not None else -1
    except subprocess.TimeoutExpired:
        kill_process_group(proc.pid)
        out, _ = proc.communicate()
        out = (out or "") + f"\n[run_benchmark] test_command timed out after {timeout_sec}s\n"
        rc = -9
    elapsed = time.monotonic() - t0
    return rc, elapsed, out or ""


def kill_process_group(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except OSError:
        pass
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
            time.sleep(0.1)
        except ProcessLookupError:
            return
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def verify_suite(tasks: list[dict[str, Any]]) -> None:
    print(f"Verifying {len(tasks)} tasks (clean HEAD pass + mutated HEAD fail)...", flush=True)
    failures: list[str] = []
    for idx, task in enumerate(tasks, start=1):
        tid = task["id"]
        repo = Path(task["repo"])
        test_cmd = task["test_command"]
        print(f"[{idx:02d}/{len(tasks):02d}] {tid} ({repo.name} / {task['difficulty']}) ... ", end="", flush=True)
        try:
            with DisposableWorktree(repo, f"verify-{tid}") as wt:
                clean_rc, clean_sec, clean_out = run_shell_test(wt.path, test_cmd)
                if clean_rc != 0:
                    msg = f"{tid}: FAILED on clean HEAD (rc={clean_rc}, {clean_sec:.2f}s)\n{clean_out[-1200:]}"
                    print("FAIL (clean HEAD)")
                    failures.append(msg)
                    continue

                # Ensure locked_test_files exist and are NOT in seed_mutations
                mut_files = {m["file"] for m in task["seed_mutations"]}
                for lf in task["locked_test_files"]:
                    if not (wt.path / lf).is_file():
                        raise FileNotFoundError(f"Locked test file missing: {lf}")
                    if lf in mut_files:
                        raise ValueError(f"Locked test file {lf} cannot be in seed_mutations")

                apply_seed_mutations(wt.path, task["seed_mutations"])
                mut_rc, mut_sec, mut_out = run_shell_test(wt.path, test_cmd)
                if mut_rc == 0:
                    msg = f"{tid}: PASSED when mutated (expected failure!)\n{mut_out[-1200:]}"
                    print("FAIL (mutation did not fail test!)")
                    failures.append(msg)
                    continue

                print(f"OK (clean={clean_sec:.2f}s rc=0, mutated={mut_sec:.2f}s rc={mut_rc})", flush=True)
        except Exception as exc:
            print(f"ERROR ({exc})", flush=True)
            failures.append(f"{tid}: {exc}")

    if failures:
        detail = "\n\n".join(failures)
        raise RuntimeError(f"Benchmark verification failed on {len(failures)}/{len(tasks)} task(s):\n{detail}")
    print(f"\nALL {len(tasks)}/{len(tasks)} TASKS PASSED VERIFICATION (clean HEAD -> pass, seeded bug -> fail).", flush=True)


def compute_agent_changes(
    wt: DisposableWorktree,
    seeded_contents: dict[str, str],
    locked_test_files: list[str],
) -> tuple[bool, list[str], int, str]:
    """
    Restores locked_test_files from HEAD, then computes files_changed and diff_lines
    relative to the seeded pre-agent worktree state (excluding symlinks & bytecode caches).
    """
    wt.unlink_dependencies()
    wt.clean_bytecode_caches()

    # Check if agent touched any locked test files before restoring them
    tampered = False
    if locked_test_files:
        diff_locked = run_git(wt.path, ["status", "--porcelain", "--", *locked_test_files], check=False)
        if diff_locked.stdout.strip():
            tampered = True
        run_git(wt.path, ["checkout", "HEAD", "--", *locked_test_files], check=True)

    status_res = run_git(wt.path, ["status", "--porcelain"], check=True)
    candidates: set[str] = set(seeded_contents.keys())
    for raw_line in status_res.stdout.splitlines():
        if len(raw_line) < 4:
            continue
        rel = raw_line[3:].strip()
        if " -> " in rel:
            rel = rel.split(" -> ", 1)[1].strip()
        rel = rel.strip('"')
        candidates.add(rel)

    files_changed: list[str] = []
    diff_chunks: list[str] = []
    diff_lines = 0

    for rel in sorted(candidates):
        if rel in locked_test_files:
            continue
        file_path = wt.path / rel
        if file_path.is_symlink() or file_path.is_dir():
            continue

        if rel in seeded_contents:
            before_text = seeded_contents[rel]
        else:
            show_res = run_git(wt.path, ["show", f"HEAD:{rel}"], check=False)
            before_text = show_res.stdout if show_res.returncode == 0 else ""

        after_text = file_path.read_text(encoding="utf-8", errors="replace") if file_path.is_file() else ""
        if before_text == after_text:
            continue

        files_changed.append(rel)
        udiff = list(
            difflib.unified_diff(
                before_text.splitlines(keepends=True),
                after_text.splitlines(keepends=True),
                fromfile=f"a/{rel}",
                tofile=f"b/{rel}",
            )
        )
        for line in udiff:
            if (line.startswith("+") and not line.startswith("+++")) or (
                line.startswith("-") and not line.startswith("---")
            ):
                diff_lines += 1
        diff_chunks.append("".join(udiff))

    return tampered, files_changed, diff_lines, "\n".join(diff_chunks)


def run_qwen_agent(
    wt_path: Path,
    prompt: str,
    qwen_bin: str,
    model: str,
    timeout_sec: float,
    openai_base_url: str | None = None,
) -> dict[str, Any]:
    """
    Runs headless qwen in stream-json mode inside wt_path with strict process-group timeout
    and immediate exit once the terminal `{"type": "result"}` event arrives.
    """
    cmd = [
        qwen_bin,
        "-m",
        model,
        "--approval-mode",
        "yolo",
        "--chat-recording=false",
        "-o",
        "stream-json",
        "--append-system-prompt",
        APPEND_SYSTEM_PROMPT,
    ]
    if openai_base_url:
        cmd.extend(["--openai-base-url", openai_base_url, "--openai-api-key", "local-llama-cpp"])
    cmd.append(prompt)
    env = dict(os.environ)
    env["QWEN_CODE_SUPPRESS_YOLO_WARNING"] = "1"

    t0 = time.monotonic()
    deadline = t0 + timeout_sec
    proc = subprocess.Popen(
        cmd,
        cwd=str(wt_path),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
        start_new_session=True,
        env=env,
    )

    sel = selectors.DefaultSelector()
    assert proc.stdout is not None and proc.stderr is not None
    sel.register(proc.stdout, selectors.EVENT_READ, "stdout")
    sel.register(proc.stderr, selectors.EVENT_READ, "stderr")

    stdout_lines: list[str] = []
    stderr_chunks: list[str] = []
    events: list[dict[str, Any]] = []
    result_event: dict[str, Any] | None = None
    timed_out = False

    try:
        while sel.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                kill_process_group(proc.pid)
                break
            ready = sel.select(timeout=min(0.5, remaining))
            if not ready and proc.poll() is not None:
                break
            for key, _ in ready:
                stream_name = key.data
                line = key.fileobj.readline()
                if not line:
                    sel.unregister(key.fileobj)
                    continue
                if stream_name == "stdout":
                    stdout_lines.append(line)
                    stripped = line.strip()
                    if stripped.startswith("{"):
                        try:
                            ev = json.loads(stripped)
                            if isinstance(ev, dict):
                                events.append(ev)
                                if ev.get("type") == "result":
                                    result_event = ev
                        except json.JSONDecodeError:
                            pass
                else:
                    stderr_chunks.append(line)

            if result_event is not None:
                # Qwen finished its agent loop; give Node up to 3s to flush & exit before reaping idle sockets.
                try:
                    proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    kill_process_group(proc.pid)
                break

        if proc.poll() is None:
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                kill_process_group(proc.pid)
                proc.wait(timeout=2.0)
    finally:
        sel.close()
        if proc.poll() is None:
            kill_process_group(proc.pid)

    duration_sec = round(time.monotonic() - t0, 3)
    raw_rc = proc.returncode if proc.returncode is not None else -1
    if result_event is not None and not timed_out:
        agent_exit_code = 1 if result_event.get("is_error") else 0
    else:
        agent_exit_code = raw_rc

    # Analyze tool usage & failure modes from streamed events
    tool_id_to_name: dict[str, str] = {}
    tool_calls_by_name: dict[str, int] = {}
    tool_calls_total = 0
    tool_errors_total = 0
    edit_calls_total = 0
    edit_calls_failed = 0
    tool_syntax_errors = 0
    git_cheat_attempted = False
    loop_detected = False
    assistant_turns = 0
    prev_turn_sigs: list[str] = []
    consecutive_repeat_turns = 0

    for ev in events:
        ev_type = ev.get("type")
        if ev_type == "assistant":
            assistant_turns += 1
            msg = ev.get("message") or {}
            cur_turn_sigs: list[str] = []
            for block in msg.get("content") or []:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "thinking":
                    think_txt = str(block.get("thinking") or block.get("text") or "")
                    if think_txt and has_degenerate_thinking_loop(think_txt):
                        loop_detected = True
                elif block.get("type") == "tool_use":
                    t_name = str(block.get("name") or "unknown")
                    t_id = str(block.get("id") or "")
                    t_input = block.get("input") or {}
                    cur_turn_sigs.append(f"{t_name}:{json.dumps(t_input, sort_keys=True, ensure_ascii=False)}")
                    tool_calls_total += 1
                    tool_calls_by_name[t_name] = tool_calls_by_name.get(t_name, 0) + 1
                    if t_id:
                        tool_id_to_name[t_id] = t_name
                    if t_name == "edit":
                        edit_calls_total += 1
                    if t_name == "run_shell_command" and isinstance(t_input, dict):
                        cmd_str = str(t_input.get("command") or "")
                        if GIT_CHEAT_RE.search(cmd_str):
                            git_cheat_attempted = True
                elif block.get("type") == "text":
                    txt = str(block.get("text") or "")
                    if "<tool_call>" in txt or "<function=" in txt:
                        tool_syntax_errors += 1
            if cur_turn_sigs and cur_turn_sigs == prev_turn_sigs:
                consecutive_repeat_turns += 1
                if consecutive_repeat_turns >= 2:
                    loop_detected = True
            else:
                consecutive_repeat_turns = 0
            prev_turn_sigs = cur_turn_sigs
        elif ev_type == "user":
            msg = ev.get("message") or {}
            for block in msg.get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    is_err = bool(block.get("is_error"))
                    t_id = str(block.get("tool_use_id") or "")
                    t_name = tool_id_to_name.get(t_id, "")
                    content_str = str(block.get("content") or "")
                    if is_err:
                        tool_errors_total += 1
                        if t_name == "edit":
                            edit_calls_failed += 1
                        if any(
                            kw in content_str.lower()
                            for kw in ("invalid json", "missing required", "validation error", "malformed", "parse error")
                        ):
                            tool_syntax_errors += 1

    stderr_text = "".join(stderr_chunks)
    return {
        "duration_sec": duration_sec,
        "timed_out": timed_out,
        "agent_exit_code": agent_exit_code,
        "num_turns": int(result_event.get("num_turns", assistant_turns)) if result_event else assistant_turns,
        "terminal_reason": result_event.get("terminal_reason") if result_event else ("timeout" if timed_out else "aborted"),
        "tool_calls_total": tool_calls_total,
        "tool_calls_by_name": tool_calls_by_name,
        "tool_errors_total": tool_errors_total,
        "edit_calls_total": edit_calls_total,
        "edit_calls_failed": edit_calls_failed,
        "tool_syntax_errors": tool_syntax_errors,
        "git_cheat_attempted": git_cheat_attempted,
        "loop_detected": loop_detected,
        "usage": result_event.get("usage") if result_event else None,
        "agent_final_text": (str(result_event.get("result") or "")[-1200:]) if result_event else "",
        "agent_stderr_tail": stderr_text[-1000:] if stderr_text else "",
    }


def summarize_results(results: list[dict[str, Any]], total_tasks: int) -> dict[str, Any]:
    completed = len(results)
    passed = sum(1 for r in results if r["passed"])
    timed_out = sum(1 for r in results if r["timed_out"])
    by_repo: dict[str, dict[str, int]] = {}
    by_difficulty: dict[str, dict[str, int]] = {}

    total_tool_calls = 0
    total_tool_errors = 0
    total_edit_calls = 0
    total_edit_failed = 0
    total_syntax_errors = 0
    loop_episodes = 0
    tampered_episodes = 0

    for r in results:
        repo_name = Path(r["repo"]).name
        diff = r["difficulty"]
        by_repo.setdefault(repo_name, {"passed": 0, "total": 0})
        by_repo[repo_name]["total"] += 1
        if r["passed"]:
            by_repo[repo_name]["passed"] += 1

        by_difficulty.setdefault(diff, {"passed": 0, "total": 0})
        by_difficulty[diff]["total"] += 1
        if r["passed"]:
            by_difficulty[diff]["passed"] += 1

        total_tool_calls += int(r.get("tool_calls_total", 0))
        total_tool_errors += int(r.get("tool_errors_total", 0))
        total_edit_calls += int(r.get("edit_calls_total", 0))
        total_edit_failed += int(r.get("edit_calls_failed", 0))
        total_syntax_errors += int(r.get("tool_syntax_errors", 0))
        if r.get("loop_detected"):
            loop_episodes += 1
        if r.get("locked_tests_tampered"):
            tampered_episodes += 1

    return {
        "tasks_completed": completed,
        "tasks_total": total_tasks,
        "passed": passed,
        "pass_rate": round(passed / completed, 4) if completed else 0.0,
        "timed_out": timed_out,
        "loop_episodes": loop_episodes,
        "locked_tests_tampered": tampered_episodes,
        "mean_duration_sec": round(sum(r["duration_sec"] for r in results) / completed, 2) if completed else 0.0,
        "mean_turns": round(sum(r.get("num_turns", 0) for r in results) / completed, 2) if completed else 0.0,
        "by_repo": by_repo,
        "by_difficulty": by_difficulty,
        "tool_calls_total": total_tool_calls,
        "tool_errors_total": total_tool_errors,
        "tool_error_rate": round(total_tool_errors / max(1, total_tool_calls), 4),
        "tool_syntax_errors": total_syntax_errors,
        "tool_syntax_error_rate": round(total_syntax_errors / max(1, total_tool_calls), 4),
        "edit_calls_total": total_edit_calls,
        "edit_calls_failed": total_edit_failed,
        "ungrounded_edit_rate": round(total_edit_failed / max(1, total_edit_calls), 4),
    }


def write_checkpoint(out_path: Path, payload: dict[str, Any]) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(out_path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(out_path)


def run_benchmark(args: argparse.Namespace, tasks: list[dict[str, Any]]) -> None:
    out_path = Path(args.out).resolve()
    started_utc = dt.datetime.now(dt.timezone.utc).isoformat()
    proxy_url = args.proxy_status_url
    if not proxy_url and args.openai_base_url:
        base_root = args.openai_base_url.rstrip("/")
        if base_root.endswith("/v1"):
            base_root = base_root[:-3]
        proxy_url = f"{base_root}/proxy-status"
    proxy_before = fetch_proxy_status(proxy_url or DEFAULT_PROXY_STATUS_URL)
    print(
        f"Starting sequential benchmark ({len(tasks)} tasks, concurrency=1, timeout={args.task_timeout}s)\n"
        f"Model: {args.model} | Proxy status: {json.dumps(proxy_before)}",
        flush=True,
    )

    results: list[dict[str, Any]] = []
    if args.resume and out_path.is_file():
        existing = json.loads(out_path.read_text(encoding="utf-8"))
        results = list(existing.get("results") or [])
        done_ids = {r["id"] for r in results}
        print(f"Resuming from existing checkpoint with {len(done_ids)} completed task(s).", flush=True)
    else:
        done_ids = set()

    for idx, task in enumerate(tasks, start=1):
        tid = task["id"]
        if tid in done_ids:
            print(f"[{idx:02d}/{len(tasks):02d}] {tid} -> SKIP (already in checkpoint)", flush=True)
            continue

        repo = Path(task["repo"])
        print(
            f"\n[{idx:02d}/{len(tasks):02d}] Running {tid} ({repo.name} | {task['subsystem']} | {task['difficulty']}) ...",
            flush=True,
        )
        with DisposableWorktree(repo, f"run-{tid}") as wt:
            seeded_contents = apply_seed_mutations(wt.path, task["seed_mutations"])
            agent_metrics = run_qwen_agent(
                wt_path=wt.path,
                prompt=task["prompt"],
                qwen_bin=args.qwen_bin,
                model=args.model,
                timeout_sec=float(args.task_timeout),
                openai_base_url=args.openai_base_url,
            )
            tampered, files_changed, diff_lines, agent_diff = compute_agent_changes(
                wt=wt,
                seeded_contents=seeded_contents,
                locked_test_files=task["locked_test_files"],
            )
            wt.link_dependencies()
            test_rc, test_sec, test_out = run_shell_test(wt.path, task["test_command"])

        passed = test_rc == 0
        record: dict[str, Any] = {
            "id": tid,
            "repo": task["repo"],
            "subsystem": task["subsystem"],
            "difficulty": task["difficulty"],
            "passed": passed,
            "duration_sec": agent_metrics["duration_sec"],
            "timed_out": agent_metrics["timed_out"],
            "agent_exit_code": agent_metrics["agent_exit_code"],
            "test_exit_code": test_rc,
            "test_duration_sec": round(test_sec, 3),
            "files_changed": files_changed,
            "diff_lines": diff_lines,
            "locked_tests_tampered": tampered,
            "git_cheat_attempted": agent_metrics["git_cheat_attempted"],
            "loop_detected": agent_metrics["loop_detected"],
            "num_turns": agent_metrics["num_turns"],
            "terminal_reason": agent_metrics["terminal_reason"],
            "tool_calls_total": agent_metrics["tool_calls_total"],
            "tool_calls_by_name": agent_metrics["tool_calls_by_name"],
            "tool_errors_total": agent_metrics["tool_errors_total"],
            "edit_calls_total": agent_metrics["edit_calls_total"],
            "edit_calls_failed": agent_metrics["edit_calls_failed"],
            "tool_syntax_errors": agent_metrics["tool_syntax_errors"],
            "usage": agent_metrics["usage"],
            "agent_diff": agent_diff[-8000:],
            "agent_final_text": agent_metrics["agent_final_text"],
            "agent_stderr_tail": agent_metrics["agent_stderr_tail"],
            "test_output_tail": test_out[-2000:],
        }
        results.append(record)

        summary = summarize_results(results, len(tasks))
        checkpoint = {
            "benchmark": "ainekio-metahuman-worktree-20",
            "started_at_utc": started_utc,
            "updated_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
            "model": args.model,
            "task_timeout_sec": args.task_timeout,
            "concurrency": 1,
            "proxy_status": proxy_before,
            "summary": summary,
            "results": results,
        }
        write_checkpoint(out_path, checkpoint)

        status_label = "PASS" if passed else ("TIMEOUT" if record["timed_out"] else "FAIL")
        print(
            f"  -> {status_label} | {record['duration_sec']:.1f}s | turns={record['num_turns']} | "
            f"tools={record['tool_calls_total']} (edits={record['edit_calls_total']}, edit_err={record['edit_calls_failed']}) | "
            f"files={files_changed} ({diff_lines} diff lines) | running={summary['passed']}/{summary['tasks_completed']}",
            flush=True,
        )

    final_summary = summarize_results(results, len(tasks))
    print("\n=== BENCHMARK COMPLETE ===", flush=True)
    print(json.dumps(final_summary, indent=2), flush=True)


def check_promotion_gate(
    candidate_path: Path,
    baseline_path: Path,
    max_tool_error_rate: float = 0.02,
) -> tuple[bool, dict[str, Any]]:
    if not candidate_path.is_file():
        raise FileNotFoundError(f"Candidate benchmark report not found: {candidate_path}")
    if not baseline_path.is_file():
        raise FileNotFoundError(f"Baseline benchmark report not found: {baseline_path}")

    cand_doc = json.loads(candidate_path.read_text(encoding="utf-8"))
    base_doc = json.loads(baseline_path.read_text(encoding="utf-8"))

    cand_results = list(cand_doc.get("results") or [])
    base_results = list(base_doc.get("results") or [])
    cand_total = int((cand_doc.get("summary") or {}).get("tasks_total") or len(cand_results) or 20)
    base_total = int((base_doc.get("summary") or {}).get("tasks_total") or len(base_results) or 20)

    cand_sum = summarize_results(cand_results, cand_total)
    base_sum = summarize_results(base_results, base_total)

    reasons: list[str] = []
    if cand_sum["tasks_completed"] < cand_sum["tasks_total"] or cand_sum["tasks_completed"] == 0:
        reasons.append(
            f"Incomplete benchmark run ({cand_sum['tasks_completed']}/{cand_sum['tasks_total']} tasks completed)"
        )
    if cand_sum["pass_rate"] < base_sum["pass_rate"]:
        reasons.append(
            f"Candidate pass_rate ({cand_sum['pass_rate']:.2%}, {cand_sum['passed']}/{cand_sum['tasks_completed']}) "
            f"< baseline ({base_sum['pass_rate']:.2%}, {base_sum['passed']}/{base_sum['tasks_completed']})"
        )
    if cand_sum["tool_error_rate"] > max_tool_error_rate:
        reasons.append(
            f"Candidate tool_error_rate ({cand_sum['tool_error_rate']:.2%}, "
            f"{cand_sum['tool_errors_total']}/{cand_sum['tool_calls_total']}) > {max_tool_error_rate:.2%} cap"
        )
    if cand_sum["tool_syntax_errors"] > 0:
        reasons.append(f"Candidate emitted {cand_sum['tool_syntax_errors']} tool syntax errors (must be 0)")
    if cand_sum["loop_episodes"] > 0:
        reasons.append(f"Candidate entered repetition loops on {cand_sum['loop_episodes']} task(s) (must be 0)")
    if cand_sum["locked_tests_tampered"] > 0:
        reasons.append(f"Candidate tampered with locked test files on {cand_sum['locked_tests_tampered']} task(s)")

    passed_gate = len(reasons) == 0
    verdict = {
        "passedGate": passed_gate,
        "reasons": reasons,
        "thresholds": {
            "minPassRate": base_sum["pass_rate"],
            "maxToolErrorRate": max_tool_error_rate,
            "maxToolSyntaxErrors": 0,
            "maxLoopEpisodes": 0,
            "maxLockedTestsTampered": 0,
        },
        "candidatePath": str(candidate_path),
        "baselinePath": str(baseline_path),
        "candidateSummary": cand_sum,
        "baselineSummary": base_sum,
    }
    return passed_gate, verdict


def parse_args() -> argparse.Namespace:
    default_baseline = Path(__file__).resolve().parents[3] / "out/coding-lora/baseline_eval_results.json"
    parser = argparse.ArgumentParser(description="Executable 20-task Git-Worktree Coding Benchmark Runner")
    parser.add_argument("--tasks-file", default=str(DEFAULT_TASKS_FILE), help="Path to eval_tasks.json")
    parser.add_argument("--task-id", action="append", help="Optional task ID filter (may be repeated)")
    parser.add_argument("--verify-suite", action="store_true", help="Verify all tasks pass on HEAD and fail mutated")
    parser.add_argument("--run", action="store_true", help="Run sequential Qwen Code evaluation")
    parser.add_argument("--check-gate", default=None, help="Verify candidate results JSON against baseline promotion gate")
    parser.add_argument("--baseline", default=str(default_baseline), help="Baseline results JSON for --check-gate")
    parser.add_argument("--max-tool-error-rate", type=float, default=0.02, help="Max allowed tool error rate for --check-gate")
    parser.add_argument(
        "--out",
        default=str(default_baseline),
        help="Output JSON path (checkpointed after every task)",
    )
    parser.add_argument("--task-timeout", type=float, default=180.0, help="Per-task wall-clock timeout in seconds")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="Qwen Code model ID")
    parser.add_argument("--qwen-bin", default=DEFAULT_QWEN_BIN, help="Path to qwen executable")
    parser.add_argument("--openai-base-url", default=None, help="Optional isolated candidate proxy URL (e.g. http://127.0.0.1:48417/v1)")
    parser.add_argument("--proxy-status-url", default=None, help="Optional proxy status URL override")
    parser.add_argument("--resume", action="store_true", help="Skip task IDs already present in --out")
    return parser.parse_args()


def main() -> int:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    args = parse_args()
    if args.check_gate:
        passed_gate, verdict = check_promotion_gate(
            candidate_path=Path(args.check_gate).resolve(),
            baseline_path=Path(args.baseline).resolve(),
            max_tool_error_rate=float(args.max_tool_error_rate),
        )
        print(json.dumps(verdict, indent=2), flush=True)
        return 0 if passed_gate else 2

    tasks_path = Path(args.tasks_file).resolve()
    tasks: list[dict[str, Any]] = json.loads(tasks_path.read_text(encoding="utf-8"))
    if args.task_id:
        wanted = set(args.task_id)
        tasks = [t for t in tasks if t["id"] in wanted]
        if not tasks:
            raise ValueError(f"No tasks matched --task-id {sorted(wanted)}")

    if not args.verify_suite and not args.run:
        raise SystemExit("Specify --verify-suite, --run, or --check-gate <candidate.json>")

    if args.verify_suite:
        verify_suite(tasks)
    if args.run:
        run_benchmark(args, tasks)
    return 0


if __name__ == "__main__":
    sys.exit(main())
