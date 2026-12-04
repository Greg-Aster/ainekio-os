#!/usr/bin/env python3
"""
Trains and exports the 1 Hz Recurrent Salience Governor (`salience_gru_v2`).

Exports to `--output-dir` (default `out/salience-governor/active`):
  - `salience_gru_v2.onnx`         (static opset-17 ONNX graph, verified via onnx + onnxruntime)
  - `salience_gru_v2.weights.bin`  (IEEE-754 little-endian float32 tensor bundle)
  - `salience_gru_v2.manifest.json` (tensor layout, SHA-256, held-out metrics, and ORT parity vectors)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import time
from pathlib import Path
from typing import Any, Dict, List, Tuple

import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

from generate_episodes import (
    ARCHETYPE_NAMES,
    FEATURE_NAMES,
    GATE_ACTIONS,
    GATE_CONTINUE,
    GATE_PROPOSE_SWITCH,
    GATE_STAY_AVAILABLE,
    NUM_FEATURES,
    NUM_OPERATIONS,
    OBS_DIM,
    OP_INDEX,
    OPERATION_IDS,
    SalienceEpisode,
    generate_dataset,
)


class SalienceGovernorGRU(nn.Module):
    """Compact 2-layer recurrent salience policy (~121.7k parameters)."""

    def __init__(
        self,
        obs_dim: int = OBS_DIM,
        hidden_dim: int = 96,
        num_layers: int = 2,
        num_gates: int = len(GATE_ACTIONS),
        num_ops: int = NUM_OPERATIONS,
    ) -> None:
        super().__init__()
        self.obs_dim = obs_dim
        self.hidden_dim = hidden_dim
        self.num_layers = num_layers
        self.num_gates = num_gates
        self.num_ops = num_ops

        self.input_proj = nn.Linear(obs_dim, hidden_dim)
        self.input_ln = nn.LayerNorm(hidden_dim, eps=1e-5)
        self.gru = nn.GRU(
            input_size=hidden_dim,
            hidden_size=hidden_dim,
            num_layers=num_layers,
            batch_first=False,
        )
        self.head_ln = nn.LayerNorm(hidden_dim, eps=1e-5)
        self.gate_head = nn.Linear(hidden_dim, num_gates)
        self.activity_head = nn.Linear(hidden_dim, num_ops)

    def forward(
        self, obs: torch.Tensor, h_in: torch.Tensor
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        """Single-tick step for ONNX export / streaming inference.

        Args:
            obs: [B, 88]
            h_in: [2, B, 96]
        Returns:
            gate_logits: [B, 3]
            activity_scores: [B, 8] in [0, 100]
            h_out: [2, B, 96]
        """
        x = F.silu(self.input_ln(self.input_proj(obs)))  # [B, H]
        x_seq = x.unsqueeze(0)  # [1, B, H]
        gru_out, h_out = self.gru(x_seq, h_in)  # [1, B, H], [2, B, H]
        feat = self.head_ln(gru_out.squeeze(0))  # [B, H]
        gate_logits = self.gate_head(feat)  # [B, 3]
        activity_scores = torch.sigmoid(self.activity_head(feat)) * 100.0  # [B, 8]
        return gate_logits, activity_scores, h_out

    def forward_sequence(
        self, obs_seq: torch.Tensor, h_in: torch.Tensor | None = None
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        """Batch sequence pass for training.

        Args:
            obs_seq: [B, T, 88]
        Returns:
            gate_logits: [B, T, 3]
            activity_logits: [B, T, 8]
            activity_scores: [B, T, 8]
            h_out: [2, B, 96]
        """
        bsz, seq_len, _ = obs_seq.shape
        if h_in is None:
            h_in = torch.zeros(
                self.num_layers, bsz, self.hidden_dim, device=obs_seq.device, dtype=obs_seq.dtype
            )
        x = F.silu(self.input_ln(self.input_proj(obs_seq)))  # [B, T, H]
        x_tbh = x.transpose(0, 1).contiguous()  # [T, B, H]
        gru_out, h_out = self.gru(x_tbh, h_in)  # [T, B, H]
        feat = self.head_ln(gru_out.transpose(0, 1).contiguous())  # [B, T, H]
        gate_logits = self.gate_head(feat)
        activity_logits = self.activity_head(feat)
        activity_scores = torch.sigmoid(activity_logits) * 100.0
        return gate_logits, activity_logits, activity_scores, h_out


class PaddedEpisodeDataset(Dataset):
    def __init__(self, episodes: List[SalienceEpisode]) -> None:
        self.episodes = episodes

    def __len__(self) -> int:
        return len(self.episodes)

    def __getitem__(self, idx: int) -> SalienceEpisode:
        return self.episodes[idx]


def _collate_episodes(batch: List[SalienceEpisode]) -> Dict[str, Any]:
    bsz = len(batch)
    max_t = max(ep.obs.shape[0] for ep in batch)
    obs = np.zeros((bsz, max_t, OBS_DIM), dtype=np.float32)
    gates = np.zeros((bsz, max_t), dtype=np.int64)
    scores = np.zeros((bsz, max_t, NUM_OPERATIONS), dtype=np.float32)
    target_ops = np.full((bsz, max_t), -1, dtype=np.int64)
    valid = np.zeros((bsz, max_t), dtype=np.bool_)
    archetypes: List[str] = []

    for i, ep in enumerate(batch):
        t = ep.obs.shape[0]
        obs[i, :t] = ep.obs
        gates[i, :t] = ep.gate_targets
        scores[i, :t] = ep.activity_targets
        target_ops[i, :t] = ep.target_op_index
        valid[i, :t] = True
        archetypes.append(ep.archetype)

    return {
        "obs": torch.from_numpy(obs),
        "gates": torch.from_numpy(gates),
        "scores": torch.from_numpy(scores),
        "target_ops": torch.from_numpy(target_ops),
        "valid": torch.from_numpy(valid),
        "archetypes": archetypes,
    }


@torch.no_grad()
def evaluate_model(
    model: SalienceGovernorGRU, episodes: List[SalienceEpisode], device: torch.device
) -> Dict[str, Any]:
    model.eval()
    loader = DataLoader(
        PaddedEpisodeDataset(episodes), batch_size=64, shuffle=False, collate_fn=_collate_episodes
    )

    total_ticks = 0
    correct_gates = 0
    conf = np.zeros((3, 3), dtype=np.int64)  # [true, pred]
    switch_total = 0
    switch_top1_correct = 0
    score_mae_sum = 0.0

    rumination_idle_ticks = 0
    rumination_false_switches = 0
    overload_ticks = 0
    overload_false_switches = 0
    post_overload_switch_ticks = 0
    post_overload_switch_hits = 0
    user_exchange_ticks = 0
    user_exchange_false_switches = 0

    for batch in loader:
        obs = batch["obs"].to(device)
        gates = batch["gates"].to(device)
        scores = batch["scores"].to(device)
        target_ops = batch["target_ops"].to(device)
        valid = batch["valid"].to(device)
        archetypes = batch["archetypes"]

        gate_logits, _, pred_scores, _ = model.forward_sequence(obs)
        pred_gates = gate_logits.argmax(dim=-1)
        pred_top_op = pred_scores.argmax(dim=-1)

        v_true = gates[valid].cpu().numpy()
        v_pred = pred_gates[valid].cpu().numpy()
        total_ticks += int(v_true.shape[0])
        correct_gates += int((v_true == v_pred).sum())
        for gt, pr in zip(v_true, v_pred):
            conf[int(gt), int(pr)] += 1

        score_mae_sum += float(torch.abs(pred_scores[valid] - scores[valid]).mean().item()) * int(
            v_true.shape[0]
        )

        sw_mask = valid & (target_ops >= 0)
        if sw_mask.any():
            switch_total += int(sw_mask.sum().item())
            switch_top1_correct += int((pred_top_op[sw_mask] == target_ops[sw_mask]).sum().item())

        for i, arch in enumerate(archetypes):
            ep_valid = valid[i]
            ep_true = gates[i][ep_valid]
            ep_pred = pred_gates[i][ep_valid]
            ep_obs = obs[i][ep_valid]
            live_user = (ep_obs[:, 13] >= 0.5) | (ep_obs[:, 11] >= 0.5)  # open_user_request_flag or voice_active
            if live_user.any():
                user_exchange_ticks += int(live_user.sum().item())
                user_exchange_false_switches += int(
                    ((ep_pred == GATE_PROPOSE_SWITCH) & live_user).sum().item()
                )
            if arch == "dec2_rumination_storm_suppression":
                non_switch = ep_true != GATE_PROPOSE_SWITCH
                rumination_idle_ticks += int(non_switch.sum().item())
                rumination_false_switches += int(
                    ((ep_pred == GATE_PROPOSE_SWITCH) & non_switch).sum().item()
                )
            elif arch == "compute_overload_backpressure":
                high_load = ep_obs[:, 32] >= 0.5  # local_llm_in_flight_norm >= 0.5 (>=2 in flight)
                overload_ticks += int(high_load.sum().item())
                overload_false_switches += int(
                    ((ep_pred == GATE_PROPOSE_SWITCH) & high_load).sum().item()
                )
                rec_sw = (~high_load) & (ep_true == GATE_PROPOSE_SWITCH)
                post_overload_switch_ticks += int(rec_sw.sum().item())
                post_overload_switch_hits += int(
                    ((ep_pred == GATE_PROPOSE_SWITCH) & rec_sw).sum().item()
                )

    per_class: Dict[str, Dict[str, float]] = {}
    for c_idx, name in enumerate(GATE_ACTIONS):
        tp = float(conf[c_idx, c_idx])
        fp = float(conf[:, c_idx].sum() - tp)
        fn = float(conf[c_idx, :].sum() - tp)
        prec = tp / max(1.0, tp + fp)
        rec = tp / max(1.0, tp + fn)
        f1 = 2.0 * prec * rec / max(1e-8, prec + rec)
        per_class[name] = {
            "precision": round(prec, 4),
            "recall": round(rec, 4),
            "f1": round(f1, 4),
        }

    return {
        "total_ticks": total_ticks,
        "gate_accuracy": round(correct_gates / max(1, total_ticks), 4),
        "switch_top1_op_accuracy": round(switch_top1_correct / max(1, switch_total), 4),
        "activity_score_mae": round(score_mae_sum / max(1, total_ticks), 3),
        "per_gate_class": per_class,
        "rumination_suppression_rate": round(
            1.0 - (rumination_false_switches / max(1, rumination_idle_ticks)), 4
        ),
        "overload_suppression_rate": round(
            1.0 - (overload_false_switches / max(1, overload_ticks)), 4
        ),
        "post_overload_recovery_recall": round(
            post_overload_switch_hits / max(1, post_overload_switch_ticks), 4
        ),
        "user_exchange_non_interference_rate": round(
            1.0 - (user_exchange_false_switches / max(1, user_exchange_ticks)), 4
        ),
        "confusion_matrix": conf.tolist(),
    }


def _numpy_reference_step(
    tensors: Dict[str, np.ndarray], obs_vec: np.ndarray, h_prev: np.ndarray
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Exact Float32 reference matching the TypeScript `SalienceGruModel` kernel."""

    def layer_norm(x: np.ndarray, w: np.ndarray, b: np.ndarray, eps: float = 1e-5) -> np.ndarray:
        mean = np.mean(x, dtype=np.float32)
        var = np.mean((x - mean) ** 2, dtype=np.float32)
        return ((x - mean) / np.sqrt(var + np.float32(eps))) * w + b

    def sigmoid(x: np.ndarray) -> np.ndarray:
        return 1.0 / (1.0 + np.exp(-np.clip(x, -40.0, 40.0)))

    x = tensors["input_proj.weight"] @ obs_vec + tensors["input_proj.bias"]
    x = layer_norm(x, tensors["input_ln.weight"], tensors["input_ln.bias"])
    x = x * sigmoid(x)  # SiLU

    h_next = np.zeros_like(h_prev, dtype=np.float32)
    cur = x
    H = h_prev.shape[1]
    for layer in range(h_prev.shape[0]):
        gi = tensors[f"gru.weight_ih_l{layer}"] @ cur + tensors[f"gru.bias_ih_l{layer}"]
        gh = tensors[f"gru.weight_hh_l{layer}"] @ h_prev[layer] + tensors[f"gru.bias_hh_l{layer}"]
        r = sigmoid(gi[0:H] + gh[0:H])
        z = sigmoid(gi[H : 2 * H] + gh[H : 2 * H])
        n = np.tanh(gi[2 * H : 3 * H] + r * gh[2 * H : 3 * H])
        h_l = (1.0 - z) * n + z * h_prev[layer]
        h_next[layer] = h_l
        cur = h_l

    feat = layer_norm(cur, tensors["head_ln.weight"], tensors["head_ln.bias"])
    gate_logits = tensors["gate_head.weight"] @ feat + tensors["gate_head.bias"]
    act_logits = tensors["activity_head.weight"] @ feat + tensors["activity_head.bias"]
    act_scores = sigmoid(act_logits) * np.float32(100.0)
    return gate_logits.astype(np.float32), act_scores.astype(np.float32), h_next.astype(np.float32)


