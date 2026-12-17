#!/usr/bin/env python3
"""Multi-turn native Qwen3.5 tool-loop LoRA trainer (train_on_responses_only across all assistant turns)."""

from __future__ import annotations

import argparse
import gc
import hashlib
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

os.environ.setdefault("UNSLOTH_COMPILE_DISABLE", "1")
os.environ.setdefault("UNSLOTH_CE_LOSS_N_CHUNKS", "16")

# Qwen4 GGUF base checkpoints merge linear-attention inputs (attn_qkv_gate, ssm_beta_alpha)
# and hyper-connection down+inject projections (hc_*_down_inject), and llama.cpp LoRA loading
# requires 1:1 2D base tensor matches rather than 3D fused expert parameters.
QWEN4_GGUF_LORA_TARGET_MODULES = [
    "q_proj", "k_proj", "v_proj", "o_proj",
    "out_proj",
    "gate_proj", "up_proj", "down_proj",
    "key_proj", "value_proj",
    "input_mix_weight_up",
]


def is_qwen4_model(base_model: str) -> bool:
    return "qwen4" in base_model.lower()


def _hf_download_with_expired_token_fallback(repo_id: str, filename: str, local_only: bool) -> str:
    from huggingface_hub import hf_hub_download

    try:
        return hf_hub_download(repo_id, filename, local_files_only=local_only)
    except Exception as exc:
        if not local_only and ("OAuth token has expired" in str(exc) or "401" in str(exc)):
            return hf_hub_download(repo_id, filename, local_files_only=False, token=False)
        raise


def load_native_tokenizer(base_model: str, local_only: bool = False) -> Any:
    """Load the model's native tokenizer, supporting Qwen4's tokenizer-compat/ subdirectory."""
    from transformers import AutoTokenizer

    base_path = Path(base_model)
    if base_path.is_dir():
        compat = base_path / "tokenizer-compat"
        tok_dir = compat if not (base_path / "tokenizer.json").is_file() and (compat / "tokenizer.json").is_file() else base_path
        tok = AutoTokenizer.from_pretrained(str(tok_dir), local_files_only=local_only)
        if not getattr(tok, "chat_template", None):
            for cand in (tok_dir / "chat_template.jinja", base_path / "chat_template.jinja", compat / "chat_template.jinja"):
                if cand.is_file():
                    tok.chat_template = cand.read_text(encoding="utf-8")
                    break
        return tok

    try:
        compat_tok = _hf_download_with_expired_token_fallback(base_model, "tokenizer-compat/tokenizer.json", local_only)
        if compat_tok and Path(compat_tok).is_file():
            compat_dir = Path(compat_tok).parent
            for extra in ("tokenizer_config.json", "chat_template.jinja", "vocab.json", "merges.txt"):
                try:
                    _hf_download_with_expired_token_fallback(base_model, f"tokenizer-compat/{extra}", local_only)
                except Exception:
                    pass
            tok = AutoTokenizer.from_pretrained(str(compat_dir), local_files_only=True)
            if not getattr(tok, "chat_template", None) and (compat_dir / "chat_template.jinja").is_file():
                tok.chat_template = (compat_dir / "chat_template.jinja").read_text(encoding="utf-8")
            return tok
    except Exception:
        pass

    try:
        return AutoTokenizer.from_pretrained(base_model, local_files_only=local_only)
    except Exception as exc:
        if not local_only and ("OAuth token has expired" in str(exc) or "401" in str(exc)):
            return AutoTokenizer.from_pretrained(base_model, local_files_only=False, token=False)
        raise


def normalize_args_for_minja_parity(args: dict[str, Any]) -> dict[str, Any]:
    """
    Match llama.cpp's C++ minja template rendering byte-for-byte:
    Python Jinja renders `True | string` as `"True"`, whereas llama.cpp's
    minja and `qwen3-coder.cpp` PEG grammar require lowercase JSON `true`/`false`.
    Converting Python bools to `"true"`/`"false"` makes HF apply_chat_template
    emit `<parameter=k>\\ntrue\\n</parameter>` identical to llama-server.
    """
    normalized: dict[str, Any] = {}
    for key, value in args.items():
        if isinstance(value, bool):
            normalized[key] = "true" if value else "false"
        else:
            normalized[key] = value
    return normalized


