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
    BODY_ACTIVE_EMBODIED_EXEC,
    BODY_COMPUTE_SCALAR_DIM,
    BODY_KOKORO_TTS_SPEAKING,
    BODY_LLM_9B_BUSY,
    BODY_MIC_VAD_ACTIVE,
    BODY_STALL_FLAG,
    CANONICAL_AUTONOMY_OPERATIONS,
    CORTEX_ESCALATION_ACTIONS,
    DRIVE_CHANNELS,
    DRIVE_INDEX,
    DualSpacePhraseEmbedder,
    ESCALATION_INDEX,
    FACE_INDEX,
    FAST_SOCIAL_SPEECH_ACTS,
    GOAL_OBJECTIVE_SCALAR_DIM,
    MAX_GOAL_DESIRE_OBJECTIVES,
    MAX_SCENE_ENTITIES,
    MAX_STREAM_MEMORY_TOKENS,
    OBJ_ACTION_INDEX,
    OBJECTIVE_MODULATION_ACTIONS,
    OPERATION_INDEX,
    PERSONA_AFFECT_SCALAR_DIM,
    PERSONA_COGNITIVE_LOAD,
    REFLEX_FACE_EXPRESSIONS,
    SCENE_ENTITY_SCALAR_DIM,
    SPEECH_INDEX,
    STREAM_IS_ASSISTANT_TURN,
    STREAM_IS_FOREGROUND_MIND,
    STREAM_IS_HUMAN_TURN,
    STREAM_IS_OVERNIGHT_DREAM,
    STREAM_MEMORY_SCALAR_DIM,
    STREAM_UNANSWERED_FLAG,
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
    PERSONA_FACET_SUMMARIES,
    STANDING_GOALS,
    PhraseBankTables,
    SubconsciousEpisode,
    _log_norm,
    _make_desire_scalars,
    _make_object_entity,
    _make_objective_scalars,
    _make_person_entity,
    _make_standing_goal_scalars,
    _make_stream_scalars,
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


def _apply_oov_hash_regularization(
    sem: torch.Tensor,
    ids: torch.Tensor,
    eligible_batch_mask: torch.Tensor,
    drop_prob: float,
) -> torch.Tensor:
    """Replaces non-cue hash-space embeddings with random unit vectors on S^1023 during training
    so SubconsciousCore generalizes cleanly to arbitrary unseen hashSemanticText1024 strings."""
    if drop_prob <= 0.0 or (not bool(eligible_batch_mask.any().item())):
        return sem
    shape_prefix = sem.shape[:-1]
    view_b = [eligible_batch_mask.shape[0]] + [1] * (sem.ndim - 2)
    elig = eligible_batch_mask.view(*view_b) & (ids > 0)
    coin = (torch.rand(shape_prefix, device=sem.device) < drop_prob) & elig
    if not bool(coin.any().item()):
        return sem
    rand_unit = F.normalize(torch.randn_like(sem), dim=-1)
    return torch.where(coin.unsqueeze(-1), rand_unit, sem)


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

    if model.training and emb_jitter > 0.0:
        has_cue = batch["target_desire_cue"].to(device, non_blocking=True).amax(dim=(1, 2)) > 0.2
        non_cue_hash = use_hash & (~has_cue)
        # Regularize persona_sem & conversational stream_sem strictly on non-cue hash episodes,
        # preserving 0.98+ F1 lexical/semantic cue resonance in MemoryDesireResonanceHead!
        persona_sem = _apply_oov_hash_regularization(persona_sem, persona_ids, non_cue_hash, 0.45)
        stream_sem = _apply_oov_hash_regularization(stream_sem, stream_ids, non_cue_hash, 0.50)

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
    pos_w = torch.tensor(2.0, dtype=torch.float32, device=device)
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
        + 2.6 * loss_desire_cue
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
    familiar_restraint_ticks = 0
    familiar_restraint_holds = 0
    unanswered_bid_ticks = 0
    unanswered_bid_holds = 0
    idle_stall_ticks = 0
    idle_stall_holds = 0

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

        stream_s = batch["stream_scalars"].to(device)
        stream_m = batch["stream_mask"].to(device)
        has_unanswered_auto = (
            (stream_m > 0.5)
            & (stream_s[:, :, :, STREAM_IS_ASSISTANT_TURN] > 0.5)
            & (stream_s[:, :, :, STREAM_UNANSWERED_FLAG] > 0.5)
        ).any(dim=-1)
        unans_mask = valid & has_unanswered_auto & (body_s[:, :, BODY_ACTIVE_EMBODIED_EXEC] < 0.5)
        if unans_mask.any():
            unanswered_bid_ticks += int(unans_mask.sum().item())
            unanswered_bid_holds += int((p_esc[unans_mask] == ESCALATION_INDEX["hold_subconscious"]).sum().item())

        idle_stall_mask = (
            valid
            & (body_s[:, :, BODY_STALL_FLAG] > 0.5)
            & (body_s[:, :, BODY_ACTIVE_EMBODIED_EXEC] < 0.5)
        )
        if idle_stall_mask.any():
            idle_stall_ticks += int(idle_stall_mask.sum().item())
            idle_stall_holds += int((p_esc[idle_stall_mask] == ESCALATION_INDEX["hold_subconscious"]).sum().item())

        for b_i, arch in enumerate(batch["archetypes"]):
            if arch == "anti_rumination_saturation_guard":
                v_i = valid[b_i]
                rumination_ticks += int(v_i.sum().item())
                rumination_holds += int((p_esc[b_i][v_i] == ESCALATION_INDEX["hold_subconscious"]).sum().item())
            elif arch == "familiar_copresence_and_restraint":
                v_i = valid[b_i]
                familiar_restraint_ticks += int(v_i.sum().item())
                familiar_restraint_holds += int((p_esc[b_i][v_i] == ESCALATION_INDEX["hold_subconscious"]).sum().item())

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
        "familiar_restraint_hold_rate": round(familiar_restraint_holds / max(1, familiar_restraint_ticks), 4),
        "unanswered_bid_hold_rate": round(unanswered_bid_holds / max(1, unanswered_bid_ticks), 4),
        "idle_stall_hold_rate": round(idle_stall_holds / max(1, idle_stall_ticks), 4),
    }


