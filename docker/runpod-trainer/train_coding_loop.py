#!/usr/bin/env python3
"""
Phase 3 & Phase 4: Multi-turn Qwen4-35B-A3B coding-agent LoRA trainer and validator.

Adapted from `/home/greggles/metahuman/brain/training/environment-action-selector/train_tool_loop.py`
with support for:
- Qwen Code CLI v0.30.0 15-tool wire contract (`qwen_wire_schema.json`)
- Selective clean-turn supervision (`supervisedAssistantOrdinals`, masking failed turns via `labels = -100`)
- 65,536-token (configurable up to 131,072) non-overlapping context windows
- MoE-safe `alpha = r` (`r=32, alpha=32`) and `3e-5` learning rate defaults
- CPU-only `--validate-only` mode (no GPU/Unsloth required locally)
- Held-out evaluation loss (`--eval-data`) with `load_best_model_at_end=True` on RunPod
- GGUF-safe 2D LoRA target modules (`QWEN4_GGUF_LORA_TARGET_MODULES`) for `llama-server --lora-scaled`
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
import gc
import hashlib
import json
import os
import time
from pathlib import Path
from typing import Any

os.environ.setdefault("UNSLOTH_COMPILE_DISABLE", "1")
os.environ.setdefault("UNSLOTH_CE_LOSS_N_CHUNKS", "32")
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

QWEN4_GGUF_LORA_TARGET_MODULES = [
    "q_proj",
    "k_proj",
    "v_proj",
    "o_proj",
    "out_proj",
    "gate_proj",
    "up_proj",
    "down_proj",
    "key_proj",
    "value_proj",
    "input_mix_weight_up",
]


def is_qwen4_model(base_model: str) -> bool:
    return "qwen4" in base_model.lower()


def load_fast_local_tokenizer(tok_dir: Path) -> Any:
    """Fast local offline loader via PreTrainedTokenizerFast (no trust_remote_code prompt)."""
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


def _hf_download_with_expired_token_fallback(repo_id: str, filename: str, local_only: bool) -> str:
    from huggingface_hub import hf_hub_download

    try:
        return hf_hub_download(repo_id, filename, local_files_only=local_only)
    except Exception as exc:
        if not local_only and ("OAuth token has expired" in str(exc) or "401" in str(exc)):
            return hf_hub_download(repo_id, filename, local_files_only=False, token=False)
        raise


def load_native_tokenizer(base_model: str, tokenizer_dir: str | None = None, local_only: bool = False) -> Any:
    if tokenizer_dir and Path(tokenizer_dir).is_dir():
        td = Path(tokenizer_dir)
        if (td / "tokenizer.json").is_file() and (td / "chat_template.jinja").is_file():
            return load_fast_local_tokenizer(td)

    base_path = Path(base_model)
    if base_path.is_dir():
        compat = base_path / "tokenizer-compat"
        td = compat if not (base_path / "tokenizer.json").is_file() and (compat / "tokenizer.json").is_file() else base_path
        if (td / "tokenizer.json").is_file() and (td / "chat_template.jinja").is_file():
            return load_fast_local_tokenizer(td)

    try:
        compat_tok = _hf_download_with_expired_token_fallback(base_model, "tokenizer-compat/tokenizer.json", local_only)
        if compat_tok and Path(compat_tok).is_file():
            compat_dir = Path(compat_tok).parent
            for extra in ("tokenizer_config.json", "chat_template.jinja", "vocab.json", "merges.txt"):
                try:
                    _hf_download_with_expired_token_fallback(base_model, f"tokenizer-compat/{extra}", local_only)
                except Exception:
                    pass
            if (compat_dir / "chat_template.jinja").is_file():
                return load_fast_local_tokenizer(compat_dir)
    except Exception:
        pass

    from transformers import AutoTokenizer

    return AutoTokenizer.from_pretrained(base_model, local_files_only=local_only, trust_remote_code=True)


def normalize_args_for_minja_parity(args: dict[str, Any]) -> dict[str, Any]:
    normalized: dict[str, Any] = {}
    for key, value in args.items():
        if isinstance(value, bool):
            normalized[key] = "true" if value else "false"
        else:
            normalized[key] = value
    return normalized


def normalize_messages(messages: list[dict[str, Any]], enable_thinking: bool) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for msg in messages:
        copied = dict(msg)
        if copied.get("role") == "assistant":
            if not enable_thinking:
                copied["reasoning_content"] = ""
            if isinstance(copied.get("tool_calls"), list):
                new_calls = []
                for call in copied["tool_calls"]:
                    fn = dict(call["function"])
                    if isinstance(fn.get("arguments"), dict):
                        fn["arguments"] = normalize_args_for_minja_parity(fn["arguments"])
                    new_calls.append({**call, "function": fn})
                copied["tool_calls"] = new_calls
        out.append(copied)
    return out


def tokenize_trajectory(tokenizer: Any, row: dict[str, Any], max_seq_cap: int = 65536) -> dict[str, list[int]]:
    tools = row["tools"]
    enable_thinking = bool(row.get("enableThinking", True))
    messages = normalize_messages(row["messages"], enable_thinking=enable_thinking)
    sup_ordinals_raw = row.get("supervisedAssistantOrdinals")
    sup_ordinals = set(sup_ordinals_raw) if isinstance(sup_ordinals_raw, list) else None

    full_text = tokenizer.apply_chat_template(
        messages,
        tools=tools,
        tokenize=False,
        add_generation_prompt=False,
        enable_thinking=enable_thinking,
    )
    if "\nTrue\n</parameter>" in full_text or "\nFalse\n</parameter>" in full_text:
        raise ValueError(f"{row.get('id')}: non-JSON boolean found in rendered template")

    full_ids = tokenizer(full_text, add_special_tokens=False)["input_ids"]
    if len(full_ids) > max_seq_cap:
        raise ValueError(f"{row.get('id')}: sequence length {len(full_ids)} > max_seq_cap {max_seq_cap}")

    labels = [-100] * len(full_ids)
    supervised_turns = 0
    asst_ordinal = 0

    for idx, msg in enumerate(messages):
        if msg.get("role") != "assistant":
            continue
        should_supervise = True if sup_ordinals is None else (asst_ordinal in sup_ordinals)
        asst_ordinal += 1
        if not should_supervise:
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
            raise ValueError(f"{row.get('id')} turn {idx}: native chat template prefix boundary mismatch")
        prefix_ids = tokenizer(prefix_text, add_special_tokens=False)["input_ids"]
        upto_ids = tokenizer(upto_text, add_special_tokens=False)["input_ids"]
        if full_ids[: len(prefix_ids)] != prefix_ids or full_ids[: len(upto_ids)] != upto_ids:
            raise ValueError(f"{row.get('id')} turn {idx}: BPE token boundary drift across multi-turn prefix")
        if len(prefix_ids) >= len(upto_ids):
            raise ValueError(f"{row.get('id')} turn {idx}: zero supervised tokens")
        if tokenizer.eos_token_id is None or tokenizer.eos_token_id not in full_ids[len(prefix_ids) : len(upto_ids)]:
            raise ValueError(f"{row.get('id')} turn {idx}: missing EOS token in assistant span")
        for pos in range(len(prefix_ids), len(upto_ids)):
            labels[pos] = full_ids[pos]
        supervised_turns += 1

    if supervised_turns == 0:
        raise ValueError(f"{row.get('id')}: trajectory has no supervised assistant turns")

    return {
        "input_ids": full_ids,
        "attention_mask": [1] * len(full_ids),
        "labels": labels,
    }


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def canonical_sha256(value: Any) -> str:
    payload = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def verify_split_and_manifest(rows: list[dict[str, Any]], expected_split: str, manifest_path: Path) -> dict[str, Any]:
    if not rows:
        raise ValueError(f"Dataset split '{expected_split}' is empty")
    for i, row in enumerate(rows):
        if row.get("split") != expected_split:
            raise ValueError(f"Row {i + 1} ({row.get('id')}): expected split '{expected_split}', got '{row.get('split')}'")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("owner") != "ainekio-coding-lora":
        raise ValueError(f"Unexpected manifest owner: {manifest.get('owner')}")
    count_key = f"{expected_split}Count"
    digest_key = f"{expected_split}Digest"
    if manifest.get(count_key) != len(rows):
        raise ValueError(f"Manifest {count_key} ({manifest.get(count_key)}) != row count ({len(rows)})")
    actual_digest = canonical_sha256(rows)
    if manifest.get(digest_key) != actual_digest:
        raise ValueError(f"Manifest {digest_key} mismatch: expected {manifest.get(digest_key)}, got {actual_digest}")
    return manifest


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, help="coding-loop-development.jsonl")
    parser.add_argument("--eval-data", default=None, help="Optional coding-loop-evaluation.jsonl")
    parser.add_argument("--manifest", default=None, help="coding-loop.manifest.json (defaults next to --data)")
    parser.add_argument("--output", required=True, help="Output adapter directory")
    parser.add_argument("--base-model", default="unsloth/Qwen4-35B-A3B")
    parser.add_argument("--tokenizer-dir", default=None, help="Optional local tokenizer directory for --validate-only")
    parser.add_argument("--max-seq-cap", type=int, default=65536)
    parser.add_argument("--lora-rank", type=int, default=32)
    parser.add_argument("--lora-alpha", type=int, default=32)
    parser.add_argument("--epochs", type=float, default=1.0)
    parser.add_argument("--max-steps", type=int, default=-1, help="Optional hard optimizer step cap (>0 overrides epochs)")
    parser.add_argument("--learning-rate", type=float, default=3.0e-5)
    parser.add_argument("--batch-size", type=int, default=1)
    parser.add_argument("--grad-accum", type=int, default=8)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--load-in-4bit", action="store_true", default=True)
    parser.add_argument("--resume-adapter", default=None, help="Optional PEFT adapter dir to continue training from")
    parser.add_argument("--skip-manifest", action="store_true", help="Skip manifest digest check for incremental anchor-mixed datasets")
    parser.add_argument("--skip-smoke-test", action="store_true", help="Skip worst-case forward/backward smoke step")
    parser.add_argument("--validate-only", action="store_true")
    return parser.parse_args()


_WORKER_TOKENIZER: Any = None
_WORKER_MAX_SEQ_CAP: int = 65536


def _init_tok_worker(base_model: str, tokenizer_dir: str | None, offline: bool, max_seq_cap: int) -> None:
    global _WORKER_TOKENIZER, _WORKER_MAX_SEQ_CAP
    _WORKER_TOKENIZER = load_native_tokenizer(base_model, tokenizer_dir=tokenizer_dir, local_only=offline)
    _WORKER_MAX_SEQ_CAP = max_seq_cap


def _tok_worker_fn(row: dict[str, Any]) -> dict[str, list[int]]:
    return tokenize_trajectory(_WORKER_TOKENIZER, row, max_seq_cap=_WORKER_MAX_SEQ_CAP)


def tokenize_rows_parallel(
    rows: list[dict[str, Any]],
    base_model: str,
    tokenizer_dir: str | None,
    offline: bool,
    max_seq_cap: int,
) -> list[dict[str, list[int]]]:
    if not rows:
        return []
    workers = min(12, max(1, (os.cpu_count() or 4) - 1))
    if workers <= 1 or len(rows) < 32:
        tok = load_native_tokenizer(base_model, tokenizer_dir=tokenizer_dir, local_only=offline)
        return [tokenize_trajectory(tok, r, max_seq_cap=max_seq_cap) for r in rows]
    with ProcessPoolExecutor(
        max_workers=workers,
        initializer=_init_tok_worker,
        initargs=(base_model, tokenizer_dir, offline, max_seq_cap),
    ) as pool:
        return list(pool.map(_tok_worker_fn, rows, chunksize=32))


def main() -> None:
    args = parse_args()
    data_path = Path(args.data).resolve()
    manifest_path = Path(args.manifest).resolve() if args.manifest else (data_path.parent / "coding-loop.manifest.json")
    eval_path = Path(args.eval_data).resolve() if args.eval_data else (data_path.parent / "coding-loop-evaluation.jsonl")
    output_dir = Path(args.output).resolve()

    dev_rows = [json.loads(line) for line in data_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    if not args.skip_manifest:
        verify_split_and_manifest(dev_rows, "development", manifest_path)

    eval_rows: list[dict[str, Any]] = []
    if eval_path.is_file():
        eval_rows = [json.loads(line) for line in eval_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        if not args.skip_manifest:
            verify_split_and_manifest(eval_rows, "evaluation", manifest_path)

    offline = os.environ.get("HF_HUB_OFFLINE", "").lower() in {"1", "true", "yes"}

    # Tokenize in parallel across CPU cores BEFORE importing unsloth/CUDA in worker processes
    tok_t0 = time.time()
    native_tokenizer = load_native_tokenizer(args.base_model, tokenizer_dir=args.tokenizer_dir, local_only=offline)
    tokenized_dev = tokenize_rows_parallel(
        dev_rows, args.base_model, args.tokenizer_dir, offline, args.max_seq_cap
    )
    tokenized_eval = tokenize_rows_parallel(
        eval_rows, args.base_model, args.tokenizer_dir, offline, args.max_seq_cap
    )
    tok_sec = time.time() - tok_t0

    if not args.validate_only:
        import unsloth  # noqa: F401

    max_seq_len = max(len(item["input_ids"]) for item in tokenized_dev)
    avg_seq_len = sum(len(item["input_ids"]) for item in tokenized_dev) / len(tokenized_dev)
    supervised_tokens = sum(sum(1 for x in item["labels"] if x != -100) for item in tokenized_dev)
    thinking_count = sum(1 for r in dev_rows if bool(r.get("enableThinking", True)))

    print(
        f"[train_coding_loop] VALIDATED dev={len(tokenized_dev)} eval={len(tokenized_eval)} in {tok_sec:.1f}s "
        f"(dev_thinking={thinking_count}, dev_non_thinking={len(dev_rows) - thinking_count}) | "
        f"max_seq_len={max_seq_len} | avg_seq_len={avg_seq_len:.1f} | "
        f"dev_supervised_tokens={supervised_tokens}",
        flush=True,
    )

    if args.validate_only:
        sample = normalize_messages(dev_rows[0]["messages"], enable_thinking=bool(dev_rows[0].get("enableThinking", True)))
        preview = native_tokenizer.apply_chat_template(
            sample,
            tools=dev_rows[0]["tools"],
            tokenize=False,
            add_generation_prompt=False,
            enable_thinking=bool(dev_rows[0].get("enableThinking", True)),
        )
        print("[train_coding_loop] SAMPLE RENDER TAIL (last 700 chars):\n" + preview[-700:], flush=True)
        return

    output_dir.mkdir(parents=True, exist_ok=True)
    if (output_dir / "adapter_config.json").is_file():
        raise ValueError(f"Adapter already exists at {output_dir}; choose a clean output directory")

    from unsloth import FastModel
    import torch
    from datasets import Dataset
    from transformers import DataCollatorForSeq2Seq, Trainer, TrainingArguments

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable")

    started = time.time()
    seq_capacity = min(args.max_seq_cap, ((max_seq_len + 127) // 128) * 128)
    use_4bit = bool(args.load_in_4bit)

    # Qwen4Moe supports attn_implementation="sdpa", while Unsloth's QSA patch compiles
    # sparse flex_attention via torch.compile(flex_attention) when TORCH_COMPILE_DISABLE is NOT set.
    attn_impl = "sdpa"
    print(f"[train_coding_loop] Using attn_implementation={attn_impl!r} + compiled QSA flex (seq_capacity={seq_capacity})", flush=True)

    model, tokenizer = FastModel.from_pretrained(
        model_name=args.base_model,
        max_seq_length=seq_capacity,
        dtype=torch.bfloat16,
        load_in_4bit=use_4bit,
        load_in_16bit=not use_4bit,
        full_finetuning=False,
        use_gradient_checkpointing="unsloth",
        attn_implementation=attn_impl,
        text_only=True,
        local_files_only=offline,
    )
    resumed_from_adapter: str | None = None
    if args.resume_adapter:
        from peft import PeftModel
        resume_path = Path(args.resume_adapter).resolve()
        if not (resume_path / "adapter_config.json").is_file() or not (resume_path / "adapter_model.safetensors").is_file():
            raise FileNotFoundError(
                f"--resume-adapter must contain adapter_config.json and adapter_model.safetensors: {resume_path}"
            )
        print(f"[train_coding_loop] Resuming trainable LoRA adapter from {resume_path}", flush=True)
        model = PeftModel.from_pretrained(model, str(resume_path), is_trainable=True)
        if hasattr(model, "enable_input_require_grads"):
            model.enable_input_require_grads()
        resumed_from_adapter = str(resume_path)
    else:
        peft_extra = (
            {"target_modules": list(QWEN4_GGUF_LORA_TARGET_MODULES), "target_parameters": []}
            if is_qwen4_model(args.base_model)
            else {}
        )
        model = FastModel.get_peft_model(
            model,
            r=args.lora_rank,
            lora_alpha=args.lora_alpha,
            lora_dropout=0,
            finetune_vision_layers=False,
            finetune_language_layers=True,
            finetune_attention_modules=True,
            finetune_mlp_modules=True,
            use_gradient_checkpointing="unsloth",
            random_state=args.seed,
            **peft_extra,
        )
    if not getattr(tokenizer, "chat_template", None) and getattr(native_tokenizer, "chat_template", None):
        tokenizer.chat_template = native_tokenizer.chat_template
    tokenizer.padding_side = "right"

    if not args.skip_smoke_test:
        # Worst-case forward+backward VRAM smoke test before starting full epoch
        longest_row = max(tokenized_dev, key=lambda r: len(r["input_ids"]))
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()
        model.train()
        smoke_ids = torch.tensor([longest_row["input_ids"]], dtype=torch.long, device="cuda")
        smoke_mask = torch.tensor([longest_row["attention_mask"]], dtype=torch.long, device="cuda")
        smoke_labels = torch.tensor([longest_row["labels"]], dtype=torch.long, device="cuda")
        smoke_out = model(input_ids=smoke_ids, attention_mask=smoke_mask, labels=smoke_labels)
        smoke_out.loss.backward()
        smoke_peak_gib = torch.cuda.max_memory_allocated() / (1024 ** 3)
        print(
            f"[train_coding_loop] WORST-CASE SMOKE TEST PASSED "
            f"(len={len(longest_row['input_ids'])}, loss={float(smoke_out.loss):.4f}, peak_vram={smoke_peak_gib:.2f} GiB)",
            flush=True,
        )
        model.zero_grad(set_to_none=True)
        del smoke_ids, smoke_mask, smoke_labels, smoke_out
        gc.collect()
        torch.cuda.empty_cache()

    raw_opt_steps = max(1, int((len(tokenized_dev) / max(1, args.batch_size * args.grad_accum)) * args.epochs))
    total_opt_steps = args.max_steps if args.max_steps > 0 else raw_opt_steps
    warmup_steps = min(max(2, int(round(0.05 * total_opt_steps))), max(1, total_opt_steps // 2))
    has_eval = bool(tokenized_eval)
    eval_save_steps = max(9, total_opt_steps // 2) if has_eval else 75

    training_args = TrainingArguments(
        output_dir=str(output_dir),
        num_train_epochs=args.epochs,
        max_steps=args.max_steps if args.max_steps > 0 else -1,
        per_device_train_batch_size=args.batch_size,
        per_device_eval_batch_size=1,
        prediction_loss_only=True,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.learning_rate,
        warmup_steps=warmup_steps,
        lr_scheduler_type="cosine",
        bf16=True,
        fp16=False,
        logging_steps=5,
        eval_strategy="steps" if has_eval else "no",
        eval_steps=eval_save_steps if has_eval else None,
        save_strategy="steps",
        save_steps=eval_save_steps,
        save_total_limit=2,
        load_best_model_at_end=has_eval,
        metric_for_best_model="eval_loss" if has_eval else None,
        greater_is_better=False if has_eval else None,
        torch_compile=False,
        optim="paged_adamw_8bit",
        seed=args.seed,
        data_seed=args.seed,
        report_to="none",
        remove_unused_columns=True,
    )

    trainer = Trainer(
        model=model,
        args=training_args,
        processing_class=tokenizer,
        train_dataset=Dataset.from_list(tokenized_dev),
        eval_dataset=Dataset.from_list(tokenized_eval) if tokenized_eval else None,
        data_collator=DataCollatorForSeq2Seq(tokenizer=tokenizer, label_pad_token_id=-100),
    )

    torch.cuda.reset_peak_memory_stats()
    existing_ckpts = sorted(output_dir.glob("checkpoint-*"))
    train_output = trainer.train(resume_from_checkpoint=bool(existing_ckpts))
    eval_metrics = trainer.evaluate() if tokenized_eval else {}
    peak_alloc = torch.cuda.max_memory_allocated()
    peak_res = torch.cuda.max_memory_reserved()

    trainer.save_model(str(output_dir))
    adapter_cfg_path = output_dir / "adapter_config.json"
    if adapter_cfg_path.is_file():
        adapter_cfg = json.loads(adapter_cfg_path.read_text(encoding="utf-8"))
        if adapter_cfg.get("base_model_name_or_path") != args.base_model:
            adapter_cfg["base_model_name_or_path"] = args.base_model
            adapter_cfg_path.write_text(json.dumps(adapter_cfg, indent=2) + "\n", encoding="utf-8")
    tokenizer.save_pretrained(output_dir)
    chat_tmpl = getattr(tokenizer, "chat_template", None) or getattr(native_tokenizer, "chat_template", None)
    if isinstance(chat_tmpl, str) and chat_tmpl.strip():
        (output_dir / "chat_template.jinja").write_text(chat_tmpl, encoding="utf-8")

    duration = time.time() - started
    result = {
        "version": 1,
        "status": "candidate",
        "owner": "ainekio-coding-lora",
        "specialist": "qwen-code-cli-v0.30.0",
        "baseModel": args.base_model,
        "loadIn4bit": use_4bit,
        "loraRank": args.lora_rank,
        "loraAlpha": args.lora_alpha,
        "epochs": args.epochs,
        "learningRate": args.learning_rate,
        "trainingTrajectories": len(tokenized_dev),
        "evaluationTrajectories": len(tokenized_eval),
        "supervisedTokens": supervised_tokens,
        "maxSeqLength": seq_capacity,
        "trainLoss": float(train_output.training_loss),
        "evalLoss": float(eval_metrics["eval_loss"]) if "eval_loss" in eval_metrics else None,
        "durationSeconds": duration,
        "trainingPeakAllocatedBytes": peak_alloc,
        "trainingPeakReservedBytes": peak_res,
        "gpu": torch.cuda.get_device_name(),
        "resumedFromAdapter": resumed_from_adapter,
        "dataSha256": sha256_file(data_path),
    }
    (output_dir / "training-result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(
        f"[train_coding_loop] COMPLETE in {duration:.1f}s | train_loss={train_output.training_loss:.5f} | "
        f"eval_loss={result['evalLoss']}",
        flush=True,
    )

    del trainer, model, tokenizer
    gc.collect()
    torch.cuda.empty_cache()


if __name__ == "__main__":
    main()
