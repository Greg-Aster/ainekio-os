#!/usr/bin/env python3
"""
Inspect local Antigravity (and supplementary Codex) transcripts to size and profile
a coding-agent trajectory distillation corpus for Qwen4-35B-A3B LoRA training.

Usage:
    python3 inspect_transcripts.py [--json-out scan_report.json]
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

HOME = str(Path.home())

KNOWN_REPOS = [
    "metahuman",
    "Ainekio",
    "ainekio-engine",
    "ainekio-refiner",
    "Ainekio-robot",
    "ainekio-site",
    "ainekio-wake-training",
]

PATH_ARG_KEYS = ("Path", "DirectoryPath", "SearchDirectory", "SearchPath", "Cwd", "TargetFile", "AbsolutePath")

SECRET_PATTERNS = [
    ("google_api_key", re.compile(r"AIzaSy[0-9A-Za-z_-]{33}")),
    ("openai_or_sk_key", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")),
    ("runpod_key", re.compile(r"\brpa_[A-Za-z0-9]{20,}\b")),
    ("hf_token", re.compile(r"\bhf_[A-Za-z0-9]{20,}\b")),
    ("github_pat", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b")),
]

EXIT_CODE_RE = re.compile(r"Command exited with code (\d+)")
PATH_IN_CMD_RE = re.compile(r"/home/greggles/([A-Za-z0-9._-]+)(?:/([A-Za-z0-9._-]+))?")

USER_REQUEST_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
CORRECTION_RE = re.compile(
    r"^\s*(no\b|nope\b|stop\b|wait\b|wrong\b|revert\b|undo\b|that broke\b|still broken\b|you broke\b|don't\b|do not\b|why did you\b|not working\b)",
    re.IGNORECASE,
)


def classify_repo_and_subsystem(path_str: str) -> tuple[str | None, str | None]:
    """Return (repo_name, subsystem) for paths under /home/greggles."""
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
        return ".gemini_artifact_or_cfg", None
    if top in KNOWN_REPOS:
        sub = f"{top}/{parts[1]}" if len(parts) > 1 else top
        if top == "metahuman" and len(parts) > 2 and parts[1] in ("brain", "packages", "apps", "docs"):
            sub = f"{top}/{parts[1]}/{parts[2]}"
        elif top == "Ainekio" and len(parts) > 2 and parts[1] in ("Master", "Slave", "experiments"):
            sub = f"{top}/{parts[1]}/{parts[2]}"
        return top, sub
    return f"other:{top}", None


def percentile(sorted_vals: list[int | float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, int(round((p / 100.0) * (len(sorted_vals) - 1)))))
    return float(sorted_vals[idx])


def extract_paths_from_tool_call(name: str, args: dict[str, Any]) -> list[str]:
    paths: list[str] = []
    if not isinstance(args, dict):
        return paths
    for k in PATH_ARG_KEYS:
        val = args.get(k)
        if isinstance(val, str):
            paths.append(val)
    if name == "run_command":
        cmd = args.get("CommandLine", "")
        if isinstance(cmd, str):
            for m in PATH_IN_CMD_RE.finditer(cmd):
                seg1, seg2 = m.group(1), m.group(2)
                paths.append(f"{HOME}/{seg1}" + (f"/{seg2}" if seg2 else ""))
            # Also detect relative hints for main repos
            for repo in KNOWN_REPOS:
                if repo in cmd and not any(repo in p for p in paths):
                    paths.append(f"{HOME}/{repo}")
    return paths


def scan_antigravity_transcripts() -> dict[str, Any]:
    patterns = [
        f"{HOME}/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl",
        f"{HOME}/.gemini/antigravity/brain/*/.system_generated/logs/transcript_full.jsonl",
    ]
    files: list[str] = []
    seen_convs: set[str] = set()
    for pat in patterns:
        for p in sorted(glob.glob(pat)):
            conv_id = Path(p).parts[-4]
            if conv_id not in seen_convs:
                seen_convs.add(conv_id)
                files.append(p)

    total_bytes = sum(os.path.getsize(p) for p in files)
    event_counts: Counter[str] = Counter()
    teacher_models: Counter[str] = Counter()
    tool_counts: Counter[str] = Counter()
    repo_conv_counts: Counter[str] = Counter()
    repo_edit_counts: Counter[str] = Counter()
    subsystem_touch_counts: Counter[str] = Counter()
    subsystem_edit_counts: Counter[str] = Counter()
    edited_ext_counts: Counter[str] = Counter()
    secret_hits: Counter[str] = Counter()
    secret_convs: set[str] = set()

    timestamps: list[str] = []
    planner_input_tokens: list[int] = []
    planner_output_tokens: list[int] = []
    thinking_turns = 0
    non_thinking_turns = 0
    total_output_tokens = 0

    top_level_convs = 0
    subagent_or_system_convs = 0

    # Episode-level metrics (1 episode = 1 user request turn -> assistant tool loop, or 1 subagent task)
    total_episodes = 0
    target_repo_episodes = 0          # Touches metahuman or Ainekio* repos
    code_edit_episodes = 0            # Edits real repo files (non-.gemini)
    grounded_edit_episodes = 0        # Reads/searches before editing real repo files
    verified_edit_episodes = 0        # Grounded edit + run_command with final exit code 0
    error_recovery_episodes = 0       # Command failure -> edit -> command success within episode
    friction_followed_episodes = 0    # Next user prompt looks like "no / revert / wrong / stop"
    clean_candidate_episodes = 0      # Target repo + (verified edit OR clean read/cmd investigation) + no immediate friction
    target_repo_assistant_turns = 0
    code_edit_assistant_turns = 0

    episode_est_tokens_raw: list[int] = []
    episode_est_tokens_compacted: list[int] = []
    episode_assistant_turns: list[int] = []
    code_episode_est_tokens_raw: list[int] = []
    code_episode_est_tokens_compacted: list[int] = []

    monthly_convs: Counter[str] = Counter()

    for filepath in files:
        conv_id = Path(filepath).parts[-4]
        events: list[dict[str, Any]] = []
        raw_blob = Path(filepath).read_text(encoding="utf-8", errors="replace")
        for sec_name, sec_re in SECRET_PATTERNS:
            matches = sec_re.findall(raw_blob)
            if matches:
                secret_hits[sec_name] += len(matches)
                secret_convs.add(conv_id)
        for line in raw_blob.splitlines():
            s = line.strip()
            if not s:
                continue
            try:
                events.append(json.loads(s))
            except json.JSONDecodeError:
                event_counts["JSON_ERROR"] += 1

        if not events:
            continue

        first_created = next((e.get("created_at") for e in events if e.get("created_at")), None)
        if isinstance(first_created, str) and len(first_created) >= 7:
            monthly_convs[first_created[:7]] += 1

        has_explicit_user = any(e.get("type") == "USER_INPUT" for e in events)
        if has_explicit_user:
            top_level_convs += 1
        else:
            subagent_or_system_convs += 1

        conv_repos: set[str] = set()

        # Segment into episodes at USER_INPUT boundaries (or single episode if subagent)
        episodes: list[list[dict[str, Any]]] = []
        current_ep: list[dict[str, Any]] = []
        for ev in events:
            ev_type = ev.get("type", "UNKNOWN")
            event_counts[ev_type] += 1
            ts = ev.get("created_at")
            if isinstance(ts, str):
                timestamps.append(ts)

            if ev_type == "USER_INPUT":
                if current_ep and any(x.get("type") == "PLANNER_RESPONSE" for x in current_ep):
                    episodes.append(current_ep)
                    current_ep = []
            current_ep.append(ev)
        if current_ep and any(x.get("type") == "PLANNER_RESPONSE" for x in current_ep):
            episodes.append(current_ep)

        for ep_idx, ep in enumerate(episodes):
            total_episodes += 1
            next_user_text = ""
            if ep_idx + 1 < len(episodes):
                first_next = episodes[ep_idx + 1][0]
                if first_next.get("type") == "USER_INPUT":
                    raw_next = str(first_next.get("content") or "")
                    m_req = USER_REQUEST_RE.search(raw_next)
                    next_user_text = m_req.group(1) if m_req else raw_next
            has_friction = bool(CORRECTION_RE.search(next_user_text))
            if has_friction:
                friction_followed_episodes += 1

            ep_repos: set[str] = set()
            saw_read_or_search = False
            saw_repo_edit = False
            saw_grounded_edit = False
            cmd_outcomes: list[tuple[str, int]] = []  # ("cmd", rc) or ("edit", 0)

            raw_chars = 0
            compacted_chars = 0
            asst_turns = 0

            for ev in ep:
                ev_type = ev.get("type")
                content = str(ev.get("content") or "")

                if ev_type in ("USER_INPUT", "SYSTEM_MESSAGE"):
                    raw_chars += len(content)
                    compacted_chars += min(len(content), 4000)

                elif ev_type == "GENERIC":
                    raw_chars += len(content)
                    # Tool outputs can be compacted to <= 2400 chars for older turns during training
                    compacted_chars += min(len(content), 2400)
                    for m in EXIT_CODE_RE.finditer(content):
                        cmd_outcomes.append(("cmd", int(m.group(1))))

                elif ev_type == "PLANNER_RESPONSE":
                    asst_turns += 1
                    model_name = str(ev.get("model") or "unknown")
                    teacher_models[model_name] += 1

                    in_tok = ev.get("input_tokens")
                    out_tok = ev.get("output_tokens")
                    if isinstance(in_tok, int) and in_tok > 0:
                        planner_input_tokens.append(in_tok)
                    if isinstance(out_tok, int) and out_tok > 0:
                        planner_output_tokens.append(out_tok)
                        total_output_tokens += out_tok

                    thinking = str(ev.get("thinking") or "")
                    if thinking.strip():
                        thinking_turns += 1
                    else:
                        non_thinking_turns += 1

                    tcs = ev.get("tool_calls") or []
                    tc_str = json.dumps(tcs, ensure_ascii=False) if tcs else ""
                    turn_chars = len(thinking) + len(content) + len(tc_str)
                    raw_chars += turn_chars
                    compacted_chars += turn_chars

                    if isinstance(tcs, list):
                        for tc in tcs:
                            if not isinstance(tc, dict):
                                continue
                            tname = str(tc.get("name") or "unknown")
                            targs = tc.get("args") or {}
                            tool_counts[tname] += 1

                            if tname in ("read_file", "grep_search", "find_by_name", "list_dir", "view_file", "view_code_item"):
                                saw_read_or_search = True
                            elif tname == "run_command":
                                cmd_str = str(targs.get("CommandLine") or "")
                                if any(w in cmd_str for w in ("rg ", "grep ", "cat ", "sed ", "git diff", "git log", "git status", "ls ")):
                                    saw_read_or_search = True

                            for p in extract_paths_from_tool_call(tname, targs):
                                repo, sub = classify_repo_and_subsystem(p)
                                if repo:
                                    conv_repos.add(repo)
                                    ep_repos.add(repo)
                                if sub:
                                    subsystem_touch_counts[sub] += 1

                                if tname in ("edit_file", "write_file", "replace_file_content", "multi_replace_file_content"):
                                    if repo and repo != ".gemini_artifact_or_cfg":
                                        saw_repo_edit = True
                                        if saw_read_or_search:
                                            saw_grounded_edit = True
                                        cmd_outcomes.append(("edit", 0))
                                        repo_edit_counts[repo] += 1
                                        if sub:
                                            subsystem_edit_counts[sub] += 1
                                        ext = Path(p).suffix.lower() or "<no_ext>"
                                        edited_ext_counts[ext] += 1

            # Approx 3.8 chars/token for code + JSON + English mixed transcripts
            est_raw_tok = int(raw_chars / 3.8)
            est_comp_tok = int(compacted_chars / 3.8)
            episode_est_tokens_raw.append(est_raw_tok)
            episode_est_tokens_compacted.append(est_comp_tok)
            episode_assistant_turns.append(asst_turns)

            touches_target = any(r in KNOWN_REPOS for r in ep_repos)
            if touches_target:
                target_repo_episodes += 1
                target_repo_assistant_turns += asst_turns

            if saw_repo_edit:
                code_edit_episodes += 1
                if touches_target:
                    code_edit_assistant_turns += asst_turns
                code_episode_est_tokens_raw.append(est_raw_tok)
                code_episode_est_tokens_compacted.append(est_comp_tok)
            if saw_grounded_edit:
                grounded_edit_episodes += 1

            # Check verification (command exit 0 after final edit) & error recovery (fail -> edit -> pass)
            last_edit_idx = -1
            for idx_o, (kind, _rc) in enumerate(cmd_outcomes):
                if kind == "edit":
                    last_edit_idx = idx_o
            verified_after_edit = False
            if saw_grounded_edit and last_edit_idx >= 0:
                post_cmds = [rc for kind, rc in cmd_outcomes[last_edit_idx + 1 :] if kind == "cmd"]
                if post_cmds and post_cmds[-1] == 0:
                    verified_after_edit = True
                    verified_edit_episodes += 1

            # Error recovery: command rc != 0 -> edit -> command rc == 0
            state = 0
            for kind, rc in cmd_outcomes:
                if state == 0 and kind == "cmd" and rc != 0:
                    state = 1
                elif state == 1 and kind == "edit":
                    state = 2
                elif state == 2 and kind == "cmd" and rc == 0:
                    state = 3
                    break
            if state == 3:
                error_recovery_episodes += 1

            if touches_target and not has_friction and (verified_after_edit or (saw_grounded_edit and asst_turns >= 2)):
                clean_candidate_episodes += 1

        if not conv_repos:
            repo_conv_counts["<no_local_path_detected>"] += 1
        else:
            for r in conv_repos:
                repo_conv_counts[r] += 1

    timestamps.sort()
    planner_input_tokens.sort()
    planner_output_tokens.sort()
    episode_est_tokens_raw.sort()
    episode_est_tokens_compacted.sort()
    code_episode_est_tokens_raw.sort()
    code_episode_est_tokens_compacted.sort()
    episode_assistant_turns.sort()

    def bucket_counts(vals: list[int]) -> dict[str, int]:
        return {
            "<=4k": sum(1 for v in vals if v <= 4096),
            "4k-8k": sum(1 for v in vals if 4096 < v <= 8192),
            "8k-16k": sum(1 for v in vals if 8192 < v <= 16384),
            "16k-24k": sum(1 for v in vals if 16384 < v <= 24576),
            "24k-32k": sum(1 for v in vals if 24576 < v <= 32768),
            ">32k": sum(1 for v in vals if v > 32768),
        }

    # Supplementary Codex check
    codex_files = sorted(glob.glob(f"{HOME}/.codex/sessions/**/*.jsonl", recursive=True))
    codex_bytes = sum(os.path.getsize(p) for p in codex_files)

    return {
        "corpus": {
            "antigravity_transcript_files": len(files),
            "antigravity_total_mb": round(total_bytes / (1024 * 1024), 2),
            "top_level_user_conversations": top_level_convs,
            "subagent_single_task_conversations": subagent_or_system_convs,
            "date_range_utc": [timestamps[0] if timestamps else None, timestamps[-1] if timestamps else None],
            "conversations_by_month": dict(sorted(monthly_convs.items())),
            "supplementary_codex_session_files": len(codex_files),
            "supplementary_codex_total_mb": round(codex_bytes / (1024 * 1024), 2),
        },
        "events_and_teachers": {
            "event_counts": dict(event_counts.most_common()),
            "teacher_models": dict(teacher_models.most_common()),
            "thinking_turns": thinking_turns,
            "non_thinking_turns": non_thinking_turns,
            "total_assistant_output_tokens_logged": total_output_tokens,
            "planner_input_tokens_percentiles": {
                "p50": int(percentile(planner_input_tokens, 50)),
                "p75": int(percentile(planner_input_tokens, 75)),
                "p90": int(percentile(planner_input_tokens, 90)),
                "p95": int(percentile(planner_input_tokens, 95)),
                "max": planner_input_tokens[-1] if planner_input_tokens else 0,
            },
        },
        "tools_and_edits": {
            "tool_call_counts": dict(tool_counts.most_common()),
            "edited_file_extensions_excluding_gemini": dict(edited_ext_counts.most_common(20)),
        },
        "repos_and_subsystems": {
            "conversations_touching_repo": dict(repo_conv_counts.most_common(20)),
            "file_edits_by_repo": dict(repo_edit_counts.most_common(20)),
            "top_touched_subsystems": dict(subsystem_touch_counts.most_common(20)),
            "top_edited_subsystems": dict(subsystem_edit_counts.most_common(20)),
        },
        "episodes_and_quality": {
            "total_task_episodes": total_episodes,
            "target_repo_episodes": target_repo_episodes,
            "code_edit_episodes": code_edit_episodes,
            "grounded_read_then_edit_episodes": grounded_edit_episodes,
            "verified_edit_then_cmd_pass_episodes": verified_edit_episodes,
            "error_recovery_fail_edit_pass_episodes": error_recovery_episodes,
            "followed_by_user_correction_episodes": friction_followed_episodes,
            "high_confidence_clean_edit_episodes": clean_candidate_episodes,
            "target_repo_assistant_turns": target_repo_assistant_turns,
            "target_repo_code_edit_assistant_turns": code_edit_assistant_turns,
            "assistant_turns_per_episode": {
                "p50": int(percentile(episode_assistant_turns, 50)),
                "p75": int(percentile(episode_assistant_turns, 75)),
                "p90": int(percentile(episode_assistant_turns, 90)),
                "max": episode_assistant_turns[-1] if episode_assistant_turns else 0,
            },
        },
        "context_length_budget": {
            "all_episodes_raw_tokens_buckets": bucket_counts(episode_est_tokens_raw),
            "all_episodes_compacted_tokens_buckets": bucket_counts(episode_est_tokens_compacted),
            "code_edit_episodes_raw_tokens_p50_p75_p90_max": [
                int(percentile(code_episode_est_tokens_raw, 50)),
                int(percentile(code_episode_est_tokens_raw, 75)),
                int(percentile(code_episode_est_tokens_raw, 90)),
                code_episode_est_tokens_raw[-1] if code_episode_est_tokens_raw else 0,
            ],
            "code_edit_episodes_compacted_tokens_buckets": bucket_counts(code_episode_est_tokens_compacted),
        },
        "security_hygiene": {
            "conversations_with_secret_matches": len(secret_convs),
            "secret_pattern_matches": dict(secret_hits.most_common()),
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json-out", default=None, help="Optional path to save JSON report")
    args = parser.parse_args()

    report = scan_antigravity_transcripts()
    formatted = json.dumps(report, indent=2)
    print(formatted)
    if args.json_out:
        out_path = Path(args.json_out).resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(formatted + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
