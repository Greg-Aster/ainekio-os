"""
Generation 5 `SubconsciousCore` Hybrid Neural Architecture (`subconscious_core_v1`).

Combines:
  1. Multimodal State-Token Encoders (shared + modality-typed 1024->256 semantic projections,
     compact scalar MLPs, and scale-free pairwise semantic resonance extraction)
  2. 2 Grouped-Query Set Cross-Attention Layers (`d_q=128, d_kv=64, 4 query heads, 2 KV heads`):
     - Layer 1: Bidirectional multimodal grounding (`goal_tokens <-> scene_tokens + stream_tokens`)
     - Layer 2: 4-slot learned latent query summary pooling (`[body, social, goal, memory]`)
  3. 4 Continuous-Time Selective State-Space / Gated Delta Recurrent + Top-2 Sparse MoE Blocks
     (`H_t in R^[B, 4, 256]`, ~16.6M learned parameters, ~2.8M active MACs/tick = ~5 ms CPU!)
  4. 5 Simultaneous Factorized Output Heads:
     - `DriveSalienceHead`
     - `ParallelReflexSocialHead`
     - `ObjectiveModulationHead`
     - `MemoryDesireResonanceHead`
     - `CortexEscalationHead`

Designed for static ONNX Opset-17 export and `< 1e-4` numerical parity with the
zero-dependency Node.js `Float32Array` runtime in `neural-kernel.ts`.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

from contract import (
    BODY_COMPUTE_SCALAR_DIM,
    CANONICAL_AUTONOMY_OPERATIONS,
    CORTEX_ESCALATION_ACTIONS,
    DRIVE_CHANNELS,
    FAST_SOCIAL_SPEECH_ACTS,
    GOAL_OBJECTIVE_SCALAR_DIM,
    MAX_GOAL_DESIRE_OBJECTIVES,
    MAX_SCENE_ENTITIES,
    MAX_STREAM_MEMORY_TOKENS,
    MODEL_D_DIM,
    NUM_RECURRENT_LAYERS,
    OBJECTIVE_MODULATION_ACTIONS,
    PERSONA_AFFECT_SCALAR_DIM,
    REFLEX_FACE_EXPRESSIONS,
    SCENE_ENTITY_SCALAR_DIM,
    SEMANTIC_EMBED_DIM,
    STREAM_MEMORY_SCALAR_DIM,
)

DEFAULT_NUM_HEADS = 4
DEFAULT_NUM_KV_HEADS = 2
DEFAULT_ATTN_HEAD_DIM = 32  # 4 * 32 = 128 query dim, 2 * 32 = 64 KV dim (GQA)
DEFAULT_PTR_DIM = 48
DEFAULT_HEAD_HIDDEN_DIM = 96
DEFAULT_NUM_SUMMARY_QUERIES = 4
DEFAULT_NUM_EXPERTS = 28
DEFAULT_TOP_K_EXPERTS = 2
DEFAULT_EXPERT_FF_DIM = 80
DEFAULT_SHARED_FF_DIM = 48
DEFAULT_ATTN_FF_DIM = 96
DEFAULT_SCALAR_HIDDEN_DIM = 64
DEFAULT_SSM_RANK_DIM = 48
DEFAULT_SEM_HIDDEN_DIM = 1536
MASK_NEG_VALUE = -10000.0
PTR_MASK_NEG_VALUE = -100.0
RMS_NORM_EPS = 1e-5


@dataclass(frozen=True)
class SubconsciousModelConfig:
    d_model: int = MODEL_D_DIM
    n_heads: int = DEFAULT_NUM_HEADS
    n_kv_heads: int = DEFAULT_NUM_KV_HEADS
    head_dim: int = DEFAULT_ATTN_HEAD_DIM
    d_ptr: int = DEFAULT_PTR_DIM
    d_head_hidden: int = DEFAULT_HEAD_HIDDEN_DIM
    n_summary_queries: int = DEFAULT_NUM_SUMMARY_QUERIES
    n_recurrent_layers: int = NUM_RECURRENT_LAYERS
    n_experts: int = DEFAULT_NUM_EXPERTS
    top_k_experts: int = DEFAULT_TOP_K_EXPERTS
    d_expert_ff: int = DEFAULT_EXPERT_FF_DIM
    d_shared_ff: int = DEFAULT_SHARED_FF_DIM
    d_attn_ff: int = DEFAULT_ATTN_FF_DIM
    d_scalar_hidden: int = DEFAULT_SCALAR_HIDDEN_DIM
    d_ssm_rank: int = DEFAULT_SSM_RANK_DIM
    sem_dim: int = SEMANTIC_EMBED_DIM
    max_scene: int = MAX_SCENE_ENTITIES
    max_goals: int = MAX_GOAL_DESIRE_OBJECTIVES
    max_stream: int = MAX_STREAM_MEMORY_TOKENS


ONNX_INPUT_NAMES: Tuple[str, ...] = (
    "scene_sem",
    "scene_scalars",
    "scene_mask",
    "body_scalars",
    "persona_sem",
    "persona_scalars",
    "goal_sem",
    "goal_scalars",
    "goal_mask",
    "stream_sem",
    "stream_scalars",
    "stream_mask",
    "h_in",
)

ONNX_OUTPUT_NAMES: Tuple[str, ...] = (
    "drive_logits",
    "op_logits",
    "face_logits",
    "speech_logits",
    "entity_pointer_logits",
    "motion_mod",
    "obj_action_logits",
    "obj_pointer_logits",
    "cue_entity_pointer_logits",
    "desire_cue_logits",
    "affect_delta",
    "escalation_logits",
    "evc_score",
    "escalation_target_logits",
    "h_out",
)


class RMSNorm(nn.Module):
    def __init__(self, dim: int, eps: float = RMS_NORM_EPS) -> None:
        super().__init__()
        self.eps = eps
        self.weight = nn.Parameter(torch.ones(dim))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        ms = (x * x).mean(dim=-1, keepdim=True)
        return x * torch.rsqrt(ms + self.eps) * self.weight


class ExpertSiLUMLP(nn.Module):
    def __init__(self, d_model: int, d_ff: int) -> None:
        super().__init__()
        self.fc1 = nn.Linear(d_model, d_ff, bias=False)
        self.fc2 = nn.Linear(d_ff, d_model, bias=False)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.fc2(F.silu(self.fc1(x)))


class GroupedSetCrossAttentionBlock(nn.Module):
    """Grouped-Query Set Cross-Attention (`n_heads=4, n_kv_heads=2, head_dim=32`)."""

    def __init__(
        self,
        d_model: int,
        n_heads: int,
        n_kv_heads: int,
        head_dim: int,
        d_ff: int = 0,
        use_sim_bias: bool = True,
    ) -> None:
        super().__init__()
        assert n_heads % n_kv_heads == 0
        self.d_model = d_model
        self.n_heads = n_heads
        self.n_kv_heads = n_kv_heads
        self.kv_repeat = n_heads // n_kv_heads
        self.head_dim = head_dim
        self.q_dim = n_heads * head_dim
        self.kv_dim = n_kv_heads * head_dim
        self.scale = 1.0 / math.sqrt(head_dim)
        self.use_sim_bias = use_sim_bias
        self.has_ffn = d_ff > 0

        self.q_norm = RMSNorm(d_model)
        self.kv_norm = RMSNorm(d_model)
        self.q_proj = nn.Linear(d_model, self.q_dim)
        self.k_proj = nn.Linear(d_model, self.kv_dim)
        self.v_proj = nn.Linear(d_model, self.kv_dim)
        self.o_proj = nn.Linear(self.q_dim, d_model)

        if use_sim_bias:
            self.sim_scale = nn.Parameter(torch.full((n_heads,), 2.0, dtype=torch.float32))
        else:
            self.register_parameter("sim_scale", None)

        if self.has_ffn:
            self.ffn_norm = RMSNorm(d_model)
            self.ffn = ExpertSiLUMLP(d_model, d_ff)
        else:
            self.ffn_norm = None
            self.ffn = None

    def forward(
        self,
        q_tokens: torch.Tensor,
        kv_tokens: torch.Tensor,
        kv_mask: torch.Tensor,
        q_mask: torch.Tensor | None = None,
        pair_sim: torch.Tensor | None = None,
    ) -> torch.Tensor:
        bsz, q_len, _ = q_tokens.shape
        k_len = kv_tokens.shape[1]

        qn = self.q_norm(q_tokens)
        kvn = self.kv_norm(kv_tokens)

        q = self.q_proj(qn).view(bsz, q_len, self.n_heads, self.head_dim).transpose(1, 2)
        k = self.k_proj(kvn).view(bsz, k_len, self.n_kv_heads, self.head_dim).transpose(1, 2)
        v = self.v_proj(kvn).view(bsz, k_len, self.n_kv_heads, self.head_dim).transpose(1, 2)

        if self.kv_repeat > 1:
            k = k.unsqueeze(2).expand(bsz, self.n_kv_heads, self.kv_repeat, k_len, self.head_dim).reshape(
                bsz, self.n_heads, k_len, self.head_dim
            )
            v = v.unsqueeze(2).expand(bsz, self.n_kv_heads, self.kv_repeat, k_len, self.head_dim).reshape(
                bsz, self.n_heads, k_len, self.head_dim
            )

        scores = torch.matmul(q, k.transpose(-2, -1)) * self.scale
        if self.use_sim_bias and pair_sim is not None and self.sim_scale is not None:
            scores = scores + self.sim_scale.view(1, self.n_heads, 1, 1) * pair_sim.unsqueeze(1)

        mask_bias = (1.0 - kv_mask).view(bsz, 1, 1, k_len) * MASK_NEG_VALUE
        scores = scores + mask_bias
        attn = F.softmax(scores, dim=-1).to(v.dtype)

        ctx = torch.matmul(attn, v)
        ctx = ctx.transpose(1, 2).contiguous().view(bsz, q_len, self.q_dim)
        x = q_tokens + self.o_proj(ctx)
        if q_mask is not None:
            x = x * q_mask.unsqueeze(-1)
        if self.has_ffn and self.ffn_norm is not None and self.ffn is not None:
            x = x + self.ffn(self.ffn_norm(x))
            if q_mask is not None:
                x = x * q_mask.unsqueeze(-1)
        return x


class SelectiveSSMSparseMoEBlock(nn.Module):
    """Continuous-Time Δt-Aware Selective State-Space (Mamba low-rank Δt/B) + Top-2 Sparse MoE."""

    def __init__(
        self,
        d_model: int,
        d_ssm_rank: int,
        n_experts: int,
        top_k: int,
        d_expert_ff: int,
        d_shared_ff: int,
        layer_idx: int,
    ) -> None:
        super().__init__()
        self.d_model = d_model
        self.d_ssm_rank = d_ssm_rank
        self.n_experts = n_experts
        self.top_k = top_k
        self.layer_idx = layer_idx

        self.ssm_norm = RMSNorm(d_model)
        self.dt_in = nn.Linear(d_model, d_ssm_rank, bias=False)
        self.dt_out = nn.Linear(d_ssm_rank, d_model)
        init_rates = torch.exp(torch.linspace(math.log(0.04), math.log(2.5), d_model))
        self.log_A = nn.Parameter(torch.log(init_rates))
        self.b_in = nn.Linear(d_model, d_ssm_rank, bias=False)
        self.b_out = nn.Linear(d_ssm_rank, d_model)
        self.w_u_x = nn.Linear(d_model, d_model)
        self.w_u_h1 = nn.Linear(d_model, d_ssm_rank, bias=False)
        self.w_u_h2 = nn.Linear(d_ssm_rank, d_model, bias=False)
        self.w_c = nn.Linear(d_model, d_model)
        self.w_out = nn.Linear(d_model, d_model)

        self.moe_norm = RMSNorm(d_model)
        self.router = nn.Linear(d_model, n_experts)
        self.shared_expert = ExpertSiLUMLP(d_model, d_shared_ff)
        self.experts = nn.ModuleList([ExpertSiLUMLP(d_model, d_expert_ff) for _ in range(n_experts)])

    def forward(
        self, x: torch.Tensor, h_prev: torch.Tensor, dt_s: torch.Tensor
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        xn = self.ssm_norm(x)
        dt_step = F.softplus(self.dt_out(self.dt_in(xn))) * (0.2 + dt_s)
        a_pos = torch.exp(torch.clamp(self.log_A, -5.0, 3.0)).unsqueeze(0)
        alpha = torch.exp(-torch.clamp(dt_step * a_pos, 0.0, 20.0))
        beta = torch.sigmoid(self.b_out(self.b_in(xn)))
        u = torch.tanh(self.w_u_x(xn) + self.w_u_h2(self.w_u_h1(h_prev)))
        h_next = alpha * h_prev + (1.0 - alpha) * beta * u
        y = x + self.w_out(h_next * F.silu(self.w_c(xn)))

        xm = self.moe_norm(y)
        shared_out = self.shared_expert(xm)

        router_logits = self.router(xm)
        router_probs = F.softmax(router_logits, dim=-1)
        top_vals, top_idx = torch.topk(router_probs, k=self.top_k, dim=-1)
        top_weights = top_vals / (top_vals.sum(dim=-1, keepdim=True) + 1e-6)

        oh0 = F.one_hot(top_idx[:, 0], num_classes=self.n_experts).to(xm.dtype)
        oh1 = F.one_hot(top_idx[:, 1], num_classes=self.n_experts).to(xm.dtype)
        sparse_gates = oh0 * top_weights[:, 0:1] + oh1 * top_weights[:, 1:2]

        routed_out = torch.zeros_like(xm)
        for e_idx, expert in enumerate(self.experts):
            routed_out = routed_out + sparse_gates[:, e_idx : e_idx + 1] * expert(xm)

        dispatch_frac = (oh0 + oh1).mean(dim=0) * (1.0 / float(self.top_k))
        prob_mean = router_probs.mean(dim=0)
        balance_loss = float(self.n_experts) * torch.sum(dispatch_frac * prob_mean)
        z_loss = torch.mean(torch.logsumexp(router_logits, dim=-1) ** 2) * 1e-3
        aux_loss = balance_loss + z_loss

        x_next = y + shared_out + routed_out
        return x_next, h_next, aux_loss

    def forward_sequence(
        self, x_seq: torch.Tensor, h_init: torch.Tensor, dt_s_seq: torch.Tensor
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        bsz, seq_len, d = x_seq.shape
        xn = self.ssm_norm(x_seq)
        dt_step = F.softplus(self.dt_out(self.dt_in(xn))) * (0.2 + dt_s_seq)
        a_pos = torch.exp(torch.clamp(self.log_A, -5.0, 3.0)).view(1, 1, d)
        alpha = torch.exp(-torch.clamp(dt_step * a_pos, 0.0, 20.0))
        beta = torch.sigmoid(self.b_out(self.b_in(xn)))
        ux = self.w_u_x(xn)
        gate_c = F.silu(self.w_c(xn))

        h_cur = h_init
        h_steps: List[torch.Tensor] = []
        for t in range(seq_len):
            u_t = torch.tanh(ux[:, t] + self.w_u_h2(self.w_u_h1(h_cur)))
            h_cur = alpha[:, t] * h_cur + (1.0 - alpha[:, t]) * beta[:, t] * u_t
            h_steps.append(h_cur)

        h_all = torch.stack(h_steps, dim=1)
        y = x_seq + self.w_out(h_all * gate_c)

        xm = self.moe_norm(y).reshape(bsz * seq_len, d)
        shared_out = self.shared_expert(xm)

        router_logits = self.router(xm)
        router_probs = F.softmax(router_logits, dim=-1)
        top_vals, top_idx = torch.topk(router_probs, k=self.top_k, dim=-1)
        top_weights = top_vals / (top_vals.sum(dim=-1, keepdim=True) + 1e-6)

        oh0 = F.one_hot(top_idx[:, 0], num_classes=self.n_experts).to(xm.dtype)
        oh1 = F.one_hot(top_idx[:, 1], num_classes=self.n_experts).to(xm.dtype)
        sparse_gates = oh0 * top_weights[:, 0:1] + oh1 * top_weights[:, 1:2]

        routed_out = torch.zeros_like(xm)
        for e_idx, expert in enumerate(self.experts):
            routed_out = routed_out + sparse_gates[:, e_idx : e_idx + 1] * expert(xm)

        dispatch_frac = (oh0 + oh1).mean(dim=0) * (1.0 / float(self.top_k))
        prob_mean = router_probs.mean(dim=0)
        balance_loss = float(self.n_experts) * torch.sum(dispatch_frac * prob_mean)
        z_loss = torch.mean(torch.logsumexp(router_logits, dim=-1) ** 2) * 1e-3
        aux_loss = balance_loss + z_loss

        x_next_seq = y + (shared_out + routed_out).view(bsz, seq_len, d)
        return x_next_seq, h_cur, aux_loss


def _safe_l2_norm(x: torch.Tensor, eps: float = 1e-8) -> torch.Tensor:
    sq = (x * x).sum(dim=-1, keepdim=True)
    return x * torch.rsqrt(sq + eps)


def _masked_max_and_mean(sim: torch.Tensor, key_mask: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
    k_sum = key_mask.sum(dim=-1, keepdim=True)
    has_any = (k_sum > 0.5).to(sim.dtype)
    km = key_mask.unsqueeze(1)
    masked_for_max = sim * km + (1.0 - km) * (-2.0)
    max_sim = masked_for_max.max(dim=-1).values * has_any
    mean_sim = (sim * km).sum(dim=-1) / (k_sum + 1e-6)
    return max_sim, mean_sim


class SubconsciousCore(nn.Module):
    """Generation 5 Continuous Subconscious Neural Governor (~16.4M parameters, <6 ms CPU inference)."""

    def __init__(self, cfg: SubconsciousModelConfig | None = None) -> None:
        super().__init__()
        self.cfg = cfg or SubconsciousModelConfig()
        D = self.cfg.d_model
        E_sem = self.cfg.sem_dim
        Hs = self.cfg.d_scalar_hidden
        Hh = self.cfg.d_head_hidden
        Dp = self.cfg.d_ptr

        self.sem_shared = nn.Linear(E_sem, D)
        self.scene_sem_fc1 = nn.Linear(E_sem, DEFAULT_SEM_HIDDEN_DIM)
        self.scene_sem_fc2 = nn.Linear(DEFAULT_SEM_HIDDEN_DIM, D)
        self.persona_sem_fc1 = nn.Linear(E_sem, DEFAULT_SEM_HIDDEN_DIM)
        self.persona_sem_fc2 = nn.Linear(DEFAULT_SEM_HIDDEN_DIM, D)
        self.goal_sem_fc1 = nn.Linear(E_sem, DEFAULT_SEM_HIDDEN_DIM)
        self.goal_sem_fc2 = nn.Linear(DEFAULT_SEM_HIDDEN_DIM, D)
        self.stream_sem_fc1 = nn.Linear(E_sem, DEFAULT_SEM_HIDDEN_DIM)
        self.stream_sem_fc2 = nn.Linear(DEFAULT_SEM_HIDDEN_DIM, D)

        self.scene_scal_fc1 = nn.Linear(SCENE_ENTITY_SCALAR_DIM, Hs)
        self.scene_scal_fc2 = nn.Linear(Hs, D)
        self.body_scal_fc1 = nn.Linear(BODY_COMPUTE_SCALAR_DIM, Hs)
        self.body_scal_fc2 = nn.Linear(Hs, D)
        self.persona_scal_fc1 = nn.Linear(PERSONA_AFFECT_SCALAR_DIM, Hs)
        self.persona_scal_fc2 = nn.Linear(Hs, D)
        self.goal_scal_fc1 = nn.Linear(GOAL_OBJECTIVE_SCALAR_DIM, Hs)
        self.goal_scal_fc2 = nn.Linear(Hs, D)
        self.stream_scal_fc1 = nn.Linear(STREAM_MEMORY_SCALAR_DIM, Hs)
        self.stream_scal_fc2 = nn.Linear(Hs, D)

        self.scene_sim_proj = nn.Linear(4, D)
        self.goal_sim_proj = nn.Linear(8, D)

        self.group_emb = nn.Parameter(torch.randn(5, D) * 0.02)
        self.scene_norm = RMSNorm(D)
        self.body_norm = RMSNorm(D)
        self.persona_norm = RMSNorm(D)
        self.goal_norm = RMSNorm(D)
        self.stream_norm = RMSNorm(D)

        self.goal_cross_attn = GroupedSetCrossAttentionBlock(
            D, self.cfg.n_heads, self.cfg.n_kv_heads, self.cfg.head_dim, d_ff=0, use_sim_bias=True
        )
        self.scene_cross_attn = GroupedSetCrossAttentionBlock(
            D, self.cfg.n_heads, self.cfg.n_kv_heads, self.cfg.head_dim, d_ff=0, use_sim_bias=True
        )

        self.summary_queries = nn.Parameter(torch.randn(1, self.cfg.n_summary_queries, D) * 0.04)
        self.summary_pool_attn = GroupedSetCrossAttentionBlock(
            D,
            self.cfg.n_heads,
            self.cfg.n_kv_heads,
            self.cfg.head_dim,
            d_ff=self.cfg.d_attn_ff,
            use_sim_bias=False,
        )
        self.fusion_fc1 = nn.Linear(self.cfg.n_summary_queries * D, Hh)
        self.fusion_fc2 = nn.Linear(Hh, D)
        self.fusion_norm = RMSNorm(D)

        self.recurrent_blocks = nn.ModuleList(
            [
                SelectiveSSMSparseMoEBlock(
                    d_model=D,
                    d_ssm_rank=self.cfg.d_ssm_rank,
                    n_experts=self.cfg.n_experts,
                    top_k=self.cfg.top_k_experts,
                    d_expert_ff=self.cfg.d_expert_ff,
                    d_shared_ff=self.cfg.d_shared_ff,
                    layer_idx=l_idx,
                )
                for l_idx in range(self.cfg.n_recurrent_layers)
            ]
        )

        self.skip_proj = nn.Linear(D, D)
        self.final_norm = RMSNorm(D)

        # Head 1: DriveSalienceHead
        self.drive_fc1 = nn.Linear(D * 2, Hh)
        self.drive_fc2 = nn.Linear(Hh, len(DRIVE_CHANNELS))
        self.op_fc2 = nn.Linear(Hh, len(CANONICAL_AUTONOMY_OPERATIONS))

        # Head 2: ParallelReflexSocialHead
        self.social_fc1 = nn.Linear(D * 2 + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM, Hh)
        self.face_fc = nn.Linear(Hh, len(REFLEX_FACE_EXPRESSIONS))
        self.speech_fc = nn.Linear(Hh, len(FAST_SOCIAL_SPEECH_ACTS))
        self.q_social = nn.Linear(Hh, Dp)
        self.k_social = nn.Linear(D, Dp)
        self.social_ent_bias = nn.Linear(D, 1)
        self.motion_fc1 = nn.Linear(Hh + D, Hh // 2)
        self.motion_fc2 = nn.Linear(Hh // 2, 3)

        # Head 4: MemoryDesireResonanceHead
        self.desire_cue_goal = nn.Linear(D + 8, Hh // 2)
        self.desire_cue_ctx = nn.Linear(D * 2, Hh // 2, bias=False)
        self.desire_cue_out = nn.Linear(Hh // 2, 1)
        self.affect_fc1 = nn.Linear(D * 3, Hh // 2)
        self.affect_fc2 = nn.Linear(Hh // 2, 6)

        # Head 3: ObjectiveModulationHead
        self.obj_fc1 = nn.Linear(D * 3 + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM, Hh)
        self.obj_action_fc = nn.Linear(Hh, len(OBJECTIVE_MODULATION_ACTIONS))
        self.q_obj_proj = nn.Linear(Hh, Dp)
        self.k_obj_proj = nn.Linear(D, Dp)
        self.obj_slot_bias = nn.Linear(D, 1)
        self.q_cue_proj = nn.Linear(Hh, Dp)
        self.k_cue_proj = nn.Linear(D, Dp)
        self.cue_slot_bias = nn.Linear(D, 1)

        # Head 5: CortexEscalationHead
        self.esc_fc1 = nn.Linear(D * 5 + 1 + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM, Hh)
        self.esc_action_fc = nn.Linear(Hh, len(CORTEX_ESCALATION_ACTIONS))
        self.esc_evc_fc = nn.Linear(Hh, 1)
        self.q_esc_proj = nn.Linear(Hh, Dp)
        self.k_esc_proj = nn.Linear(D, Dp)
        self.esc_slot_bias = nn.Linear(D, 1)

        self._last_aux_loss: torch.Tensor | None = None

    def _encode_tokens_and_pool(
        self,
        s_sem: torch.Tensor,
        s_scal: torch.Tensor,
        s_mask: torch.Tensor,
        b_scal: torch.Tensor,
        p_sem: torch.Tensor,
        p_scal: torch.Tensor,
        g_sem: torch.Tensor,
        g_scal: torch.Tensor,
        g_mask: torch.Tensor,
        m_sem: torch.Tensor,
        m_scal: torch.Tensor,
        m_mask: torch.Tensor,
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        n = b_scal.shape[0]
        D = self.cfg.d_model
        S, G = self.cfg.max_scene, self.cfg.max_goals

        scene_u = _safe_l2_norm(s_sem) * s_mask.unsqueeze(-1)
        goal_u = _safe_l2_norm(g_sem) * g_mask.unsqueeze(-1)
        stream_u = _safe_l2_norm(m_sem) * m_mask.unsqueeze(-1)

        sim_gs = torch.bmm(goal_u, scene_u.transpose(1, 2))
        sim_gm = torch.bmm(goal_u, stream_u.transpose(1, 2))

        scene_sh = self.sem_shared(s_sem) * s_mask.unsqueeze(-1)
        persona_sh = self.sem_shared(p_sem)
        goal_sh = self.sem_shared(g_sem) * g_mask.unsqueeze(-1)
        stream_sh = self.sem_shared(m_sem) * m_mask.unsqueeze(-1)

        psim_gs = torch.bmm(
            _safe_l2_norm(goal_sh) * g_mask.unsqueeze(-1),
            (_safe_l2_norm(scene_sh) * s_mask.unsqueeze(-1)).transpose(1, 2),
        )
        psim_gm = torch.bmm(
            _safe_l2_norm(goal_sh) * g_mask.unsqueeze(-1),
            (_safe_l2_norm(stream_sh) * m_mask.unsqueeze(-1)).transpose(1, 2),
        )

        max_gs, mean_gs = _masked_max_and_mean(sim_gs, s_mask)
        obj_only_mask = s_mask * (1.0 - torch.clamp(s_scal[:, :, 0], 0.0, 1.0))
        max_obj_gs, _ = _masked_max_and_mean(sim_gs, obj_only_mask)
        max_gm, mean_gm = _masked_max_and_mean(sim_gm, m_mask)
        max_pgs, _ = _masked_max_and_mean(psim_gs, s_mask)
        max_pgm, _ = _masked_max_and_mean(psim_gm, m_mask)

        goal_sim_feats = torch.stack(
            [max_gs, mean_gs, max_obj_gs, max_gm, mean_gm, max_pgs, max_pgm, g_scal[:, :, 13]], dim=-1
        ) * g_mask.unsqueeze(-1)

        sim_sg = sim_gs.transpose(1, 2)
        psim_sg = psim_gs.transpose(1, 2)
        max_sg, mean_sg = _masked_max_and_mean(sim_sg, g_mask)
        max_psg, _ = _masked_max_and_mean(psim_sg, g_mask)
        scene_sim_feats = torch.stack([max_sg, mean_sg, max_psg, s_scal[:, :, 0]], dim=-1) * s_mask.unsqueeze(-1)

        scene_tok0 = self.scene_norm(
            scene_sh
            + self.scene_sem_fc2(F.silu(self.scene_sem_fc1(s_sem)))
            + self.scene_scal_fc2(F.silu(self.scene_scal_fc1(s_scal)))
            + self.scene_sim_proj(scene_sim_feats)
            + self.group_emb[0].view(1, 1, D)
        ) * s_mask.unsqueeze(-1)

        body_tok0 = self.body_norm(
            self.body_scal_fc2(F.silu(self.body_scal_fc1(b_scal))) + self.group_emb[1].view(1, D)
        ).unsqueeze(1)

        persona_tok0 = self.persona_norm(
            persona_sh
            + self.persona_sem_fc2(F.silu(self.persona_sem_fc1(p_sem)))
            + self.persona_scal_fc2(F.silu(self.persona_scal_fc1(p_scal)))
            + self.group_emb[2].view(1, D)
        ).unsqueeze(1)

        goal_tok0 = self.goal_norm(
            goal_sh
            + self.goal_sem_fc2(F.silu(self.goal_sem_fc1(g_sem)))
            + self.goal_scal_fc2(F.silu(self.goal_scal_fc1(g_scal)))
            + self.goal_sim_proj(goal_sim_feats)
            + self.group_emb[3].view(1, 1, D)
        ) * g_mask.unsqueeze(-1)

        stream_tok0 = self.stream_norm(
            stream_sh
            + self.stream_sem_fc2(F.silu(self.stream_sem_fc1(m_sem)))
            + self.stream_scal_fc2(F.silu(self.stream_scal_fc1(m_scal)))
            + self.group_emb[4].view(1, 1, D)
        ) * m_mask.unsqueeze(-1)

        ones_2 = torch.ones((n, 2), dtype=b_scal.dtype, device=b_scal.device)
        zeros_g2 = torch.zeros((n, G, 2), dtype=b_scal.dtype, device=b_scal.device)
        zeros_s2 = torch.zeros((n, S, 2), dtype=b_scal.dtype, device=b_scal.device)

        kv_for_goal = torch.cat([persona_tok0, body_tok0, scene_tok0, stream_tok0], dim=1)
        mask_for_goal = torch.cat([ones_2, s_mask, m_mask], dim=1)
        sim_for_goal = torch.cat([zeros_g2, sim_gs, sim_gm], dim=2)
        goal_tok1 = self.goal_cross_attn(
            goal_tok0, kv_for_goal, mask_for_goal, q_mask=g_mask, pair_sim=sim_for_goal
        )

        kv_for_scene = torch.cat([persona_tok0, body_tok0, goal_tok0], dim=1)
        mask_for_scene = torch.cat([ones_2, g_mask], dim=1)
        sim_for_scene = torch.cat([zeros_s2, sim_sg], dim=2)
        scene_tok1 = self.scene_cross_attn(
            scene_tok0, kv_for_scene, mask_for_scene, q_mask=s_mask, pair_sim=sim_for_scene
        )

        all_tokens = torch.cat([body_tok0, persona_tok0, scene_tok1, goal_tok1, stream_tok0], dim=1)
        all_mask = torch.cat([ones_2, s_mask, g_mask, m_mask], dim=1)
        summary_slots = self.summary_pool_attn(self.summary_queries.expand(n, -1, -1), all_tokens, all_mask)

        x_0 = self.fusion_norm(
            self.fusion_fc2(F.silu(self.fusion_fc1(summary_slots.reshape(n, self.cfg.n_summary_queries * D))))
        )
        return x_0, summary_slots, scene_tok1, goal_tok1, goal_sim_feats

    def _compute_heads(
        self,
        z_t: torch.Tensor,
        summary_slots: torch.Tensor,
        scene_tok1: torch.Tensor,
        s_mask: torch.Tensor,
        goal_tok1: torch.Tensor,
        g_mask: torch.Tensor,
        goal_sim_feats: torch.Tensor,
        b_scal: torch.Tensor,
        p_scal: torch.Tensor,
    ) -> Tuple[torch.Tensor, ...]:
        ptr_scale = 1.0 / math.sqrt(self.cfg.d_ptr)

        body_focus = summary_slots[:, 0, :]
        social_focus = summary_slots[:, 1, :]
        goal_focus = summary_slots[:, 2, :]
        memory_focus = summary_slots[:, 3, :]

        # Head 1: DriveSalienceHead
        drive_h = F.silu(self.drive_fc1(torch.cat([z_t, body_focus], dim=-1)))
        drive_logits = self.drive_fc2(drive_h)
        op_logits = self.op_fc2(drive_h)

        # Head 2: ParallelReflexSocialHead
        social_h = F.silu(self.social_fc1(torch.cat([z_t, social_focus, b_scal, p_scal], dim=-1)))
        face_logits = self.face_fc(social_h)
        speech_logits = self.speech_fc(social_h)

        q_soc = self.q_social(social_h).unsqueeze(1)
        k_soc = self.k_social(scene_tok1)
        raw_ent_ptr = 20.0 * torch.tanh(
            ((q_soc * k_soc).sum(dim=-1) * ptr_scale + self.social_ent_bias(scene_tok1).squeeze(-1)) * 0.05
        )
        entity_pointer_logits = raw_ent_ptr * s_mask + (1.0 - s_mask) * PTR_MASK_NEG_VALUE

        ent_probs = F.softmax(entity_pointer_logits, dim=-1) * s_mask
        attended_ent = (ent_probs.unsqueeze(-1) * scene_tok1).sum(dim=1)
        motion_raw = self.motion_fc2(F.silu(self.motion_fc1(torch.cat([social_h, attended_ent], dim=-1))))
        motion_mod = torch.cat(
            [
                0.2 + 0.8 * torch.sigmoid(motion_raw[:, 0:1]),
                45.0 * torch.tanh(motion_raw[:, 1:2]),
                motion_raw[:, 2:3],
            ],
            dim=-1,
        )

        # Head 4: MemoryDesireResonanceHead
        goal_part = self.desire_cue_goal(torch.cat([goal_tok1, goal_sim_feats], dim=-1))
        ctx_part = self.desire_cue_ctx(torch.cat([z_t, memory_focus], dim=-1)).unsqueeze(1)
        raw_desire_cue = 20.0 * torch.tanh(self.desire_cue_out(F.silu(goal_part + ctx_part)).squeeze(-1) * 0.05)
        desire_cue_logits = raw_desire_cue * g_mask + (1.0 - g_mask) * PTR_MASK_NEG_VALUE

        affect_delta = 0.25 * torch.tanh(
            self.affect_fc2(F.silu(self.affect_fc1(torch.cat([z_t, memory_focus, social_focus], dim=-1))))
        )

        # Head 3: ObjectiveModulationHead
        obj_h = F.silu(self.obj_fc1(torch.cat([z_t, goal_focus, social_focus, b_scal, p_scal], dim=-1)))
        obj_action_logits = self.obj_action_fc(obj_h)

        q_obj = self.q_obj_proj(obj_h).unsqueeze(1)
        k_obj = self.k_obj_proj(goal_tok1)
        raw_obj_ptr = 20.0 * torch.tanh(
            ((q_obj * k_obj).sum(dim=-1) * ptr_scale + self.obj_slot_bias(goal_tok1).squeeze(-1)) * 0.05
        )
        obj_pointer_logits = raw_obj_ptr * g_mask + (1.0 - g_mask) * PTR_MASK_NEG_VALUE

        q_cue = self.q_cue_proj(obj_h).unsqueeze(1)
        k_cue = self.k_cue_proj(scene_tok1)
        raw_cue_ptr = 20.0 * torch.tanh(
            ((q_cue * k_cue).sum(dim=-1) * ptr_scale + self.cue_slot_bias(scene_tok1).squeeze(-1)) * 0.05
        )
        cue_entity_pointer_logits = raw_cue_ptr * s_mask + (1.0 - s_mask) * PTR_MASK_NEG_VALUE

        # Head 5: CortexEscalationHead
        cue_probs = torch.sigmoid(desire_cue_logits) * g_mask
        max_cue_prob = cue_probs.max(dim=-1, keepdim=True).values
        cue_weighted_goal = (cue_probs.unsqueeze(-1) * goal_tok1).sum(dim=1)

        esc_h = F.silu(
            self.esc_fc1(
                torch.cat(
                    [z_t, body_focus, goal_focus, memory_focus, cue_weighted_goal, max_cue_prob, b_scal, p_scal],
                    dim=-1,
                )
            )
        )
        escalation_logits = self.esc_action_fc(esc_h)
        evc_score = torch.sigmoid(self.esc_evc_fc(esc_h))

        q_esc = self.q_esc_proj(esc_h).unsqueeze(1)
        k_esc = self.k_esc_proj(goal_tok1)
        raw_esc_ptr = 20.0 * torch.tanh(
            (
                (q_esc * k_esc).sum(dim=-1) * ptr_scale
                + self.esc_slot_bias(goal_tok1).squeeze(-1)
                + 2.0 * cue_probs
            )
            * 0.05
        )
        escalation_target_logits = raw_esc_ptr * g_mask + (1.0 - g_mask) * PTR_MASK_NEG_VALUE

        return (
            drive_logits,
            op_logits,
            face_logits,
            speech_logits,
            entity_pointer_logits,
            motion_mod,
            obj_action_logits,
            obj_pointer_logits,
            cue_entity_pointer_logits,
            desire_cue_logits,
            affect_delta,
            escalation_logits,
            evc_score,
            escalation_target_logits,
        )

    def forward_step_with_aux(
        self,
        scene_sem: torch.Tensor,
        scene_scalars: torch.Tensor,
        scene_mask: torch.Tensor,
        body_scalars: torch.Tensor,
        persona_sem: torch.Tensor,
        persona_scalars: torch.Tensor,
        goal_sem: torch.Tensor,
        goal_scalars: torch.Tensor,
        goal_mask: torch.Tensor,
        stream_sem: torch.Tensor,
        stream_scalars: torch.Tensor,
        stream_mask: torch.Tensor,
        h_in: torch.Tensor,
    ) -> Tuple[Tuple[torch.Tensor, ...], torch.Tensor]:
        x_0, summary_slots, scene_tok1, goal_tok1, goal_sim_feats = self._encode_tokens_and_pool(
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

        dt_s = torch.clamp(body_scalars[:, 29:30], 0.0, 1.0) * 2.0
        x = x_0
        h_next_layers: List[torch.Tensor] = []
        aux_losses: List[torch.Tensor] = []

        for l_idx, block in enumerate(self.recurrent_blocks):
            x, h_l, aux_l = block(x, h_in[:, l_idx, :], dt_s)
            h_next_layers.append(h_l)
            aux_losses.append(aux_l)

        h_out = torch.stack(h_next_layers, dim=1)
        total_aux_loss = torch.stack(aux_losses).mean()
        self._last_aux_loss = total_aux_loss

        z_t = self.final_norm(x + self.skip_proj(x_0))
        head_outs = self._compute_heads(
            z_t,
            summary_slots,
            scene_tok1,
            scene_mask,
            goal_tok1,
            goal_mask,
            goal_sim_feats,
            body_scalars,
            persona_scalars,
        )
        return head_outs + (h_out,), total_aux_loss

    def forward_sequence_with_aux(
        self,
        scene_sem: torch.Tensor,
        scene_scalars: torch.Tensor,
        scene_mask: torch.Tensor,
        body_scalars: torch.Tensor,
        persona_sem: torch.Tensor,
        persona_scalars: torch.Tensor,
        goal_sem: torch.Tensor,
        goal_scalars: torch.Tensor,
        goal_mask: torch.Tensor,
        stream_sem: torch.Tensor,
        stream_scalars: torch.Tensor,
        stream_mask: torch.Tensor,
        h_init: torch.Tensor | None = None,
        closed_loop_noise_std: float = 0.0,
    ) -> Tuple[Dict[str, torch.Tensor], torch.Tensor]:
        bsz, seq_len, _ = body_scalars.shape
        bt = bsz * seq_len
        D = self.cfg.d_model
        S, G, M, E = self.cfg.max_scene, self.cfg.max_goals, self.cfg.max_stream, self.cfg.sem_dim

        s_mask_f = scene_mask.reshape(bt, S)
        g_mask_f = goal_mask.reshape(bt, G)

        x_0_flat, summary_slots, scene_tok1, goal_tok1, goal_sim_feats = self._encode_tokens_and_pool(
            scene_sem.reshape(bt, S, E),
            scene_scalars.reshape(bt, S, SCENE_ENTITY_SCALAR_DIM),
            s_mask_f,
            body_scalars.reshape(bt, BODY_COMPUTE_SCALAR_DIM),
            persona_sem.reshape(bt, E),
            persona_scalars.reshape(bt, PERSONA_AFFECT_SCALAR_DIM),
            goal_sem.reshape(bt, G, E),
            goal_scalars.reshape(bt, G, GOAL_OBJECTIVE_SCALAR_DIM),
            g_mask_f,
            stream_sem.reshape(bt, M, E),
            stream_scalars.reshape(bt, M, STREAM_MEMORY_SCALAR_DIM),
            stream_mask.reshape(bt, M),
        )

        x_seq = x_0_flat.view(bsz, seq_len, D)
        if closed_loop_noise_std > 0.0 and self.training:
            x_seq = x_seq + torch.randn_like(x_seq) * closed_loop_noise_std

        dt_s_seq = torch.clamp(body_scalars[:, :, 29:30], 0.0, 1.0) * 2.0
        if h_init is None:
            h_init = torch.zeros(
                (bsz, self.cfg.n_recurrent_layers, D), dtype=body_scalars.dtype, device=body_scalars.device
            )

        aux_losses: List[torch.Tensor] = []
        for l_idx, block in enumerate(self.recurrent_blocks):
            x_seq, _, aux_l = block.forward_sequence(x_seq, h_init[:, l_idx, :], dt_s_seq)
            aux_losses.append(aux_l)

        total_aux_loss = torch.stack(aux_losses).mean()
        z_t = self.final_norm(x_seq.reshape(bt, D) + self.skip_proj(x_0_flat))
        head_outs = self._compute_heads(
            z_t,
            summary_slots,
            scene_tok1,
            s_mask_f,
            goal_tok1,
            g_mask_f,
            goal_sim_feats,
            body_scalars.reshape(bt, BODY_COMPUTE_SCALAR_DIM),
            persona_scalars.reshape(bt, PERSONA_AFFECT_SCALAR_DIM),
        )

        out_dict: Dict[str, torch.Tensor] = {}
        for idx, name in enumerate(ONNX_OUTPUT_NAMES[:-1]):
            out_dict[name] = head_outs[idx].view(bsz, seq_len, -1)
        return out_dict, total_aux_loss

    def forward(
        self,
        scene_sem: torch.Tensor,
        scene_scalars: torch.Tensor,
        scene_mask: torch.Tensor,
        body_scalars: torch.Tensor,
        persona_sem: torch.Tensor,
        persona_scalars: torch.Tensor,
        goal_sem: torch.Tensor,
        goal_scalars: torch.Tensor,
        goal_mask: torch.Tensor,
        stream_sem: torch.Tensor,
        stream_scalars: torch.Tensor,
        stream_mask: torch.Tensor,
        h_in: torch.Tensor,
    ) -> Tuple[torch.Tensor, ...]:
        outputs, _ = self.forward_step_with_aux(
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
            h_in,
        )
        return outputs


def numpy_reference_step(
    tensors: Dict[str, np.ndarray],
    inputs: Dict[str, np.ndarray],
    cfg: SubconsciousModelConfig | None = None,
) -> Dict[str, np.ndarray]:
    """Exact single-item (`B=1`) IEEE-754 Float32 reference kernel mirroring `neural-kernel.ts`."""
    cfg = cfg or SubconsciousModelConfig()
    D = cfg.d_model
    n_heads = cfg.n_heads
    n_kv_heads = cfg.n_kv_heads
    kv_repeat = n_heads // n_kv_heads
    head_dim = cfg.head_dim
    q_dim = n_heads * head_dim
    attn_scale = np.float32(1.0 / math.sqrt(head_dim))
    ptr_scale = np.float32(1.0 / math.sqrt(cfg.d_ptr))

    def rms_norm(x: np.ndarray, w: np.ndarray) -> np.ndarray:
        ms = np.mean(x * x, axis=-1, keepdims=True, dtype=np.float32)
        return (x * (np.float32(1.0) / np.sqrt(ms + np.float32(RMS_NORM_EPS))) * w).astype(np.float32)

    def sigmoid(x: np.ndarray) -> np.ndarray:
        return (1.0 / (1.0 + np.exp(-np.clip(x, -40.0, 40.0)))).astype(np.float32)

    def silu(x: np.ndarray) -> np.ndarray:
        return (x * sigmoid(x)).astype(np.float32)

    def softplus(x: np.ndarray) -> np.ndarray:
        return np.where(x > 20.0, x, np.log1p(np.exp(np.clip(x, -40.0, 20.0)))).astype(np.float32)

    def softmax(x: np.ndarray) -> np.ndarray:
        mx = np.max(x, axis=-1, keepdims=True)
        ex = np.exp(x - mx).astype(np.float32)
        return (ex / np.sum(ex, axis=-1, keepdims=True, dtype=np.float32)).astype(np.float32)

    def linear(x: np.ndarray, prefix: str, has_bias: bool = True) -> np.ndarray:
        out = (x @ tensors[f"{prefix}.weight"].T).astype(np.float32)
        if has_bias:
            out = (out + tensors[f"{prefix}.bias"]).astype(np.float32)
        return out

    def expert_mlp(x: np.ndarray, prefix: str) -> np.ndarray:
        return linear(silu(linear(x, f"{prefix}.fc1", has_bias=False)), f"{prefix}.fc2", has_bias=False)

    def l2_norm_rows(x: np.ndarray) -> np.ndarray:
        sq = np.sum(x * x, axis=-1, keepdims=True, dtype=np.float32)
        return (x * (np.float32(1.0) / np.sqrt(sq + np.float32(1e-8)))).astype(np.float32)

    def masked_max_mean(sim_mat: np.ndarray, kmask: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        ksum = float(np.sum(kmask))
        if ksum <= 0.5:
            z = np.zeros(sim_mat.shape[0], dtype=np.float32)
            return z, z.copy()
        m_for_max = sim_mat * kmask[None, :] + (1.0 - kmask[None, :]) * np.float32(-2.0)
        mx = np.max(m_for_max, axis=-1).astype(np.float32)
        mn = (np.sum(sim_mat * kmask[None, :], axis=-1, dtype=np.float32) / np.float32(ksum + 1e-6)).astype(
            np.float32
        )
        return mx, mn

    scene_sem = inputs["scene_sem"][0].astype(np.float32)
    scene_scalars = inputs["scene_scalars"][0].astype(np.float32)
    scene_mask = inputs["scene_mask"][0].astype(np.float32)
    body_scalars = inputs["body_scalars"][0].astype(np.float32)
    persona_sem = inputs["persona_sem"][0].astype(np.float32)
    persona_scalars = inputs["persona_scalars"][0].astype(np.float32)
    goal_sem = inputs["goal_sem"][0].astype(np.float32)
    goal_scalars = inputs["goal_scalars"][0].astype(np.float32)
    goal_mask = inputs["goal_mask"][0].astype(np.float32)
    stream_sem = inputs["stream_sem"][0].astype(np.float32)
    stream_scalars = inputs["stream_scalars"][0].astype(np.float32)
    stream_mask = inputs["stream_mask"][0].astype(np.float32)
    h_in = inputs["h_in"][0].astype(np.float32)

    scene_u = l2_norm_rows(scene_sem) * scene_mask[:, None]
    goal_u = l2_norm_rows(goal_sem) * goal_mask[:, None]
    stream_u = l2_norm_rows(stream_sem) * stream_mask[:, None]

    sim_gs = (goal_u @ scene_u.T).astype(np.float32)
    sim_gm = (goal_u @ stream_u.T).astype(np.float32)

    scene_sh = linear(scene_sem, "sem_shared") * scene_mask[:, None]
    persona_sh = linear(persona_sem, "sem_shared")
    goal_sh = linear(goal_sem, "sem_shared") * goal_mask[:, None]
    stream_sh = linear(stream_sem, "sem_shared") * stream_mask[:, None]

    psim_gs = ((l2_norm_rows(goal_sh) * goal_mask[:, None]) @ (l2_norm_rows(scene_sh) * scene_mask[:, None]).T).astype(
        np.float32
    )
    psim_gm = (
        (l2_norm_rows(goal_sh) * goal_mask[:, None]) @ (l2_norm_rows(stream_sh) * stream_mask[:, None]).T
    ).astype(np.float32)

    max_gs, mean_gs = masked_max_mean(sim_gs, scene_mask)
    obj_only_mask = scene_mask * (1.0 - np.clip(scene_scalars[:, 0], 0.0, 1.0))
    max_obj_gs, _ = masked_max_mean(sim_gs, obj_only_mask.astype(np.float32))
    max_gm, mean_gm = masked_max_mean(sim_gm, stream_mask)
    max_pgs, _ = masked_max_mean(psim_gs, scene_mask)
    max_pgm, _ = masked_max_mean(psim_gm, stream_mask)

    goal_sim_feats = (
        np.stack(
            [max_gs, mean_gs, max_obj_gs, max_gm, mean_gm, max_pgs, max_pgm, goal_scalars[:, 13]], axis=-1
        )
        * goal_mask[:, None]
    ).astype(np.float32)

    sim_sg = sim_gs.T
    psim_sg = psim_gs.T
    max_sg, mean_sg = masked_max_mean(sim_sg, goal_mask)
    max_psg, _ = masked_max_mean(psim_sg, goal_mask)
    scene_sim_feats = (
        np.stack([max_sg, mean_sg, max_psg, scene_scalars[:, 0]], axis=-1) * scene_mask[:, None]
    ).astype(np.float32)

    g_emb = tensors["group_emb"]
    scene_tok0 = (
        rms_norm(
            scene_sh
            + linear(silu(linear(scene_sem, "scene_sem_fc1")), "scene_sem_fc2")
            + linear(silu(linear(scene_scalars, "scene_scal_fc1")), "scene_scal_fc2")
            + linear(scene_sim_feats, "scene_sim_proj")
            + g_emb[0][None, :],
            tensors["scene_norm.weight"],
        )
        * scene_mask[:, None]
    ).astype(np.float32)

    body_tok0 = rms_norm(
        linear(silu(linear(body_scalars, "body_scal_fc1")), "body_scal_fc2") + g_emb[1],
        tensors["body_norm.weight"],
    )[None, :]

    persona_tok0 = rms_norm(
        persona_sh
        + linear(silu(linear(persona_sem, "persona_sem_fc1")), "persona_sem_fc2")
        + linear(silu(linear(persona_scalars, "persona_scal_fc1")), "persona_scal_fc2")
        + g_emb[2],
        tensors["persona_norm.weight"],
    )[None, :]

    goal_tok0 = (
        rms_norm(
            goal_sh
            + linear(silu(linear(goal_sem, "goal_sem_fc1")), "goal_sem_fc2")
            + linear(silu(linear(goal_scalars, "goal_scal_fc1")), "goal_scal_fc2")
            + linear(goal_sim_feats, "goal_sim_proj")
            + g_emb[3][None, :],
            tensors["goal_norm.weight"],
        )
        * goal_mask[:, None]
    ).astype(np.float32)

    stream_tok0 = (
        rms_norm(
            stream_sh
            + linear(silu(linear(stream_sem, "stream_sem_fc1")), "stream_sem_fc2")
            + linear(silu(linear(stream_scalars, "stream_scal_fc1")), "stream_scal_fc2")
            + g_emb[4][None, :],
            tensors["stream_norm.weight"],
        )
        * stream_mask[:, None]
    ).astype(np.float32)

    def cross_attn(
        q_in: np.ndarray,
        kv_in: np.ndarray,
        kv_m: np.ndarray,
        prefix: str,
        q_m: np.ndarray | None = None,
        psim: np.ndarray | None = None,
        has_ffn: bool = False,
    ) -> np.ndarray:
        qn = rms_norm(q_in, tensors[f"{prefix}.q_norm.weight"])
        kvn = rms_norm(kv_in, tensors[f"{prefix}.kv_norm.weight"])
        q = linear(qn, f"{prefix}.q_proj").reshape(q_in.shape[0], n_heads, head_dim).transpose(1, 0, 2)
        k = linear(kvn, f"{prefix}.k_proj").reshape(kv_in.shape[0], n_kv_heads, head_dim).transpose(1, 0, 2)
        v = linear(kvn, f"{prefix}.v_proj").reshape(kv_in.shape[0], n_kv_heads, head_dim).transpose(1, 0, 2)
        if kv_repeat > 1:
            k = np.repeat(k, kv_repeat, axis=0)
            v = np.repeat(v, kv_repeat, axis=0)

        scores = (q @ k.transpose(0, 2, 1)) * attn_scale
        if psim is not None and f"{prefix}.sim_scale" in tensors:
            scores = scores + tensors[f"{prefix}.sim_scale"][:, None, None] * psim[None, :, :]
        scores = scores + (1.0 - kv_m)[None, None, :] * np.float32(MASK_NEG_VALUE)
        attn = softmax(scores)
        ctx = (attn @ v).transpose(1, 0, 2).reshape(q_in.shape[0], q_dim)
        x_out = (q_in + linear(ctx, f"{prefix}.o_proj")).astype(np.float32)
        if q_m is not None:
            x_out = (x_out * q_m[:, None]).astype(np.float32)
        if has_ffn:
            x_out = (
                x_out + expert_mlp(rms_norm(x_out, tensors[f"{prefix}.ffn_norm.weight"]), f"{prefix}.ffn")
            ).astype(np.float32)
            if q_m is not None:
                x_out = (x_out * q_m[:, None]).astype(np.float32)
        return x_out

    ones_2 = np.ones(2, dtype=np.float32)
    kv_goal = np.concatenate([persona_tok0, body_tok0, scene_tok0, stream_tok0], axis=0)
    mask_goal = np.concatenate([ones_2, scene_mask, stream_mask], axis=0)
    sim_for_goal = np.concatenate([np.zeros((cfg.max_goals, 2), dtype=np.float32), sim_gs, sim_gm], axis=1)
    goal_tok1 = cross_attn(
        goal_tok0, kv_goal, mask_goal, "goal_cross_attn", q_m=goal_mask, psim=sim_for_goal, has_ffn=False
    )

    kv_scene = np.concatenate([persona_tok0, body_tok0, goal_tok0], axis=0)
    mask_scene = np.concatenate([ones_2, goal_mask], axis=0)
    sim_for_scene = np.concatenate([np.zeros((cfg.max_scene, 2), dtype=np.float32), sim_sg], axis=1)
    scene_tok1 = cross_attn(
        scene_tok0, kv_scene, mask_scene, "scene_cross_attn", q_m=scene_mask, psim=sim_for_scene, has_ffn=False
    )

    all_tokens = np.concatenate([body_tok0, persona_tok0, scene_tok1, goal_tok1, stream_tok0], axis=0)
    all_mask = np.concatenate([ones_2, scene_mask, goal_mask, stream_mask], axis=0)
    summary_slots = cross_attn(
        tensors["summary_queries"][0], all_tokens, all_mask, "summary_pool_attn", has_ffn=True
    )

    x_0 = rms_norm(
        linear(silu(linear(summary_slots.reshape(-1), "fusion_fc1")), "fusion_fc2"),
        tensors["fusion_norm.weight"],
    )

    dt_s = float(np.clip(body_scalars[29], 0.0, 1.0)) * 2.0
    x = x_0.copy()
    h_out = np.zeros_like(h_in, dtype=np.float32)

    for l_idx in range(cfg.n_recurrent_layers):
        p = f"recurrent_blocks.{l_idx}"
        xn = rms_norm(x, tensors[f"{p}.ssm_norm.weight"])
        dt_step = softplus(linear(linear(xn, f"{p}.dt_in", has_bias=False), f"{p}.dt_out")) * np.float32(0.2 + dt_s)
        a_pos = np.exp(np.clip(tensors[f"{p}.log_A"], -5.0, 3.0)).astype(np.float32)
        alpha = np.exp(-np.clip(dt_step * a_pos, 0.0, 20.0)).astype(np.float32)
        beta = sigmoid(linear(linear(xn, f"{p}.b_in", has_bias=False), f"{p}.b_out"))
        u = np.tanh(
            linear(xn, f"{p}.w_u_x")
            + linear(linear(h_in[l_idx], f"{p}.w_u_h1", has_bias=False), f"{p}.w_u_h2", has_bias=False)
        ).astype(np.float32)
        h_l = (alpha * h_in[l_idx] + (1.0 - alpha) * beta * u).astype(np.float32)
        h_out[l_idx] = h_l
        y = (x + linear(h_l * silu(linear(xn, f"{p}.w_c")), f"{p}.w_out")).astype(np.float32)

        xm = rms_norm(y, tensors[f"{p}.moe_norm.weight"])
        shared_out = expert_mlp(xm, f"{p}.shared_expert")
        r_probs = softmax(linear(xm, f"{p}.router"))

        idx0, idx1 = -1, -1
        val0, val1 = -1.0, -1.0
        for e_i in range(cfg.n_experts):
            pv = float(r_probs[e_i])
            if pv > val0:
                val1, idx1 = val0, idx0
                val0, idx0 = pv, e_i
            elif pv > val1:
                val1, idx1 = pv, e_i
        denom = np.float32(val0 + val1 + 1e-6)
        w0 = np.float32(val0) / denom
        w1 = np.float32(val1) / denom
        routed_out = (
            w0 * expert_mlp(xm, f"{p}.experts.{idx0}") + w1 * expert_mlp(xm, f"{p}.experts.{idx1}")
        ).astype(np.float32)
        x = (y + shared_out + routed_out).astype(np.float32)

    z_t = rms_norm(x + linear(x_0, "skip_proj"), tensors["final_norm.weight"])
    body_focus = summary_slots[0]
    social_focus = summary_slots[1]
    goal_focus = summary_slots[2]
    memory_focus = summary_slots[3]

    drive_h = silu(linear(np.concatenate([z_t, body_focus]), "drive_fc1"))
    drive_logits = linear(drive_h, "drive_fc2")
    op_logits = linear(drive_h, "op_fc2")

    social_h = silu(linear(np.concatenate([z_t, social_focus, body_scalars, persona_scalars]), "social_fc1"))
    face_logits = linear(social_h, "face_fc")
    speech_logits = linear(social_h, "speech_fc")
    q_soc = linear(social_h, "q_social")
    k_soc = linear(scene_tok1, "k_social")
    raw_ent_ptr = np.float32(20.0) * np.tanh(
        (
            np.sum(k_soc * q_soc[None, :], axis=-1, dtype=np.float32) * ptr_scale
            + linear(scene_tok1, "social_ent_bias").squeeze(-1)
        )
        * np.float32(0.05)
    )
    entity_pointer_logits = (
        raw_ent_ptr * scene_mask + (1.0 - scene_mask) * np.float32(PTR_MASK_NEG_VALUE)
    ).astype(np.float32)

    ent_probs = softmax(entity_pointer_logits) * scene_mask
    attended_ent = np.sum(ent_probs[:, None] * scene_tok1, axis=0, dtype=np.float32)
    motion_raw = linear(silu(linear(np.concatenate([social_h, attended_ent]), "motion_fc1")), "motion_fc2")
    motion_mod = np.array(
        [
            0.2 + 0.8 * float(sigmoid(motion_raw[0:1])[0]),
            45.0 * float(np.tanh(motion_raw[1])),
            float(motion_raw[2]),
        ],
        dtype=np.float32,
    )

    goal_part = linear(np.concatenate([goal_tok1, goal_sim_feats], axis=-1), "desire_cue_goal")
    ctx_part = linear(np.concatenate([z_t, memory_focus]), "desire_cue_ctx", has_bias=False)[None, :]
    raw_desire_cue = np.float32(20.0) * np.tanh(
        linear(silu(goal_part + ctx_part), "desire_cue_out").squeeze(-1) * np.float32(0.05)
    )
    desire_cue_logits = (
        raw_desire_cue * goal_mask + (1.0 - goal_mask) * np.float32(PTR_MASK_NEG_VALUE)
    ).astype(np.float32)

    affect_delta = (
        0.25
        * np.tanh(
            linear(silu(linear(np.concatenate([z_t, memory_focus, social_focus]), "affect_fc1")), "affect_fc2")
        )
    ).astype(np.float32)

    obj_h = silu(linear(np.concatenate([z_t, goal_focus, social_focus, body_scalars, persona_scalars]), "obj_fc1"))
    obj_action_logits = linear(obj_h, "obj_action_fc")
    q_obj = linear(obj_h, "q_obj_proj")
    k_obj = linear(goal_tok1, "k_obj_proj")
    raw_obj_ptr = np.float32(20.0) * np.tanh(
        (
            np.sum(k_obj * q_obj[None, :], axis=-1, dtype=np.float32) * ptr_scale
            + linear(goal_tok1, "obj_slot_bias").squeeze(-1)
        )
        * np.float32(0.05)
    )
    obj_pointer_logits = (
        raw_obj_ptr * goal_mask + (1.0 - goal_mask) * np.float32(PTR_MASK_NEG_VALUE)
    ).astype(np.float32)

    q_cue = linear(obj_h, "q_cue_proj")
    k_cue = linear(scene_tok1, "k_cue_proj")
    raw_cue_ptr = np.float32(20.0) * np.tanh(
        (
            np.sum(k_cue * q_cue[None, :], axis=-1, dtype=np.float32) * ptr_scale
            + linear(scene_tok1, "cue_slot_bias").squeeze(-1)
        )
        * np.float32(0.05)
    )
    cue_entity_pointer_logits = (
        raw_cue_ptr * scene_mask + (1.0 - scene_mask) * np.float32(PTR_MASK_NEG_VALUE)
    ).astype(np.float32)

    cue_probs = sigmoid(desire_cue_logits) * goal_mask
    max_cue_prob = np.array([float(np.max(cue_probs))], dtype=np.float32)
    cue_weighted_goal = np.sum(cue_probs[:, None] * goal_tok1, axis=0, dtype=np.float32)
    esc_h = silu(
        linear(
            np.concatenate(
                [z_t, body_focus, goal_focus, memory_focus, cue_weighted_goal, max_cue_prob, body_scalars, persona_scalars]
            ),
            "esc_fc1",
        )
    )
    escalation_logits = linear(esc_h, "esc_action_fc")
    evc_score = sigmoid(linear(esc_h, "esc_evc_fc"))

    q_esc = linear(esc_h, "q_esc_proj")
    k_esc = linear(goal_tok1, "k_esc_proj")
    raw_esc_ptr = np.float32(20.0) * np.tanh(
        (
            np.sum(k_esc * q_esc[None, :], axis=-1, dtype=np.float32) * ptr_scale
            + linear(goal_tok1, "esc_slot_bias").squeeze(-1)
            + np.float32(2.0) * cue_probs
        )
        * np.float32(0.05)
    )
    escalation_target_logits = (
        raw_esc_ptr * goal_mask + (1.0 - goal_mask) * np.float32(PTR_MASK_NEG_VALUE)
    ).astype(np.float32)

    return {
        "drive_logits": drive_logits,
        "op_logits": op_logits,
        "face_logits": face_logits,
        "speech_logits": speech_logits,
        "entity_pointer_logits": entity_pointer_logits,
        "motion_mod": motion_mod,
        "obj_action_logits": obj_action_logits,
        "obj_pointer_logits": obj_pointer_logits,
        "cue_entity_pointer_logits": cue_entity_pointer_logits,
        "desire_cue_logits": desire_cue_logits,
        "affect_delta": affect_delta,
        "escalation_logits": escalation_logits,
        "evc_score": evc_score,
        "escalation_target_logits": escalation_target_logits,
        "h_out": h_out,
    }
