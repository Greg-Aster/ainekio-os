#!/usr/bin/env python3
"""
Phase 2 (v3): Pack canonical Qwen Code v0.30.0 15-tool episodes into non-overlapping
<= 65,536-token (configurable up to 131,072) windows using the native Qwen4-35B-A3B
tokenizer, mask intermediate failed/duplicate assistant turns (`_supervise = False` -> `labels = -100`),
enforce conversation-level 90/10 train/eval split, validate BPE prefix & EOS parity,
and emit coding-loop-{development,evaluation}.jsonl + coding-loop.manifest.json.

Run with `/home/greggles/metahuman/venv/bin/python`:
    ./venv/bin/python brain/training/coding-lora/build_windows.py
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
import hashlib
import json
import os
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from scrub_secrets import verify_file_clean

DEFAULT_TOKENIZER_DIR = (
    f"{Path(__file__).resolve().parents[3]}/profiles/Ainekio/out/adapters/"
    "2026-12-10/2026-12-10T23-19-55-328Z/adapter"
)
DEFAULT_BASE_MODEL = "unsloth/Qwen4-35B-A3B"
DEFAULT_SCHEMA_PATH = str(Path(__file__).resolve().parents[3] / "out/coding-lora/qwen_wire_schema.json")
EXIT_CODE_RE = re.compile(r"Command exited with code (\d+)")


def _load_fast_tokenizer_dir(tok_dir: Path) -> Any:
    from transformers import PreTrainedTokenizerFast

    cfg = json.loads((tok_dir / "tokenizer_config.json").read_text(encoding="utf-8"))
    tok = PreTrainedTokenizerFast(
        tokenizer_file=str(tok_dir / "tokenizer.json"),
        eos_token=cfg.get("eos_token", "<|im_end|>"),
        pad_token=cfg.get("pad_token", "<|endoftext|>"),
        bos_token=cfg.get("bos_token"),
    )
    tok.chat_template = (tok_dir / "chat_template.jinja").read_text(encoding="utf-8")
    return tok


def load_qwen4_tokenizer(tokenizer_dir: Path) -> Any:
    if (tokenizer_dir / "tokenizer.json").is_file() and (tokenizer_dir / "chat_template.jinja").is_file():
        return _load_fast_tokenizer_dir(tokenizer_dir)

    from huggingface_hub import hf_hub_download

    try:
        compat_tok = hf_hub_download(DEFAULT_BASE_MODEL, "tokenizer-compat/tokenizer.json", local_files_only=True)
        compat_dir = Path(compat_tok).parent
        if (compat_dir / "chat_template.jinja").is_file():
            return _load_fast_tokenizer_dir(compat_dir)
    except Exception:
        pass

    from transformers import AutoTokenizer

    return AutoTokenizer.from_pretrained(DEFAULT_BASE_MODEL, local_files_only=True, trust_remote_code=True)


def build_portable_system_prompt(raw_system: str) -> str:
    """Strip workspace-ephemeral `.qwen/memories` & non-interactive single-turn trailer."""
    text = raw_system
    if "\n---\n\n--- Context from:" in text:
        text = text.split("\n---\n\n--- Context from:", 1)[0]
    elif "\n---\n\n# auto memory" in text:
        text = text.split("\n---\n\n# auto memory", 1)[0]
    text = text.replace(
        "You are Qwen Code, a non-interactive CLI agent",
        "You are Qwen Code, an interactive CLI agent",
    )
    text = re.sub(
        r"\n*Interaction mode reminder: This is a non-interactive, single-turn run[^\n]*",
        "",
        text,
    )
    return text.strip()


def normalize_args_for_minja_parity(args: dict[str, Any]) -> dict[str, Any]:
    normalized: dict[str, Any] = {}
    for k, v in args.items():
        if isinstance(v, bool):
            normalized[k] = "true" if v else "false"
        else:
            normalized[k] = v
    return normalized


def clean_message_for_export(msg: dict[str, Any], enable_thinking: bool) -> dict[str, Any]:
    out: dict[str, Any] = {"role": msg["role"]}
    if msg["role"] in ("system", "user"):
        out["content"] = str(msg.get("content") or "")
    elif msg["role"] == "tool":
        out["tool_call_id"] = str(msg["tool_call_id"])
        if "name" in msg:
            out["name"] = str(msg["name"])
        out["content"] = str(msg.get("content") or "")
    elif msg["role"] == "assistant":
        out["reasoning_content"] = str(msg.get("reasoning_content") or "") if enable_thinking else ""
        out["content"] = str(msg.get("content") or "")
        if msg.get("tool_calls"):
            new_calls = []
            for tc in msg["tool_calls"]:
                fn = tc["function"]
                new_calls.append(
                    {
                        "id": str(tc["id"]),
                        "type": "function",
                        "function": {
                            "name": str(fn["name"]),
                            "arguments": normalize_args_for_minja_parity(dict(fn.get("arguments") or {})),
                        },
                    }
                )
            out["tool_calls"] = new_calls
    return out


def compact_tool_content(
    content: str,
    pinned_snippets: list[str],
    max_chars: int = 3400,
) -> str:
    """Compact bulky tool outputs while preserving any snippets needed by upcoming `edit` calls."""
    if len(content) <= max_chars:
        return content

    # Check if any upcoming edit's old_string lives inside this output
    for snip in pinned_snippets:
        if snip and len(snip) >= 16:
            pos = content.find(snip)
            if pos >= 0:
                pad = max(400, (max_chars - len(snip) - 600) // 2)
                start = max(0, pos - pad)
                end = min(len(content), pos + len(snip) + pad)
                head = content[:450] + "\n...[truncated]...\n" if start > 450 else content[:start]
                tail = "\n...[truncated]...\n" + content[-350:] if end < len(content) - 350 else content[end:]
                return head + content[start:end] + tail

    head_len = int(max_chars * 0.55)
    tail_len = max_chars - head_len - 40
    return content[:head_len] + "\n...[truncated middle output]...\n" + content[-tail_len:]


def group_into_turns(messages: list[dict[str, Any]]) -> tuple[str, list[tuple[dict[str, Any], list[dict[str, Any]]]]]:
    """Return `(user_prompt, [(assistant_msg, [tool_msgs...]), ...])`."""
    user_prompt = str(messages[0].get("content") or "")
    turns: list[tuple[dict[str, Any], list[dict[str, Any]]]] = []
    i = 1
    n = len(messages)
    while i < n:
        m = messages[i]
        if m["role"] == "assistant":
            t_msgs: list[dict[str, Any]] = []
            j = i + 1
            while j < n and messages[j]["role"] == "tool":
                t_msgs.append(messages[j])
                j += 1
            turns.append((m, t_msgs))
            i = j
        else:
            i += 1
    return user_prompt, turns


def build_working_state_user_prompt(
    original_prompt: str,
    prior_turns: list[tuple[dict[str, Any], list[dict[str, Any]]]],
    needed_edit_files: dict[str, list[str]],
    prior_file_reads: dict[str, str],
) -> str:
    if not prior_turns:
        return original_prompt

    read_paths: list[str] = []
    edited_paths: list[str] = []
    last_cmd: str | None = None
    last_rc: str | None = None

    for asst, t_msgs in prior_turns:
        t_by_id = {tm["tool_call_id"]: tm for tm in t_msgs}
        for tc in asst.get("tool_calls") or []:
            fn = tc["function"]
            fname = fn["name"]
            fargs = fn.get("arguments") or {}
            fp = fargs.get("file_path")
            if fname == "read_file" and isinstance(fp, str) and fp not in read_paths:
                read_paths.append(fp)
            elif fname in ("edit", "write_file") and isinstance(fp, str) and fp not in edited_paths:
                edited_paths.append(fp)
            elif fname == "run_shell_command":
                last_cmd = str(fargs.get("command") or "")[:160]
                tout = str((t_by_id.get(tc["id"]) or {}).get("content") or "")
                m = EXIT_CODE_RE.search(tout)
                last_rc = m.group(1) if m else "unknown"

    lines = [original_prompt, "", "<working_state>"]
    if read_paths:
        lines.append("Files already inspected: " + ", ".join(read_paths[-14:]))
    if edited_paths:
        lines.append("Files already modified: " + ", ".join(edited_paths[-12:]))
    if last_cmd:
        lines.append(f"Last shell command: `{last_cmd}` (exit_code={last_rc})")

    # Pin prior read excerpts for files edited in the active window that aren't re-read in the window
    pinned_blocks = 0
    for fpath, old_strings in needed_edit_files.items():
        if fpath in prior_file_reads and pinned_blocks < 3:
            excerpt = compact_tool_content(prior_file_reads[fpath], old_strings, max_chars=2400)
            lines.append(f"\n[Pinned excerpt from earlier read_file of {fpath}]:\n{excerpt}")
            pinned_blocks += 1

    lines.append("</working_state>")
    return "\n".join(lines)


def validate_and_count_row(tokenizer: Any, row: dict[str, Any], max_seq_len: int) -> tuple[int, int]:
    """
    Exact replica of `train_tool_loop.py` multi-turn chat template & BPE boundary check.
    Returns `(total_tokens, supervised_tokens)`.
    """
    tools = row["tools"]
    messages = row["messages"]
    enable_thinking = bool(row.get("enableThinking", True))
    supervised_assistant_ordinals = set(row["supervisedAssistantOrdinals"])

    full_text = tokenizer.apply_chat_template(
        messages,
        tools=tools,
        tokenize=False,
        add_generation_prompt=False,
        enable_thinking=enable_thinking,
    )
    if "\nTrue\n</parameter>" in full_text or "\nFalse\n</parameter>" in full_text:
        raise ValueError(f"{row['id']}: non-JSON boolean in rendered template")

    full_ids = tokenizer(full_text, add_special_tokens=False)["input_ids"]
    if len(full_ids) > max_seq_len:
        raise ValueError(f"{row['id']}: token count {len(full_ids)} exceeds {max_seq_len}")

    sup_tokens = 0
    asst_ord = 0
    for idx, msg in enumerate(messages):
        if msg.get("role") != "assistant":
            continue
        is_sup = asst_ord in supervised_assistant_ordinals
        asst_ord += 1
        if not is_sup:
            continue

        prefix_text = tokenizer.apply_chat_template(
            messages[:idx],
            tools=tools,
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=enable_thinking,
        )
        upto_text = tokenizer.apply_chat_template(
            messages[: idx + 1],
            tools=tools,
            tokenize=False,
            add_generation_prompt=False,
            enable_thinking=enable_thinking,
        )
        if not full_text.startswith(upto_text) or not upto_text.startswith(prefix_text):
            raise ValueError(f"{row['id']} msg {idx}: chat template prefix boundary mismatch")
        prefix_ids = tokenizer(prefix_text, add_special_tokens=False)["input_ids"]
        upto_ids = tokenizer(upto_text, add_special_tokens=False)["input_ids"]
        if full_ids[: len(prefix_ids)] != prefix_ids or full_ids[: len(upto_ids)] != upto_ids:
            raise ValueError(f"{row['id']} msg {idx}: BPE boundary drift")
        span_len = len(upto_ids) - len(prefix_ids)
        if span_len <= 0:
            raise ValueError(f"{row['id']} msg {idx}: zero supervised tokens")
        if tokenizer.eos_token_id not in full_ids[len(prefix_ids) : len(upto_ids)]:
            raise ValueError(f"{row['id']} msg {idx}: missing EOS token")
        sup_tokens += span_len

    if sup_tokens == 0:
        raise ValueError(f"{row['id']}: zero supervised tokens in window")
    return len(full_ids), sup_tokens


_VAL_WORKER_TOK: Any = None
_VAL_WORKER_MAX_SEQ: int = 65536


def _init_val_worker(tok_dir_str: str, max_seq_len: int) -> None:
    global _VAL_WORKER_TOK, _VAL_WORKER_MAX_SEQ
    _VAL_WORKER_TOK = load_qwen4_tokenizer(Path(tok_dir_str))
    _VAL_WORKER_MAX_SEQ = max_seq_len


def _val_worker_run(item: tuple[int, str, dict[str, Any]]) -> tuple[int, str, dict[str, Any] | None, str | None]:
    priority, split, row = item
    try:
        tok_count, sup_tok_count = validate_and_count_row(_VAL_WORKER_TOK, row, _VAL_WORKER_MAX_SEQ)
        row["tokenCount"] = tok_count
        row["supervisedTokens"] = sup_tok_count
        return (priority, split, row, None)
    except Exception as exc:
        return (priority, split, None, f"{row['id']}: {exc}")


def canonical_sha256(rows: list[dict[str, Any]]) -> str:
    payload = json.dumps(rows, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--episodes", default=str(Path(__file__).resolve().parents[3] / "out/coding-lora/canonical_episodes.jsonl"))
    parser.add_argument("--schema", default=DEFAULT_SCHEMA_PATH)
    parser.add_argument("--tokenizer-dir", default=DEFAULT_TOKENIZER_DIR)
    parser.add_argument("--out-dir", default=str(Path(__file__).resolve().parents[3] / "out/coding-lora"))
    parser.add_argument("--max-seq-len", type=int, default=65536)
    parser.add_argument("--max-turns-per-window", type=int, default=64)
    parser.add_argument("--max-tool-chars", type=int, default=12000)
    parser.add_argument("--max-dev-windows", type=int, default=800)
    args = parser.parse_args()

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    schema = json.loads(Path(args.schema).read_text(encoding="utf-8"))
    tools = schema["tools"]
    if len(tools) != 15:
        raise ValueError(f"Expected 15-tool Qwen Code wire schema, got {len(tools)} tools from {args.schema}")
    system_prompt = build_portable_system_prompt(schema["system_messages"][0]["content"])
    tokenizer = load_qwen4_tokenizer(Path(args.tokenizer_dir))

    episodes = [
        json.loads(line)
        for line in Path(args.episodes).read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]

    # Deterministic size-balanced ~90/10 split at CONVERSATION level (zero conversation leakage)
    convs_by_repo: dict[str, list[str]] = defaultdict(list)
    ep_count_by_conv: Counter[str] = Counter()
    seen_conv: set[str] = set()
    for ep in episodes:
        cid = ep["conv_id"]
        ep_count_by_conv[cid] += 1
        if cid not in seen_conv:
            seen_conv.add(cid)
            bucket = "metahuman" if ep["primary_repo"] == "metahuman" else "ainekio"
            convs_by_repo[bucket].append(cid)

    eval_convs: set[str] = set()
    for bucket, cids in convs_by_repo.items():
        total_bucket_eps = sum(ep_count_by_conv[c] for c in cids)
        target_eval_eps = max(1, int(round(0.10 * total_bucket_eps)))
        max_single_conv_eps = max(2, int(round(0.25 * total_bucket_eps)))
        # Sort by episode count descending (deterministic SHA-256 tie-break) and greedily fill ~10% eval budget
        cids_ranked = sorted(
            cids,
            key=lambda c: (-ep_count_by_conv[c], hashlib.sha256(c.encode("utf-8")).hexdigest()),
        )
        acc_eps = 0
        for cid in cids_ranked:
            c_eps = ep_count_by_conv[cid]
            if c_eps > max_single_conv_eps:
                continue
            if acc_eps + c_eps <= target_eval_eps or acc_eps == 0:
                eval_convs.add(cid)
                acc_eps += c_eps
                if acc_eps >= target_eval_eps:
                    break

    # Pre-measure base tokens (system + tools) via tokenize=False so transformers v4 & v5 both count token IDs
    base_probe_text = tokenizer.apply_chat_template(
        [{"role": "system", "content": system_prompt}, {"role": "user", "content": "hi"}],
        tools=tools,
        tokenize=False,
        add_generation_prompt=False,
        enable_thinking=True,
    )
    base_overhead_tokens = len(tokenizer(base_probe_text, add_special_tokens=False)["input_ids"])
    print(f"[build_windows] Base system + {len(tools)} tools token overhead: {base_overhead_tokens}", flush=True)
    soft_budget = args.max_seq_len - 1536

    unvalidated_items: list[tuple[int, str, dict[str, Any]]] = []
    skipped_oversized = 0
    validation_errors = 0

    for ep in episodes:
        split = "evaluation" if ep["conv_id"] in eval_convs else "development"
        user_prompt, turns = group_into_turns(ep["messages"])
        if not turns:
            continue

        # Precompute latest read_file output before each turn index
        prior_reads_at: list[dict[str, str]] = []
        running_reads: dict[str, str] = {}
        for asst, t_msgs in turns:
            prior_reads_at.append(dict(running_reads))
            t_by_id = {tm["tool_call_id"]: tm for tm in t_msgs}
            for tc in asst.get("tool_calls") or []:
                if tc["function"]["name"] == "read_file":
                    fp = (tc["function"].get("arguments") or {}).get("file_path")
                    tout = (t_by_id.get(tc["id"]) or {}).get("content")
                    if isinstance(fp, str) and isinstance(tout, str) and tout:
                        running_reads[fp] = tout

        start_k = 0
        win_idx = 0
        n_turns = len(turns)
        while start_k < n_turns:
            # Determine up to max_turns_per_window turns starting at start_k
            max_end = min(n_turns, start_k + args.max_turns_per_window)

            # Collect edit old_strings in [start_k, max_end) to preserve in compacted reads
            upcoming_edits_by_file: dict[str, list[str]] = defaultdict(list)
            in_window_reads: set[str] = set()
            for probe_k in range(start_k, max_end):
                p_asst, _ = turns[probe_k]
                for tc in p_asst.get("tool_calls") or []:
                    fn = tc["function"]
                    fargs = fn.get("arguments") or {}
                    fp = fargs.get("file_path")
                    if fn["name"] == "read_file" and isinstance(fp, str):
                        in_window_reads.add(fp)
                    elif fn["name"] == "edit" and isinstance(fp, str):
                        old_s = fargs.get("old_string")
                        if isinstance(old_s, str) and old_s:
                            upcoming_edits_by_file[fp].append(old_s)

            pinned_needed = {
                fp: snips for fp, snips in upcoming_edits_by_file.items() if fp not in in_window_reads
            }
            ws_user_prompt = build_working_state_user_prompt(
                original_prompt=user_prompt,
                prior_turns=turns[:start_k],
                needed_edit_files=pinned_needed,
                prior_file_reads=prior_reads_at[start_k],
            )

            # Decide thinking mode for this window
            any_reasoning = any(
                bool(str(turns[k][0].get("reasoning_content") or "").strip())
                for k in range(start_k, max_end)
            )
            # Deterministic 80% thinking / 20% non-thinking when reasoning exists
            h_val = int(hashlib.md5(f"{ep['episode_id']}:{start_k}".encode("utf-8")).hexdigest()[:4], 16)
            enable_thinking = bool(any_reasoning and (h_val % 5 != 0))

            assembled_msgs: list[dict[str, Any]] = [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": ws_user_prompt},
            ]
            running_est_tokens = (
                base_overhead_tokens
                + len(tokenizer(ws_user_prompt, add_special_tokens=False)["input_ids"])
                + 24
            )
            sup_ordinals: list[int] = []
            masked_turns = 0
            end_k = start_k
            win_has_edit = False
            win_has_shell = False
            win_has_underrepresented_tool = False

            for cur_k in range(start_k, max_end):
                asst_m, tool_ms = turns[cur_k]
                clean_asst = clean_message_for_export(asst_m, enable_thinking=enable_thinking)
                clean_tools: list[dict[str, Any]] = []
                all_snips = [s for slist in upcoming_edits_by_file.values() for s in slist]
                for tm in tool_ms:
                    tm_copy = dict(tm)
                    tm_copy["content"] = compact_tool_content(
                        str(tm.get("content") or ""),
                        pinned_snippets=all_snips,
                        max_chars=args.max_tool_chars,
                    )
                    clean_tools.append(clean_message_for_export(tm_copy, enable_thinking=enable_thinking))

                turn_blob = (
                    clean_asst.get("reasoning_content", "")
                    + clean_asst.get("content", "")
                    + json.dumps(clean_asst.get("tool_calls") or [], ensure_ascii=False)
                    + "".join(t["content"] for t in clean_tools)
                )
                turn_tok_est = len(tokenizer(turn_blob, add_special_tokens=False)["input_ids"]) + 48 * (1 + len(clean_tools))
                if running_est_tokens + turn_tok_est > soft_budget:
                    break
                running_est_tokens += turn_tok_est

                ord_idx = cur_k - start_k
                if bool(asst_m.get("_supervise", asst_m.get("_grounded", True))):
                    sup_ordinals.append(ord_idx)
                else:
                    masked_turns += 1
                for tc in clean_asst.get("tool_calls") or []:
                    fn_name = tc["function"]["name"]
                    if fn_name in ("edit", "write_file"):
                        win_has_edit = True
                    elif fn_name == "run_shell_command":
                        win_has_shell = True
                    if fn_name in ("agent", "ask_user_question", "grep_search", "glob", "exit_plan_mode"):
                        win_has_underrepresented_tool = True

                assembled_msgs = assembled_msgs + [clean_asst] + clean_tools
                end_k = cur_k + 1

            if end_k == start_k:
                skipped_oversized += 1
                start_k += 1
                continue

            if not sup_ordinals:
                start_k = end_k
                continue

            scenario = (
                "error_recovery_edit_verify"
                if (ep["has_error_recovery"] and win_has_edit)
                else "verified_code_edit"
                if (ep["verified_pass"] and win_has_edit)
                else "grounded_code_edit"
                if win_has_edit
                else "repo_investigation_and_verify"
                if win_has_shell
                else "repo_search_and_read"
            )

            teacher_label = "+".join(ep.get("teacher_models") or []) or str(ep.get("teacher_model") or "unknown")
            row: dict[str, Any] = {
                "id": f"{ep['episode_id']}__w{win_idx:02d}",
                "convId": ep["conv_id"],
                "split": split,
                "primaryRepo": ep["primary_repo"],
                "teacherModel": teacher_label,
                "scenario": scenario,
                "enableThinking": enable_thinking,
                "supervisedAssistantOrdinals": sup_ordinals,
                "maskedAssistantTurns": masked_turns,
                "tools": tools,
                "messages": assembled_msgs,
            }

            # Priority score: clean verified edits first, error-recovery with masked failures second,
            # plus bonus for 15-tool breadth (`agent`, `ask_user_question`, `grep_search`, `glob`).
            priority = (
                (450 if scenario == "verified_code_edit" else 0)
                + (350 if scenario == "error_recovery_edit_verify" else 0)
                + (220 if scenario == "grounded_code_edit" else 0)
                + (90 if scenario == "repo_investigation_and_verify" else 20)
                + (120 if win_has_underrepresented_tool else 0)
                + min(80, len(sup_ordinals) * 4)
            )
            unvalidated_items.append((priority, split, row))

            win_idx += 1
            # Zero overlap between windows so no turn is memorized multiple times
            start_k = end_k

    workers = min(12, max(1, (os.cpu_count() or 4) - 1))
    print(f"[build_windows] Validating BPE boundaries across {len(unvalidated_items)} windows using {workers} workers...", flush=True)
    candidate_dev_windows: list[tuple[int, dict[str, Any]]] = []
    eval_windows: list[dict[str, Any]] = []
    with ProcessPoolExecutor(
        max_workers=workers,
        initializer=_init_val_worker,
        initargs=(str(args.tokenizer_dir), int(args.max_seq_len)),
    ) as pool:
        for priority, split, validated_row, err in pool.map(_val_worker_run, unvalidated_items, chunksize=8):
            if err is not None or validated_row is None:
                validation_errors += 1
                if validation_errors <= 5:
                    print(f"[build_windows] WARN validation skip {err}", flush=True)
                continue
            if split == "evaluation":
                eval_windows.append(validated_row)
            else:
                candidate_dev_windows.append((priority, validated_row))

    # Select top development windows up to max_dev_windows (deterministic tie-break)
    candidate_dev_windows.sort(
        key=lambda item: (-item[0], hashlib.md5(item[1]["id"].encode("utf-8")).hexdigest())
    )
    dev_windows = [item[1] for item in candidate_dev_windows[: args.max_dev_windows]]
    dev_windows.sort(key=lambda r: r["id"])
    eval_windows.sort(key=lambda r: r["id"])
    # Cap eval to <= 450 stratified high-signal windows so evaluation runs fast
    if len(eval_windows) > 400:
        eval_scored = sorted(
            eval_windows,
            key=lambda r: (
                0 if "edit" in r["scenario"] else 1,
                hashlib.md5(r["id"].encode("utf-8")).hexdigest(),
            ),
        )
        eval_windows = sorted(eval_scored[:400], key=lambda r: r["id"])

    # Verify zero conversation overlap between splits
    dev_convs = {r["convId"] for r in dev_windows}
    ev_convs = {r["convId"] for r in eval_windows}
    assert dev_convs.isdisjoint(ev_convs), "FATAL: Conversation leakage between dev and eval!"

    dev_path = out_dir / "coding-loop-development.jsonl"
    eval_path = out_dir / "coding-loop-evaluation.jsonl"
    manifest_path = out_dir / "coding-loop.manifest.json"

    dev_path.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in dev_windows) + "\n",
        encoding="utf-8",
    )
    eval_path.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in eval_windows) + "\n",
        encoding="utf-8",
    )

    # Mandatory fail-closed secret verification gate on final JSONL files!
    verify_file_clean(dev_path)
    verify_file_clean(eval_path)

    dev_scenarios = Counter(r["scenario"] for r in dev_windows)
    eval_scenarios = Counter(r["scenario"] for r in eval_windows)
    dev_repos = Counter(r["primaryRepo"] for r in dev_windows)
    eval_repos = Counter(r["primaryRepo"] for r in eval_windows)
    dev_teachers = Counter(r.get("teacherModel", "unknown") for r in dev_windows)
    dev_sup_tools: Counter[str] = Counter()
    for r in dev_windows:
        sup_set = set(r["supervisedAssistantOrdinals"])
        a_ord = 0
        for m in r["messages"]:
            if m.get("role") != "assistant":
                continue
            if a_ord in sup_set:
                for tc in m.get("tool_calls") or []:
                    dev_sup_tools[tc["function"]["name"]] += 1
            a_ord += 1

    manifest = {
        "version": 3,
        "owner": "ainekio-coding-lora",
        "specialist": "qwen-code-cli-v0.30.0",
        "baseModel": "unsloth/Qwen4-35B-A3B",
        "maxSeqLen": args.max_seq_len,
        "windowOverlap": 0,
        "failedTurnLossMasking": True,
        "tools": [t["function"]["name"] for t in tools],
        "developmentCount": len(dev_windows),
        "developmentConversations": len(dev_convs),
        "developmentSupervisedTurns": sum(len(r["supervisedAssistantOrdinals"]) for r in dev_windows),
        "developmentMaskedFailedTurns": sum(int(r.get("maskedAssistantTurns", 0)) for r in dev_windows),
        "developmentSupervisedTokens": sum(r["supervisedTokens"] for r in dev_windows),
        "developmentAvgTokens": round(sum(r["tokenCount"] for r in dev_windows) / max(1, len(dev_windows)), 1),
        "developmentMaxTokens": max((r["tokenCount"] for r in dev_windows), default=0),
        "developmentTeacherModels": dict(dev_teachers.most_common()),
        "developmentSupervisedTools": dict(dev_sup_tools.most_common()),
        "developmentThinkingSplit": {
            "thinkingEnabled": sum(1 for r in dev_windows if r["enableThinking"]),
            "thinkingDisabled": sum(1 for r in dev_windows if not r["enableThinking"]),
        },
        "developmentByScenario": dict(dev_scenarios.most_common()),
        "developmentByRepo": dict(dev_repos.most_common()),
        "evaluationCount": len(eval_windows),
        "evaluationConversations": len(ev_convs),
        "evaluationSupervisedTurns": sum(len(r["supervisedAssistantOrdinals"]) for r in eval_windows),
        "evaluationMaskedFailedTurns": sum(int(r.get("maskedAssistantTurns", 0)) for r in eval_windows),
        "evaluationSupervisedTokens": sum(r["supervisedTokens"] for r in eval_windows),
        "evaluationThinkingSplit": {
            "thinkingEnabled": sum(1 for r in eval_windows if r["enableThinking"]),
            "thinkingDisabled": sum(1 for r in eval_windows if not r["enableThinking"]),
        },
        "evaluationByScenario": dict(eval_scenarios.most_common()),
        "evaluationByRepo": dict(eval_repos.most_common()),
        "skippedOversizedSingleTurns": skipped_oversized,
        "validationErrorsSkipped": validation_errors,
        "secretScanClean": True,
        "zeroConversationOverlapVerified": True,
        "developmentDigest": canonical_sha256(dev_windows),
        "evaluationDigest": canonical_sha256(eval_windows),
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