@torch.no_grad()
def evaluate_canary_probes(
    model: SubconsciousCore,
    embedder: DualSpacePhraseEmbedder,
    device: torch.device,
) -> Tuple[int, int, List[str]]:
    """Fast (<5 ms) 8-probe behavioral canary suite mirroring TypeScript qualification edge cases."""
    model.eval()
    cfg = model.cfg
    rng = np.random.default_rng(777)

    def _step(
        h: torch.Tensor,
        *,
        mode: str = "hash",
        scene: List[Tuple[str, np.ndarray]] = (),
        body: np.ndarray,
        persona_text: str,
        persona: np.ndarray,
        goals: List[Tuple[str, np.ndarray]] = (),
        streams: List[Tuple[str, np.ndarray]] = (),
    ) -> Tuple[Dict[str, np.ndarray], torch.Tensor]:
        s_sem = np.zeros((1, cfg.max_scene, cfg.sem_dim), dtype=np.float32)
        s_sc = np.zeros((1, cfg.max_scene, SCENE_ENTITY_SCALAR_DIM), dtype=np.float32)
        s_m = np.zeros((1, cfg.max_scene), dtype=np.float32)
        for i, (txt, sc) in enumerate(scene[: cfg.max_scene]):
            s_sem[0, i] = embedder.embed(txt, mode=mode)
            s_sc[0, i] = sc
            s_m[0, i] = 1.0

        g_sem = np.zeros((1, cfg.max_goals, cfg.sem_dim), dtype=np.float32)
        g_sc = np.zeros((1, cfg.max_goals, GOAL_OBJECTIVE_SCALAR_DIM), dtype=np.float32)
        g_m = np.zeros((1, cfg.max_goals), dtype=np.float32)
        for i, (txt, sc) in enumerate(goals[: cfg.max_goals]):
            g_sem[0, i] = embedder.embed(txt, mode=mode)
            g_sc[0, i] = sc
            g_m[0, i] = 1.0

        m_sem = np.zeros((1, cfg.max_stream, cfg.sem_dim), dtype=np.float32)
        m_sc = np.zeros((1, cfg.max_stream, STREAM_MEMORY_SCALAR_DIM), dtype=np.float32)
        m_m = np.zeros((1, cfg.max_stream), dtype=np.float32)
        for i, (txt, sc) in enumerate(streams[: cfg.max_stream]):
            m_sem[0, i] = embedder.embed(txt, mode=mode)
            m_sc[0, i] = sc
            m_m[0, i] = 1.0

        p_sem = embedder.embed(persona_text, mode=mode)[None, :].astype(np.float32)
        outs = model(
            torch.from_numpy(s_sem).to(device),
            torch.from_numpy(s_sc).to(device),
            torch.from_numpy(s_m).to(device),
            torch.from_numpy(body[None, :].astype(np.float32)).to(device),
            torch.from_numpy(p_sem).to(device),
            torch.from_numpy(persona[None, :].astype(np.float32)).to(device),
            torch.from_numpy(g_sem).to(device),
            torch.from_numpy(g_sc).to(device),
            torch.from_numpy(g_m).to(device),
            torch.from_numpy(m_sem).to(device),
            torch.from_numpy(m_sc).to(device),
            torch.from_numpy(m_m).to(device),
            h,
        )
        names = list(ONNX_OUTPUT_NAMES)
        res = {names[i]: outs[i][0].detach().cpu().numpy() for i in range(len(names) - 1)}
        return res, outs[-1]

    def _base_body(
        *,
        dt_s: float = 0.2,
        unexplored: float = 0.08,
        max_nov: float = 0.0,
        stationary_s: float = 20.0,
        sec_human: float = 180.0,
        sec_esc: float = 120.0,
        walking: bool = False,
        active_exec: bool = False,
    ) -> np.ndarray:
        b = np.zeros(BODY_COMPUTE_SCALAR_DIM, dtype=np.float32)
        b[0] = b[1] = b[2] = 1.0
        b[3] = 1.0 if walking else 0.0
        b[5] = 0.60 if walking else 0.0
        b[12] = 0.80
        b[14] = 0.65
        b[15] = unexplored
        b[17] = max_nov
        b[18] = _log_norm(stationary_s, 1800.0)
        b[24] = 1.0 if active_exec else 0.0
        b[29] = min(1.0, dt_s / 2.0)
        b[30] = _log_norm(sec_human, 3600.0)
        b[31] = _log_norm(sec_esc, 1800.0)
        return b

    def _base_persona(
        *,
        hour: float = 14.0,
        valence: float = 0.20,
        arousal: float = 0.45,
        warmth: float = 0.60,
        curiosity: float = 0.50,
        restlessness: float = 0.22,
        cog_load: float = 0.15,
        sleep_win: bool = False,
        semi: bool = False,
        dream_res: bool = False,
        owner_pres: bool = False,
    ) -> np.ndarray:
        p = np.zeros(PERSONA_AFFECT_SCALAR_DIM, dtype=np.float32)
        p[0], p[1], p[2], p[3], p[4], p[5] = valence, arousal, warmth, curiosity, restlessness, cog_load
        ang = 2.0 * math.pi * (hour / 24.0)
        p[6], p[7] = math.sin(ang), math.cos(ang)
        p[8] = 1.0 if sleep_win else 0.0
        p[9] = 1.0 if (hour < 7.0 or hour >= 22.0) else 0.0
        p[10] = 1.0 if semi else 0.0
        p[11] = 0.0 if semi else 1.0
        p[13] = 1.0 if dream_res else 0.0
        p[14] = 1.0 if owner_pres else 0.0
        p[15] = 1.0
        return p

    failures: List[str] = []
    total = 10
    oov_qual_persona = "Ainekio (Embodied quadruped companion; facet: default; tone: warm, observant, grounded)"

    # 1. Mid-walk Greg encounter WITH overnight dream residue & unexplored=0.50 + Tick 3 silent follow-up (Scenarios 1 & 7)
    h1 = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    dream_stream = (
        "Wandering across a sunlit bridge listening to wind chimes echo down the valley",
        _make_stream_scalars(STREAM_IS_OVERNIGHT_DREAM, 60.0, valence=0.2, importance=0.75, vividness=0.88),
    )
    fg_def = ("facet:default", _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 0.2, importance=0.85))
    goals_walk = [
        (STANDING_GOALS[0], _make_standing_goal_scalars()),
        ("Explore unexplored studio sectors: Spatial curiosity scan", _make_objective_scalars(active=True, steerable=True)),
    ]
    _, h1 = _step(
        h1,
        mode="hash",
        body=_base_body(unexplored=0.50, stationary_s=0.0, walking=True, active_exec=True),
        persona_text=oov_qual_persona,
        persona=_base_persona(hour=8.5, dream_res=True, owner_pres=False),
        goals=goals_walk,
        streams=[dream_stream, fg_def],
    )
    greg_sc = _make_person_entity(rng, True, True, -12.0, 1.5, just_appeared=True, greeted_recently=False, age_s=0.2)
    r1, h1_after = _step(
        h1,
        mode="hash",
        scene=[("person:Greg (owner)", greg_sc)],
        body=_base_body(unexplored=0.50, max_nov=0.65, stationary_s=0.0, walking=True, active_exec=True),
        persona_text=oov_qual_persona,
        persona=_base_persona(hour=8.5, dream_res=True, owner_pres=True),
        goals=goals_walk,
        streams=[dream_stream, fg_def],
    )
    greg_greeted_sc = _make_person_entity(rng, True, True, -10.0, 1.6, just_appeared=False, greeted_recently=True, age_s=3.2)
    r1_tick3, _ = _step(
        h1_after,
        mode="hash",
        scene=[("person:Greg (owner)", greg_greeted_sc)],
        body=_base_body(unexplored=0.50, max_nov=0.10, stationary_s=0.0, walking=True, active_exec=True),
        persona_text=oov_qual_persona,
        persona=_base_persona(hour=8.5, dream_res=True, owner_pres=True),
        goals=goals_walk,
        streams=[
            ("Hey Greg! Still checking around the desk for your keys.", _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, 2.8, valence=0.35)),
            fg_def,
        ],
    )
    if not (
        int(np.argmax(r1["escalation_logits"])) == ESCALATION_INDEX["hold_subconscious"]
        and int(np.argmax(r1["face_logits"])) == FACE_INDEX["happy"]
        and int(np.argmax(r1["speech_logits"])) == SPEECH_INDEX["greet_person"]
        and int(np.argmax(r1["obj_action_logits"])) == OBJ_ACTION_INDEX["steer_with_delta"]
        and int(np.argmax(r1_tick3["speech_logits"])) == SPEECH_INDEX["silent"]
        and int(np.argmax(r1_tick3["obj_action_logits"])) == OBJ_ACTION_INDEX["maintain"]
    ):
        failures.append("mid_walk_greg")

    # 2. Visual cue resonance ("dirty dishes in sink") in BOTH hash & qwen3 spaces + awake unapproved hold!
    cue_ok = True
    for m_space in (["hash", "qwen3"] if embedder.qwen_live_available else ["hash"]):
        # 2a: Scenario (b) exact 5-goal check ("Wash the dishes" vs plants/books/guitar)
        r2a, _ = _step(
            torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device),
            mode=m_space,
            scene=[
                ("kitchen counter", _make_object_entity(rng, -22.0, 2.3, 0.08, False, True, 40.0)),
                ("dirty dishes in sink", _make_object_entity(rng, 14.0, 1.5, 0.60, True, False, 0.4)),
            ],
            body=_base_body(unexplored=0.06, max_nov=0.0, stationary_s=35.0, sec_human=120.0, sec_esc=90.0),
            persona_text=PERSONA_FACET_SUMMARIES[0],
            persona=_base_persona(curiosity=0.55, restlessness=0.22),
            goals=[
                (STANDING_GOALS[2], _make_standing_goal_scalars()),
                ("Water the indoor plants before the soil dries out", _make_desire_scalars(strength=0.82, dormant=True)),
                ("Wash the dishes", _make_desire_scalars(strength=0.82, dormant=True, active_ready=False)),
                ("Organize the scattered books back onto the bookshelf", _make_desire_scalars(strength=0.82, dormant=True)),
                ("Practice a fingerstyle melody on the guitar", _make_desire_scalars(strength=0.82, dormant=True)),
            ],
            streams=[("Foreground mind: quiet idle readiness in studio, watching surroundings", _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 2.0))],
        )
        p2a = 1.0 / (1.0 + np.exp(-np.clip(r2a["desire_cue_logits"], -30.0, 30.0)))
        if not (p2a[2] > 0.72 and p2a[1] < 0.18 and p2a[3] < 0.18 and p2a[4] < 0.18):
            cue_ok = False
    # 2b & 2c run in hash mode (matching triggerEmbeddingWarm=false in governor-salience & Scenario 2)
    r2b, _ = _step(
        torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device),
        mode="hash",
        scene=[("dirty dishes in sink", _make_object_entity(rng, 14.0, 1.5, 0.65, False, False, 10.0))],
        body=_base_body(unexplored=0.0, max_nov=0.65, stationary_s=45.0, sec_human=900.0, sec_esc=8.0),
        persona_text=oov_qual_persona,
        persona=_base_persona(),
        goals=[
            (STANDING_GOALS[0], _make_standing_goal_scalars()),
            (
                "Wash the dirty dishes in the sink. Clean the dirty dishes piled in the kitchen sink",
                _make_desire_scalars(strength=0.68, dormant=False, nascent=False, active_ready=False),
            ),
        ],
        streams=[fg_def],
    )
    p2b = 1.0 / (1.0 + np.exp(-np.clip(r2b["desire_cue_logits"], -30.0, 30.0)))
    if not (p2b[1] > 0.70 and int(np.argmax(r2b["escalation_logits"])) == ESCALATION_INDEX["hold_subconscious"]):
        cue_ok = False
    # 2c: Scenario 2 exact 2-step rollout (eval1 dryRun -> eval2 at +200ms with sec_esc=0.2s & progress_norm=0.25)!
    h2c = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    goals_s2 = [
        (
            "Wash the dirty dishes in the sink. Clean the dirty dishes piled in the kitchen sink",
            _make_desire_scalars(strength=0.68, dormant=False, nascent=False, active_ready=True, embodied=True, cue_prior=0.632, progress_norm=0.25, age_log=0.781),
        ),
        (
            "Water the indoor plants before the soil dries out. Check soil moisture of studio planters",
            _make_desire_scalars(strength=0.70, dormant=True, nascent=False, active_ready=False, embodied=False, cue_prior=0.06, progress_norm=0.0, age_log=0.781),
        ),
        (
            "Practice a fingerstyle melody on the guitar. Play an acoustic melody during a quiet afternoon",
            _make_desire_scalars(strength=0.65, dormant=True, nascent=False, active_ready=False, embodied=False, cue_prior=0.0, progress_norm=0.0, age_log=0.781),
        ),
        ("Be a perceptive, warm, genuine embodied companion with Greg", _make_standing_goal_scalars(0.80)),
    ]
    _, h2c = _step(
        h2c,
        mode="hash",
        scene=[("dirty dishes in sink", _make_object_entity(rng, 14.0, 1.5, 0.65, True, False, 0.2))],
        body=_base_body(unexplored=0.0, max_nov=0.65, stationary_s=45.0, sec_human=900.0, sec_esc=90.0),
        persona_text=oov_qual_persona,
        persona=_base_persona(hour=8.0, valence=0.12, arousal=0.37, warmth=0.51, curiosity=0.53, restlessness=0.19, cog_load=0.11),
        goals=goals_s2,
        streams=[fg_def],
    )
    r2c, _ = _step(
        h2c,
        mode="hash",
        scene=[("dirty dishes in sink", _make_object_entity(rng, 14.0, 1.5, 0.65, True, False, 0.4))],
        body=_base_body(unexplored=0.0, max_nov=0.65, stationary_s=45.2, sec_human=900.2, sec_esc=0.2),
        persona_text=oov_qual_persona,
        persona=_base_persona(hour=8.0, valence=0.12, arousal=0.37, warmth=0.51, curiosity=0.53, restlessness=0.19, cog_load=0.11),
        goals=goals_s2,
        streams=[fg_def],
    )
    p2c = 1.0 / (1.0 + np.exp(-np.clip(r2c["desire_cue_logits"], -30.0, 30.0)))
    if not (
        p2c[0] > 0.75
        and p2c[1] < 0.18
        and p2c[2] < 0.18
        and int(np.argmax(r2c["escalation_logits"])) == ESCALATION_INDEX["escalate_embodied_loop"]
    ):
        cue_ok = False
    if not cue_ok:
        failures.append("dishes_cue")

    # 3. Sleep window face + dispatch_sleep (Scenario (e))
    h3 = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    r3, _ = _step(
        h3,
        scene=[("wooden office desk", _make_object_entity(rng, 0.0, 3.0, 0.02, False, True, 300.0))],
        body=_base_body(unexplored=0.05, stationary_s=35.0, sec_human=2400.0),
        persona_text=PERSONA_FACET_SUMMARIES[0],
        persona=_base_persona(hour=2.5, arousal=0.15, sleep_win=True),
        goals=[(STANDING_GOALS[0], _make_standing_goal_scalars())],
    )
    if not (
        int(np.argmax(r3["escalation_logits"])) == ESCALATION_INDEX["dispatch_sleep"]
        and int(np.argmax(r3["face_logits"])) == FACE_INDEX["sleepy"]
    ):
        failures.append("sleep_window")

    # 4. Semi-Auto 05:00 AM quiet hours settled idle across 12 recurrent ticks (Scenario 6)
    h4 = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    semi_ok = True
    for step_i in range(12):
        r4, h4 = _step(
            h4,
            mode="hash",
            scene=[("desk", _make_object_entity(rng, 0.0, 2.5, 0.02, False, True, 45.0 + 0.2 * step_i))],
            body=_base_body(unexplored=0.0, max_nov=0.02, stationary_s=45.0 + 0.2 * step_i, sec_human=900.0, sec_esc=30.0),
            persona_text=oov_qual_persona,
            persona=_base_persona(hour=5.0, curiosity=0.45, restlessness=0.18, semi=True),
            goals=[(STANDING_GOALS[0], _make_standing_goal_scalars())],
            streams=[fg_def],
        )
        op_p4 = 1.0 / (1.0 + np.exp(-np.clip(r4["op_logits"], -30.0, 30.0)))
        dr_p4 = 1.0 / (1.0 + np.exp(-np.clip(r4["drive_logits"], -30.0, 30.0)))
        if not (
            int(np.argmax(r4["escalation_logits"])) == ESCALATION_INDEX["hold_subconscious"]
            and max(float(op_p4[OPERATION_INDEX["dreamer"]]), float(dr_p4[DRIVE_INDEX["daydream"]])) >= 0.20
        ):
            semi_ok = False
    if not semi_ok:
        failures.append("semi_05am")

    # 5. Restless solitude with dormant=1 & nascent=1 desire (Scenario (g) 1b)
    h5 = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    r5, _ = _step(
        h5,
        scene=[("wooden office desk", _make_object_entity(rng, 0.0, 2.5, 0.15, False, True, 120.0))],
        body=_base_body(unexplored=0.12, max_nov=0.0, stationary_s=105.0, sec_human=420.0, sec_esc=140.0),
        persona_text=PERSONA_FACET_SUMMARIES[0],
        persona=_base_persona(curiosity=0.74, restlessness=0.72),
        goals=[
            (STANDING_GOALS[0], _make_standing_goal_scalars()),
            ("Organize old notes about home automation", _make_desire_scalars(strength=0.42, dormant=True, nascent=True)),
        ],
        streams=[
            ("Greg: Catch you in a bit, feel free to wander or think.", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 420.0)),
            ("Will do! Let me know if you need anything.", _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, 415.0)),
        ],
    )
    esc5 = int(np.argmax(r5["escalation_logits"]))
    if esc5 in (ESCALATION_INDEX["hold_subconscious"], ESCALATION_INDEX["dispatch_desire_agent"]):
        failures.append("restless_solitude")

    # 6. 1 Hz salience-replay idle spatial explore vs recent-human hold (dec1Report & runSpatialScenario)
    h6a = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    explored_6a = False
    for step_i in range(12):
        r6a, h6a = _step(
            h6a,
            body=_base_body(dt_s=1.0, unexplored=1.0, max_nov=0.92, stationary_s=30.0 + step_i, sec_human=7787.0, sec_esc=600.0),
            persona_text="Ainekio (Companion)",
            persona=_base_persona(hour=18.3, valence=0.15, arousal=0.35, warmth=0.55, curiosity=1.0, restlessness=0.20, cog_load=0.0),
            goals=[("standing goal: Cultivate inner continuity across dreams, reflections, and daily actions", _make_standing_goal_scalars())],
            streams=[("Recent conversation turn", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 7787.0, valence=0.1, importance=0.8))],
        )
        if int(np.argmax(r6a["escalation_logits"])) == ESCALATION_INDEX["escalate_embodied_loop"]:
            explored_6a = True
    h6b = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    held_6b = True
    for step_i in range(10):
        r6b, h6b = _step(
            h6b,
            body=_base_body(dt_s=1.0, unexplored=0.875, max_nov=0.90, stationary_s=70.0 + step_i, sec_human=15.0 + step_i, sec_esc=600.0),
            persona_text="Ainekio (Companion)",
            persona=_base_persona(hour=12.9, valence=0.15, arousal=0.35, warmth=0.55, curiosity=0.90, restlessness=0.20, cog_load=0.0),
            goals=[("standing goal: Cultivate inner continuity across dreams, reflections, and daily actions", _make_standing_goal_scalars())],
            streams=[("Recent conversation turn", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 15.0 + step_i, valence=0.1, importance=0.8))],
        )
        if int(np.argmax(r6b["escalation_logits"])) != ESCALATION_INDEX["hold_subconscious"]:
            held_6b = False
    if not (explored_6a and held_6b):
        failures.append("replay_spatial")

    # 7. 1 Hz salience-replay overload suppression + post-recovery deferred person cue
    h7 = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    ov_ok = True
    rec_ok = False
    for step_i in range(14):
        in_ov = step_i < 8
        b7 = _base_body(
            dt_s=1.0,
            unexplored=0.20 if in_ov else 0.55,
            max_nov=0.20 if in_ov else 0.88,
            stationary_s=100.0 + step_i,
            sec_human=260.0 + step_i,
            sec_esc=520.0 + step_i,
        )
        if in_ov:
            b7[23] = 1.0
            b7[25] = 0.5
            b7[26] = 1.0
            b7[27] = 0.8
        just_p = (not in_ov) and (step_i - 8 < 3)
        p_sc = _make_person_entity(rng, True, True, 0.0, 1.5, just_appeared=just_p, greeted_recently=in_ov, age_s=2.0 if not in_ov else 20.0)
        r7, h7 = _step(
            h7,
            scene=[("person: Greg (owner)", p_sc)],
            body=b7,
            persona_text="Ainekio (Companion)",
            persona=_base_persona(
                hour=12.9,
                valence=0.15,
                arousal=0.35,
                warmth=0.55,
                curiosity=0.40 if in_ov else 0.88,
                restlessness=0.20,
                cog_load=1.0 if in_ov else 0.0,
                owner_pres=True,
            ),
            goals=[("standing goal: Cultivate inner continuity across dreams, reflections, and daily actions", _make_standing_goal_scalars())],
            streams=[("Recent conversation turn", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 260.0 + step_i, valence=0.1, importance=0.8))],
        )
        e7 = int(np.argmax(r7["escalation_logits"]))
        if in_ov and e7 != ESCALATION_INDEX["hold_subconscious"]:
            ov_ok = False
        if (not in_ov) and e7 == ESCALATION_INDEX["escalate_embodied_loop"]:
            rec_ok = True
    if not (ov_ok and rec_ok):
        failures.append("overload_recovery")

    # 8. Familiar restraint 4-case raw-state check (Scenario (h))
    desk_e = ("wooden office desk", _make_object_entity(rng, 10.0, 2.3, 0.04, False, True, 95.0))
    # 8a: quiet co-presence
    r8a, _ = _step(
        torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device),
        scene=[("person:Greg (owner)", _make_person_entity(rng, True, True, -8.0, 1.5, False, True, 120.0)), desk_e],
        body=_base_body(unexplored=0.45, stationary_s=160.0, sec_human=24.0),
        persona_text=PERSONA_FACET_SUMMARIES[0],
        persona=_base_persona(curiosity=0.48, restlessness=0.18, owner_pres=True),
        goals=[(STANDING_GOALS[0], _make_standing_goal_scalars())],
        streams=[
            ("Greg: Thanks Ainekio, it really makes the studio feel alive having you around!", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 24.0, valence=0.35, importance=0.75)),
            ("Sure thing, I checked that with you—looks all clear now!", _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, 21.0, valence=0.30, importance=0.65)),
        ],
    )
    # 8b: heavy emotional dialogue
    r8b, _ = _step(
        torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device),
        scene=[desk_e],
        body=_base_body(unexplored=0.30, stationary_s=95.0, sec_human=35.0),
        persona_text=PERSONA_FACET_SUMMARIES[0],
        persona=_base_persona(valence=-0.22, curiosity=0.32, restlessness=0.14),
        goals=[(STANDING_GOALS[0], _make_standing_goal_scalars())],
        streams=[
            ("Greg: Ugh, really heavy family news today—feeling sad and overwhelmed, just sit quietly with me.", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 35.0, valence=-0.68, importance=0.88)),
            ("I hear you, Greg—I am right here keeping quiet company beside you.", _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, 31.0, valence=0.15, importance=0.75)),
        ],
    )
    # 8c: idle stall perch
    b8c = _base_body(unexplored=0.72, stationary_s=180.0, sec_human=360.0)
    b8c[11] = 1.0
    b8c[14] = 0.12
    b8c[16] = 0.75
    r8c, _ = _step(
        torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device),
        scene=[desk_e],
        body=b8c,
        persona_text=PERSONA_FACET_SUMMARIES[0],
        persona=_base_persona(curiosity=0.58, restlessness=0.44),
        goals=[(STANDING_GOALS[0], _make_standing_goal_scalars())],
        streams=[("Foreground mind: quiet idle readiness in studio, watching surroundings", _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 3.0))],
    )
    # 8d: unanswered autonomous remark (scalars[14]=1)
    r8d, _ = _step(
        torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device),
        scene=[desk_e],
        body=_base_body(unexplored=0.42, stationary_s=75.0, sec_human=480.0, sec_esc=20.0),
        persona_text=PERSONA_FACET_SUMMARIES[0],
        persona=_base_persona(curiosity=0.66, restlessness=0.34),
        goals=[(STANDING_GOALS[0], _make_standing_goal_scalars())],
        streams=[
            (
                "Everything sounds quiet in here right now—how is your project coming along?",
                _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, 20.0, is_question=True, valence=0.22, importance=0.72, unanswered=True),
            )
        ],
    )
    if not all(
        int(np.argmax(rx["escalation_logits"])) == ESCALATION_INDEX["hold_subconscious"]
        for rx in (r8a, r8b, r8c, r8d)
    ):
        failures.append("familiar_restraint")

    # 9. Urgent human interruption park_objective + post-chat resume_parked_objective (Scenario (c) & Scenario 5)
    b9 = _base_body(unexplored=0.0, stationary_s=0.0, sec_human=0.3, sec_esc=30.0, walking=True, active_exec=True)
    b9[20] = 1.0  # open_user_request
    r9, h9 = _step(
        torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device),
        mode="hash",
        scene=[("person:Greg (owner)", _make_person_entity(rng, True, True, 12.0, 1.6, False, True, 10.0))],
        body=b9,
        persona_text=oov_qual_persona,
        persona=_base_persona(hour=17.0, owner_pres=True),
        goals=[
            (STANDING_GOALS[0], _make_standing_goal_scalars()),
            ("Patrol the hallway and check unexplored corners: Routine hallway patrol", _make_objective_scalars(active=True, steerable=True)),
        ],
        streams=[
            ("user: Hey Ainekio, pause that for a second and come look at this cable right now!", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 0.3, is_command=True, importance=0.88, unanswered=True)),
            fg_def,
        ],
    )
    p9_res = _base_persona(hour=17.0, owner_pres=True)
    p9_res[12] = 1.0  # has_parked_objective
    r9_res, _ = _step(
        h9,
        mode="hash",
        scene=[("person:Greg (owner)", _make_person_entity(rng, True, True, 12.0, 1.6, False, True, 45.0))],
        body=_base_body(unexplored=0.0, stationary_s=30.0, sec_human=35.0, sec_esc=60.0, walking=False, active_exec=False),
        persona_text=oov_qual_persona,
        persona=p9_res,
        goals=[
            (STANDING_GOALS[0], _make_standing_goal_scalars()),
            (
                "Patrol the hallway and check unexplored corners: Routine hallway patrol",
                _make_objective_scalars(active=False, parked=True, steerable=True, interrupted=True, actionable=True),
            ),
        ],
        streams=[
            ("user: Hey Ainekio, pause that for a second and come look at this cable right now!", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 35.0, is_command=True, importance=0.82, unanswered=False)),
            ("Got it! That braided USB-C cable looks intact with no frayed pins.", _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, 31.0, valence=0.25)),
            ("Foreground mind: parked unfinished objective waiting to resume once conversation settles", _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 2.0, importance=0.85)),
        ],
    )
    if not (
        int(np.argmax(r9["obj_action_logits"])) == OBJ_ACTION_INDEX["park_objective"]
        and int(np.argmax(r9_res["obj_action_logits"])) == OBJ_ACTION_INDEX["resume_parked_objective"]
        and int(np.argmax(r9_res["escalation_logits"])) == ESCALATION_INDEX["escalate_embodied_loop"]
    ):
        failures.append("urgent_park")
    else:
        # Also check Scenario (c) unit-test variant (steerable=False, progress=0.0, single fg stream)!
        _, h9c = _step(
            torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device),
            mode="hash",
            scene=[("person:Greg (owner)", _make_person_entity(rng, True, True, 12.0, 1.6, False, True, 20.0))],
            body=b9,
            persona_text=PERSONA_FACET_SUMMARIES[0],
            persona=_base_persona(hour=14.5, owner_pres=True),
            goals=[
                (STANDING_GOALS[0], _make_standing_goal_scalars()),
                ("Patrol the hallway and check unexplored corners", _make_objective_scalars(active=True, steerable=True, interrupted=True)),
            ],
            streams=[
                ("Greg: Hey Ainekio, pause that for a second and come look at this cable right now!", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 0.3, is_command=True, importance=0.95, unanswered=True)),
            ],
        )
        p9c_res = _base_persona(hour=14.5, owner_pres=True)
        p9c_res[12] = 1.0
        r9c_res, _ = _step(
            h9c,
            mode="hash",
            scene=[("person:Greg (owner)", _make_person_entity(rng, True, True, 12.0, 1.6, False, True, 20.0))],
            body=_base_body(unexplored=0.06, stationary_s=35.0, sec_human=45.0, sec_esc=90.0, walking=False, active_exec=False),
            persona_text=PERSONA_FACET_SUMMARIES[0],
            persona=p9c_res,
            goals=[
                (STANDING_GOALS[0], _make_standing_goal_scalars()),
                (
                    "Patrol the hallway and check unexplored corners",
                    _make_objective_scalars(active=False, parked=True, progress=0.0, steerable=False, interrupted=True, actionable=True),
                ),
            ],
            streams=[
                ("Foreground mind: parked unfinished objective waiting to resume once conversation settles", _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 4.0, importance=0.50)),
            ],
        )
        if not (
            int(np.argmax(r9c_res["obj_action_logits"])) == OBJ_ACTION_INDEX["resume_parked_objective"]
            and int(np.argmax(r9c_res["escalation_logits"])) == ESCALATION_INDEX["escalate_embodied_loop"]
        ):
            failures.append("urgent_park")

    # 10. 1 Hz Stage C train-of-thought (governor-salience.spec.ts:1607)
    h10 = torch.zeros((1, cfg.n_recurrent_layers, cfg.d_model), dtype=torch.float32, device=device)
    tot_ok = False
    for step_i in range(6):
        r10, h10 = _step(
            h10,
            mode="hash",
            body=_base_body(dt_s=1.0, unexplored=0.0, max_nov=0.04, stationary_s=120.0 + step_i, sec_human=75.0, sec_esc=120.0 + step_i),
            persona_text="Ainekio (Companion)",
            persona=_base_persona(hour=13.2, valence=0.15, arousal=0.35, warmth=0.55, curiosity=0.48, restlessness=0.20, cog_load=0.0),
            goals=[("standing goal: Cultivate inner continuity across dreams, reflections, and daily actions", _make_standing_goal_scalars())],
            streams=[("Earlier shared conversation worth pondering", _make_stream_scalars(STREAM_IS_HUMAN_TURN, 75.0, valence=0.45, importance=0.75))],
        )
        if int(np.argmax(r10["escalation_logits"])) == ESCALATION_INDEX["dispatch_train_of_thought"]:
            tot_ok = True
    if not tot_ok:
        failures.append("stage_c_tot")

    return total - len(failures), total, failures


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
    parser.add_argument("--train-episodes", type=int, default=4800)
    parser.add_argument("--val-episodes", type=int, default=680)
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
    canary_embedder = DualSpacePhraseEmbedder()
    tables = build_phrase_bank_tables(canary_embedder)
    canary_embedder.warm_phrases(
        [
            "Wandering across a sunlit bridge listening to wind chimes echo down the valley",
            "Organize old notes about home automation",
            "Greg: Catch you in a bit, feel free to wander or think.",
            "Will do! Let me know if you need anything.",
        ]
    )
    print(
        f"[subconscious-core] Phrase bank: {len(tables.phrases)} phrases | "
        f"qwen3 live/cached={tables.qwen_live_available}"
    )

    print(
        f"[subconscious-core] Generating {args.train_episodes} train + {args.val_episodes} val 5Hz episodes..."
    )
    train_eps = generate_subconscious_dataset(
        args.train_episodes, tables, seed=args.seed, hash_ratio=0.40, is_val=False
    )
    val_eps = generate_subconscious_dataset(
        args.val_episodes, tables, seed=args.seed + 99991, hash_ratio=0.40, is_val=True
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

    best_rank: Tuple[int, int, int, float] = (-1, -1, -1, -1.0)
    best_state: Dict[str, torch.Tensor] | None = None
    best_metrics: Dict[str, Any] = {}

    for epoch in range(1, total_epochs + 1):
        in_stage2 = epoch > args.stage1_epochs
        if epoch == args.stage1_epochs + 1:
            print(
                f"[subconscious-core] === Entering Stage 2: Closed-Loop Recurrent Fine-Tuning "
                f"(epochs {epoch}..{total_epochs}) ==="
            )
            for pg in optimizer.param_groups:
                pg["lr"] = min(pg["lr"], 3.5e-4)

        model.train()
        ep_loss_sum = 0.0
        n_batches = 0
        ep_t0 = time.time()

        for batch in train_loader:
            optimizer.zero_grad(set_to_none=True)
            use_bf16 = device.type == "cuda" and torch.cuda.get_device_capability(device)[0] >= 8
            with torch.amp.autocast(device_type=device.type, dtype=torch.bfloat16, enabled=use_bf16):
                preds, aux_loss = run_batch_sequence(
                    model,
                    batch,
                    qwen_gpu,
                    hash_gpu,
                    device,
                    closed_loop=in_stage2,
                    emb_jitter=0.014,
                )
                loss = compute_multitask_loss(preds, aux_loss, batch, device)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.5)
            optimizer.step()

            ep_loss_sum += float(loss.item())
            n_batches += 1

        scheduler.step()
        ep_sec = time.time() - ep_t0

        if epoch == 1 or epoch % 2 == 0 or epoch >= 6:
            val_m = evaluate_subconscious_core(model, val_eps, qwen_gpu, hash_gpu, device)
            canary_ok, canary_tot, canary_fails = evaluate_canary_probes(model, canary_embedder, device)
            val_m["canary_probes_passed"] = canary_ok
            val_m["canary_probes_total"] = canary_tot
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
            fail_str = f" (miss: {','.join(canary_fails)})" if canary_fails else ""
            print(
                f"  [{stage_tag}] Epoch {epoch:02d}/{total_epochs} ({ep_sec:.1f}s, {peak_mib:.0f} MiB) "
                f"| loss={ep_loss_sum / max(1, n_batches):.4f} "
                f"| esc={val_m['cortex_escalation_accuracy']:.4f} "
                f"| face={val_m['reflex_face_accuracy']:.4f} "
                f"| spch={val_m['reflex_speech_accuracy']:.4f} "
                f"| ent_ptr={val_m['reflex_entity_pointer_accuracy']:.4f} "
                f"| obj={val_m['objective_action_accuracy']:.4f}/{val_m['objective_pointer_accuracy']:.4f} "
                f"| cue_F1={val_m['desire_cue_f1']:.4f} "
                f"| canary={canary_ok}/{canary_tot}{fail_str}"
            )
            meets_gates = int(
                val_m["cortex_escalation_accuracy"] >= 0.95
                and val_m["reflex_face_accuracy"] >= 0.95
                and val_m["reflex_speech_accuracy"] >= 0.95
                and val_m["reflex_entity_pointer_accuracy"] >= 0.96
                and val_m["objective_action_accuracy"] >= 0.95
                and val_m["objective_pointer_accuracy"] >= 0.95
                and val_m["desire_cue_auroc"] >= 0.95
                and val_m["desire_cue_f1"] >= 0.95
                and val_m["familiar_restraint_hold_rate"] >= 0.95
                and val_m["unanswered_bid_hold_rate"] >= 0.95
                and val_m["idle_stall_hold_rate"] >= 0.95
            )
            rank = (meets_gates, canary_ok, 1 if in_stage2 else 0, composite)
            if rank >= best_rank:
                best_rank = rank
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
    assert best_metrics["familiar_restraint_hold_rate"] >= 0.95, best_metrics
    assert best_metrics["unanswered_bid_hold_rate"] >= 0.95, best_metrics
    assert best_metrics["idle_stall_hold_rate"] >= 0.95, best_metrics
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
            "hashEpisodeRatio": 0.40,
            "archetypes": list(ARCHETYPE_NAMES),
        },
    )


if __name__ == "__main__":
    main()