def export_artifacts(
    model: SalienceGovernorGRU,
    output_dir: Path,
    val_episodes: List[SalienceEpisode],
    metrics: Dict[str, Any],
    train_meta: Dict[str, Any],
) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    cpu_model = model.to("cpu").eval()

    onnx_path = output_dir / "salience_gru_v2.onnx"
    weights_path = output_dir / "salience_gru_v2.weights.bin"
    manifest_path = output_dir / "salience_gru_v2.manifest.json"

    dummy_obs = torch.zeros(1, OBS_DIM, dtype=torch.float32)
    dummy_h = torch.zeros(cpu_model.num_layers, 1, cpu_model.hidden_dim, dtype=torch.float32)

    torch.onnx.export(
        cpu_model,
        (dummy_obs, dummy_h),
        str(onnx_path),
        export_params=True,
        opset_version=17,
        do_constant_folding=True,
        input_names=["obs", "h_in"],
        output_names=["gate_logits", "activity_scores", "h_out"],
        dynamo=False,
    )

    onnx_model = onnx.load(str(onnx_path))
    onnx.checker.check_model(onnx_model)

    sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])

    # Ordered Float32 tensor export for zero-dependency Node.js Float32Array runtime
    tensor_order = [
        "input_proj.weight",
        "input_proj.bias",
        "input_ln.weight",
        "input_ln.bias",
        "gru.weight_ih_l0",
        "gru.weight_hh_l0",
        "gru.bias_ih_l0",
        "gru.bias_hh_l0",
        "gru.weight_ih_l1",
        "gru.weight_hh_l1",
        "gru.bias_ih_l1",
        "gru.bias_hh_l1",
        "head_ln.weight",
        "head_ln.bias",
        "gate_head.weight",
        "gate_head.bias",
        "activity_head.weight",
        "activity_head.bias",
    ]

    state = cpu_model.state_dict()
    tensor_layouts: List[Dict[str, Any]] = []
    np_tensors: Dict[str, np.ndarray] = {}
    float_offset = 0
    chunks: List[bytes] = []

    for name in tensor_order:
        arr = state[name].detach().cpu().numpy().astype("<f4", copy=True)
        np_tensors[name] = arr
        count = int(arr.size)
        tensor_layouts.append(
            {
                "name": name,
                "shape": list(arr.shape),
                "floatOffset": float_offset,
                "floatLength": count,
            }
        )
        chunks.append(arr.tobytes(order="C"))
        float_offset += count

    raw_bytes = b"".join(chunks)
    weights_path.write_bytes(raw_bytes)

    weights_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    onnx_sha256 = hashlib.sha256(onnx_path.read_bytes()).hexdigest()

    # Run a 16-step golden rollout on a rich validation episode and verify ORT <-> Float32 kernel parity!
    sample_ep = val_episodes[0]
    steps = min(16, sample_ep.obs.shape[0])
    h_ort = np.zeros((cpu_model.num_layers, 1, cpu_model.hidden_dim), dtype=np.float32)
    h_ref = np.zeros((cpu_model.num_layers, cpu_model.hidden_dim), dtype=np.float32)

    golden_steps: List[Dict[str, Any]] = []
    max_diff = 0.0
    for t in range(steps):
        obs_1 = sample_ep.obs[t : t + 1].astype(np.float32)
        ort_gate, ort_scores, h_ort = sess.run(
            ["gate_logits", "activity_scores", "h_out"], {"obs": obs_1, "h_in": h_ort}
        )
        ref_gate, ref_scores, h_ref = _numpy_reference_step(np_tensors, obs_1[0], h_ref)

        step_diff = max(
            float(np.max(np.abs(ort_gate[0] - ref_gate))),
            float(np.max(np.abs(ort_scores[0] - ref_scores))),
            float(np.max(np.abs(h_ort[:, 0, :] - h_ref))),
        )
        max_diff = max(max_diff, step_diff)
        golden_steps.append(
            {
                "obs": [round(float(v), 6) for v in obs_1[0].tolist()],
                "ortGateLogits": [round(float(v), 6) for v in ort_gate[0].tolist()],
                "ortActivityScores": [round(float(v), 6) for v in ort_scores[0].tolist()],
            }
        )

    if max_diff > 1e-4:
        raise RuntimeError(f"ONNX Runtime vs Float32 kernel parity exceeded tolerance: {max_diff}")

    # Re-run golden rollout on exact rounded obs so TypeScript unit tests match exact inputs
    h_ort_exact = np.zeros((cpu_model.num_layers, 1, cpu_model.hidden_dim), dtype=np.float32)
    for entry in golden_steps:
        obs_exact = np.array([entry["obs"]], dtype=np.float32)
        ort_gate, ort_scores, h_ort_exact = sess.run(
            ["gate_logits", "activity_scores", "h_out"], {"obs": obs_exact, "h_in": h_ort_exact}
        )
        entry["ortGateLogits"] = [float(v) for v in ort_gate[0].tolist()]
        entry["ortActivityScores"] = [float(v) for v in ort_scores[0].tolist()]

    manifest = {
        "modelId": "salience_gru_v2",
        "schemaVersion": 1,
        "featureVersion": 1,
        "obsDim": OBS_DIM,
        "numFeatures": NUM_FEATURES,
        "hiddenDim": cpu_model.hidden_dim,
        "numLayers": cpu_model.num_layers,
        "featureNames": list(FEATURE_NAMES),
        "gateActions": list(GATE_ACTIONS),
        "operationIds": list(OPERATION_IDS),
        "onnxFile": onnx_path.name,
        "onnxSha256": onnx_sha256,
        "weightsFile": weights_path.name,
        "weightsSha256": weights_sha256,
        "totalFloats": float_offset,
        "parameterCount": int(sum(p.numel() for p in cpu_model.parameters())),
        "tensors": tensor_layouts,
        "training": train_meta,
        "evaluation": metrics,
        "ortKernelMaxAbsDiff": max_diff,
        "goldenRollout": {
            "archetype": sample_ep.archetype,
            "steps": golden_steps,
            "finalHiddenLayer0Head8": [float(v) for v in h_ort_exact[0, 0, :8].tolist()],
            "finalHiddenLayer1Head8": [float(v) for v in h_ort_exact[1, 0, :8].tolist()],
        },
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    # Clean up superseded v1 active files in the same active directory so a single active model owns it
    for legacy_name in ("salience_gru_v1.onnx", "salience_gru_v1.weights.bin", "salience_gru_v1.manifest.json"):
        legacy_file = output_dir / legacy_name
        if legacy_file.exists():
            legacy_file.unlink()
    print(f"Exported ONNX:     {onnx_path} ({onnx_path.stat().st_size} bytes)")
    print(f"Exported Weights:  {weights_path} ({weights_path.stat().st_size} bytes)")
    print(f"Exported Manifest: {manifest_path} (ORT <-> Float32 max_abs_diff = {max_diff:.2e})")


def main() -> None:
    parser = argparse.ArgumentParser(description="Train and export SalienceGovernorGRU v2")
    parser.add_argument("--output-dir", type=str, default="out/salience-governor/active")
    parser.add_argument("--train-episodes", type=int, default=2200)
    parser.add_argument("--val-episodes", type=int, default=360)
    parser.add_argument("--epochs", type=int, default=42)
    parser.add_argument("--batch-size", type=int, default=48)
    parser.add_argument("--hidden-dim", type=int, default=96)
    parser.add_argument("--lr", type=float, default=2.5e-3)
    parser.add_argument("--seed", type=int, default=20261203)
    parser.add_argument("--device", type=str, default="auto", choices=["auto", "cpu", "cuda"])
    args = parser.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    if args.device == "auto":
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    else:
        device = torch.device(args.device)
    print(f"[salience-gru] Device: {device} | generating {args.train_episodes} train + {args.val_episodes} val episodes...")

    t0 = time.time()
    train_eps = generate_dataset(args.train_episodes, seed=args.seed)
    val_eps = generate_dataset(args.val_episodes, seed=args.seed + 10007)

    train_loader = DataLoader(
        PaddedEpisodeDataset(train_eps),
        batch_size=args.batch_size,
        shuffle=True,
        collate_fn=_collate_episodes,
    )

    model = SalienceGovernorGRU(hidden_dim=args.hidden_dim).to(device)
    param_count = sum(p.numel() for p in model.parameters())
    print(f"[salience-gru] Model parameters: {param_count:,}")

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=args.epochs, eta_min=1e-4)
    gate_class_weights = torch.tensor([1.1, 1.0, 1.6], dtype=torch.float32, device=device)

    best_score = -1.0
    best_state: Dict[str, torch.Tensor] | None = None
    best_metrics: Dict[str, Any] = {}

    for epoch in range(1, args.epochs + 1):
        model.train()
        epoch_loss = 0.0
        batches = 0

        for batch in train_loader:
            obs = batch["obs"].to(device)
            gates = batch["gates"].to(device)
            scores = batch["scores"].to(device)
            target_ops = batch["target_ops"].to(device)
            valid = batch["valid"].to(device)

            optimizer.zero_grad(set_to_none=True)
            gate_logits, act_logits, pred_scores, _ = model.forward_sequence(obs)

            loss_gate = F.cross_entropy(gate_logits[valid], gates[valid], weight=gate_class_weights)

            # Weight activity score accuracy higher on propose_switch ticks
            tick_w = torch.where(gates == GATE_PROPOSE_SWITCH, 3.0, 1.0).unsqueeze(-1)
            raw_reg = F.smooth_l1_loss(pred_scores / 100.0, scores / 100.0, reduction="none") * tick_w
            loss_scores = raw_reg[valid.unsqueeze(-1).expand_as(raw_reg)].mean()

            sw_mask = valid & (target_ops >= 0)
            if sw_mask.any():
                loss_op_rank = F.cross_entropy(act_logits[sw_mask], target_ops[sw_mask])
            else:
                loss_op_rank = torch.tensor(0.0, device=device)

            loss = loss_gate + 2.0 * loss_scores + 0.6 * loss_op_rank
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.5)
            optimizer.step()

            epoch_loss += float(loss.item())
            batches += 1

        scheduler.step()

        if epoch == 1 or epoch % 6 == 0 or epoch == args.epochs:
            val_m = evaluate_model(model, val_eps, device)
            sw_f1 = val_m["per_gate_class"]["propose_switch"]["f1"]
            composite = (
                0.35 * val_m["gate_accuracy"]
                + 0.35 * sw_f1
                + 0.20 * val_m["switch_top1_op_accuracy"]
                + 0.10 * val_m["rumination_suppression_rate"]
            )
            print(
                f"  Epoch {epoch:02d}/{args.epochs} | loss={epoch_loss / max(1, batches):.4f} "
                f"| gate_acc={val_m['gate_accuracy']:.4f} | switch_F1={sw_f1:.4f} "
                f"| op_top1={val_m['switch_top1_op_accuracy']:.4f} "
                f"| rum_suppr={val_m['rumination_suppression_rate']:.4f} "
                f"| user_yield={val_m['user_exchange_non_interference_rate']:.4f}"
            )
            if composite > best_score:
                best_score = composite
                best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
                best_metrics = val_m

    assert best_state is not None
    model.load_state_dict(best_state)
    elapsed_sec = round(time.time() - t0, 2)
    print(f"[salience-gru] Training finished in {elapsed_sec}s. Exporting best checkpoint...")

    export_artifacts(
        model=model,
        output_dir=Path(args.output_dir),
        val_episodes=val_eps,
        metrics=best_metrics,
        train_meta={
            "trainEpisodes": args.train_episodes,
            "valEpisodes": args.val_episodes,
            "epochs": args.epochs,
            "hiddenDim": args.hidden_dim,
            "seed": args.seed,
            "device": str(device),
            "elapsedSeconds": elapsed_sec,
            "archetypes": list(ARCHETYPE_NAMES),
        },
    )


if __name__ == "__main__":
    main()
