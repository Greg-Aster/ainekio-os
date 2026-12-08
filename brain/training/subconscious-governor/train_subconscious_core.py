#!/usr/bin/env python3
"""
Two-Stage Training & Artifact Export Pipeline for Generation 5 `SubconsciousCore` (`subconscious_core_v1`).

Stage 1: Multi-Task Counterfactual System-2 Distillation across all 5 parallel output heads
         + Switch-Transformer Sparse-MoE load balancing.
Stage 2: Closed-Loop Recurrent State & Affective Trajectory Fine-Tuning so H_t remains
         calibrated under its own predicted homeostatic deltas and noisy state perturbations.

Exports to `out/subconscious-governor/active/`:
  - `subconscious_core_v1.onnx`
  - `subconscious_core_v1.weights.bin`
  - `subconscious_core_v1.manifest.json`
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import time
import warnings
from dataclasses import asdict
from pathlib import Path
from typing import Any, Dict, List, Tuple

import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

from contract import (
    BODY_COMPUTE_SCALAR_DIM,
    BODY_KOKORO_TTS_SPEAKING,
    BODY_LLM_9B_BUSY,
    BODY_MIC_VAD_ACTIVE,
    CANONICAL_AUTONOMY_OPERATIONS,
    CORTEX_ESCALATION_ACTIONS,
    DRIVE_CHANNELS,
    ESCALATION_INDEX,
    FAST_SOCIAL_SPEECH_ACTS,
    GOAL_OBJECTIVE_SCALAR_DIM,
    MAX_GOAL_DESIRE_OBJECTIVES,
    MAX_SCENE_ENTITIES,
    MAX_STREAM_MEMORY_TOKENS,
    OBJECTIVE_MODULATION_ACTIONS,
    PERSONA_AFFECT_SCALAR_DIM,
    PERSONA_COGNITIVE_LOAD,
    REFLEX_FACE_EXPRESSIONS,
    SCENE_ENTITY_SCALAR_DIM,
    SPEECH_INDEX,
    STREAM_MEMORY_SCALAR_DIM,
    SUBCONSCIOUS_CONTRACT_VERSION,
)
from model import (
    ONNX_INPUT_NAMES,
    ONNX_OUTPUT_NAMES,
    SubconsciousCore,
    SubconsciousModelConfig,
    numpy_reference_step,
)
from world_simulator import (
    ARCHETYPE_NAMES,
    PhraseBankTables,
    SubconsciousEpisode,
    build_phrase_bank_tables,
    generate_subconscious_dataset,
)


class EpisodeDataset(Dataset):
    def __init__(self, episodes: List[SubconsciousEpisode]) -> None:
        self.episodes = episodes

    def __len__(self) -> int:
        return len(self.episodes)

    def __getitem__(self, idx: int) -> SubconsciousEpisode:
        return self.episodes[idx]


def collate_subconscious_episodes(batch: List[SubconsciousEpisode]) -> Dict[str, Any]:
    bsz = len(batch)
    max_t = max(ep.length for ep in batch)
    S, G, M = MAX_SCENE_ENTITIES, MAX_GOAL_DESIRE_OBJECTIVES, MAX_STREAM_MEMORY_TOKENS

    use_hash = np.zeros((bsz,), dtype=np.bool_)
    valid = np.zeros((bsz, max_t), dtype=np.bool_)

    scene_ids = np.zeros((bsz, max_t, S), dtype=np.int64)
    scene_scalars = np.zeros((bsz, max_t, S, SCENE_ENTITY_SCALAR_DIM), dtype=np.float32)
    scene_mask = np.zeros((bsz, max_t, S), dtype=np.float32)

    body_scalars = np.zeros((bsz, max_t, BODY_COMPUTE_SCALAR_DIM), dtype=np.float32)
    persona_ids = np.zeros((bsz, max_t), dtype=np.int64)
    persona_scalars = np.zeros((bsz, max_t, PERSONA_AFFECT_SCALAR_DIM), dtype=np.float32)

    goal_ids = np.zeros((bsz, max_t, G), dtype=np.int64)
    goal_scalars = np.zeros((bsz, max_t, G, GOAL_OBJECTIVE_SCALAR_DIM), dtype=np.float32)
    goal_mask = np.zeros((bsz, max_t, G), dtype=np.float32)

    stream_ids = np.zeros((bsz, max_t, M), dtype=np.int64)
    stream_scalars = np.zeros((bsz, max_t, M, STREAM_MEMORY_SCALAR_DIM), dtype=np.float32)
    stream_mask = np.zeros((bsz, max_t, M), dtype=np.float32)

    target_drives = np.zeros((bsz, max_t, len(DRIVE_CHANNELS)), dtype=np.float32)
    target_ops = np.zeros((bsz, max_t, len(CANONICAL_AUTONOMY_OPERATIONS)), dtype=np.float32)
    target_face = np.zeros((bsz, max_t), dtype=np.int64)
    target_speech = np.zeros((bsz, max_t), dtype=np.int64)
    target_entity_ptr = np.full((bsz, max_t), -1, dtype=np.int64)
    target_motion = np.zeros((bsz, max_t, 3), dtype=np.float32)
    target_obj_action = np.zeros((bsz, max_t), dtype=np.int64)
    target_obj_ptr = np.full((bsz, max_t), -1, dtype=np.int64)
    target_cue_ent_ptr = np.full((bsz, max_t), -1, dtype=np.int64)
    target_desire_cue = np.zeros((bsz, max_t, G), dtype=np.float32)
    target_affect_delta = np.zeros((bsz, max_t, 6), dtype=np.float32)
    target_escalation = np.zeros((bsz, max_t), dtype=np.int64)
    target_evc = np.zeros((bsz, max_t), dtype=np.float32)
    target_esc_ptr = np.full((bsz, max_t), -1, dtype=np.int64)
    archetypes: List[str] = []

    for i, ep in enumerate(batch):
        t = ep.length
        use_hash[i] = ep.use_hash_space
        valid[i, :t] = True
        scene_ids[i, :t] = ep.scene_ids
        scene_scalars[i, :t] = ep.scene_scalars
        scene_mask[i, :t] = ep.scene_mask
        body_scalars[i, :t] = ep.body_scalars
        persona_ids[i, :t] = ep.persona_ids
        persona_scalars[i, :t] = ep.persona_scalars
        goal_ids[i, :t] = ep.goal_ids
        goal_scalars[i, :t] = ep.goal_scalars
        goal_mask[i, :t] = ep.goal_mask
        stream_ids[i, :t] = ep.stream_ids
        stream_scalars[i, :t] = ep.stream_scalars
        stream_mask[i, :t] = ep.stream_mask

        target_drives[i, :t] = ep.target_drives
        target_ops[i, :t] = ep.target_ops
        target_face[i, :t] = ep.target_face
        target_speech[i, :t] = ep.target_speech
        target_entity_ptr[i, :t] = ep.target_entity_ptr
        target_motion[i, :t] = ep.target_motion
        target_obj_action[i, :t] = ep.target_obj_action
        target_obj_ptr[i, :t] = ep.target_obj_ptr
        target_cue_ent_ptr[i, :t] = ep.target_cue_ent_ptr
        target_desire_cue[i, :t] = ep.target_desire_cue
        target_affect_delta[i, :t] = ep.target_affect_delta
        target_escalation[i, :t] = ep.target_escalation
        target_evc[i, :t] = ep.target_evc
        target_esc_ptr[i, :t] = ep.target_esc_ptr
        archetypes.append(ep.archetype)

    return {
        "use_hash": torch.from_numpy(use_hash),
        "valid": torch.from_numpy(valid),
        "scene_ids": torch.from_numpy(scene_ids),
        "scene_scalars": torch.from_numpy(scene_scalars),
        "scene_mask": torch.from_numpy(scene_mask),
        "body_scalars": torch.from_numpy(body_scalars),
        "persona_ids": torch.from_numpy(persona_ids),
        "persona_scalars": torch.from_numpy(persona_scalars),
        "goal_ids": torch.from_numpy(goal_ids),
        "goal_scalars": torch.from_numpy(goal_scalars),
        "goal_mask": torch.from_numpy(goal_mask),
        "stream_ids": torch.from_numpy(stream_ids),
        "stream_scalars": torch.from_numpy(stream_scalars),
        "stream_mask": torch.from_numpy(stream_mask),
        "target_drives": torch.from_numpy(target_drives),
        "target_ops": torch.from_numpy(target_ops),
        "target_face": torch.from_numpy(target_face),
        "target_speech": torch.from_numpy(target_speech),
        "target_entity_ptr": torch.from_numpy(target_entity_ptr),
        "target_motion": torch.from_numpy(target_motion),
        "target_obj_action": torch.from_numpy(target_obj_action),
        "target_obj_ptr": torch.from_numpy(target_obj_ptr),
        "target_cue_ent_ptr": torch.from_numpy(target_cue_ent_ptr),
        "target_desire_cue": torch.from_numpy(target_desire_cue),
        "target_affect_delta": torch.from_numpy(target_affect_delta),
        "target_escalation": torch.from_numpy(target_escalation),
        "target_evc": torch.from_numpy(target_evc),
        "target_esc_ptr": torch.from_numpy(target_esc_ptr),
        "archetypes": archetypes,
    }


def _lookup_dual_embeddings(
    ids: torch.Tensor,
    use_hash: torch.Tensor,
    qwen_gpu: torch.Tensor,
    hash_gpu: torch.Tensor,
    jitter_std: float = 0.0,
) -> torch.Tensor:
    """Selects qwen3-embedding-0.6b vs hashSemanticText1024 per episode in the batch."""
    q_emb = qwen_gpu[ids]
    h_emb = hash_gpu[ids]
    view_shape = [use_hash.shape[0]] + [1] * (q_emb.ndim - 1)
    sem = torch.where(use_hash.view(*view_shape), h_emb, q_emb)
    if jitter_std > 0.0:
        non_zero = (ids > 0).unsqueeze(-1).to(sem.dtype)
        sem = sem + torch.randn_like(sem) * jitter_std * non_zero
    return sem


def _compute_binary_auroc(y_true: np.ndarray, y_score: np.ndarray) -> float:
    pos = y_true >= 0.5
    n_pos = int(np.sum(pos))
    n_neg = int(y_true.shape[0] - n_pos)
    if n_pos == 0 or n_neg == 0:
        return 1.0
    order = np.argsort(y_score)
    ranks = np.empty_like(order, dtype=np.float64)
    ranks[order] = np.arange(1, len(y_score) + 1, dtype=np.float64)
    pos_ranks_sum = float(np.sum(ranks[pos]))
    auc = (pos_ranks_sum - n_pos * (n_pos + 1) / 2.0) / float(n_pos * n_neg)
    return float(np.clip(auc, 0.0, 1.0))


def run_batch_sequence(
    model: SubconsciousCore,
    batch: Dict[str, Any],
    qwen_gpu: torch.Tensor,
    hash_gpu: torch.Tensor,
    device: torch.device,
    closed_loop: bool = False,
    emb_jitter: float = 0.0,
) -> Tuple[Dict[str, torch.Tensor], torch.Tensor]:
    use_hash = batch["use_hash"].to(device, non_blocking=True)
    scene_ids = batch["scene_ids"].to(device, non_blocking=True)
    scene_scalars = batch["scene_scalars"].to(device, non_blocking=True)
    scene_mask = batch["scene_mask"].to(device, non_blocking=True)
    body_scalars = batch["body_scalars"].to(device, non_blocking=True)
    persona_ids = batch["persona_ids"].to(device, non_blocking=True)
    persona_scalars = batch["persona_scalars"].to(device, non_blocking=True)
    goal_ids = batch["goal_ids"].to(device, non_blocking=True)
    goal_scalars = batch["goal_scalars"].to(device, non_blocking=True)
    goal_mask = batch["goal_mask"].to(device, non_blocking=True)
    stream_ids = batch["stream_ids"].to(device, non_blocking=True)
    stream_scalars = batch["stream_scalars"].to(device, non_blocking=True)
    stream_mask = batch["stream_mask"].to(device, non_blocking=True)

    scene_sem = _lookup_dual_embeddings(scene_ids, use_hash, qwen_gpu, hash_gpu, emb_jitter)
    persona_sem = _lookup_dual_embeddings(persona_ids, use_hash, qwen_gpu, hash_gpu, emb_jitter)
    goal_sem = _lookup_dual_embeddings(goal_ids, use_hash, qwen_gpu, hash_gpu, emb_jitter)
    stream_sem = _lookup_dual_embeddings(stream_ids, use_hash, qwen_gpu, hash_gpu, emb_jitter)

    if closed_loop:
        # Stage 2 Closed-Loop Rollout: compute model's own predicted affect trajectory first
        # and feed accumulated closed-loop homeostatic drift back into persona_scalars!
        with torch.no_grad():
            probe_preds, _ = model.forward_sequence_with_aux(
                scene_sem,
                scene_scalars,
                scene_mask,
                body_scalars,
                persona_sem,
                persona_scalars,
                goal_sem,
                goal_scalars,
                goal_mask,
                stream_sem,
                stream_scalars,
                stream_mask,
            )
            gt_aff = batch["target_affect_delta"].to(device, non_blocking=True)
            step_err = probe_preds["affect_delta"].float() - gt_aff
            drift = torch.zeros_like(step_err)
            acc = torch.zeros((step_err.shape[0], 6), dtype=torch.float32, device=device)
            for t in range(1, step_err.shape[1]):
                acc = 0.85 * acc + step_err[:, t - 1]
                drift[:, t] = acc
            mod_aff = persona_scalars[:, :, :6] + 0.35 * drift
            persona_scalars = torch.cat(
                [
                    torch.clamp(mod_aff[:, :, 0:1], -1.0, 1.0),
                    torch.clamp(mod_aff[:, :, 1:6], 0.0, 1.0),
                    persona_scalars[:, :, 6:],
                ],
                dim=-1,
            )

    return model.forward_sequence_with_aux(
        scene_sem,
        scene_scalars,
        scene_mask,
        body_scalars,
        persona_sem,
        persona_scalars,
        goal_sem,
        goal_scalars,
        goal_mask,
        stream_sem,
        stream_scalars,
        stream_mask,
        closed_loop_noise_std=0.02 if closed_loop else 0.0,
    )


def compute_multitask_loss(
    preds: Dict[str, torch.Tensor],
    aux_loss: torch.Tensor,
    batch: Dict[str, Any],
    device: torch.device,
) -> torch.Tensor:
    valid = batch["valid"].to(device, non_blocking=True)
    goal_mask = batch["goal_mask"].to(device, non_blocking=True)

    t_drives = batch["target_drives"].to(device, non_blocking=True)
    t_ops = batch["target_ops"].to(device, non_blocking=True)
    t_face = batch["target_face"].to(device, non_blocking=True)
    t_speech = batch["target_speech"].to(device, non_blocking=True)
    t_ent_ptr = batch["target_entity_ptr"].to(device, non_blocking=True)
    t_motion = batch["target_motion"].to(device, non_blocking=True)
    t_obj_act = batch["target_obj_action"].to(device, non_blocking=True)
    t_obj_ptr = batch["target_obj_ptr"].to(device, non_blocking=True)
    t_cue_ent = batch["target_cue_ent_ptr"].to(device, non_blocking=True)
    t_des_cue = batch["target_desire_cue"].to(device, non_blocking=True)
    t_affect = batch["target_affect_delta"].to(device, non_blocking=True)
    t_esc = batch["target_escalation"].to(device, non_blocking=True)
    t_evc = batch["target_evc"].to(device, non_blocking=True)
    t_esc_ptr = batch["target_esc_ptr"].to(device, non_blocking=True)

    loss_drives = F.binary_cross_entropy_with_logits(preds["drive_logits"][valid], t_drives[valid])
    loss_ops = F.binary_cross_entropy_with_logits(preds["op_logits"][valid], t_ops[valid])
    loss_face = F.cross_entropy(preds["face_logits"][valid], t_face[valid])
    loss_speech = F.cross_entropy(preds["speech_logits"][valid], t_speech[valid])

    ent_m = valid & (t_ent_ptr >= 0)
    loss_ent_ptr = (
        F.cross_entropy(preds["entity_pointer_logits"][ent_m], t_ent_ptr[ent_m])
        if ent_m.any()
        else torch.tensor(0.0, device=device)
    )

    m_pred = preds["motion_mod"][valid]
    m_gt = t_motion[valid]
    loss_motion_active = (
        F.smooth_l1_loss(
            preds["motion_mod"][ent_m][:, 1] / 45.0,
            t_motion[ent_m][:, 1] / 45.0,
            beta=0.12,
        )
        if ent_m.any()
        else torch.tensor(0.0, device=device)
    )
    loss_motion = (
        F.smooth_l1_loss(m_pred[:, 0], m_gt[:, 0])
        + 2.0 * F.smooth_l1_loss(m_pred[:, 1] / 45.0, m_gt[:, 1] / 45.0, beta=0.12)
        + 1.2 * loss_motion_active
        + 0.5 * F.binary_cross_entropy_with_logits(m_pred[:, 2], m_gt[:, 2])
    )

    loss_obj_act = F.cross_entropy(preds["obj_action_logits"][valid], t_obj_act[valid])

    obj_m = valid & (t_obj_ptr >= 0)
    loss_obj_ptr = (
        F.cross_entropy(preds["obj_pointer_logits"][obj_m], t_obj_ptr[obj_m])
        if obj_m.any()
        else torch.tensor(0.0, device=device)
    )

    cue_ent_m = valid & (t_cue_ent >= 0)
    loss_cue_ent = (
        F.cross_entropy(preds["cue_entity_pointer_logits"][cue_ent_m], t_cue_ent[cue_ent_m])
        if cue_ent_m.any()
        else torch.tensor(0.0, device=device)
    )

    valid_goal_slots = valid.unsqueeze(-1) & (goal_mask > 0.5)
    pos_w = torch.tensor(3.5, dtype=torch.float32, device=device)
    loss_desire_cue = F.binary_cross_entropy_with_logits(
        preds["desire_cue_logits"][valid_goal_slots],
        t_des_cue[valid_goal_slots],
        pos_weight=pos_w,
    )

    loss_affect = F.mse_loss(preds["affect_delta"][valid], t_affect[valid]) * 25.0
    loss_esc = F.cross_entropy(preds["escalation_logits"][valid], t_esc[valid])
    loss_evc = F.smooth_l1_loss(preds["evc_score"].squeeze(-1)[valid], t_evc[valid])

    esc_m = valid & (t_esc_ptr >= 0)
    loss_esc_ptr = (
        F.cross_entropy(preds["escalation_target_logits"][esc_m], t_esc_ptr[esc_m])
        if esc_m.any()
        else torch.tensor(0.0, device=device)
    )

    total = (
        1.0 * loss_drives
        + 1.0 * loss_ops
        + 1.2 * loss_face
        + 1.5 * loss_speech
        + 1.3 * loss_ent_ptr
        + 1.0 * loss_motion
        + 1.5 * loss_obj_act
        + 1.2 * loss_obj_ptr
        + 1.1 * loss_cue_ent
        + 2.3 * loss_desire_cue
        + 1.0 * loss_affect
        + 1.8 * loss_esc
        + 0.8 * loss_evc
        + 1.2 * loss_esc_ptr
        + 0.025 * aux_loss
    )
    return total


@torch.no_grad()
def evaluate_subconscious_core(
    model: SubconsciousCore,
    episodes: List[SubconsciousEpisode],
    qwen_gpu: torch.Tensor,
    hash_gpu: torch.Tensor,
    device: torch.device,
) -> Dict[str, Any]:
    model.eval()
    loader = DataLoader(
        EpisodeDataset(episodes),
        batch_size=32,
        shuffle=False,
        collate_fn=collate_subconscious_episodes,
    )

    total_ticks = 0
    esc_correct = 0
    qwen_ticks = 0
    qwen_esc_correct = 0
    hash_ticks = 0
    hash_esc_correct = 0

    face_correct = 0
    speech_correct = 0
    obj_act_correct = 0

    ent_ptr_total = 0
    ent_ptr_correct = 0
    obj_ptr_total = 0
    obj_ptr_correct = 0
    cue_ent_total = 0
    cue_ent_correct = 0
    esc_ptr_total = 0
    esc_ptr_correct = 0

    cue_y_true_chunks: List[np.ndarray] = []
    cue_y_prob_chunks: List[np.ndarray] = []

    drive_mae_sum = 0.0
    op_mae_sum = 0.0
    glance_mae_sum = 0.0

    vad_tts_ticks = 0
    vad_tts_clean = 0
    rumination_ticks = 0
    rumination_holds = 0
    overload_ticks = 0
    overload_holds = 0

    for batch in loader:
        preds, _ = run_batch_sequence(model, batch, qwen_gpu, hash_gpu, device, closed_loop=False)
        valid = batch["valid"].to(device)
        use_hash = batch["use_hash"].to(device)
        goal_mask = batch["goal_mask"].to(device)
        body_s = batch["body_scalars"].to(device)
        persona_s = batch["persona_scalars"].to(device)

        t_esc = batch["target_escalation"].to(device)
        t_face = batch["target_face"].to(device)
        t_speech = batch["target_speech"].to(device)
        t_obj_act = batch["target_obj_action"].to(device)
        t_ent_ptr = batch["target_entity_ptr"].to(device)
        t_obj_ptr = batch["target_obj_ptr"].to(device)
        t_cue_ent = batch["target_cue_ent_ptr"].to(device)
        t_esc_ptr = batch["target_esc_ptr"].to(device)
        t_des_cue = batch["target_desire_cue"].to(device)
        t_drives = batch["target_drives"].to(device)
        t_ops = batch["target_ops"].to(device)
        t_motion = batch["target_motion"].to(device)

        p_esc = preds["escalation_logits"].argmax(dim=-1)
        p_face = preds["face_logits"].argmax(dim=-1)
        p_speech = preds["speech_logits"].argmax(dim=-1)
        p_obj_act = preds["obj_action_logits"].argmax(dim=-1)

        n_v = int(valid.sum().item())
        total_ticks += n_v
        esc_correct += int((p_esc[valid] == t_esc[valid]).sum().item())
        face_correct += int((p_face[valid] == t_face[valid]).sum().item())
        speech_correct += int((p_speech[valid] == t_speech[valid]).sum().item())
        obj_act_correct += int((p_obj_act[valid] == t_obj_act[valid]).sum().item())

        hash_grid = use_hash.unsqueeze(1).expand_as(valid)
        qm = valid & (~hash_grid)
        hm = valid & hash_grid
        if qm.any():
            qwen_ticks += int(qm.sum().item())
            qwen_esc_correct += int((p_esc[qm] == t_esc[qm]).sum().item())
        if hm.any():
            hash_ticks += int(hm.sum().item())
            hash_esc_correct += int((p_esc[hm] == t_esc[hm]).sum().item())

        em = valid & (t_ent_ptr >= 0)
        if em.any():
            ent_ptr_total += int(em.sum().item())
            ent_ptr_correct += int(
                (preds["entity_pointer_logits"].argmax(dim=-1)[em] == t_ent_ptr[em]).sum().item()
            )

        om = valid & (t_obj_ptr >= 0)
        if om.any():
            obj_ptr_total += int(om.sum().item())
            obj_ptr_correct += int((preds["obj_pointer_logits"].argmax(dim=-1)[om] == t_obj_ptr[om]).sum().item())

        cm = valid & (t_cue_ent >= 0)
        if cm.any():
            cue_ent_total += int(cm.sum().item())
            cue_ent_correct += int(
                (preds["cue_entity_pointer_logits"].argmax(dim=-1)[cm] == t_cue_ent[cm]).sum().item()
            )

        esm = valid & (t_esc_ptr >= 0)
        if esm.any():
            esc_ptr_total += int(esm.sum().item())
            esc_ptr_correct += int(
                (preds["escalation_target_logits"].argmax(dim=-1)[esm] == t_esc_ptr[esm]).sum().item()
            )

        vg = valid.unsqueeze(-1) & (goal_mask > 0.5)
        if vg.any():
            cue_probs = torch.sigmoid(preds["desire_cue_logits"][vg]).cpu().numpy()
            cue_gt = (t_des_cue[vg] >= 0.5).to(torch.float32).cpu().numpy()
            cue_y_prob_chunks.append(cue_probs)
            cue_y_true_chunks.append(cue_gt)

        drive_mae_sum += float(
            torch.abs(torch.sigmoid(preds["drive_logits"][valid]) * 100.0 - t_drives[valid] * 100.0).mean().item()
        ) * n_v
        op_mae_sum += float(
            torch.abs(torch.sigmoid(preds["op_logits"][valid]) * 100.0 - t_ops[valid] * 100.0).mean().item()
        ) * n_v
        glance_mae_sum += float(
            torch.abs(preds["motion_mod"][valid][:, 1] - t_motion[valid][:, 1]).mean().item()
        ) * n_v

        vad_mask = valid & ((body_s[:, :, BODY_MIC_VAD_ACTIVE] > 0.5) | (body_s[:, :, BODY_KOKORO_TTS_SPEAKING] > 0.5))
        if vad_mask.any():
            vad_tts_ticks += int(vad_mask.sum().item())
            vad_tts_clean += int(
                (
                    (p_speech[vad_mask] == SPEECH_INDEX["silent"])
                    & (p_esc[vad_mask] == ESCALATION_INDEX["hold_subconscious"])
                )
                .sum()
                .item()
            )

        ov_mask = valid & (body_s[:, :, BODY_LLM_9B_BUSY] > 0.5) & (persona_s[:, :, PERSONA_COGNITIVE_LOAD] > 0.75)
        if ov_mask.any():
            overload_ticks += int(ov_mask.sum().item())
            overload_holds += int((p_esc[ov_mask] == ESCALATION_INDEX["hold_subconscious"]).sum().item())

        for b_i, arch in enumerate(batch["archetypes"]):
            if arch == "anti_rumination_saturation_guard":
                v_i = valid[b_i]
                rumination_ticks += int(v_i.sum().item())
                rumination_holds += int((p_esc[b_i][v_i] == ESCALATION_INDEX["hold_subconscious"]).sum().item())

    all_cue_true = np.concatenate(cue_y_true_chunks) if cue_y_true_chunks else np.zeros(1)
    all_cue_prob = np.concatenate(cue_y_prob_chunks) if cue_y_prob_chunks else np.zeros(1)
    cue_auroc = _compute_binary_auroc(all_cue_true, all_cue_prob)
    cue_pred_bin = all_cue_prob >= 0.5
    cue_true_bin = all_cue_true >= 0.5
    tp = float(np.sum(cue_pred_bin & cue_true_bin))
    fp = float(np.sum(cue_pred_bin & (~cue_true_bin)))
    fn = float(np.sum((~cue_pred_bin) & cue_true_bin))
    cue_prec = tp / max(1.0, tp + fp)
    cue_rec = tp / max(1.0, tp + fn)
    cue_f1 = 2.0 * cue_prec * cue_rec / max(1e-8, cue_prec + cue_rec)

    return {
        "total_ticks": total_ticks,
        "cortex_escalation_accuracy": round(esc_correct / max(1, total_ticks), 4),
        "qwen3_space_escalation_accuracy": round(qwen_esc_correct / max(1, qwen_ticks), 4),
        "hash_space_escalation_accuracy": round(hash_esc_correct / max(1, hash_ticks), 4),
        "reflex_face_accuracy": round(face_correct / max(1, total_ticks), 4),
        "reflex_speech_accuracy": round(speech_correct / max(1, total_ticks), 4),
        "reflex_entity_pointer_accuracy": round(ent_ptr_correct / max(1, ent_ptr_total), 4),
        "objective_action_accuracy": round(obj_act_correct / max(1, total_ticks), 4),
        "objective_pointer_accuracy": round(obj_ptr_correct / max(1, obj_ptr_total), 4),
        "cue_entity_pointer_accuracy": round(cue_ent_correct / max(1, cue_ent_total), 4),
        "escalation_pointer_accuracy": round(esc_ptr_correct / max(1, esc_ptr_total), 4),
        "desire_cue_auroc": round(cue_auroc, 4),
        "desire_cue_f1": round(cue_f1, 4),
        "desire_cue_precision": round(cue_prec, 4),
        "desire_cue_recall": round(cue_rec, 4),
        "drive_score_mae": round(drive_mae_sum / max(1, total_ticks), 3),
        "operation_score_mae": round(op_mae_sum / max(1, total_ticks), 3),
        "glance_mae_deg": round(glance_mae_sum / max(1, total_ticks), 3),
        "mic_vad_tts_non_interference_rate": round(vad_tts_clean / max(1, vad_tts_ticks), 4),
        "anti_rumination_hold_rate": round(rumination_holds / max(1, rumination_ticks), 4),
        "overload_hold_rate": round(overload_holds / max(1, overload_ticks), 4),
    }


def export_subconscious_bundle(
    model: SubconsciousCore,
    output_dir: Path,
    tables: PhraseBankTables,
    val_episodes: List[SubconsciousEpisode],
    metrics: Dict[str, Any],
    train_meta: Dict[str, Any],
) -> float:
    output_dir.mkdir(parents=True, exist_ok=True)
    cpu_model = model.to("cpu").eval()
    cfg = cpu_model.cfg

    onnx_path = output_dir / "subconscious_core_v1.onnx"
    weights_path = output_dir / "subconscious_core_v1.weights.bin"
    manifest_path = output_dir / "subconscious_core_v1.manifest.json"

    dummy_inputs = (
        torch.zeros((1, cfg.max_scene, cfg.sem_dim), dtype=torch.float32),
        torch.zeros((1, cfg.max_scene, SCENE_ENTITY_SCALAR_DIM), dtype=torch.float32),
        torch.zeros((1, cfg.max_scene), dtype=torch.float32),
        torch.zeros((1, BODY_COMPUTE_SCALAR_DIM), dtype=torch.float32),
        torch.zeros((1, cfg.sem_dim), dtype=torch.float32),
        torch.zeros((1, PERSONA_AFFECT_SCALAR_DIM), dtype=torch.float32),
        torch.zeros((1, cfg.max_goals, cfg.sem_dim), dtype=torch.float32),
        torch.zeros((1, cfg.max_goals, GOAL_OBJECTIVE_SCALAR_DIM), dtype=torch.float32),
        torch.zeros((1, cfg.max_goals), dtype=torch.float32),
        torch.zeros((1, cfg.max_stream, cfg.sem_dim), dtype=torch.float32),
        torch.zeros((1, cfg.max_stream, STREAM_MEMORY_SCALAR_DIM), dtype=torch.float32),
        torch.zeros((1, cfg.max_stream), dtype=torch.float32),
        torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32),
    )

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        torch.onnx.export(
            cpu_model,
            dummy_inputs,
            str(onnx_path),
            export_params=True,
            opset_version=17,
            do_constant_folding=True,
            input_names=list(ONNX_INPUT_NAMES),
            output_names=list(ONNX_OUTPUT_NAMES),
            dynamo=False,
        )

    onnx_proto = onnx.load(str(onnx_path))
    onnx.checker.check_model(onnx_proto)
    sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])

    # Serialize deterministic little-endian IEEE-754 Float32 tensor table
    state = cpu_model.state_dict()
    tensor_layouts: List[Dict[str, Any]] = []
    np_tensors: Dict[str, np.ndarray] = {}
    chunks: List[bytes] = []
    float_offset = 0

    for name, param in state.items():
        arr = param.detach().cpu().numpy().astype("<f4", copy=True)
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

    # Pick a rich mid-walk Greg encounter episode using hash embeddings so TypeScript unit tests
    # can reconstruct exact 1024-d semantic vectors directly from phrase strings via hashSemanticText1024!
    chosen_ep: SubconsciousEpisode | None = None
    for ep in val_episodes:
        if ep.archetype == "mid_walk_owner_encounter_while_searching" and ep.use_hash_space:
            chosen_ep = ep
            break
    if chosen_ep is None:
        chosen_ep = val_episodes[0]

    n_golden = min(8, chosen_ep.length)
    h_ort = np.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=np.float32)
    h_ref = np.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=np.float32)

    golden_steps: List[Dict[str, Any]] = []
    max_abs_diff = 0.0

    for t in range(n_golden):
        s_phrases = [tables.phrases[int(chosen_ep.scene_ids[t, i])] for i in range(cfg.max_scene) if chosen_ep.scene_mask[t, i] > 0.5]
        g_phrases = [tables.phrases[int(chosen_ep.goal_ids[t, i])] for i in range(cfg.max_goals) if chosen_ep.goal_mask[t, i] > 0.5]
        m_phrases = [tables.phrases[int(chosen_ep.stream_ids[t, i])] for i in range(cfg.max_stream) if chosen_ep.stream_mask[t, i] > 0.5]
        p_phrase = tables.phrases[int(chosen_ep.persona_ids[t])]

        s_sem = np.zeros((1, cfg.max_scene, cfg.sem_dim), dtype=np.float32)
        s_scal = np.zeros((1, cfg.max_scene, SCENE_ENTITY_SCALAR_DIM), dtype=np.float32)
        s_mask = np.zeros((1, cfg.max_scene), dtype=np.float32)
        for idx, ph in enumerate(s_phrases):
            s_sem[0, idx] = tables.hash_table[tables.phrase_to_id[ph]]
            s_scal[0, idx] = np.round(chosen_ep.scene_scalars[t, idx], 6).astype(np.float32)
            s_mask[0, idx] = 1.0

        g_sem = np.zeros((1, cfg.max_goals, cfg.sem_dim), dtype=np.float32)
        g_scal = np.zeros((1, cfg.max_goals, GOAL_OBJECTIVE_SCALAR_DIM), dtype=np.float32)
        g_mask = np.zeros((1, cfg.max_goals), dtype=np.float32)
        for idx, ph in enumerate(g_phrases):
            g_sem[0, idx] = tables.hash_table[tables.phrase_to_id[ph]]
            g_scal[0, idx] = np.round(chosen_ep.goal_scalars[t, idx], 6).astype(np.float32)
            g_mask[0, idx] = 1.0

        m_sem = np.zeros((1, cfg.max_stream, cfg.sem_dim), dtype=np.float32)
        m_scal = np.zeros((1, cfg.max_stream, STREAM_MEMORY_SCALAR_DIM), dtype=np.float32)
        m_mask = np.zeros((1, cfg.max_stream), dtype=np.float32)
        for idx, ph in enumerate(m_phrases):
            m_sem[0, idx] = tables.hash_table[tables.phrase_to_id[ph]]
            m_scal[0, idx] = np.round(chosen_ep.stream_scalars[t, idx], 6).astype(np.float32)
            m_mask[0, idx] = 1.0

        b_scal = np.round(chosen_ep.body_scalars[t : t + 1], 6).astype(np.float32)
        p_scal = np.round(chosen_ep.persona_scalars[t : t + 1], 6).astype(np.float32)
        p_sem = tables.hash_table[tables.phrase_to_id[p_phrase]][None, :].astype(np.float32)

        ort_feed = {
            "scene_sem": s_sem,
            "scene_scalars": s_scal,
            "scene_mask": s_mask,
            "body_scalars": b_scal,
            "persona_sem": p_sem,
            "persona_scalars": p_scal,
            "goal_sem": g_sem,
            "goal_scalars": g_scal,
            "goal_mask": g_mask,
            "stream_sem": m_sem,
            "stream_scalars": m_scal,
            "stream_mask": m_mask,
            "h_in": h_ort,
        }
        ref_feed = dict(ort_feed)
        ref_feed["h_in"] = h_ref

        ort_outs = sess.run(list(ONNX_OUTPUT_NAMES), ort_feed)
        ref_outs = numpy_reference_step(np_tensors, ref_feed, cfg)

        ort_map = {name: ort_outs[i][0] for i, name in enumerate(ONNX_OUTPUT_NAMES)}
        step_diff = max(
            float(np.max(np.abs(ort_map[name] - ref_outs[name]))) for name in ONNX_OUTPUT_NAMES
        )
        max_abs_diff = max(max_abs_diff, step_diff)

        h_ort = ort_outs[-1]
        h_ref = ref_outs["h_out"][None, :, :]

        golden_steps.append(
            {
                "scenePhrases": s_phrases,
                "sceneScalars": [s_scal[0, i].tolist() for i in range(len(s_phrases))],
                "bodyScalars": b_scal[0].tolist(),
                "personaPhrase": p_phrase,
                "personaScalars": p_scal[0].tolist(),
                "goalPhrases": g_phrases,
                "goalScalars": [g_scal[0, i].tolist() for i in range(len(g_phrases))],
                "streamPhrases": m_phrases,
                "streamScalars": [m_scal[0, i].tolist() for i in range(len(m_phrases))],
                "ortOutputs": {
                    name: [float(v) for v in ort_map[name].reshape(-1).tolist()]
                    for name in ONNX_OUTPUT_NAMES[:-1]
                },
                "ortHiddenLayer0Head8": [float(v) for v in h_ort[0, 0, :8].tolist()],
                "ortHiddenLayer3Head8": [float(v) for v in h_ort[0, 3, :8].tolist()],
            }
        )

    if max_abs_diff > 1e-4:
        raise RuntimeError(f"ONNX Runtime <-> Sparse Float32 reference parity exceeded 1e-4: {max_abs_diff}")

    manifest = {
        "modelId": SUBCONSCIOUS_CONTRACT_VERSION,
        "contractVersion": SUBCONSCIOUS_CONTRACT_VERSION,
        "schemaVersion": 1,
        "architecture": asdict(cfg),
        "enums": {
            "driveChannels": list(DRIVE_CHANNELS),
            "canonicalOperations": list(CANONICAL_AUTONOMY_OPERATIONS),
            "faceExpressions": list(REFLEX_FACE_EXPRESSIONS),
            "speechActs": list(FAST_SOCIAL_SPEECH_ACTS),
            "objectiveActions": list(OBJECTIVE_MODULATION_ACTIONS),
            "escalationActions": list(CORTEX_ESCALATION_ACTIONS),
        },
        "onnxFile": onnx_path.name,
        "onnxSha256": onnx_sha256,
        "weightsFile": weights_path.name,
        "weightsSha256": weights_sha256,
        "totalFloats": float_offset,
        "parameterCount": int(sum(p.numel() for p in cpu_model.parameters())),
        "tensors": tensor_layouts,
        "training": train_meta,
        "evaluation": metrics,
        "ortKernelMaxAbsDiff": max_abs_diff,
        "goldenRollout": {
            "archetype": chosen_ep.archetype,
            "embeddingMode": "hashSemanticText1024",
            "steps": golden_steps,
        },
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    print(f"[subconscious-core] Exported ONNX:     {onnx_path} ({onnx_path.stat().st_size:,} bytes)")
    print(f"[subconscious-core] Exported Weights:  {weights_path} ({weights_path.stat().st_size:,} bytes)")
    print(
        f"[subconscious-core] Exported Manifest: {manifest_path} "
        f"(ORT <-> Sparse Float32 max_abs_diff = {max_abs_diff:.2e})"
    )
    return max_abs_diff


def main() -> None:
    repo_root = Path(__file__).resolve().parents[3]
    default_out = repo_root / "out" / "subconscious-governor" / "active"

    parser = argparse.ArgumentParser(description="Train & export Generation 5 SubconsciousCore v1")
    parser.add_argument("--output-dir", type=str, default=str(default_out))
    parser.add_argument("--train-episodes", type=int, default=4400)
    parser.add_argument("--val-episodes", type=int, default=600)
    parser.add_argument("--stage1-epochs", type=int, default=8)
    parser.add_argument("--stage2-epochs", type=int, default=3)
    parser.add_argument("--batch-size", type=int, default=24)
    parser.add_argument("--lr", type=float, default=1.9e-3)
    parser.add_argument("--seed", type=int, default=20261204)
    parser.add_argument("--device", type=str, default="auto", choices=["auto", "cpu", "cuda"])
    args = parser.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = (
        torch.device("cuda" if torch.cuda.is_available() else "cpu")
        if args.device == "auto"
        else torch.device(args.device)
    )
    if device.type == "cuda":
        torch.cuda.reset_peak_memory_stats(device)

    t0 = time.time()
    print(f"[subconscious-core] Building dual-space phrase bank (qwen3-embedding-0.6b + hashSemanticText1024)...")
    tables = build_phrase_bank_tables()
    print(
        f"[subconscious-core] Phrase bank: {len(tables.phrases)} phrases | "
        f"qwen3 live/cached={tables.qwen_live_available}"
    )

    print(
        f"[subconscious-core] Generating {args.train_episodes} train + {args.val_episodes} val 5Hz episodes..."
    )
    train_eps = generate_subconscious_dataset(
        args.train_episodes, tables, seed=args.seed, hash_ratio=0.30, is_val=False
    )
    val_eps = generate_subconscious_dataset(
        args.val_episodes, tables, seed=args.seed + 99991, hash_ratio=0.30, is_val=True
    )
    train_steps = sum(ep.length for ep in train_eps)
    val_steps = sum(ep.length for ep in val_eps)
    print(
        f"[subconscious-core] Dataset ready in {time.time() - t0:.2f}s: "
        f"{len(train_eps)} train eps ({train_steps:,} steps) + "
        f"{len(val_eps)} val eps ({val_steps:,} steps) = {train_steps + val_steps:,} recurrent steps!"
    )

    qwen_gpu = torch.from_numpy(tables.qwen_table).to(device)
    hash_gpu = torch.from_numpy(tables.hash_table).to(device)

    cfg = SubconsciousModelConfig()
    model = SubconsciousCore(cfg).to(device)
    param_count = sum(p.numel() for p in model.parameters())
    print(f"[subconscious-core] Device: {device} | SubconsciousCore parameters: {param_count:,}")

    train_loader = DataLoader(
        EpisodeDataset(train_eps),
        batch_size=args.batch_size,
        shuffle=True,
        collate_fn=collate_subconscious_episodes,
    )

    total_epochs = args.stage1_epochs + args.stage2_epochs
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=total_epochs, eta_min=6e-5)

    best_score = -1.0
    best_state: Dict[str, torch.Tensor] | None = None
    best_metrics: Dict[str, Any] = {}

    for epoch in range(1, total_epochs + 1):
        in_stage2 = epoch > args.stage1_epochs
        if epoch == args.stage1_epochs + 1:
            print(
                f"[subconscious-core] === Entering Stage 2: Closed-Loop Recurrent Fine-Tuning "
                f"(epochs {epoch}..{total_epochs}) ==="
            )
            best_score = -1.0
            for pg in optimizer.param_groups:
                pg["lr"] = min(pg["lr"], 3.5e-4)

        model.train()
        ep_loss_sum = 0.0
        n_batches = 0
        ep_t0 = time.time()

        for batch in train_loader:
            optimizer.zero_grad(set_to_none=True)
            with torch.amp.autocast(device_type=device.type, dtype=torch.bfloat16, enabled=(device.type == "cuda")):
                preds, aux_loss = run_batch_sequence(
                    model,
                    batch,
                    qwen_gpu,
                    hash_gpu,
                    device,
                    closed_loop=in_stage2,
                    emb_jitter=0.02,
                )
                loss = compute_multitask_loss(preds, aux_loss, batch, device)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.5)
            optimizer.step()

            ep_loss_sum += float(loss.item())
            n_batches += 1

        scheduler.step()
        ep_sec = time.time() - ep_t0

        if epoch == 1 or epoch % 2 == 0 or epoch == args.stage1_epochs or epoch == total_epochs:
            val_m = evaluate_subconscious_core(model, val_eps, qwen_gpu, hash_gpu, device)
            composite = (
                0.22 * val_m["cortex_escalation_accuracy"]
                + 0.14 * val_m["reflex_face_accuracy"]
                + 0.16 * val_m["reflex_speech_accuracy"]
                + 0.14 * val_m["reflex_entity_pointer_accuracy"]
                + 0.14 * val_m["objective_action_accuracy"]
                + 0.08 * val_m["objective_pointer_accuracy"]
                + 0.12 * val_m["desire_cue_f1"]
            )
            peak_mib = (
                torch.cuda.max_memory_allocated(device) / (1024.0 * 1024.0)
                if device.type == "cuda"
                else 0.0
            )
            stage_tag = "S2-CL" if in_stage2 else "S1-TF"
            print(
                f"  [{stage_tag}] Epoch {epoch:02d}/{total_epochs} ({ep_sec:.1f}s, {peak_mib:.0f} MiB) "
                f"| loss={ep_loss_sum / max(1, n_batches):.4f} "
                f"| esc={val_m['cortex_escalation_accuracy']:.4f} "
                f"| face={val_m['reflex_face_accuracy']:.4f} "
                f"| spch={val_m['reflex_speech_accuracy']:.4f} "
                f"| ent_ptr={val_m['reflex_entity_pointer_accuracy']:.4f} "
                f"| obj={val_m['objective_action_accuracy']:.4f}/{val_m['objective_pointer_accuracy']:.4f} "
                f"| cue_F1={val_m['desire_cue_f1']:.4f} (AUC={val_m['desire_cue_auroc']:.4f})"
            )
            if composite >= best_score:
                best_score = composite
                best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
                best_metrics = val_m

    assert best_state is not None
    model.load_state_dict(best_state)
    peak_vram_mib = (
        round(torch.cuda.max_memory_allocated(device) / (1024.0 * 1024.0), 1)
        if device.type == "cuda"
        else 0.0
    )
    elapsed_s = round(time.time() - t0, 2)

    print(
        f"[subconscious-core] Training complete in {elapsed_s}s | Peak PyTorch VRAM: {peak_vram_mib} MiB"
    )
    print(f"[subconscious-core] Best held-out validation metrics:\n{json.dumps(best_metrics, indent=2)}")

    # Assert strict validation quality gates
    assert best_metrics["cortex_escalation_accuracy"] >= 0.95, best_metrics
    assert best_metrics["reflex_face_accuracy"] >= 0.95, best_metrics
    assert best_metrics["reflex_speech_accuracy"] >= 0.95, best_metrics
    assert best_metrics["reflex_entity_pointer_accuracy"] >= 0.96, best_metrics
    assert best_metrics["objective_action_accuracy"] >= 0.95, best_metrics
    assert best_metrics["objective_pointer_accuracy"] >= 0.95, best_metrics
    assert best_metrics["desire_cue_auroc"] >= 0.95, best_metrics
    assert best_metrics["desire_cue_f1"] >= 0.95, best_metrics
    assert peak_vram_mib <= 2560.0, f"Exceeded 2.5 GiB VRAM budget: {peak_vram_mib} MiB"

    export_subconscious_bundle(
        model=model,
        output_dir=Path(args.output_dir),
        tables=tables,
        val_episodes=val_eps,
        metrics=best_metrics,
        train_meta={
            "trainEpisodes": args.train_episodes,
            "valEpisodes": args.val_episodes,
            "trainTimesteps": train_steps,
            "valTimesteps": val_steps,
            "stage1Epochs": args.stage1_epochs,
            "stage2Epochs": args.stage2_epochs,
            "batchSize": args.batch_size,
            "seed": args.seed,
            "device": str(device),
            "peakCudaMemoryMiB": peak_vram_mib,
            "elapsedSeconds": elapsed_s,
            "qwen3LiveEmbeddingsUsed": tables.qwen_live_available,
            "hashEpisodeRatio": 0.30,
            "archetypes": list(ARCHETYPE_NAMES),
        },
    )


if __name__ == "__main__":
    main()
