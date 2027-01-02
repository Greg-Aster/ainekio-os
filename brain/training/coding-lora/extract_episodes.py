#!/usr/bin/env python3
"""
Phase 1 (v3): Extract, sanitize, stitch, filter, and translate recent Carbon-only
Antigravity transcripts into canonical 15-tool Qwen Code CLI multi-turn episodes
with loop rejection and failed-turn loss-masking metadata (`_supervise`).

Outputs:
    out/coding-lora/canonical_episodes.jsonl
    out/coding-lora/extraction_summary.json
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import json
import re
import shlex
from collections import Counter
from pathlib import Path
from typing import Any

from scrub_secrets import find_leaks, scrub_text

HOME = str(Path.home())
TARGET_REPOS = {
    "metahuman",
    "Ainekio",
    "ainekio-site",
    "ainekio-engine",
    "Ainekio-robot",
    "ainekio-refiner",
    "ainekio-wake-training",
}
CONTAMINATING_REPOS = {"Merkin", "megameal"}

DEFAULT_SINCE_DATE = "2026-12-01"
DEFAULT_ALLOWED_MODELS = ("gemini-4-carbon-high", "gemini-4-carbon-medium")
MAX_THINKING_CHARS = 8000

DISQUALIFYING_TOOLS = {
    "call_mcp_tool",
    "mcp_blender_execute_blender_code",
    "mcp_blender_look",
    "mcp_blender_record_trajectory_feedback",
    "mcp_blender_get_addon_status",
    "mcp_blender_get_scene_info",
    "generate_image",
    "swarm",
    "swarm_wait",
    "read_board",
    "post_message",
    "run_workflow",
}

DROPPED_INTERNAL_TOOLS = {
    "update_steps",
    "manage_task",
    "manage_subagents",
    "define_subagent",
    "schedule",
    "search_web",
    "list_resources",
    "read_resource",
}

USER_REQUEST_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
CORRECTION_RE = re.compile(
    r"^\s*(no\b|nope\b|stop\b|wait\b|wrong\b|revert\b|undo\b|that broke\b|still broken\b|you broke\b|don't\b|do not\b|why did you\b|not working\b)",
    re.IGNORECASE,
)

ASYNC_START_RE = re.compile(r"Tool is running as a background task with task id:\s*([^\s]+)")
ASYNC_FINISH_RE = re.compile(
    r'Task id "([^"]+)" finished with result:\s*(.*?)(?:\nLog:\s*file://[^\n]+)?\s*(?:</SYSTEM_MESSAGE>|$)',
    re.DOTALL,
)
SUBAGENT_CONV_ID_RE = re.compile(r'"conversationId"\s*:\s*"([0-9a-fA-F-]{32,40})"')
SUBAGENT_REPLY_RE = re.compile(
    r"<SYSTEM_MESSAGE>\s*\[Message\][^\n]*?\bsender=([0-9a-fA-F-]{32,40})\b[^\n]*?\bcontent=(.*?)\s*</SYSTEM_MESSAGE>",
    re.DOTALL,
)
SUBAGENT_PROMPT_RE = re.compile(
    r"<SYSTEM_MESSAGE>\s*\[Message\][^\n]*?\bcontent=(.*?)\s*</SYSTEM_MESSAGE>",
    re.DOTALL,
)

CREATED_COMPLETED_HEADER_RE = re.compile(r"^(?:(?:Created At|Completed At):\s*[^\n]+\n)+")
GEMINI_TRUNCATION_NOTICE_RE = re.compile(
    r"The tool's output was truncated due to being too long\. You can find the full output in a file at file://[^\n]+\n+(?:Here is a preview[^\n]*:\n?)?"
)
ASYNC_ACTION_FOOTER_RE = re.compile(r"\n*YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS:[\s\S]*$")
EXIT_CODE_RE = re.compile(r"Command exited with code (-?\d+)")
PATH_IN_TEXT_RE = re.compile(rf"{re.escape(HOME)}/([A-Za-z0-9._-]+)(?:/([A-Za-z0-9._-]+))?")
SHELL_UNSAFE_META_RE = re.compile(r"[;><`$()\n]")
LEADING_CD_RE = re.compile(r"^\s*cd\s+([^\s&;]+)\s*&&\s*(.+)$")
TRAILING_OR_TRUE_RE = re.compile(r"\s*\|\|\s*(?:true|:)\s*$")
TRAILING_STDERR_NULL_RE = re.compile(r"\s*2>\s*/dev/null\b")
TRAILING_HEAD_RE = re.compile(r"^(.*?)\s*\|\s*head\s+(?:-n\s*(\d+)|-(\d+))\s*$")


def clean_tool_output(raw: str) -> str:
    text = CREATED_COMPLETED_HEADER_RE.sub("", raw or "")
    text = GEMINI_TRUNCATION_NOTICE_RE.sub("[Output truncated]\n", text)
    text = ASYNC_ACTION_FOOTER_RE.sub("", text)
    text = re.sub(r"\n?Task logs are available at:\s*file://[^\n]+", "", text)
    text = re.sub(r"\n?Log:\s*file://[^\n]+", "", text)
    return text.strip()


def classify_path(path_str: str) -> tuple[str | None, str | None]:
    if not path_str or not isinstance(path_str, str):
        return None, None
    norm = path_str.replace("file://", "").strip()
    if norm.startswith("~/"):
        norm = HOME + norm[1:]
    if not norm.startswith(HOME + "/"):
        return None, None
    rel = norm[len(HOME) + 1 :]
    parts = [p for p in rel.split("/") if p]
    if not parts:
        return None, None
    top = parts[0]
    if top == ".gemini":
        return ".gemini", None
    sub = f"{top}/{parts[1]}" if len(parts) > 1 else top
    if top == "metahuman" and len(parts) > 2 and parts[1] in ("brain", "packages", "apps", "docs"):
        sub = f"{top}/{parts[1]}/{parts[2]}"
    elif top == "Ainekio" and len(parts) > 2 and parts[1] in ("Master", "Slave", "experiments"):
        sub = f"{top}/{parts[1]}/{parts[2]}"
    return top, sub


def is_internal_or_noise_path(path_str: str) -> bool:
    norm = (path_str or "").replace("file://", "").strip()
    return (
        "/.gemini/" in norm
        or "/.qwen/" in norm
        or norm.startswith(f"{HOME}/.gemini")
        or "/.system_generated/" in norm
    )


def has_repetitive_thinking(text: str) -> bool:
    if not text:
        return False
    if len(text) > MAX_THINKING_CHARS:
        return True
    if len(text) < 240:
        return False
    seen: dict[str, tuple[int, int]] = {}
    for pos in range(0, len(text) - 80 + 1, 4):
        chunk = text[pos : pos + 80]
        prev = seen.get(chunk)
        if prev is None:
            seen[chunk] = (1, pos)
        elif pos - prev[1] >= 80:
            cnt = prev[0] + 1
            if cnt >= 3:
                return True
            seen[chunk] = (cnt, pos)
    return False


def _resolve_target_path(raw_path: str, cwd: str | None) -> str | None:
    p = raw_path.strip()
    if not p:
        return cwd
    if p.startswith("~/"):
        return HOME + p[1:]
    if p.startswith("/"):
        return p
    if cwd and cwd.startswith("/"):
        if p == ".":
            return cwd
        return str((Path(cwd) / p).resolve())
    return None


def maybe_rewrite_simple_search_cmd(cmd: str) -> tuple[str, dict[str, Any]] | None:
    """
    Rewrite unambiguous single-command `grep`, `rg`, or `find -name` shell calls
    (including `cd <dir> && ... | head -n N`) into Qwen Code's native `grep_search`
    or `glob` tools so the LoRA learns full 15-tool wire parity.
    """
    working = cmd.strip()
    if not working:
        return None

    cwd: str | None = None
    m_cd = LEADING_CD_RE.match(working)
    if m_cd:
        raw_cd = m_cd.group(1).strip("'\"")
        if raw_cd.startswith("~/"):
            raw_cd = HOME + raw_cd[1:]
        if not raw_cd.startswith("/"):
            return None
        cwd = raw_cd.rstrip("/")
        working = m_cd.group(2).strip()

    working = TRAILING_OR_TRUE_RE.sub("", working).strip()
    working = TRAILING_STDERR_NULL_RE.sub("", working).strip()

    head_limit: int | None = None
    m_head = TRAILING_HEAD_RE.match(working)
    if m_head:
        working = m_head.group(1).strip()
        n_str = m_head.group(2) or m_head.group(3)
        if n_str:
            head_limit = max(1, int(n_str))

    # Reject remaining compound commands or pipes
    if SHELL_UNSAFE_META_RE.search(working) or "|" in working or "&&" in working:
        return None

    try:
        tokens = shlex.split(working)
    except ValueError:
        return None
    if not tokens:
        return None

    # 1) ripgrep (`rg`) or GNU `grep`
    if tokens[0] in ("rg", "grep") and len(tokens) >= 2:
        is_grep = tokens[0] == "grep"
        glob_pat: str | None = None
        fixed_strings = False
        positionals: list[str] = []
        supported = True
        i = 1
        while i < len(tokens):
            tok = tokens[i]
            if tok in ("-n", "-r", "-R", "-i", "-E", "-H", "-I", "--line-number", "--with-filename", "--no-heading", "--color=never"):
                i += 1
            elif tok == "-F":
                fixed_strings = True
                i += 1
            elif not is_grep and tok in ("-g", "--glob") and i + 1 < len(tokens):
                glob_pat = tokens[i + 1]
                i += 2
            elif is_grep and tok.startswith("--include="):
                glob_pat = tok.split("=", 1)[1].strip("'\"")
                i += 1
            elif is_grep and tok == "-e" and i + 1 < len(tokens) and not positionals:
                positionals.append(tokens[i + 1])
                i += 2
            elif tok.startswith("-") and len(tok) > 1 and all(ch in "rnRiEHF" for ch in tok[1:]):
                if "F" in tok[1:]:
                    fixed_strings = True
                i += 1
            elif tok.startswith("-"):
                supported = False
                break
            else:
                positionals.append(tok)
                i += 1

        # Only rewrite single-target searches (pattern + optional 1 path)
        if supported and 1 <= len(positionals) <= 2:
            pattern = positionals[0]
            if fixed_strings:
                pattern = re.escape(pattern)
            elif is_grep and ("\\|" in pattern or "\\(" in pattern):
                # Convert basic grep BRE alternation `a\|b` to ERE/ripgrep `a|b`
                pattern = pattern.replace("\\|", "|").replace("\\(", "(").replace("\\)", ")")
            resolved_path = _resolve_target_path(positionals[1], cwd) if len(positionals) == 2 else cwd
            if len(positionals) == 2 and not resolved_path:
                return None
            args: dict[str, Any] = {"pattern": pattern}
            if resolved_path:
                args["path"] = resolved_path
            if glob_pat and not glob_pat.startswith("!"):
                args["glob"] = glob_pat
            if head_limit is not None:
                args["limit"] = head_limit
            return ("grep_search", args)

    # 2) find <dir> [-maxdepth D] [-type f] -name "*.ts"
    if tokens[0] == "find" and len(tokens) >= 3:
        raw_dir = tokens[1]
        base_dir = _resolve_target_path(raw_dir, cwd) if not raw_dir.startswith("-") else cwd
        idx_start = 1 if raw_dir.startswith("-") else 2
        if base_dir:
            name_pat: str | None = None
            supported = True
            i = idx_start
            while i < len(tokens):
                tok = tokens[i]
                if tok in ("-name", "-iname") and i + 1 < len(tokens):
                    if name_pat is not None:
                        supported = False
                        break
                    name_pat = tokens[i + 1]
                    i += 2
                elif tok == "-maxdepth" and i + 1 < len(tokens):
                    i += 2
                elif tok == "-type" and i + 1 < len(tokens) and tokens[i + 1] == "f":
                    i += 2
                else:
                    supported = False
                    break
            if supported and name_pat:
                glob_expr = name_pat if "/" in name_pat else f"**/{name_pat}"
                return ("glob", {"pattern": glob_expr, "path": base_dir})

    return None


def translate_ask_question_args(raw_args: dict[str, Any], redact_stats: Counter[str]) -> dict[str, Any] | None:
    """Translate Antigravity `ask_question` into Qwen CLI `ask_user_question` schema."""
    raw_qs = raw_args.get("questions")
    if not isinstance(raw_qs, list) or not (1 <= len(raw_qs) <= 4):
        return None
    out_qs: list[dict[str, Any]] = []
    for idx, q in enumerate(raw_qs):
        if not isinstance(q, dict):
            return None
        q_text = scrub_text(str(q.get("question") or "").strip(), redact_stats)
        raw_opts = q.get("options")
        if not q_text or not isinstance(raw_opts, list) or not (2 <= len(raw_opts) <= 4):
            return None
        parsed_opts: list[dict[str, Any]] = []
        for opt in raw_opts:
            opt_s = scrub_text(str(opt or "").strip(), redact_stats)
            if not opt_s:
                return None
            rec = False
            if opt_s.lower().startswith("(recommended)"):
                rec = True
                opt_s = opt_s[len("(recommended)") :].strip(" :-–—")
            if ":" in opt_s:
                lbl, desc = opt_s.split(":", 1)
                lbl, desc = lbl.strip(), desc.strip()
            elif "—" in opt_s:
                lbl, desc = opt_s.split("—", 1)
                lbl, desc = lbl.strip(), desc.strip()
            else:
                words = opt_s.split()
                lbl = " ".join(words[:4])
                desc = opt_s
            entry: dict[str, Any] = {
                "label": (lbl or opt_s)[:48],
                "description": (desc or opt_s)[:240],
            }
            if rec:
                entry["recommended"] = True
            parsed_opts.append(entry)
        header = str(q.get("header") or f"Option {idx + 1}")[:12]
        out_qs.append(
            {
                "question": q_text if q_text.endswith("?") else q_text + "?",
                "header": header,
                "options": parsed_opts,
                "multiSelect": bool(q.get("is_multi_select", False)),
            }
        )
    return {"questions": out_qs}


def make_call_id(conv_id: str, step_idx: int, sub_idx: int) -> str:
    digest = hashlib.sha1(f"{conv_id}:{step_idx}:{sub_idx}".encode("utf-8")).hexdigest()[:16]
    return f"call_{digest}"


def collect_async_and_subagent_results(events: list[dict[str, Any]]) -> tuple[dict[str, str], dict[str, str]]:
    """Map background task IDs and subagent conversation IDs to their `<SYSTEM_MESSAGE>` outputs."""
    async_results: dict[str, str] = {}
    subagent_results: dict[str, str] = {}
    for ev in events:
        if ev.get("type") != "SYSTEM_MESSAGE":
            continue
        content = str(ev.get("content") or "")
        for m in ASYNC_FINISH_RE.finditer(content):
            task_id = m.group(1).strip()
            body = clean_tool_output(m.group(2))
            if task_id and body:
                async_results[task_id] = body
        for m_sub in SUBAGENT_REPLY_RE.finditer(content):
            sub_id = m_sub.group(1).strip()
            body = clean_tool_output(m_sub.group(2))
            if sub_id and body and sub_id not in subagent_results:
                subagent_results[sub_id] = body
    return async_results, subagent_results


def strip_subagent_coordination_instructions(prompt: str) -> str:
    lines = prompt.splitlines()
    kept: list[str] = []
    for line in lines:
        low = line.lower()
        if "send_message" in low and ("coordinator" in low or "parent" in low or "recipient" in low):
            continue
        kept.append(line)
    return "\n".join(kept).strip()


def _scan_text_for_repos(text: str, repos_touched: set[str], subsystems_touched: set[str]) -> str | None:
    """Populate `repos_touched`/`subsystems_touched` and return contaminating repo name if found."""
    for m_p in PATH_IN_TEXT_RE.finditer(text):
        seg1, seg2 = m_p.group(1), m_p.group(2)
        repo, sub = classify_path(f"{HOME}/{seg1}" + (f"/{seg2}" if seg2 else ""))
        if repo in CONTAMINATING_REPOS:
            return repo
        if repo:
            repos_touched.add(repo)
        if sub:
            subsystems_touched.add(sub)
    for crepo in CONTAMINATING_REPOS:
        if f"/{crepo}/" in text:
            return crepo
    for trepo in TARGET_REPOS:
        if trepo in text:
            repos_touched.add(trepo)
    return None


def convert_episode(
    conv_id: str,
    ep_idx: int,
    ep_events: list[dict[str, Any]],
    is_subagent: bool,
    async_results: dict[str, str],
    subagent_results: dict[str, str],
    redact_stats: Counter[str],
    since_date: str,
    allowed_models: set[str] | None,
) -> tuple[dict[str, Any] | None, str]:
    # 1) Recency & teacher-model gate across all PLANNER_RESPONSE turns in episode
    planner_evs = [e for e in ep_events if e.get("type") == "PLANNER_RESPONSE"]
    if not planner_evs:
        return None, "too_few_turns"

    ep_dates = [str(e.get("created_at") or "") for e in planner_evs if e.get("created_at")]
    if not ep_dates or max(ep_dates)[:10] < since_date:
        return None, "before_since_date"

    ep_models = {str(e.get("model") or "").strip().lower() for e in planner_evs}
    if allowed_models is not None:
        if not ep_models or any((not m or m not in allowed_models) for m in ep_models):
            return None, f"filtered_model:{sorted(ep_models)[0] if ep_models else 'unknown'}"

    # 2) Extract initial user prompt
    user_prompt = ""
    first_ev = ep_events[0]
    if first_ev.get("type") == "USER_INPUT":
        raw_u = str(first_ev.get("content") or "")
        m = USER_REQUEST_RE.search(raw_u)
        user_prompt = (m.group(1) if m else raw_u).strip()
    elif is_subagent and first_ev.get("type") == "SYSTEM_MESSAGE":
        raw_s = str(first_ev.get("content") or "")
        m = SUBAGENT_PROMPT_RE.search(raw_s)
        if m:
            user_prompt = strip_subagent_coordination_instructions(m.group(1))

    user_prompt = scrub_text(user_prompt, redact_stats)
    if len(user_prompt) < 8:
        return None, "empty_user_prompt"

    low_prompt = user_prompt.lower()
    if (
        "transcript_full.jsonl" in low_prompt
        or "ainekio-coding-lora" in low_prompt
        or "train_coding_loop" in low_prompt
        or "lora_proxy.py" in low_prompt
    ):
        return None, "self_referential_lora_session"

    messages: list[dict[str, Any]] = [{"role": "user", "content": user_prompt}]
    repos_touched: set[str] = set()
    subsystems_touched: set[str] = set()
    files_read_so_far: set[str] = set()
    seen_call_signatures: set[str] = set()
    prev_call_signature: str | None = None

    repo_edit_count = 0
    ungrounded_edit_count = 0
    failed_edit_count = 0
    masked_failed_turns = 0
    cmd_outcomes: list[tuple[str, int]] = []
    assistant_turns = 0
    supervised_turns = 0

    idx = 0
    n_ev = len(ep_events)
    while idx < n_ev:
        ev = ep_events[idx]
        if ev.get("type") != "PLANNER_RESPONSE":
            idx += 1
            continue

        step_index = int(ev.get("step_index") or idx)
        raw_thinking = scrub_text(str(ev.get("thinking") or "").strip(), redact_stats)
        raw_content = scrub_text(str(ev.get("content") or "").strip(), redact_stats)
        raw_tcs = ev.get("tool_calls") or []

        if has_repetitive_thinking(raw_thinking):
            return None, "degenerate_thinking_loop"

        generics: list[str] = []
        probe = idx + 1
        while probe < n_ev and ep_events[probe].get("type") == "GENERIC" and len(generics) < len(raw_tcs):
            generics.append(str(ep_events[probe].get("content") or ""))
            probe += 1

        for tc in raw_tcs:
            if isinstance(tc, dict) and tc.get("name") in DISQUALIFYING_TOOLS:
                return None, f"disqualifying_tool:{tc.get('name')}"

        if (
            is_subagent
            and len(raw_tcs) == 1
            and isinstance(raw_tcs[0], dict)
            and raw_tcs[0].get("name") == "send_message"
        ):
            msg_body = scrub_text(str((raw_tcs[0].get("args") or {}).get("Message") or "").strip(), redact_stats)
            if msg_body:
                messages.append(
                    {
                        "role": "assistant",
                        "reasoning_content": raw_thinking,
                        "content": msg_body,
                        "_supervise": True,
                    }
                )
                assistant_turns += 1
                supervised_turns += 1
                break
            idx = probe
            continue

        if is_subagent and not raw_tcs and "send_message" in raw_content:
            idx = probe
            continue

        translated_calls: list[dict[str, Any]] = []
        translated_tool_msgs: list[dict[str, Any]] = []
        turn_has_ungrounded_edit = False
        turn_has_failed_tool = False
        turn_has_duplicate_call = False

        for tc_i, tc in enumerate(raw_tcs):
            if not isinstance(tc, dict):
                continue
            tname = str(tc.get("name") or "")
            targs = tc.get("args") or {}
            raw_out = generics[tc_i] if tc_i < len(generics) else ""
            cleaned_out = scrub_text(clean_tool_output(raw_out), redact_stats)

            if tname in DROPPED_INTERNAL_TOOLS or tname == "send_message":
                continue

            if tname == "read_file":
                fpath = str(targs.get("Path") or "").strip()
                if not fpath.startswith("/") or is_internal_or_noise_path(fpath):
                    continue
                repo, sub = classify_path(fpath)
                if repo in CONTAMINATING_REPOS:
                    return None, f"contaminating_repo:{repo}"
                if repo:
                    repos_touched.add(repo)
                if sub:
                    subsystems_touched.add(sub)

                if "file not found" in cleaned_out.lower() or "no such file" in cleaned_out.lower():
                    turn_has_failed_tool = True

                q_args: dict[str, Any] = {"file_path": fpath}
                start_line = targs.get("StartLine")
                end_line = targs.get("EndLine")
                if isinstance(start_line, int) and start_line >= 1:
                    offset = start_line - 1
                    limit = (end_line - start_line + 1) if (isinstance(end_line, int) and end_line >= start_line) else 800
                    q_args["offset"] = offset
                    q_args["limit"] = limit
                elif isinstance(end_line, int) and end_line >= 1:
                    q_args["offset"] = 0
                    q_args["limit"] = end_line

                cid = make_call_id(conv_id, step_index, len(translated_calls))
                translated_calls.append({"id": cid, "type": "function", "function": {"name": "read_file", "arguments": q_args}})
                translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": "read_file", "content": cleaned_out})
                files_read_so_far.add(fpath)

            elif tname == "edit_file":
                fpath = str(targs.get("Path") or "").strip()
                if not fpath.startswith("/") or is_internal_or_noise_path(fpath):
                    continue
                repo, sub = classify_path(fpath)
                if repo in CONTAMINATING_REPOS:
                    return None, f"contaminating_repo:{repo}"
                if repo:
                    repos_touched.add(repo)
                if sub:
                    subsystems_touched.add(sub)

                edit_failed = (
                    "could not find" in cleaned_out.lower()
                    or "failed to apply" in cleaned_out.lower()
                    or "no edits applied" in cleaned_out.lower()
                    or "failing edit" in cleaned_out.lower()
                )
                if edit_failed:
                    failed_edit_count += 1
                    turn_has_failed_tool = True

                if fpath not in files_read_so_far:
                    ungrounded_edit_count += 1
                    turn_has_ungrounded_edit = True

                edits_list = targs.get("Edits")
                if isinstance(edits_list, list) and edits_list:
                    for sub_e_i, item in enumerate(edits_list):
                        if not isinstance(item, dict):
                            continue
                        old_s = scrub_text(str(item.get("Target") or ""), redact_stats)
                        new_s = scrub_text(str(item.get("Replacement") or ""), redact_stats)
                        cid = make_call_id(conv_id, step_index, len(translated_calls))
                        translated_calls.append(
                            {
                                "id": cid,
                                "type": "function",
                                "function": {
                                    "name": "edit",
                                    "arguments": {"file_path": fpath, "old_string": old_s, "new_string": new_s},
                                },
                            }
                        )
                        out_msg = cleaned_out if sub_e_i == len(edits_list) - 1 else f"Applied edit {sub_e_i + 1}/{len(edits_list)} in {fpath}."
                        translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": "edit", "content": out_msg})
                        repo_edit_count += 1
                        cmd_outcomes.append(("edit", 1 if edit_failed else 0))
                else:
                    old_s = scrub_text(str(targs.get("Target") or ""), redact_stats)
                    new_s = scrub_text(str(targs.get("Replacement") or ""), redact_stats)
                    cid = make_call_id(conv_id, step_index, len(translated_calls))
                    translated_calls.append(
                        {
                            "id": cid,
                            "type": "function",
                            "function": {
                                "name": "edit",
                                "arguments": {"file_path": fpath, "old_string": old_s, "new_string": new_s},
                            },
                        }
                    )
                    translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": "edit", "content": cleaned_out})
                    repo_edit_count += 1
                    cmd_outcomes.append(("edit", 1 if edit_failed else 0))

            elif tname == "write_file":
                fpath = str(targs.get("Path") or "").strip()
                if not fpath.startswith("/") or is_internal_or_noise_path(fpath) or "ArtifactMetadata" in targs:
                    continue
                repo, sub = classify_path(fpath)
                if repo in CONTAMINATING_REPOS:
                    return None, f"contaminating_repo:{repo}"
                if repo:
                    repos_touched.add(repo)
                if sub:
                    subsystems_touched.add(sub)

                is_overwrite = bool(targs.get("Overwrite")) and "Created file" not in cleaned_out
                if is_overwrite and fpath not in files_read_so_far:
                    ungrounded_edit_count += 1
                    turn_has_ungrounded_edit = True

                w_content = scrub_text(str(targs.get("Content") or ""), redact_stats)
                cid = make_call_id(conv_id, step_index, len(translated_calls))
                translated_calls.append(
                    {
                        "id": cid,
                        "type": "function",
                        "function": {"name": "write_file", "arguments": {"file_path": fpath, "content": w_content}},
                    }
                )
                translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": "write_file", "content": cleaned_out})
                files_read_so_far.add(fpath)
                repo_edit_count += 1
                cmd_outcomes.append(("edit", 0))

            elif tname == "run_command":
                cmd_line = scrub_text(str(targs.get("CommandLine") or "").strip(), redact_stats)
                if not cmd_line or "/.gemini/" in cmd_line or "transcript_full.jsonl" in cmd_line:
                    continue

                contam = _scan_text_for_repos(cmd_line, repos_touched, subsystems_touched)
                if contam:
                    return None, f"contaminating_repo:{contam}"

                m_async = ASYNC_START_RE.search(raw_out)
                if m_async:
                    task_id = m_async.group(1).strip()
                    if task_id in async_results:
                        cleaned_out = scrub_text(async_results[task_id], redact_stats)
                    elif not bool(targs.get("IsDaemon")):
                        continue

                cmd_failed = False
                for m_rc in EXIT_CODE_RE.finditer(cleaned_out):
                    rc_val = int(m_rc.group(1))
                    cmd_outcomes.append(("cmd", rc_val))
                    if rc_val != 0:
                        cmd_failed = True
                if cmd_failed:
                    turn_has_failed_tool = True

                for m_f in re.finditer(rf"({re.escape(HOME)}/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+)", cmd_line):
                    files_read_so_far.add(m_f.group(1))

                rewritten = maybe_rewrite_simple_search_cmd(cmd_line)
                cid = make_call_id(conv_id, step_index, len(translated_calls))
                if rewritten is not None and not cmd_failed:
                    rw_name, rw_args = rewritten
                    translated_calls.append({"id": cid, "type": "function", "function": {"name": rw_name, "arguments": rw_args}})
                    translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": rw_name, "content": cleaned_out})
                else:
                    sh_args: dict[str, Any] = {"command": cmd_line}
                    desc = scrub_text(str(targs.get("toolSummary") or "").strip(), redact_stats)
                    if desc:
                        sh_args["description"] = desc
                    if bool(targs.get("IsDaemon")):
                        sh_args["is_background"] = True
                    translated_calls.append(
                        {"id": cid, "type": "function", "function": {"name": "run_shell_command", "arguments": sh_args}}
                    )
                    translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": "run_shell_command", "content": cleaned_out})

            elif tname == "invoke_subagent":
                sub_type_raw = str(targs.get("TypeName") or "").strip().lower()
                if sub_type_raw == "image-generator":
                    return None, "disqualifying_tool:image-generator"
                sub_prompt = scrub_text(strip_subagent_coordination_instructions(str(targs.get("Prompt") or "")), redact_stats)
                sub_role = scrub_text(str(targs.get("Role") or "Subagent task").strip(), redact_stats)
                if not sub_prompt:
                    continue
                contam = _scan_text_for_repos(sub_prompt, repos_touched, subsystems_touched)
                if contam:
                    return None, f"contaminating_repo:{contam}"
                m_sub_id = SUBAGENT_CONV_ID_RE.search(raw_out)
                if not m_sub_id:
                    continue
                sub_cid = m_sub_id.group(1)
                sub_reply = subagent_results.get(sub_cid)
                if not sub_reply:
                    continue
                sub_reply_scrubbed = scrub_text(sub_reply, redact_stats)
                contam_rep = _scan_text_for_repos(sub_reply_scrubbed, repos_touched, subsystems_touched)
                if contam_rep:
                    return None, f"contaminating_repo:{contam_rep}"
                cid = make_call_id(conv_id, step_index, len(translated_calls))
                agent_args = {
                    "description": " ".join(sub_role.split()[:5]) or "Delegate engineering investigation",
                    "prompt": sub_prompt,
                    "subagent_type": "gemini",
                }
                translated_calls.append({"id": cid, "type": "function", "function": {"name": "agent", "arguments": agent_args}})
                translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": "agent", "content": sub_reply_scrubbed})

            elif tname == "ask_question":
                aq_args = translate_ask_question_args(targs, redact_stats)
                if aq_args is None or not cleaned_out:
                    continue
                cid = make_call_id(conv_id, step_index, len(translated_calls))
                translated_calls.append({"id": cid, "type": "function", "function": {"name": "ask_user_question", "arguments": aq_args}})
                translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": "ask_user_question", "content": cleaned_out})

            elif tname == "exit_plan_mode":
                plan_txt = scrub_text(str(targs.get("plan") or raw_content or "").strip(), redact_stats)
                if not plan_txt:
                    continue
                cid = make_call_id(conv_id, step_index, len(translated_calls))
                translated_calls.append({"id": cid, "type": "function", "function": {"name": "exit_plan_mode", "arguments": {"plan": plan_txt}}})
                translated_tool_msgs.append({"role": "tool", "tool_call_id": cid, "name": "exit_plan_mode", "content": cleaned_out or "Plan approved."})

        if raw_tcs and not translated_calls:
            idx = probe
            continue

        if not translated_calls and (
            "waiting for it to finish" in raw_content.lower()
            or "launched the command and will wait" in raw_content.lower()
            or not raw_content
        ):
            idx = probe
            continue

        # Loop detection & duplicate-call masking
        if translated_calls:
            sig = json.dumps(
                [(c["function"]["name"], c["function"]["arguments"]) for c in translated_calls],
                sort_keys=True,
                ensure_ascii=False,
            )
            if sig == prev_call_signature:
                return None, "consecutive_duplicate_tool_loop"
            if sig in seen_call_signatures:
                turn_has_duplicate_call = True
            seen_call_signatures.add(sig)
            prev_call_signature = sig
        else:
            prev_call_signature = None

        should_supervise = not (turn_has_ungrounded_edit or turn_has_failed_tool or turn_has_duplicate_call)
        if not should_supervise:
            masked_failed_turns += 1

        asst_msg: dict[str, Any] = {
            "role": "assistant",
            "reasoning_content": raw_thinking,
            "content": raw_content if not translated_calls else "",
            "_grounded": not turn_has_ungrounded_edit,
            "_supervise": should_supervise,
        }
        if translated_calls:
            asst_msg["tool_calls"] = translated_calls

        messages.append(asst_msg)
        messages.extend(translated_tool_msgs)
        assistant_turns += 1
        if should_supervise:
            supervised_turns += 1
        idx = probe

    in_domain_repos = sorted(r for r in repos_touched if r in TARGET_REPOS)
    if not in_domain_repos:
        return None, "not_target_repo"
    if any(r in CONTAMINATING_REPOS for r in repos_touched):
        return None, "contaminating_repo_mixed"
    if supervised_turns < 2:
        return None, "too_few_supervised_turns"

    total_tool_calls = sum(len(m.get("tool_calls") or []) for m in messages if m["role"] == "assistant")
    if total_tool_calls == 0:
        return None, "no_tool_calls"

    last_edit_pos = -1
    for pos_i, (kind, _rc) in enumerate(cmd_outcomes):
        if kind == "edit":
            last_edit_pos = pos_i

    verified_pass = False
    if last_edit_pos >= 0:
        if cmd_outcomes[last_edit_pos][1] != 0:
            return None, "unresolved_failed_final_edit"
        post_cmds = [rc for kind, rc in cmd_outcomes[last_edit_pos + 1 :] if kind == "cmd"]
        if post_cmds:
            if post_cmds[-1] != 0:
                return None, "unresolved_failing_command_after_edit"
            verified_pass = True

    if total_tool_calls > 45 and not verified_pass:
        return None, "excessive_unverified_wandering"

    state = 0
    for kind, rc in cmd_outcomes:
        if state == 0 and rc != 0:
            state = 1
        elif state == 1 and kind == "edit" and rc == 0:
            state = 2
        elif state == 2 and kind == "cmd" and rc == 0:
            state = 3
            break
    has_error_recovery = state == 3

    episode_record = {
        "episode_id": f"{conv_id}__ep{ep_idx:02d}",
        "conv_id": conv_id,
        "is_subagent": is_subagent,
        "teacher_models": sorted(ep_models),
        "latest_turn_at": max(ep_dates),
        "primary_repo": "metahuman" if "metahuman" in in_domain_repos else in_domain_repos[0],
        "repos": in_domain_repos,
        "subsystems": sorted(subsystems_touched),
        "assistant_turns": assistant_turns,
        "supervised_turns": supervised_turns,
        "masked_failed_turns": masked_failed_turns,
        "tool_calls": total_tool_calls,
        "repo_edit_count": repo_edit_count,
        "ungrounded_edit_count": ungrounded_edit_count,
        "failed_edit_count": failed_edit_count,
        "verified_pass": verified_pass,
        "has_error_recovery": has_error_recovery,
        "messages": messages,
    }
    return episode_record, "kept"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out-dir",
        default=str(Path(__file__).resolve().parents[3] / "out/coding-lora"),
        help="Directory for canonical_episodes.jsonl and extraction_summary.json",
    )
    parser.add_argument(
        "--since-date",
        default=DEFAULT_SINCE_DATE,
        help="ISO date cutoff YYYY-MM-DD (default: 2026-12-01 to omit legacy architecture)",
    )
    parser.add_argument(
        "--allowed-models",
        default=",".join(DEFAULT_ALLOWED_MODELS),
        help="Comma-separated allowed teacher model IDs, or 'all' (default: gemini-4-carbon-high,gemini-4-carbon-medium)",
    )
    args = parser.parse_args()

    allowed_models: set[str] | None = (
        None
        if args.allowed_models.strip().lower() == "all"
        else {m.strip().lower() for m in args.allowed_models.split(",") if m.strip()}
    )

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    episodes_path = out_dir / "canonical_episodes.jsonl"
    summary_path = out_dir / "extraction_summary.json"

    patterns = [
        f"{HOME}/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl",
        f"{HOME}/.gemini/antigravity/brain/*/.system_generated/logs/transcript_full.jsonl",
    ]
    files: list[str] = []
    seen_convs: set[str] = set()
    for pat in patterns:
        for p in sorted(glob.glob(pat)):
            cid = Path(p).parts[-4]
            if cid not in seen_convs:
                seen_convs.add(cid)
                files.append(p)

    status_counts: Counter[str] = Counter()
    redact_stats: Counter[str] = Counter()
    tool_dist: Counter[str] = Counter()
    repo_dist: Counter[str] = Counter()
    model_dist: Counter[str] = Counter()
    kept_episodes: list[dict[str, Any]] = []

    for filepath in files:
        conv_id = Path(filepath).parts[-4]
        raw_text = Path(filepath).read_text(encoding="utf-8", errors="replace")
        events: list[dict[str, Any]] = []
        for line in raw_text.splitlines():
            s = line.strip()
            if not s:
                continue
            try:
                events.append(json.loads(s))
            except json.JSONDecodeError:
                continue
        if not events:
            continue

        is_subagent = not any(e.get("type") == "USER_INPUT" for e in events)
        async_results, subagent_results = collect_async_and_subagent_results(events)

        raw_episodes: list[list[dict[str, Any]]] = []
        cur: list[dict[str, Any]] = []
        for ev in events:
            if ev.get("type") == "USER_INPUT":
                if cur and any(x.get("type") == "PLANNER_RESPONSE" for x in cur):
                    raw_episodes.append(cur)
                    cur = []
            cur.append(ev)
        if cur and any(x.get("type") == "PLANNER_RESPONSE" for x in cur):
            raw_episodes.append(cur)

        for ep_i, ep_evs in enumerate(raw_episodes):
            if ep_i + 1 < len(raw_episodes):
                nxt = raw_episodes[ep_i + 1][0]
                if nxt.get("type") == "USER_INPUT":
                    raw_n = str(nxt.get("content") or "")
                    m_req = USER_REQUEST_RE.search(raw_n)
                    n_txt = m_req.group(1) if m_req else raw_n
                    if CORRECTION_RE.search(n_txt):
                        status_counts["rejected_by_next_user_turn"] += 1
                        continue

            ep_rec, reason = convert_episode(
                conv_id=conv_id,
                ep_idx=ep_i,
                ep_events=ep_evs,
                is_subagent=is_subagent,
                async_results=async_results,
                subagent_results=subagent_results,
                redact_stats=redact_stats,
                since_date=args.since_date,
                allowed_models=allowed_models,
            )
            status_counts[reason] += 1
            if ep_rec is not None:
                kept_episodes.append(ep_rec)
                repo_dist[ep_rec["primary_repo"]] += 1
                for tm in ep_rec["teacher_models"]:
                    model_dist[tm] += 1
                for m in ep_rec["messages"]:
                    if m["role"] == "assistant":
                        for tc in m.get("tool_calls") or []:
                            tool_dist[tc["function"]["name"]] += 1

    with episodes_path.open("w", encoding="utf-8") as out_f:
        for rec in kept_episodes:
            serialized = json.dumps(rec, ensure_ascii=False)
            leaks = find_leaks(serialized)
            if leaks:
                raise RuntimeError(f"Secret leak survived in {rec['episode_id']}: {leaks}")
            out_f.write(serialized + "\n")

    summary = {
        "version": 3,
        "since_date": args.since_date,
        "allowed_models": sorted(allowed_models) if allowed_models is not None else "all",
        "transcript_files_scanned": len(files),
        "kept_episodes": len(kept_episodes),
        "kept_conversations": len({e["conv_id"] for e in kept_episodes}),
        "kept_assistant_turns": sum(e["assistant_turns"] for e in kept_episodes),
        "kept_supervised_turns": sum(e["supervised_turns"] for e in kept_episodes),
        "masked_failed_or_duplicate_turns": sum(e["masked_failed_turns"] for e in kept_episodes),
        "kept_tool_calls": sum(e["tool_calls"] for e in kept_episodes),
        "kept_code_edit_episodes": sum(1 for e in kept_episodes if e["repo_edit_count"] > 0),
        "kept_verified_pass_episodes": sum(1 for e in kept_episodes if e["verified_pass"]),
        "kept_error_recovery_episodes": sum(1 for e in kept_episodes if e["has_error_recovery"]),
        "teacher_model_distribution": dict(model_dist.most_common()),
        "primary_repo_distribution": dict(repo_dist.most_common()),
        "translated_tool_distribution": dict(tool_dist.most_common()),
        "filter_status_counts": dict(status_counts.most_common()),
        "redactions_applied": dict(redact_stats.most_common()),
    }
    summary_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
