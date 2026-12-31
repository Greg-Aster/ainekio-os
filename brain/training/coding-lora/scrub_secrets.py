#!/usr/bin/env python3
"""
Deterministic secret scrubber and fail-closed verification gate for coding-agent
trajectory datasets before local storage or RunPod upload.

Usage:
    python3 scrub_secrets.py --verify-jsonl path/to/dataset.jsonl
"""

from __future__ import annotations

import argparse
import re
import sys
from collections import Counter
from pathlib import Path

# Ordered from most specific to more general so specific prefixes win.
REDACTION_RULES: list[tuple[str, re.Pattern[str], str]] = [
    (
        "private_key_block",
        re.compile(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
        ),
        "<REDACTED_PRIVATE_KEY>",
    ),
    (
        "google_api_key",
        re.compile(r"AIzaSy[0-9A-Za-z_-]{33}"),
        "<REDACTED_GOOGLE_API_KEY>",
    ),
    (
        "anthropic_api_key",
        re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b"),
        "<REDACTED_ANTHROPIC_KEY>",
    ),
    (
        "qwencloud_or_openai_sk_key",
        re.compile(r"\bsk-(?:sp-)?[A-Za-z0-9._-]{20,}\b"),
        "<REDACTED_SK_API_KEY>",
    ),
    (
        "runpod_api_key",
        re.compile(r"\brpa_[A-Za-z0-9]{20,}\b"),
        "<REDACTED_RUNPOD_KEY>",
    ),
    (
        "huggingface_token",
        re.compile(r"\bhf_[A-Za-z0-9]{20,}\b"),
        "<REDACTED_HF_TOKEN>",
    ),
    (
        "github_token",
        re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{25,})\b"),
        "<REDACTED_GITHUB_TOKEN>",
    ),
    (
        "jwt_token",
        re.compile(r"\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b"),
        "<REDACTED_JWT_TOKEN>",
    ),
]

URL_TOKEN_RE = re.compile(
    r"([?&](?:token|api_key|apikey|access_token|secret)=)([A-Za-z0-9._~-]{24,})"
)

ENV_ASSIGN_RE = re.compile(
    r"\b((?:[A-Z0-9_]*?(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|CLIENT_SECRET|RUNPOD_KEY|PRIVATE_KEY|OPERATOR_PASSWORD))\s*=\s*)(['\"]?)([A-Za-z0-9._/+=-]{20,})\2"
)

# Strict detector patterns used by the post-scrub fail-closed gate.
STRICT_LEAK_DETECTORS: list[tuple[str, re.Pattern[str]]] = [
    (name, pattern) for name, pattern, _ in REDACTION_RULES
]


def scrub_text(text: str, stats: Counter[str] | None = None) -> str:
    """Return text with all recognized credentials deterministically redacted."""
    if not text:
        return text

    out = text
    for name, pattern, placeholder in REDACTION_RULES:
        out, n = pattern.subn(placeholder, out)
        if n and stats is not None:
            stats[name] += n

    def _replace_url_tok(match: re.Match[str]) -> str:
        val = match.group(2)
        if val.startswith("<REDACTED"):
            return match.group(0)
        if stats is not None:
            stats["url_query_token"] += 1
        return f"{match.group(1)}<REDACTED_URL_TOKEN>"

    out = URL_TOKEN_RE.sub(_replace_url_tok, out)

    def _replace_env_val(match: re.Match[str]) -> str:
        prefix, quote, val = match.group(1), match.group(2), match.group(3)
        if val.startswith("<REDACTED") or val.upper() == val and "_" in val:
            return match.group(0)
        if stats is not None:
            stats["env_secret_assignment"] += 1
        return f"{prefix}{quote}<REDACTED_ENV_SECRET>{quote}"

    out = ENV_ASSIGN_RE.sub(_replace_env_val, out)
    return out


def find_leaks(text: str) -> dict[str, int]:
    """Scan text for any surviving raw secret patterns. Must return {} on clean data."""
    leaks: dict[str, int] = {}
    for name, pattern in STRICT_LEAK_DETECTORS:
        matches = pattern.findall(text)
        if matches:
            leaks[name] = len(matches)
    return leaks


def verify_file_clean(path: Path) -> None:
    """Fail-closed check: raises ValueError if any raw secret pattern appears in path."""
    leaks_total: Counter[str] = Counter()
    failing_lines: list[int] = []
    with path.open("r", encoding="utf-8") as f:
        for line_no, line in enumerate(f, start=1):
            leaks = find_leaks(line)
            if leaks:
                for k, v in leaks.items():
                    leaks_total[k] += v
                if len(failing_lines) < 10:
                    failing_lines.append(line_no)
    if leaks_total:
        raise ValueError(
            f"SECRET LEAK GATE FAILED on {path}: {dict(leaks_total)} at lines {failing_lines}"
        )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-jsonl", required=True, nargs="+", help="Files to verify clean")
    args = parser.parse_args()

    for raw_p in args.verify_jsonl:
        p = Path(raw_p).resolve()
        verify_file_clean(p)
        print(f"[scrub_secrets] CLEAN: {p}")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"[scrub_secrets] ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