def normalize_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for msg in messages:
        copied = dict(msg)
        if copied.get("role") == "assistant" and isinstance(copied.get("tool_calls"), list):
            new_calls = []
            for call in copied["tool_calls"]:
                fn = dict(call["function"])
                if isinstance(fn.get("arguments"), dict):
                    fn["arguments"] = normalize_args_for_minja_parity(fn["arguments"])
                new_calls.append({**call, "function": fn})
            copied["tool_calls"] = new_calls
        out.append(copied)
    return out


def tokenize_trajectory(tokenizer: Any, row: dict[str, Any]) -> dict[str, list[int]]:
    tools = row["tools"]
    messages = normalize_messages(row["messages"])
    enable_thinking = bool(row.get("enableThinking", True))
    full_text = tokenizer.apply_chat_template(
        messages,
        tools=tools,
        tokenize=False,
        add_generation_prompt=False,
        enable_thinking=enable_thinking,
    )
    if "\nTrue\n</parameter>" in full_text or "\nFalse\n</parameter>" in full_text:
        raise ValueError(f"{row.get('id')}: non-JSON boolean found in rendered template")

    user_indices = [i for i, m in enumerate(messages) if m.get("role") == "user"]
    if not user_indices:
        raise ValueError(f"{row.get('id')}: trajectory has no user turns")
    active_user_idx = user_indices[-1]

    full_ids = tokenizer(full_text, add_special_tokens=False)["input_ids"]
    labels = [-100] * len(full_ids)
    supervised_turns = 0

    for idx, msg in enumerate(messages):
        if idx <= active_user_idx or msg.get("role") != "assistant":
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
        raise ValueError(f"{row.get('id')}: trajectory has no assistant turns")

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


def verify_split_and_manifest(
    rows: list[dict[str, Any]],
    expected_split: str,
    manifest_path: Path,
) -> dict[str, Any]:
    if not rows:
        raise ValueError(f"Trajectory dataset for split '{expected_split}' is empty")
    for index, row in enumerate(rows):
        if not isinstance(row, dict) or row.get("split") != expected_split:
            raise ValueError(
                f"Row {index + 1} (id={row.get('id') if isinstance(row, dict) else 'invalid'}): "
                f"expected split '{expected_split}', got '{row.get('split') if isinstance(row, dict) else None}'"
            )
    if not manifest_path.is_file():
        raise FileNotFoundError(f"Missing tool-loop manifest: {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("owner") != "environment-action-selector" or manifest.get("specialist") != "tool-loop":
        raise ValueError(f"Invalid tool-loop manifest provenance: {manifest_path}")
    count_key = f"{expected_split}Count"
    digest_key = f"{expected_split}Digest"
    if manifest.get(count_key) != len(rows):
        raise ValueError(
            f"Tool-loop manifest {count_key} ({manifest.get(count_key)}) does not match dataset row count ({len(rows)})"
        )
    actual_digest = canonical_sha256(rows)
    if manifest.get(digest_key) != actual_digest:
        raise ValueError(
            f"Tool-loop manifest {digest_key} mismatch: expected {manifest.get(digest_key)}, got {actual_digest}"
        )
    return manifest


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, help="Development trajectory JSONL")
    parser.add_argument("--manifest", default=None, help="Optional tool-loop.manifest.json path (defaults next to --data)")
    parser.add_argument("--output", required=True, help="Output directory (adapter dir)")
    parser.add_argument("--base-model", default="unsloth/Qwen3.5-0.8B")
    parser.add_argument(
        "--canonical-base-model",
        default=None,
        help="Optional HF repo ID used for tokenizer loading and saved adapter_config base_model_name_or_path when training on a local GGUF",
    )
    parser.add_argument("--gguf-file", default=None, help="Optional local GGUF filename inside --base-model for $0 local training")
    parser.add_argument("--gguf-packed", action="store_true", help="Keep GGUF base tensors packed during training")
    parser.add_argument("--offload-layers", type=int, default=0, help="Number of decoder layers to stream from host RAM via Unsloth BlockSwap")
    parser.add_argument("--offload-embedding", action="store_true", help="Keep input embedding in host RAM during BlockSwap training")
    parser.add_argument("--max-steps", type=int, default=-1, help="Optional max optimizer steps override (for smoke testing)")
    parser.add_argument("--lora-rank", type=int, default=32)
    parser.add_argument("--lora-alpha", type=int, default=32)
    parser.add_argument("--epochs", type=int, default=2)
    parser.add_argument("--learning-rate", type=float, default=1.2e-4)
    parser.add_argument("--batch-size", type=int, default=2)
    parser.add_argument("--grad-accum", type=int, default=4)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--load-in-4bit", action="store_true", help="Load base model in 4-bit QLoRA (e.g. for 9B on 24GB VRAM)")
    parser.add_argument("--validate-only", action="store_true")
    return parser.parse_args()


def _bind_local_causal_conv1d_if_available() -> None:
    """When USE_HUB_KERNELS=NO prevents Hub kernel downloads, bind local causal_conv1d CUDA kernel for dilation==1."""
    try:
        from causal_conv1d import causal_conv1d_fn as cuda_causal_conv1d_fn
    except Exception:
        return
    for mod_name in (
        "transformers.models.qwen4_exp.modeling_qwen4_exp",
        "transformers.models.qwen4_moe.modeling_qwen4_moe",
        "transformers.models.qwen4.modeling_qwen4",
    ):
        try:
            mod = __import__(mod_name, fromlist=["causal_conv1d_fn"])
            orig_fn = getattr(mod, "causal_conv1d_fn", None)
            if orig_fn is None or getattr(orig_fn, "_local_cuda_bound", False):
                continue

            def _make_wrapper(fallback: Any) -> Any:
                def _wrapped(
                    hidden_states: Any,
                    weight: Any,
                    bias: Any = None,
                    activation: str | None = None,
                    dilation: int = 1,
                    **kwargs: Any,
                ) -> Any:
                    if dilation == 1 and not kwargs and getattr(hidden_states, "is_cuda", False):
                        return cuda_causal_conv1d_fn(
                            hidden_states.contiguous(),
                            weight.contiguous(),
                            bias.contiguous() if bias is not None else None,
                            activation=activation,
                        )
                    return fallback(hidden_states, weight, bias=bias, activation=activation, dilation=dilation, **kwargs)

                _wrapped._local_cuda_bound = True  # type: ignore[attr-defined]
                return _wrapped

            setattr(mod, "causal_conv1d_fn", _make_wrapper(orig_fn))
        except Exception:
            continue


def main() -> None:
    args = parse_args()
    data_path = Path(args.data).resolve()
    manifest_path = Path(args.manifest).resolve() if args.manifest else (data_path.parent / "tool-loop.manifest.json")
    output_dir = Path(args.output).resolve()
    rows = [json.loads(line) for line in data_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    verify_split_and_manifest(rows, "development", manifest_path)

    offline = os.environ.get("HF_HUB_OFFLINE", "").lower() in {"1", "true", "yes"}
    import unsloth  # noqa: F401
    _bind_local_causal_conv1d_if_available()

    canonical_base = args.canonical_base_model or args.base_model
    native_tokenizer = load_native_tokenizer(canonical_base, local_only=offline)
    tokenized = [tokenize_trajectory(native_tokenizer, row) for row in rows]
    max_seq_len = max(len(item["input_ids"]) for item in tokenized)
    avg_seq_len = sum(len(item["input_ids"]) for item in tokenized) / len(tokenized)
    supervised_tokens = sum(sum(1 for x in item["labels"] if x != -100) for item in tokenized)
    thinking_count = sum(1 for r in rows if bool(r.get("enableThinking", True)))
    non_thinking_count = len(rows) - thinking_count
    print(
        f"[train_tool_loop] VALIDATED {len(tokenized)} trajectories "
        f"(thinking={thinking_count}, non_thinking={non_thinking_count}) | "
        f"max_seq_len={max_seq_len} | avg_seq_len={avg_seq_len:.1f} | "
        f"supervised_tokens={supervised_tokens}",
        flush=True,
    )
    if args.validate_only:
        sample = normalize_messages(rows[0]["messages"])
        sample_thinking = bool(rows[0].get("enableThinking", True))
        preview = native_tokenizer.apply_chat_template(
            sample,
            tools=rows[0]["tools"],
            tokenize=False,
            add_generation_prompt=False,
            enable_thinking=sample_thinking,
        )
        print("[train_tool_loop] SAMPLE PREVIEW (first 1200 chars):\n" + preview[:1200], flush=True)
        return

    output_dir.mkdir(parents=True, exist_ok=True)
    if (output_dir / "adapter_config.json").is_file():
        raise ValueError(f"Adapter already exists at {output_dir}; use a clean output directory")

    from unsloth import FastModel
    import torch
    from datasets import Dataset
    from transformers import DataCollatorForSeq2Seq, Trainer, TrainingArguments

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable")

    started = time.time()
    seq_capacity = ((max_seq_len + 127) // 128) * 128
    use_gguf_packed = bool(args.gguf_file and args.gguf_packed)
    use_4bit = False if use_gguf_packed else bool(args.load_in_4bit)
    load_extra: dict[str, Any] = {}
    if args.gguf_file:
        load_extra["gguf_file"] = args.gguf_file
    if args.gguf_packed:
        load_extra["gguf_packed"] = True
    else:
        load_extra["text_only"] = True
    if args.offload_layers and args.offload_layers > 0:
        load_extra["offload_layers"] = args.offload_layers
    if args.offload_embedding:
        load_extra["offload_embedding"] = True
    model, tokenizer = FastModel.from_pretrained(
        model_name=args.base_model,
        max_seq_length=seq_capacity,
        dtype=torch.bfloat16,
        load_in_4bit=use_4bit,
        load_in_16bit=False if use_gguf_packed else (not use_4bit),
        full_finetuning=False,
        use_gradient_checkpointing="unsloth",
        local_files_only=offline,
        **load_extra,
    )
    _bind_local_causal_conv1d_if_available()
    peft_extra = (
        {"target_modules": list(QWEN4_GGUF_LORA_TARGET_MODULES), "target_parameters": []}
        if is_qwen4_model(canonical_base)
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
    if use_gguf_packed:
        tokenizer = native_tokenizer
    elif not getattr(tokenizer, "chat_template", None) and getattr(native_tokenizer, "chat_template", None):
        tokenizer.chat_template = native_tokenizer.chat_template
    tokenizer.padding_side = "right"

    training_args = TrainingArguments(
        output_dir=str(output_dir),
        num_train_epochs=args.epochs,
        max_steps=args.max_steps,
        per_device_train_batch_size=args.batch_size,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.learning_rate,
        warmup_steps=15,
        lr_scheduler_type="cosine",
        bf16=True,
        fp16=False,
        logging_steps=10,
        save_strategy="epoch",
        save_total_limit=1,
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
        train_dataset=Dataset.from_list(tokenized),
        data_collator=DataCollatorForSeq2Seq(tokenizer=tokenizer, label_pad_token_id=-100),
    )

    torch.cuda.reset_peak_memory_stats()
    train_output = trainer.train()
    peak_alloc = torch.cuda.max_memory_allocated()
    peak_res = torch.cuda.max_memory_reserved()
    trainer.save_model(str(output_dir))
    adapter_cfg_path = output_dir / "adapter_config.json"
    if adapter_cfg_path.is_file():
        adapter_cfg = json.loads(adapter_cfg_path.read_text(encoding="utf-8"))
        if adapter_cfg.get("base_model_name_or_path") != canonical_base:
            adapter_cfg["base_model_name_or_path"] = canonical_base
            adapter_cfg_path.write_text(json.dumps(adapter_cfg, indent=2) + "\n", encoding="utf-8")
    tokenizer.save_pretrained(output_dir)
    chat_tmpl = getattr(tokenizer, "chat_template", None) or getattr(native_tokenizer, "chat_template", None)
    if isinstance(chat_tmpl, str) and chat_tmpl.strip():
        (output_dir / "chat_template.jinja").write_text(chat_tmpl, encoding="utf-8")

    duration = time.time() - started
    result = {
        "version": 1,
        "status": "candidate",
        "owner": "environment-action-selector",
        "specialist": "tool-loop",
        "baseModel": canonical_base,
        "ggufPackedBase": args.gguf_file if use_gguf_packed else None,
        "loadIn4bit": use_4bit,
        "loraRank": args.lora_rank,
        "loraAlpha": args.lora_alpha,
        "epochs": args.epochs,
        "learningRate": args.learning_rate,
        "trainingTrajectories": len(tokenized),
        "supervisedTokens": supervised_tokens,
        "maxSeqLength": seq_capacity,
        "trainLoss": float(train_output.training_loss),
        "durationSeconds": duration,
        "trainingPeakAllocatedBytes": peak_alloc,
        "trainingPeakReservedBytes": peak_res,
        "gpu": torch.cuda.get_device_name(),
        "dataSha256": sha256_file(data_path),
    }
    (output_dir / "training-result.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(f"[train_tool_loop] COMPLETE in {duration:.1f}s | loss={train_output.training_loss:.5f}", flush=True)

    del trainer, model, tokenizer
    gc.collect()
    torch.cuda.empty_cache()


if __name__ == "__main__":
    main()
