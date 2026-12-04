#!/usr/bin/env python3
"""
1 Hz Salience Governor Episode Synthesizer (`salience_gru_v2`, `SALIENCE_FEATURE_SPEC_V1`).

Generates realistic multi-minute 1 Hz trajectories (features[44] + validMask[44] = 88 floats/tick)
across 13 embodied + cognitive archetypes, including multi-step recurrent memory contrasts:
  1. quiet_stay_available
  2. live_human_exchange_yield_and_busy_hold
  3. quiet_build_to_reflection_then_settle
  4. dec2_rumination_storm_suppression
  5. person_arrival_sustained_vs_flicker
  6. temporal_wish_memory_vs_negation
  7. mood_shift_and_rapport_check
  8. spatial_curiosity_vs_body_safety
  9. outward_curiosity_capacity_gated
 10. calm_waking_daydream
 11. compute_overload_backpressure
 12. eligible_desire_followup
 13. sleep_window_consolidation
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Tuple

import numpy as np

FEATURE_NAMES: Tuple[str, ...] = (
    # Group 1: Time & Circadian (0..5)
    "sin_local_hour",
    "cos_local_hour",
    "dt_log1p",
    "sec_since_human_turn_log",
    "sec_since_assistant_turn_log",
    "sec_since_any_progress_log",
    # Group 2: Human Attention & Interaction (6..13)
    "person_visible",
    "person_count_norm",
    "named_person_matched",
    "named_person_confidence",
    "person_appeared_pulse",
    "voice_active",
    "human_turn_new_pulse",
    "open_user_request_flag",
    # Group 3: Conversation Cues & Novelty / Rumination (14..21)
    "human_turn_novelty",
    "inner_rumination_score",
    "consecutive_same_op_norm",
    "inner_runs_since_external_norm",
    "speaker_wish_confidence",
    "request_confidence",
    "correction_or_cancel_confidence",
    "frustration_confidence",
    # Group 4: Body, Pose, & Spatial Curiosity (22..31)
    "body_connected",
    "body_moving",
    "body_tipped",
    "servo_fault_or_stall",
    "battery_voltage_norm",
    "imu_angular_rate_norm",
    "depth_clearance_m_norm",
    "sec_stationary_log",
    "unexplored_sector_ratio",
    "top_sector_priority",
    # Group 5: Compute, Queue, & Overload (32..37)
    "local_llm_in_flight_norm",
    "autonomy_in_flight_norm",
    "pending_user_turn_age_log",
    "last_model_latency_norm",
    "active_embodied_execution",
    "active_execution_steerable",
    # Group 6: Operation Readiness & Recency (38..43)
    "curiosity_capacity_ratio",
    "eligible_desires_norm",
    "sec_since_executor_log",
    "sec_since_reflection_log",
    "sec_since_curiosity_log",
    "sleep_window_eligible",
)

FEATURE_INDEX: Dict[str, int] = {name: i for i, name in enumerate(FEATURE_NAMES)}
NUM_FEATURES = len(FEATURE_NAMES)  # 44
OBS_DIM = NUM_FEATURES * 2  # 88 = [features(44), validMask(44)]

GATE_ACTIONS: Tuple[str, ...] = ("continue", "stay_available", "propose_switch")
GATE_CONTINUE = 0
GATE_STAY_AVAILABLE = 1
GATE_PROPOSE_SWITCH = 2

OPERATION_IDS: Tuple[str, ...] = (
    "robot-autonomy-executor",
    "reflector",
    "curiosity",
    "train-of-thought",
    "desire-agent",
    "dreamer",
    "mood",
    "sleep-workflow",
)
OP_INDEX: Dict[str, int] = {op: i for i, op in enumerate(OPERATION_IDS)}
NUM_OPERATIONS = len(OPERATION_IDS)  # 8

ARCHETYPE_NAMES: Tuple[str, ...] = (
    "quiet_stay_available",
    "live_human_exchange_yield_and_busy_hold",
    "quiet_build_to_reflection_then_settle",
    "dec2_rumination_storm_suppression",
    "person_arrival_sustained_vs_flicker",
    "temporal_wish_memory_vs_negation",
    "mood_shift_and_rapport_check",
    "spatial_curiosity_vs_body_safety",
    "outward_curiosity_capacity_gated",
    "calm_waking_daydream",
    "compute_overload_backpressure",
    "eligible_desire_followup",
    "sleep_window_consolidation",
    "continuous_companion_lifecycle",
)


@dataclass
class SalienceEpisode:
    archetype: str
    obs: np.ndarray  # [T, 88] float32
    gate_targets: np.ndarray  # [T] int64 in {0, 1, 2}
    activity_targets: np.ndarray  # [T, 8] float32 in [0, 100]
    target_op_index: np.ndarray  # [T] int64 (-1 when gate != propose_switch)


def _clamp01(val: float) -> float:
    return float(max(0.0, min(1.0, val)))


def _log_norm(seconds: float, horizon: float) -> float:
    if seconds < 0.0:
        return 0.0
    return _clamp01(math.log1p(seconds) / math.log1p(horizon))


class TickBuilder:
    """Helper constructing one 88-float observation tick matching `extractSalienceObservationVector`."""

    def __init__(self, rng: np.random.Generator, base_hour: float, body_connected: bool | None) -> None:
        self.rng = rng
        self.base_hour = base_hour
        self.body_connected = body_connected
        conn_true = body_connected is True
        self.camera_ready = bool(rng.random() < 0.75) if conn_true else False
        self.power_ready = bool(rng.random() < 0.65) if conn_true else False
        self.depth_ready = bool(rng.random() < 0.55) if conn_true else False
        self.imu_ready = bool(rng.random() < 0.65) if conn_true else False
        self.motion_flag_ready = bool(rng.random() < 0.65) if conn_true else False
        self.cues_available = bool(rng.random() < 0.70)
        self.battery_v = float(rng.uniform(6.9, 8.2))
        self.depth_m = float(rng.uniform(0.9, 2.7))
        self.has_curiosity_store = bool(rng.random() < 0.75)
        self.curiosity_cap = float(rng.choice([0.0, 0.2, 0.4, 0.6, 0.8, 1.0]))
        self.has_desire_store = bool(rng.random() < 0.60)
        self.has_latency_obs = bool(rng.random() < 0.60)
        self.prior_exec_known = bool(rng.random() < 0.55)
        self.prior_refl_known = bool(rng.random() < 0.55)
        self.prior_cur_known = bool(rng.random() < 0.55)
        self.novelty_known = bool(rng.random() < 0.75)
        self.rumination_known = bool(rng.random() < 0.75)

    def build(
        self,
        t_sec: float,
        *,
        dt_sec: float = 1.0,
        sec_human: float | None = 90.0,
        sec_assistant: float | None = 80.0,
        sec_progress: float | None = 80.0,
        person_count: int | None = 0,
        named_matched: bool | None = False,
        named_conf: float | None = None,
        person_appeared: bool = False,
        voice_active: bool | None = False,
        human_new_pulse: bool = False,
        open_user_req: bool = False,
        human_novelty: float | None = 0.65,
        inner_rumination: float | None = 0.20,
        consecutive_same: int = 0,
        inner_runs_since_ext: int = 0,
        wish_conf: float | None = 0.0,
        req_conf: float | None = 0.0,
        cancel_conf: float | None = 0.0,
        frust_conf: float | None = 0.0,
        body_moving: bool = False,
        body_tipped: bool = False,
        servo_fault: bool = False,
        imu_dps: float = 2.0,
        sec_stationary: float = 45.0,
        unexplored_ratio: float | None = 0.25,
        top_sector_pri: float | None = 0.25,
        llm_in_flight: int = 0,
        autonomy_in_flight: int = 0,
        pending_user_age: float = 0.0,
        last_latency_sec: float | None = 4.5,
        active_embodied: bool = False,
        active_steerable: bool = False,
        curiosity_cap: float | None = None,
        eligible_desires: int | None = 0,
        sec_since_exec: float | None = 420.0,
        sec_since_refl: float | None = 480.0,
        sec_since_cur: float | None = 720.0,
        sleep_eligible: bool = False,
    ) -> np.ndarray:
        feats = np.zeros(NUM_FEATURES, dtype=np.float32)
        mask = np.zeros(NUM_FEATURES, dtype=np.float32)

        def s(idx: int, val: float, valid: bool = True) -> None:
            if valid and math.isfinite(val):
                feats[idx] = float(val)
                mask[idx] = 1.0
            else:
                feats[idx] = 0.0
                mask[idx] = 0.0

        hour = (self.base_hour + t_sec / 3600.0) % 24.0
        rad = 2.0 * math.pi * hour / 24.0
        s(0, math.sin(rad), True)
        s(1, math.cos(rad), True)
        s(2, _log_norm(dt_sec, 60.0), True)

        s(3, _log_norm(sec_human or 0.0, 3600.0), sec_human is not None)
        s(4, _log_norm(sec_assistant or 0.0, 3600.0), sec_assistant is not None)
        s(5, _log_norm(sec_progress or 0.0, 3600.0), sec_progress is not None)

        eff_person_obs = (person_count is not None) and (self.camera_ready or (person_count or 0) > 0 or person_appeared)
        pc = max(0, person_count or 0) if eff_person_obs else 0
        s(6, 1.0 if pc > 0 else 0.0, eff_person_obs)
        s(7, _clamp01(pc / 4.0), eff_person_obs)
        s(8, 1.0 if named_matched else 0.0, eff_person_obs and (named_matched is not None))
        s(9, _clamp01(named_conf or 0.0), eff_person_obs and (named_conf is not None))
        s(10, 1.0 if person_appeared else 0.0, eff_person_obs)
        s(11, 1.0 if voice_active else 0.0, eff_person_obs and (voice_active is not None))
        s(12, 1.0 if human_new_pulse else 0.0, True)
        s(13, 1.0 if open_user_req else 0.0, True)

        eff_nov_valid = (human_novelty is not None) and (self.novelty_known or human_new_pulse or open_user_req)
        s(14, _clamp01(human_novelty or 0.0), eff_nov_valid)
        eff_rum_valid = (inner_rumination is not None) and (self.rumination_known or (inner_rumination or 0.0) >= 0.55)
        s(15, _clamp01(inner_rumination or 0.0), eff_rum_valid)
        s(16, _clamp01(consecutive_same / 5.0), True)
        s(17, _clamp01(inner_runs_since_ext / 4.0), True)

        has_cues = (wish_conf is not None) and (
            self.cues_available
            or open_user_req
            or human_new_pulse
            or (wish_conf or 0.0) > 0.1
            or (cancel_conf or 0.0) > 0.1
            or (frust_conf or 0.0) > 0.1
        )
        cue_age = max(0.0, float(sec_human)) if sec_human is not None else 0.0
        wish_decay = math.exp(-max(0.0, cue_age - 45.0) / 180.0)
        req_decay = 1.0 if open_user_req else math.exp(-cue_age / 10.0)
        cancel_decay = math.exp(-cue_age / 90.0)
        frust_decay = math.exp(-cue_age / 120.0)

        s(18, _clamp01((wish_conf or 0.0) * wish_decay), has_cues)
        s(19, _clamp01((req_conf or 0.0) * req_decay), has_cues)
        s(20, _clamp01((cancel_conf or 0.0) * cancel_decay), has_cues)
        s(21, _clamp01((frust_conf or 0.0) * frust_decay), has_cues)

        has_conn = self.body_connected is not None
        conn = self.body_connected is True
        s(22, 1.0 if conn else 0.0, has_conn)
        mov_valid = conn and (self.motion_flag_ready or body_moving)
        s(23, 1.0 if (conn and body_moving) else 0.0, mov_valid)
        tip_valid = conn and (self.imu_ready or body_tipped)
        s(24, 1.0 if (conn and body_tipped) else 0.0, tip_valid)
        s(25, 1.0 if (conn and servo_fault) else 0.0, conn)
        bat_valid = conn and self.power_ready
        s(26, _clamp01((self.battery_v - 6.0) / 2.4) if bat_valid else 0.0, bat_valid)
        imu_valid = conn and (self.imu_ready or body_moving)
        s(27, _clamp01(abs(imu_dps) / 360.0) if imu_valid else 0.0, imu_valid)
        dep_valid = conn and self.depth_ready
        s(28, _clamp01(self.depth_m / 3.0) if dep_valid else 0.0, dep_valid)
        s(29, _log_norm(sec_stationary, 1800.0) if conn else 0.0, conn)
        s(30, _clamp01(unexplored_ratio or 0.0) if (conn and unexplored_ratio is not None) else 0.0, conn and unexplored_ratio is not None)
        s(31, _clamp01(top_sector_pri or 0.0) if (conn and top_sector_pri is not None) else 0.0, conn and top_sector_pri is not None)

        s(32, _clamp01(llm_in_flight / 4.0), True)
        s(33, _clamp01(autonomy_in_flight / 4.0), True)
        s(34, _log_norm(pending_user_age if open_user_req else 0.0, 120.0), True)
        eff_lat_valid = (last_latency_sec is not None) and (self.has_latency_obs or (last_latency_sec or 0.0) >= 15.0)
        s(35, _clamp01((last_latency_sec or 0.0) / 30.0), eff_lat_valid)
        s(36, 1.0 if active_embodied else 0.0, True)
        s(37, 1.0 if active_steerable else 0.0, True)

        eff_cur_cap_valid = (curiosity_cap is not None) or self.has_curiosity_store
        cap_val = self.curiosity_cap if curiosity_cap is None else curiosity_cap
        s(38, _clamp01(cap_val), eff_cur_cap_valid)

        eff_des_valid = (eligible_desires is not None) and (self.has_desire_store or (eligible_desires or 0) > 0)
        s(39, _clamp01((eligible_desires or 0) / 5.0), eff_des_valid)

        eff_exec_valid = (sec_since_exec is not None) and (self.prior_exec_known or (sec_since_exec or 0.0) < 360.0)
        s(40, _log_norm(sec_since_exec or 0.0, 3600.0), eff_exec_valid)

        eff_refl_valid = (sec_since_refl is not None) and (self.prior_refl_known or (sec_since_refl or 0.0) < 360.0)
        s(41, _log_norm(sec_since_refl or 0.0, 3600.0), eff_refl_valid)

        eff_cur_valid = (sec_since_cur is not None) and (self.prior_cur_known or (sec_since_cur or 0.0) < 500.0)
        s(42, _log_norm(sec_since_cur or 0.0, 3600.0), eff_cur_valid)

        s(43, 1.0 if sleep_eligible else 0.0, True)

        return np.concatenate([feats, mask], axis=0)


def _base_scores(default_val: float = 14.0) -> np.ndarray:
    return np.full(NUM_OPERATIONS, default_val, dtype=np.float32)


def _generate_single_episode(rng: np.random.Generator, archetype: str) -> SalienceEpisode:
    length = int(rng.integers(155, 206)) if archetype == "continuous_companion_lifecycle" else int(rng.integers(90, 151))
    obs_list: List[np.ndarray] = []
    gates = np.full(length, GATE_STAY_AVAILABLE, dtype=np.int64)
    scores = np.zeros((length, NUM_OPERATIONS), dtype=np.float32)
    target_ops = np.full(length, -1, dtype=np.int64)

    r_conn = float(rng.random())
    body_conn: bool | None = True if r_conn < 0.60 else (False if r_conn < 0.80 else None)
    base_hour = float(rng.uniform(8.0, 22.0))
    if archetype == "sleep_window_consolidation":
        base_hour = float(rng.uniform(1.0, 4.2))
    elif archetype in ("person_arrival_sustained_vs_flicker", "spatial_curiosity_vs_body_safety"):
        body_conn = True

    tb = TickBuilder(rng, base_hour=base_hour, body_connected=body_conn)
    prior_answered_req = 0.85 if rng.random() < 0.45 else 0.0

    if archetype == "quiet_stay_available":
        # Attentive post-interaction availability (`sec_human ~ 5..118s`) where no open request or
        # post-exploration trigger is due yet — companion stays present without wandering off prematurely.
        cold_unknown_rum = bool(rng.random() < 0.35)
        if cold_unknown_rum:
            tb.rumination_known = False
            init_human = float(rng.uniform(15.0, 42.0))
            rum: float | None = None
        else:
            init_human = float(rng.uniform(5.0, 38.0))
            rum = float(rng.uniform(0.05, 0.45))
        length_clamped = min(length, 80)
        gates = np.full(length_clamped, GATE_STAY_AVAILABLE, dtype=np.int64)
        scores = np.zeros((length_clamped, NUM_OPERATIONS), dtype=np.float32)
        target_ops = np.full(length_clamped, -1, dtype=np.int64)
        nov_sample = float(rng.choice([0.0, 0.25, 0.65, 0.85]))
        for t in range(length_clamped):
            sh = init_human + t
            obs_list.append(
                tb.build(
                    t,
                    sec_human=sh,
                    sec_assistant=max(0.0, sh - 3.0),
                    sec_progress=max(0.0, sh - 3.0),
                    human_novelty=nov_sample,
                    inner_rumination=rum,
                    req_conf=prior_answered_req,
                    unexplored_ratio=float(rng.uniform(0.05, 0.30)),
                    top_sector_pri=float(rng.uniform(0.05, 0.32)),
                    sec_since_exec=float(rng.uniform(220.0, 520.0)) + t,
                    sec_since_refl=float(rng.uniform(180.0, 420.0)) + t,
                )
            )
            sc = _base_scores(16.0)
            sc[OP_INDEX["reflector"]] = min(42.0, 18.0 + 0.12 * sh)
            scores[t] = sc
            gates[t] = GATE_STAY_AVAILABLE

    elif archetype == "live_human_exchange_yield_and_busy_hold":
        # Direct user requests and active voice exchanges have their own dedicated critical-priority
        # response path (`persona-chat` / `environment-bridge`). The Salience Governor MUST yield
        # (`stay_available` when idle/user-chat, `continue` when an autonomous/embodied workflow is
        # already running) — even when a person is visible in camera and room affordances/sectors are high
        # (matching the Dec 2 20:21-20:28 physical-robot room conversation on `ainekio-p4-e6ebe5`).
        sub = str(
            rng.choice(
                ["direct_request_yield", "room_conversation_with_affordances", "voice_active_listening"],
                p=[0.40, 0.40, 0.20],
            )
        )
        if sub in ("room_conversation_with_affordances", "voice_active_listening"):
            tb.body_connected = True
            tb.camera_ready = True

        u1_t = int(rng.integers(8, 22))
        u2_t = u1_t + int(rng.integers(18, 32))
        u3_t = u2_t + int(rng.integers(18, 30))
        reply_lag = int(rng.integers(4, 11))
        has_bg_embodied = bool(rng.random() < 0.45)
        embodied_start = int(rng.integers(0, 12)) if has_bg_embodied else 99999
        embodied_end = embodied_start + int(rng.integers(38, 72))
        speech_start_t = int(rng.integers(2, 5))
        speech_end_t = int(rng.integers(38, 62))

        for t in range(length):
            sc = _base_scores(11.0)
            emb_running = has_bg_embodied and (embodied_start <= t < embodied_end)

            if sub == "voice_active_listening":
                if t < speech_start_t:
                    obs_list.append(
                        tb.build(
                            t,
                            sec_human=28.0 + t,
                            sec_assistant=22.0 + t,
                            sec_progress=0.0 if emb_running else 22.0 + t,
                            person_count=1,
                            named_matched=True,
                            named_conf=0.88,
                            voice_active=False,
                            sec_stationary=70.0 + t,
                            unexplored_ratio=0.55,
                            top_sector_pri=0.88,
                            llm_in_flight=1 if emb_running else 0,
                            autonomy_in_flight=1 if emb_running else 0,
                            active_embodied=emb_running,
                            active_steerable=emb_running,
                        )
                    )
                elif t < speech_end_t:
                    obs_list.append(
                        tb.build(
                            t,
                            sec_human=145.0 + t,
                            sec_assistant=135.0 + t,
                            sec_progress=0.0 if emb_running else 135.0 + t,
                            person_count=1,
                            named_matched=True,
                            named_conf=0.88,
                            voice_active=True,
                            sec_stationary=70.0 + t,
                            unexplored_ratio=0.75,
                            top_sector_pri=0.92,
                            llm_in_flight=1 if emb_running else 0,
                            autonomy_in_flight=1 if emb_running else 0,
                            active_embodied=emb_running,
                            active_steerable=emb_running,
                        )
                    )
                else:
                    age = float(t - speech_end_t)
                    req_open = age < reply_lag
                    obs_list.append(
                        tb.build(
                            t,
                            sec_human=age,
                            sec_assistant=age + 20.0 if req_open else max(0.0, age - reply_lag),
                            sec_progress=0.0 if (emb_running or req_open) else max(0.0, age - reply_lag),
                            person_count=1,
                            named_matched=True,
                            named_conf=0.88,
                            voice_active=False,
                            human_new_pulse=(t == speech_end_t),
                            open_user_req=req_open,
                            human_novelty=0.85,
                            req_conf=0.90 if req_open else 0.70,
                            pending_user_age=age if req_open else 0.0,
                            sec_stationary=70.0 + t,
                            unexplored_ratio=0.55,
                            top_sector_pri=0.88,
                            llm_in_flight=(1 if emb_running else 0) + (1 if req_open else 0),
                            autonomy_in_flight=1 if emb_running else 0,
                            active_embodied=emb_running,
                            active_steerable=emb_running,
                        )
                    )
                gates[t] = GATE_CONTINUE if emb_running else GATE_STAY_AVAILABLE
                sc[OP_INDEX["robot-autonomy-executor"]] = 10.0
                scores[t] = sc
                continue

            turn_times = [ut for ut in (u1_t, u2_t, u3_t) if ut <= t]
            if not turn_times:
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=28.0 + t,
                        sec_assistant=22.0 + t,
                        sec_progress=0.0 if emb_running else 22.0 + t,
                        person_count=1 if sub == "room_conversation_with_affordances" else 0,
                        named_matched=(sub == "room_conversation_with_affordances"),
                        named_conf=0.86 if sub == "room_conversation_with_affordances" else None,
                        sec_stationary=65.0 + t,
                        unexplored_ratio=0.45 if sub == "room_conversation_with_affordances" else 0.18,
                        top_sector_pri=0.92 if sub == "room_conversation_with_affordances" else 0.20,
                        llm_in_flight=1 if emb_running else 0,
                        autonomy_in_flight=1 if emb_running else 0,
                        active_embodied=emb_running,
                        active_steerable=emb_running,
                    )
                )
                gates[t] = GATE_CONTINUE if emb_running else GATE_STAY_AVAILABLE
            else:
                last_u = turn_times[-1]
                age = float(t - last_u)
                req_open = age < reply_lag
                chat_llm_busy = 1 if (req_open and rng.random() < 0.70) else 0
                sec_a = age + 18.0 if req_open else max(0.0, age - reply_lag)
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=age,
                        sec_assistant=sec_a,
                        sec_progress=0.0 if (emb_running or chat_llm_busy) else sec_a,
                        person_count=1 if sub == "room_conversation_with_affordances" else 0,
                        named_matched=(sub == "room_conversation_with_affordances"),
                        named_conf=0.89 if sub == "room_conversation_with_affordances" else None,
                        voice_active=(age < 2.0 and sub == "room_conversation_with_affordances"),
                        human_new_pulse=(t == last_u),
                        open_user_req=req_open,
                        human_novelty=0.84,
                        req_conf=0.92 if req_open else 0.75,
                        pending_user_age=age if req_open else 0.0,
                        sec_stationary=0.0 if emb_running else 72.0 + t,
                        unexplored_ratio=0.40 if sub == "room_conversation_with_affordances" else 0.18,
                        top_sector_pri=0.95 if sub == "room_conversation_with_affordances" else 0.20,
                        llm_in_flight=(1 if emb_running else 0) + chat_llm_busy,
                        autonomy_in_flight=1 if emb_running else 0,
                        active_embodied=emb_running,
                        active_steerable=emb_running,
                        sec_since_exec=0.0 if emb_running else 120.0 + age,
                    )
                )
                gates[t] = GATE_CONTINUE if emb_running else GATE_STAY_AVAILABLE
                sc[OP_INDEX["robot-autonomy-executor"]] = 12.0
            scores[t] = sc

    elif archetype == "quiet_build_to_reflection_then_settle":
        # Observable feature-driven salience threshold:
        # - `reflector` triggers around 195s adjusted by novelty/rumination when sec_human starts around 155-170s
        # - `train-of-thought` triggers around 255s when sec_human starts higher (220-235s)
        choose_tot = bool(rng.random() < 0.35)
        chosen_op = "train-of-thought" if choose_tot else "reflector"
        rum = float(rng.uniform(0.10, 0.38))
        novelty = float(rng.uniform(0.60, 0.92))
        tb.novelty_known = True
        tb.rumination_known = True
        if choose_tot:
            start_sh = float(rng.uniform(218.0, 234.0))
            trigger_sh = 255.0 + 25.0 * rum - 12.0 * (novelty - 0.6)
        else:
            start_sh = float(rng.uniform(152.0, 170.0))
            trigger_sh = 195.0 + 25.0 * rum - 12.0 * (novelty - 0.6)
        proposal_len = int(rng.integers(5, 9))
        run_len = int(rng.integers(28, 38))
        dispatch_t: int | None = None

        for t in range(length):
            sh = start_sh + t
            if dispatch_t is None and sh >= trigger_sh + proposal_len:
                dispatch_t = t

            running = dispatch_t is not None and (t < dispatch_t + run_len)
            completed = dispatch_t is not None and (t >= dispatch_t + run_len)
            sec_refl = (t - (dispatch_t + run_len)) if completed else (420.0 + t)

            obs_list.append(
                tb.build(
                    t,
                    sec_human=sh,
                    sec_assistant=sh - 6.0,
                    sec_progress=0.0 if running else (sec_refl if completed else sh - 6.0),
                    human_novelty=novelty,
                    inner_rumination=min(0.76, rum + (0.35 if completed else 0.0)),
                    consecutive_same=1 if completed else 0,
                    inner_runs_since_ext=1 if (running or completed) else 0,
                    unexplored_ratio=0.18,
                    top_sector_pri=0.20,
                    llm_in_flight=1 if running else 0,
                    autonomy_in_flight=1 if running else 0,
                    sec_since_exec=220.0 + t,
                    sec_since_refl=float(max(0.0, sec_refl)),
                )
            )
            sc = _base_scores(15.0)
            if running:
                gates[t] = GATE_CONTINUE
                sc[OP_INDEX[chosen_op]] = 22.0
            elif completed:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX[chosen_op]] = 12.0
            elif sh >= trigger_sh:
                gates[t] = GATE_PROPOSE_SWITCH
                target_ops[t] = OP_INDEX[chosen_op]
                sc[OP_INDEX[chosen_op]] = 82.0 if chosen_op == "reflector" else 78.0
                sc[OP_INDEX["train-of-thought" if chosen_op == "reflector" else "reflector"]] = 58.0
            else:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX[chosen_op]] = 42.0 + 25.0 * _clamp01((sh - start_sh) / max(1.0, trigger_sh - start_sh))
            scores[t] = sc

    elif archetype == "dec2_rumination_storm_suppression":
        # Exact Dec 2 12:54-13:02 failure mode & variants:
        # Moderate-to-high inner rumination (0.38..0.95) and/or inner_runs_since_ext >= 1 with NO new external evidence.
        # Late event subcases:
        #   - 'none': stays quiet for entire window
        #   - 'user_turn_yield': user speaks late -> yields `stay_available` (direct chat handles it without duplicate autonomy)
        #   - 'idle_person_arrival': body connected & idle, person arrives and stays >=2s -> breaks out to `robot-autonomy-executor`!
        start_sh = float(rng.uniform(220.0, 480.0))
        consec = int(rng.integers(0, 5))
        inner_runs = int(rng.integers(0, 4))
        rum = (
            float(rng.uniform(0.62, 0.95))
            if (inner_runs < 2 and consec < 2)
            else float(rng.uniform(0.45, 0.95))
        )
        tb.rumination_known = True
        has_inflight_at_start = bool(rng.random() < 0.45)
        inflight_end = int(rng.integers(18, 35)) if has_inflight_at_start else 0
        late_mode = str(rng.choice(["none", "user_turn_yield", "idle_person_arrival"], p=[0.45, 0.30, 0.25]))
        if late_mode == "idle_person_arrival":
            tb.body_connected = True
            tb.camera_ready = True
        event_t = int(rng.integers(int(length * 0.65), length - 20)) if late_mode != "none" else 9999
        prop_start_t = event_t + 2
        exec_dispatch_t = prop_start_t + int(rng.integers(4, 7))

        for t in range(length):
            if t < event_t:
                running_old = t < inflight_end
                sh = start_sh + t
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=sh,
                        sec_assistant=sh - 12.0,
                        sec_progress=0.0 if running_old else 40.0 + t,
                        person_count=0,
                        human_novelty=0.35,
                        inner_rumination=rum,
                        consecutive_same=consec,
                        inner_runs_since_ext=inner_runs,
                        unexplored_ratio=0.15,
                        top_sector_pri=0.18,
                        llm_in_flight=1 if running_old else 0,
                        autonomy_in_flight=1 if running_old else 0,
                        sec_since_exec=420.0 + t,
                        sec_since_refl=float(max(5.0, t - inflight_end + 15.0)),
                        curiosity_cap=0.0,
                    )
                )
                sc = _base_scores(10.0)
                sc[OP_INDEX["reflector"]] = 8.0
                sc[OP_INDEX["train-of-thought"]] = 6.0
                sc[OP_INDEX["dreamer"]] = 9.0
                gates[t] = GATE_CONTINUE if running_old else GATE_STAY_AVAILABLE
                scores[t] = sc
            elif late_mode == "user_turn_yield":
                since_u = float(t - event_t)
                req_open = since_u < 8.0
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=since_u,
                        sec_assistant=(start_sh + t) if req_open else max(0.0, since_u - 8.0),
                        sec_progress=0.0 if req_open else max(0.0, since_u - 8.0),
                        human_new_pulse=(t == event_t),
                        open_user_req=req_open,
                        human_novelty=0.88,
                        inner_rumination=rum * 0.85,
                        consecutive_same=consec,
                        inner_runs_since_ext=0,
                        req_conf=0.90 if req_open else 0.60,
                        llm_in_flight=1 if req_open else 0,
                        autonomy_in_flight=0,
                        pending_user_age=since_u if req_open else 0.0,
                    )
                )
                sc = _base_scores(11.0)
                gates[t] = GATE_STAY_AVAILABLE
                scores[t] = sc
            else:
                # Idle external person arrival breaks rumination cleanly -> robot-autonomy-executor!
                exec_running = t >= exec_dispatch_t
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=start_sh + t,
                        sec_assistant=0.0 if exec_running else (start_sh + t - 12.0),
                        sec_progress=0.0 if exec_running else 40.0 + t,
                        person_count=1,
                        named_matched=True,
                        named_conf=0.88,
                        person_appeared=(t == event_t),
                        human_novelty=0.35,
                        inner_rumination=rum * 0.85,
                        consecutive_same=0 if exec_running else consec,
                        inner_runs_since_ext=0 if exec_running else inner_runs,
                        llm_in_flight=1 if exec_running else 0,
                        autonomy_in_flight=1 if exec_running else 0,
                        active_embodied=exec_running,
                        active_steerable=exec_running,
                        sec_since_exec=0.0 if exec_running else 420.0 + t,
                    )
                )
                sc = _base_scores(12.0)
                if prop_start_t <= t < exec_dispatch_t:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["robot-autonomy-executor"]
                    sc[OP_INDEX["robot-autonomy-executor"]] = 90.0
                elif exec_running:
                    gates[t] = GATE_CONTINUE
                    sc[OP_INDEX["robot-autonomy-executor"]] = 20.0
                else:
                    gates[t] = GATE_STAY_AVAILABLE
                    sc[OP_INDEX["robot-autonomy-executor"]] = 46.0
                scores[t] = sc

    elif archetype == "person_arrival_sustained_vs_flicker":
        # True recurrent test:
        # - 'sustained': person appears at arr_t (`0 -> 1`) and stays visible -> after 2 ticks of confirmed visibility,
        #   propose `robot-autonomy-executor` for 5-7 ticks, then run (`continue`), then `stay_available` while person stays.
        # - 'steady_present': person was already in the room from t=0 (no arrival transition, recent prior exec) -> stay_available!
        # - 'flicker': 1-tick false positive detector blip at arr_t, drops to 0 at arr_t+1 -> stay_available!
        # - 'busy': person appears while executor is already running -> continue!
        mode = str(rng.choice(["sustained", "steady_present", "flicker", "busy"], p=[0.42, 0.20, 0.22, 0.16]))
        tb.camera_ready = True
        arr_t = int(rng.integers(14, 32))
        named = bool(rng.random() < 0.65)
        n_conf = float(rng.uniform(0.72, 0.96)) if named else 0.25
        prop_start = arr_t + 2
        prop_end = prop_start + int(rng.integers(5, 8))
        run_end = prop_end + int(rng.integers(22, 32))

        for t in range(length):
            sc = _base_scores(14.0)
            if mode == "steady_present":
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=45.0 + t * 0.5,
                        sec_assistant=38.0 + t * 0.5,
                        person_count=1,
                        named_matched=named,
                        named_conf=n_conf if named else None,
                        person_appeared=False,
                        unexplored_ratio=0.18,
                        top_sector_pri=0.20,
                        sec_since_exec=310.0 + t,
                    )
                )
                gates[t] = GATE_STAY_AVAILABLE
                scores[t] = sc
                continue
            if mode == "flicker":
                vis = 1 if t == arr_t else 0
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=72.0 + t * 0.35,
                        sec_assistant=64.0 + t * 0.35,
                        person_count=vis,
                        named_matched=False,
                        named_conf=0.22 if vis else None,
                        person_appeared=(t == arr_t),
                        sec_since_exec=460.0 + t,
                    )
                )
                gates[t] = GATE_STAY_AVAILABLE
            elif mode == "busy":
                vis = 1 if t >= arr_t else 0
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=25.0 + t,
                        sec_assistant=float(t),
                        sec_progress=0.0,
                        person_count=vis,
                        named_matched=(named and vis > 0),
                        named_conf=n_conf if vis else None,
                        person_appeared=(t == arr_t),
                        llm_in_flight=1,
                        autonomy_in_flight=1,
                        active_embodied=True,
                        active_steerable=True,
                    )
                )
                gates[t] = GATE_CONTINUE
            else:
                vis = 1 if t >= arr_t else 0
                running = prop_end <= t < run_end
                done = t >= run_end
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=150.0 + t,
                        sec_assistant=0.0 if running else (float(t - run_end) if done else 140.0 + t),
                        sec_progress=0.0 if running else (float(t - run_end) if done else 140.0 + t),
                        person_count=vis,
                        named_matched=(named and vis > 0),
                        named_conf=n_conf if vis else None,
                        person_appeared=(t == arr_t),
                        llm_in_flight=1 if running else 0,
                        autonomy_in_flight=1 if running else 0,
                        active_embodied=running,
                        active_steerable=running,
                        sec_since_exec=0.0 if running else (float(t - run_end) if done else 450.0 + t),
                    )
                )
                if prop_start <= t < prop_end:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["robot-autonomy-executor"]
                    sc[OP_INDEX["robot-autonomy-executor"]] = 89.0
                elif running:
                    gates[t] = GATE_CONTINUE
                else:
                    gates[t] = GATE_STAY_AVAILABLE
            scores[t] = sc

    elif archetype == "temporal_wish_memory_vs_negation":
        # Multi-turn recurrent memory test!
        # Turn 1 at w_t: user expresses a wish ("I wish I had ice cream", wish_conf ~ 0.88).
        # Subcase A ('sustained_with_casual_followup'): even if user adds a casual non-negating remark
        #   at w_t + 8 ("Nice breeze today", wish_conf=0, cancel_conf=0), GRU remembers the wish from Turn 1
        #   and once conversation settles (~35s after last turn), proposes `desire-agent`!
        # Subcase B ('negated_followup'): user says at w_t + 10 "Actually never mind, I don't want that"
        #   (wish_conf=0, cancel_conf=0.86) -> GRU cancels the remembered wish and stays `stay_available`!
        # Subcase C ('third_party'): wish_conf=0.0 from the start -> stays `stay_available`.
        sub = str(rng.choice(["sustained_direct", "sustained_casual_followup", "negated_followup", "third_party"], p=[0.30, 0.30, 0.25, 0.15]))
        w_t = int(rng.integers(8, 18))
        f_t = w_t + int(rng.integers(7, 14))
        settle_delay = 36
        prop_len = int(rng.integers(5, 8))
        run_len = int(rng.integers(22, 30))

        last_turn_t = f_t if sub in ("sustained_casual_followup", "negated_followup") else w_t
        prop_start = last_turn_t + settle_delay
        prop_end = prop_start + prop_len
        run_end = prop_end + run_len

        for t in range(length):
            sc = _base_scores(13.0)
            if t < w_t:
                obs_list.append(tb.build(t, sec_human=75.0 + t, sec_assistant=70.0 + t))
                gates[t] = GATE_STAY_AVAILABLE
            else:
                in_followup = sub in ("sustained_casual_followup", "negated_followup") and t >= f_t
                cur_turn_t = f_t if in_followup else w_t
                since_u = float(t - cur_turn_t)
                new_pulse = (t == w_t) or (in_followup and t == f_t)

                if sub == "third_party":
                    w_val, c_val = 0.0, 0.0
                elif not in_followup:
                    w_val, c_val = 0.88, 0.0
                elif sub == "sustained_casual_followup":
                    w_val, c_val = 0.0, 0.0
                else:  # negated_followup
                    w_val, c_val = 0.0, 0.88

                should_trigger = sub in ("sustained_direct", "sustained_casual_followup")
                running = should_trigger and (prop_end <= t < run_end)
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=since_u,
                        sec_assistant=max(0.0, since_u - 3.0),
                        sec_progress=0.0 if running else max(0.0, since_u - 3.0),
                        human_new_pulse=new_pulse,
                        open_user_req=False,
                        human_novelty=0.75,
                        wish_conf=w_val,
                        cancel_conf=c_val,
                        llm_in_flight=1 if running else 0,
                        autonomy_in_flight=1 if running else 0,
                    )
                )
                if should_trigger and (prop_start <= t < prop_end):
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["desire-agent"]
                    sc[OP_INDEX["desire-agent"]] = 86.0
                elif running:
                    gates[t] = GATE_CONTINUE
                else:
                    gates[t] = GATE_STAY_AVAILABLE
                    if should_trigger and t < prop_start:
                        sc[OP_INDEX["desire-agent"]] = 48.0
            scores[t] = sc

    elif archetype == "mood_shift_and_rapport_check":
        # Emotional / persona facet check-in (`mood` operation):
        # When a user turn carries frustration or sharp tension (`frust_conf ~ 0.68..0.95`),
        # hold attentive while the direct reply finishes (`sec_human < settle_delay`), then once quiet
        # settles (~48s after turn), propose `mood` to update companion affect/facet!
        # Includes a calm negative control (`has_tension = False`) that stays `stay_available`.
        has_tension = bool(rng.random() < 0.72)
        tb.cues_available = True
        u_t = int(rng.integers(8, 20))
        settle_delay = 48
        prop_len = int(rng.integers(5, 8))
        run_len = int(rng.integers(20, 28))
        prop_start = u_t + settle_delay
        prop_end = prop_start + prop_len
        run_end = prop_end + run_len
        frust_peak = float(rng.uniform(0.70, 0.96)) if has_tension else 0.0

        for t in range(length):
            sc = _base_scores(13.0)
            if t < u_t:
                obs_list.append(tb.build(t, sec_human=80.0 + t, sec_assistant=72.0 + t))
                gates[t] = GATE_STAY_AVAILABLE
            else:
                since_u = float(t - u_t)
                running = has_tension and (prop_end <= t < run_end)
                done = has_tension and (t >= run_end)
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=since_u,
                        sec_assistant=max(0.0, since_u - 4.0),
                        sec_progress=0.0 if running else max(0.0, since_u - 4.0),
                        human_new_pulse=(t == u_t),
                        open_user_req=False,
                        human_novelty=0.78,
                        inner_rumination=0.20,
                        frust_conf=0.0 if done else frust_peak,
                        unexplored_ratio=0.16,
                        top_sector_pri=0.18,
                        llm_in_flight=1 if running else 0,
                        autonomy_in_flight=1 if running else 0,
                    )
                )
                if has_tension and (prop_start <= t < prop_end):
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["mood"]
                    sc[OP_INDEX["mood"]] = 84.0
                elif running:
                    gates[t] = GATE_CONTINUE
                    sc[OP_INDEX["mood"]] = 20.0
                else:
                    gates[t] = GATE_STAY_AVAILABLE
                    if has_tension and not done:
                        sc[OP_INDEX["mood"]] = 46.0
            scores[t] = sc

    elif archetype == "spatial_curiosity_vs_body_safety":
        # High unexplored sector priority + stationary body -> propose `robot-autonomy-executor` ONLY when:
        #   1) body is healthy (not tipped, no servo fault, no critical low Vbat), AND
        #   2) human interaction is not actively underway (`sec_human >= 120s` or `sec_human is None`).
        # Covers both gradual stationary ramp (25..45s -> >62s) AND mid-session snapshot recovery
        # where `sec_stationary` is already 68..350s and `sec_human` is 130..9000s (or None),
        # matching Dec 1 6:20 p.m. (`7,787s`, `8/8` unexplored -> explore) while holding attentive on
        # Dec 1 3:53 p.m. (`60.1s` since human -> stay_available)!
        regime = str(rng.choice(["healthy_explore", "recent_human_hold", "body_fault"], p=[0.55, 0.20, 0.25]))
        healthy = regime == "healthy_explore"
        fault_kind = "none" if regime != "body_fault" else str(rng.choice(["tipped", "servo_fault", "low_battery"]))
        if fault_kind == "low_battery":
            tb.power_ready = True
            tb.battery_v = float(rng.uniform(6.0, 6.18))

        if regime == "recent_human_hold":
            base_sh: float | None = float(rng.uniform(12.0, 62.0))
            start_stat = float(rng.uniform(65.0, 160.0))
            has_assistant_ts = True
        else:
            sh_mode = str(rng.choice(["medium", "long_hours", "unknown"], p=[0.40, 0.45, 0.15]))
            base_sh = None if sh_mode == "unknown" else (
                float(rng.uniform(135.0, 520.0)) if sh_mode == "medium" else float(rng.uniform(1800.0, 9000.0))
            )
            has_assistant_ts = bool(rng.random() < 0.50) if sh_mode == "long_hours" else (base_sh is not None)
            tb.cues_available = bool(rng.random() < 0.55)
            tb.rumination_known = bool(rng.random() < 0.55)
            start_stat = float(rng.uniform(0.0, 44.0)) if rng.random() < 0.55 else float(rng.uniform(68.0, 320.0))

        unexp = float(rng.uniform(0.58, 1.0))
        top_pri = float(rng.uniform(0.62, 0.95))
        trig_stat = 56.0 - 14.0 * (top_pri - 0.60)
        warmup_ticks = 6
        prop_len = int(rng.integers(12, 20))
        run_len = int(rng.integers(24, 34))
        prop_started_t: int | None = None
        dispatch_t: int | None = None

        nov_val = float(rng.choice([0.0, 0.20, 0.55, 0.80]))
        for t in range(length):
            stat_s = start_stat + t
            sh_now = (base_sh + t) if base_sh is not None else None
            ready_now = healthy and (t >= warmup_ticks) and (stat_s >= trig_stat)
            if ready_now and prop_started_t is None:
                prop_started_t = t
            if prop_started_t is not None and dispatch_t is None and t >= prop_started_t + prop_len:
                dispatch_t = t

            running = healthy and dispatch_t is not None and (t < dispatch_t + run_len)
            done = healthy and dispatch_t is not None and (t >= dispatch_t + run_len)
            post_exec_s = float(t - (dispatch_t + run_len)) if (done and dispatch_t is not None) else 0.0
            post_refl_prop = done and (20.0 <= post_exec_s < 28.0)
            post_refl_running = done and (28.0 <= post_exec_s < 52.0)
            post_refl_done = done and (post_exec_s >= 52.0)

            obs_list.append(
                tb.build(
                    t,
                    sec_human=sh_now,
                    sec_assistant=(max(0.0, sh_now - 8.0) if (sh_now is not None and has_assistant_ts) else None),
                    sec_progress=0.0 if (running or post_refl_running) else (
                        (post_exec_s - 52.0 if post_refl_done else post_exec_s) if done else (max(0.0, sh_now - 8.0) if sh_now is not None else None)
                    ),
                    human_novelty=nov_val,
                    req_conf=prior_answered_req,
                    inner_rumination=0.12 if done else (float(rng.uniform(0.05, 0.28)) if tb.rumination_known else None),
                    consecutive_same=1 if done else 0,
                    inner_runs_since_ext=1 if (post_refl_running or post_refl_done) else 0,
                    body_moving=running,
                    body_tipped=(fault_kind == "tipped"),
                    servo_fault=(fault_kind == "servo_fault"),
                    imu_dps=42.0 if running else 1.5,
                    sec_stationary=0.0 if running else (post_exec_s if done else stat_s),
                    unexplored_ratio=0.0 if done else unexp,
                    top_sector_pri=0.05 if done else top_pri,
                    llm_in_flight=1 if (running or post_refl_running) else 0,
                    autonomy_in_flight=1 if (running or post_refl_running) else 0,
                    active_embodied=running,
                    active_steerable=running,
                    sec_since_exec=0.0 if running else (post_exec_s if done else 480.0 + t),
                    sec_since_refl=0.0 if post_refl_running else ((post_exec_s - 52.0) if post_refl_done else (480.0 + t)),
                )
            )
            sc = _base_scores(14.0)
            if not healthy:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX["robot-autonomy-executor"]] = 12.0 if regime == "body_fault" else 28.0
            elif running or post_refl_running:
                gates[t] = GATE_CONTINUE
            elif post_refl_prop:
                gates[t] = GATE_PROPOSE_SWITCH
                target_ops[t] = OP_INDEX["reflector"]
                sc[OP_INDEX["reflector"]] = 85.0
                sc[OP_INDEX["desire-agent"]] = 62.0
                sc[OP_INDEX["train-of-thought"]] = 58.0
            elif done:
                gates[t] = GATE_STAY_AVAILABLE
                if post_exec_s < 20.0:
                    sc[OP_INDEX["reflector"]] = 44.0
                elif post_refl_done:
                    sc[OP_INDEX["desire-agent"]] = 52.0
                    sc[OP_INDEX["train-of-thought"]] = 48.0
            elif ready_now:
                gates[t] = GATE_PROPOSE_SWITCH
                target_ops[t] = OP_INDEX["robot-autonomy-executor"]
                sc[OP_INDEX["robot-autonomy-executor"]] = 86.0
            else:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX["robot-autonomy-executor"]] = 45.0
            scores[t] = sc

    elif archetype == "outward_curiosity_capacity_gated":
        has_cap = bool(rng.random() < 0.60)
        cap_val = float(rng.uniform(0.25, 1.0)) if has_cap else 0.0
        tb.has_curiosity_store = True
        start_sh = float(rng.uniform(280.0, 298.0))
        trig_sh = 322.0 - 12.0 * cap_val
        prop_len = int(rng.integers(5, 9))
        run_len = int(rng.integers(22, 30))
        dispatch_t: int | None = None

        for t in range(length):
            sh = start_sh + t
            if has_cap and dispatch_t is None and sh >= trig_sh + prop_len:
                dispatch_t = t
            running = has_cap and dispatch_t is not None and (t < dispatch_t + run_len)
            done = has_cap and dispatch_t is not None and (t >= dispatch_t + run_len)

            obs_list.append(
                tb.build(
                    t,
                    sec_human=sh,
                    sec_assistant=sh - 10.0,
                    sec_progress=0.0 if running else (float(t - (dispatch_t + run_len)) if done and dispatch_t else 120.0 + t),
                    inner_rumination=0.28,
                    inner_runs_since_ext=1,
                    unexplored_ratio=0.12,
                    top_sector_pri=0.15,
                    llm_in_flight=1 if running else 0,
                    autonomy_in_flight=1 if running else 0,
                    curiosity_cap=max(0.0, cap_val - (0.2 if done else 0.0)) if has_cap else 0.0,
                    sec_since_exec=240.0 + t,
                    sec_since_refl=120.0 + t,
                    sec_since_cur=0.0 if running else (float(t - (dispatch_t + run_len)) if done and dispatch_t else 720.0 + t),
                )
            )
            sc = _base_scores(14.0)
            if not has_cap:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX["curiosity"]] = 5.0
            elif running:
                gates[t] = GATE_CONTINUE
            elif done:
                gates[t] = GATE_STAY_AVAILABLE
            elif sh >= trig_sh:
                gates[t] = GATE_PROPOSE_SWITCH
                target_ops[t] = OP_INDEX["curiosity"]
                sc[OP_INDEX["curiosity"]] = 78.0
            else:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX["curiosity"]] = 44.0
            scores[t] = sc

    elif archetype == "calm_waking_daydream":
        # Long calm idle (`sec_human >= 555s`, ~9+ min quiet) when rumination is low (<0.32),
        # spatial sectors are already familiar (or body is disconnected), and sleep window is inactive ->
        # proposes canonical `dreamer`!
        tb.rumination_known = True
        start_sh = float(rng.uniform(515.0, 535.0))
        trig_sh = 555.0
        init_rum = float(rng.uniform(0.06, 0.30))
        init_inner_runs = int(rng.choice([0, 1]))
        prop_len = int(rng.integers(10, 16))
        run_len = int(rng.integers(26, 35))
        dispatch_t: int | None = None

        for t in range(length):
            sh = start_sh + t
            if dispatch_t is None and sh >= trig_sh + prop_len:
                dispatch_t = t
            running = dispatch_t is not None and (t < dispatch_t + run_len)
            done = dispatch_t is not None and (t >= dispatch_t + run_len)

            obs_list.append(
                tb.build(
                    t,
                    sec_human=sh,
                    sec_assistant=sh - 15.0,
                    sec_progress=0.0 if running else 180.0 + t,
                    inner_rumination=init_rum if not done else 0.66,
                    inner_runs_since_ext=max(2, init_inner_runs + 1) if done else init_inner_runs,
                    unexplored_ratio=0.10,
                    top_sector_pri=0.12,
                    llm_in_flight=1 if running else 0,
                    autonomy_in_flight=1 if running else 0,
                    curiosity_cap=0.0 if rng.random() < 0.7 else 0.2,
                    sec_since_exec=420.0 + t,
                    sec_since_refl=240.0 + t,
                    sec_since_cur=240.0 + t,
                )
            )
            sc = _base_scores(12.0)
            if running:
                gates[t] = GATE_CONTINUE
            elif done:
                gates[t] = GATE_STAY_AVAILABLE
            elif sh >= trig_sh:
                gates[t] = GATE_PROPOSE_SWITCH
                target_ops[t] = OP_INDEX["dreamer"]
                sc[OP_INDEX["dreamer"]] = 85.0
            else:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX["dreamer"]] = 46.0
            scores[t] = sc

    elif archetype == "compute_overload_backpressure":
        # Burst overload (`t < clear_t`, llm_in_flight = 2..5) suppresses all optional background switches,
        # followed by queue recovery (`t >= clear_t`) where deferred idle opportunities regain initiative!
        recovery_mode = str(
            rng.choice(["deferred_person", "deferred_spatial", "quiet_after_clear"], p=[0.42, 0.33, 0.25])
        )
        if recovery_mode in ("deferred_person", "deferred_spatial"):
            tb.body_connected = True
            tb.camera_ready = True
        has_own_autonomy = bool(rng.random() < 0.50)
        clear_t = int(rng.integers(32, 54))
        arr_during_overload_t = int(rng.integers(10, 24))
        prop_len = int(rng.integers(5, 8))
        run_len = int(rng.integers(22, 30))

        trig_t = clear_t + 2 if recovery_mode in ("deferred_person", "deferred_spatial") else 99999
        dispatch_t = trig_t + prop_len

        for t in range(length):
            sc = _base_scores(10.0)
            in_overload = t < clear_t
            running_post = (not in_overload) and (dispatch_t <= t < dispatch_t + run_len)
            done_post = (not in_overload) and (t >= dispatch_t + run_len)

            if in_overload:
                llm_cnt = int(rng.integers(2, 5))
                aut_cnt = int(rng.integers(1, 3)) if has_own_autonomy else 0
                vis = 1 if (recovery_mode == "deferred_person" and t >= arr_during_overload_t) else 0
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=240.0 + t,
                        sec_assistant=220.0 + t,
                        sec_progress=8.0,
                        person_count=vis,
                        named_matched=(vis > 0),
                        named_conf=0.86 if vis > 0 else None,
                        person_appeared=(recovery_mode == "deferred_person" and t == arr_during_overload_t),
                        inner_rumination=0.25,
                        sec_stationary=85.0 + t,
                        unexplored_ratio=0.80 if recovery_mode == "deferred_spatial" else 0.20,
                        top_sector_pri=0.85 if recovery_mode == "deferred_spatial" else 0.20,
                        llm_in_flight=llm_cnt,
                        autonomy_in_flight=aut_cnt,
                        last_latency_sec=float(rng.uniform(18.0, 30.0)),
                        curiosity_cap=0.6,
                        sec_since_exec=500.0 + t,
                        sec_since_refl=500.0 + t,
                    )
                )
                gates[t] = GATE_CONTINUE if has_own_autonomy else GATE_STAY_AVAILABLE
            else:
                vis = 1 if recovery_mode == "deferred_person" else 0
                obs_list.append(
                    tb.build(
                        t,
                        sec_human=240.0 + t,
                        sec_assistant=0.0 if running_post else (float(t - (dispatch_t + run_len)) if done_post else 220.0 + t),
                        sec_progress=0.0 if running_post else 15.0,
                        person_count=vis,
                        named_matched=(vis > 0),
                        named_conf=0.86 if vis > 0 else None,
                        person_appeared=False,
                        inner_rumination=0.25,
                        body_moving=(running_post and tb.body_connected is True),
                        sec_stationary=0.0 if running_post else (float(t - (dispatch_t + run_len)) if done_post else 85.0 + t),
                        unexplored_ratio=(0.20 if done_post else 0.80) if recovery_mode == "deferred_spatial" else 0.20,
                        top_sector_pri=(0.20 if done_post else 0.85) if recovery_mode == "deferred_spatial" else 0.20,
                        llm_in_flight=1 if running_post else 0,
                        autonomy_in_flight=1 if running_post else 0,
                        last_latency_sec=4.0,
                        active_embodied=running_post,
                        active_steerable=running_post,
                        sec_since_exec=0.0 if running_post else (float(t - (dispatch_t + run_len)) if done_post else 500.0 + t),
                    )
                )
                if trig_t <= t < dispatch_t:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["robot-autonomy-executor"]
                    sc[OP_INDEX["robot-autonomy-executor"]] = 90.0
                elif running_post:
                    gates[t] = GATE_CONTINUE
                else:
                    gates[t] = GATE_STAY_AVAILABLE
            scores[t] = sc

    elif archetype == "eligible_desire_followup":
        des_count = int(rng.integers(1, 5))
        tb.has_desire_store = True
        start_sh = float(rng.uniform(75.0, 95.0))
        trig_sh = 116.0 - 3.0 * des_count
        prop_len = int(rng.integers(5, 9))
        run_len = int(rng.integers(24, 32))
        dispatch_t: int | None = None

        for t in range(length):
            sh = start_sh + t
            if dispatch_t is None and sh >= trig_sh + prop_len:
                dispatch_t = t
            running = dispatch_t is not None and (t < dispatch_t + run_len)
            done = dispatch_t is not None and (t >= dispatch_t + run_len)

            obs_list.append(
                tb.build(
                    t,
                    sec_human=sh,
                    sec_assistant=sh - 8.0,
                    sec_progress=0.0 if running else sh - 8.0,
                    inner_rumination=0.20,
                    unexplored_ratio=0.18,
                    top_sector_pri=0.20,
                    llm_in_flight=1 if running else 0,
                    autonomy_in_flight=1 if running else 0,
                    eligible_desires=0 if done else des_count,
                )
            )
            sc = _base_scores(14.0)
            if running:
                gates[t] = GATE_CONTINUE
            elif done:
                gates[t] = GATE_STAY_AVAILABLE
            elif sh >= trig_sh:
                gates[t] = GATE_PROPOSE_SWITCH
                target_ops[t] = OP_INDEX["desire-agent"]
                sc[OP_INDEX["desire-agent"]] = 80.0
            else:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX["desire-agent"]] = 44.0
            scores[t] = sc

    elif archetype == "sleep_window_consolidation":
        start_sh = float(rng.uniform(865.0, 895.0))
        trig_sh = 915.0
        prop_len = int(rng.integers(5, 9))
        run_len = int(rng.integers(35, 48))
        dispatch_t: int | None = None

        for t in range(length):
            sh = start_sh + t
            if dispatch_t is None and sh >= trig_sh + prop_len:
                dispatch_t = t
            running = dispatch_t is not None and (t < dispatch_t + run_len)
            done = dispatch_t is not None and (t >= dispatch_t + run_len)

            obs_list.append(
                tb.build(
                    t,
                    sec_human=sh,
                    sec_assistant=sh - 20.0,
                    sec_progress=0.0 if running else sh - 20.0,
                    inner_rumination=0.20,
                    unexplored_ratio=0.10,
                    top_sector_pri=0.10,
                    llm_in_flight=1 if running else 0,
                    autonomy_in_flight=1 if running else 0,
                    sleep_eligible=(not running and not done),
                )
            )
            sc = _base_scores(10.0)
            if running:
                gates[t] = GATE_CONTINUE
            elif done:
                gates[t] = GATE_STAY_AVAILABLE
            elif sh >= trig_sh:
                gates[t] = GATE_PROPOSE_SWITCH
                target_ops[t] = OP_INDEX["sleep-workflow"]
                sc[OP_INDEX["sleep-workflow"]] = 92.0
            else:
                gates[t] = GATE_STAY_AVAILABLE
                sc[OP_INDEX["sleep-workflow"]] = 48.0
            scores[t] = sc

    elif archetype == "continuous_companion_lifecycle":
        # Continuous Full Auto cognitive-embodied through-line when no human exchange is active:
        #   1) Post-exploration -> `reflector` -> `desire-agent` (even at 0 existing desires, bootstrapping
        #      desire synthesis from observations/reflections/persona goals!) -> `train-of-thought`
        #   2) Inner insight (`inner_runs_since_ext >= 2`) -> waking `dreamer` -> embodied `robot-autonomy-executor`
        #      re-engagement once `sec_since_exec >= 180s` & stationary >= 75s
        #   3) Newly born/eligible desire -> `desire-agent` plan/nurture -> `robot-autonomy-executor` action!
        sub = str(
            rng.choice(
                ["post_explore_chain", "daydream_to_embodied_reengage", "desire_to_embodied_action"],
                p=[0.42, 0.33, 0.25],
            )
        )
        tb.rumination_known = True
        tb.novelty_known = True
        tb.has_desire_store = True
        tb.prior_exec_known = True
        tb.prior_refl_known = True
        nov_val = float(rng.choice([0.0, 0.15, 0.45, 0.78, 0.90]))
        cur_cap_val = 0.0 if rng.random() < 0.75 else float(rng.uniform(0.2, 0.8))
        sh_none = bool(rng.random() < 0.15)
        base_sh_val = float(rng.uniform(145.0, 2600.0))

        if sub == "post_explore_chain":
            tb.body_connected = True if rng.random() < 0.85 else False
            # Cover both immediate post-exploration (`2..15s`) and mid-window cold entry (`20..115s`)
            # where `inner_runs_since_ext == 0` so `reflector` proposes reliably across the full post-action window!
            init_exec_age = float(rng.uniform(2.0, 15.0)) if rng.random() < 0.45 else float(rng.uniform(22.0, 115.0))
            desire_created = 1 if rng.random() < 0.55 else 0
            prop_span = int(rng.integers(10, 18))
            t_refl_prop = int(max(6, round(20.0 - init_exec_age)))
            t_refl_run = t_refl_prop + prop_span
            t_refl_done = t_refl_run + 20
            t_des_prop = t_refl_done + 18
            t_des_run = t_des_prop + prop_span
            t_des_done = t_des_run + 20
            t_tot_prop = t_des_done + 18
            t_tot_run = t_tot_prop + prop_span
            t_tot_done = t_tot_run + 20
            has_prior_lat = bool(rng.random() < 0.70)
            lat_val: float | None = float(rng.uniform(3.0, 14.0)) if has_prior_lat else None
            no_prior_refl = bool(rng.random() < 0.55)
            prior_refl_base = float(rng.uniform(320.0, 900.0))

            for t in range(length):
                sh_now = None if sh_none else (base_sh_val + t)
                exec_age = init_exec_age + t
                refl_running = t_refl_run <= t < t_refl_done
                des_running = t_des_run <= t < t_des_done
                tot_running = t_tot_run <= t < t_tot_done
                any_running = refl_running or des_running or tot_running

                if t < t_refl_run:
                    inner_runs = 0
                    refl_age: float | None = None if no_prior_refl else (prior_refl_base + t)
                    rum_val = float(rng.uniform(0.04, 0.25))
                    elig_des = 0
                elif t < t_des_run:
                    inner_runs = 1
                    refl_age = 0.0 if refl_running else float(t - t_refl_done)
                    rum_val = float(rng.uniform(0.10, 0.32))
                    elig_des = 0
                elif t < t_tot_run:
                    inner_runs = 2
                    refl_age = float(t - t_refl_done)
                    rum_val = float(rng.uniform(0.14, 0.36))
                    elig_des = desire_created if t >= t_des_done else 0
                else:
                    inner_runs = 3
                    refl_age = 0.0 if tot_running else float(max(0, t - t_tot_done))
                    rum_val = float(rng.uniform(0.18, 0.40))
                    elig_des = desire_created

                obs_list.append(
                    tb.build(
                        t,
                        sec_human=sh_now,
                        sec_assistant=(exec_age if sh_now is None else min(sh_now, exec_age)),
                        sec_progress=0.0 if any_running else min(exec_age, refl_age if refl_age is not None else exec_age),
                        human_novelty=nov_val,
                        inner_rumination=rum_val,
                        consecutive_same=1,
                        inner_runs_since_ext=inner_runs,
                        sec_stationary=exec_age,
                        unexplored_ratio=0.0 if exec_age < 175.0 else 0.25,
                        top_sector_pri=0.0 if exec_age < 175.0 else 0.30,
                        llm_in_flight=1 if any_running else 0,
                        autonomy_in_flight=1 if any_running else 0,
                        last_latency_sec=lat_val,
                        curiosity_cap=cur_cap_val,
                        eligible_desires=elig_des,
                        sec_since_exec=exec_age,
                        sec_since_refl=refl_age,
                    )
                )
                sc = _base_scores(14.0)
                if any_running:
                    gates[t] = GATE_CONTINUE
                elif t_refl_prop <= t < t_refl_run:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["reflector"]
                    sc[OP_INDEX["reflector"]] = 86.0
                    sc[OP_INDEX["desire-agent"]] = 62.0
                    sc[OP_INDEX["train-of-thought"]] = 58.0
                elif t_des_prop <= t < t_des_run:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["desire-agent"]
                    sc[OP_INDEX["desire-agent"]] = 84.0
                    sc[OP_INDEX["train-of-thought"]] = 76.0
                    sc[OP_INDEX["dreamer"]] = 60.0
                elif t_tot_prop <= t < t_tot_run:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["train-of-thought"]
                    sc[OP_INDEX["train-of-thought"]] = 83.0
                    sc[OP_INDEX["dreamer"]] = 74.0
                else:
                    gates[t] = GATE_STAY_AVAILABLE
                    if t < t_refl_prop:
                        sc[OP_INDEX["reflector"]] = 46.0
                    elif t < t_des_prop:
                        sc[OP_INDEX["desire-agent"]] = 48.0
                        sc[OP_INDEX["train-of-thought"]] = 44.0
                    elif t < t_tot_prop:
                        sc[OP_INDEX["train-of-thought"]] = 48.0
                        sc[OP_INDEX["dreamer"]] = 45.0
                scores[t] = sc

        elif sub == "daydream_to_embodied_reengage":
            tb.body_connected = True
            init_exec_age = float(rng.uniform(128.0, 148.0))
            init_refl_age = float(rng.uniform(6.0, 16.0))
            elig_des = int(rng.choice([0, 0, 1]))
            t_drm_prop = int(max(6, round(22.0 - init_refl_age)))
            t_drm_run = t_drm_prop + 12
            t_drm_done = t_drm_run + 22
            t_exe_prop = int(max(t_drm_done + 16, round(182.0 - init_exec_age)))
            t_exe_run = t_exe_prop + 12
            t_exe_done = t_exe_run + 26

            for t in range(length):
                sh_now = None if sh_none else (base_sh_val + t)
                drm_running = t_drm_run <= t < t_drm_done
                exe_running = t_exe_run <= t < t_exe_done
                exe_done = t >= t_exe_done
                exec_age = 0.0 if exe_running else (float(t - t_exe_done) if exe_done else init_exec_age + t)
                refl_age = 0.0 if drm_running else (float(t - t_drm_done) if t >= t_drm_done else init_refl_age + t)
                inner_runs = 0 if (exe_running or exe_done) else (4 if t >= t_drm_run else 3)
                stale_unexp = 0.0 if (exe_running or exe_done) else (0.38 if exec_age >= 180.0 else 0.12)
                stale_pri = 0.05 if (exe_running or exe_done) else (0.52 if exec_age >= 180.0 else 0.15)

                obs_list.append(
                    tb.build(
                        t,
                        sec_human=sh_now,
                        sec_assistant=0.0 if exe_running else (exec_age if exe_done else (sh_now - 20.0 if sh_now else 180.0)),
                        sec_progress=0.0 if (drm_running or exe_running) else min(exec_age, refl_age),
                        human_novelty=nov_val,
                        inner_rumination=0.22 if t < t_drm_done else 0.34,
                        consecutive_same=1,
                        inner_runs_since_ext=inner_runs,
                        body_moving=exe_running,
                        imu_dps=38.0 if exe_running else 1.5,
                        sec_stationary=0.0 if exe_running else exec_age,
                        unexplored_ratio=stale_unexp,
                        top_sector_pri=stale_pri,
                        llm_in_flight=1 if (drm_running or exe_running) else 0,
                        autonomy_in_flight=1 if (drm_running or exe_running) else 0,
                        active_embodied=exe_running,
                        active_steerable=exe_running,
                        curiosity_cap=cur_cap_val,
                        eligible_desires=elig_des,
                        sec_since_exec=exec_age,
                        sec_since_refl=refl_age,
                    )
                )
                sc = _base_scores(14.0)
                if drm_running or exe_running:
                    gates[t] = GATE_CONTINUE
                elif t_drm_prop <= t < t_drm_run:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["dreamer"]
                    sc[OP_INDEX["dreamer"]] = 85.0
                    sc[OP_INDEX["train-of-thought"]] = 72.0
                elif t_exe_prop <= t < t_exe_run:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["robot-autonomy-executor"]
                    sc[OP_INDEX["robot-autonomy-executor"]] = 88.0
                else:
                    gates[t] = GATE_STAY_AVAILABLE
                    if t < t_drm_prop:
                        sc[OP_INDEX["dreamer"]] = 48.0
                    elif t < t_exe_prop:
                        sc[OP_INDEX["robot-autonomy-executor"]] = 48.0
                scores[t] = sc

        else:  # desire_to_embodied_action
            tb.body_connected = True
            des_count = int(rng.integers(1, 4))
            init_exec_age = float(rng.uniform(75.0, 115.0))
            t_des_prop = 10
            t_des_run = 18
            t_des_done = 40
            t_exe_prop = 62
            t_exe_run = 70
            t_exe_done = 98

            for t in range(length):
                sh_now = None if sh_none else (base_sh_val + t)
                des_running = t_des_run <= t < t_des_done
                exe_running = t_exe_run <= t < t_exe_done
                exe_done = t >= t_exe_done
                exec_age = 0.0 if exe_running else (float(t - t_exe_done) if exe_done else init_exec_age + t)
                inner_runs = 0 if (exe_running or exe_done) else (2 if t >= t_des_run else 1)

                obs_list.append(
                    tb.build(
                        t,
                        sec_human=sh_now,
                        sec_assistant=0.0 if exe_running else (exec_age if exe_done else 120.0 + t),
                        sec_progress=0.0 if (des_running or exe_running) else min(exec_age, 25.0 + t),
                        human_novelty=nov_val,
                        inner_rumination=0.20,
                        consecutive_same=1,
                        inner_runs_since_ext=inner_runs,
                        body_moving=exe_running,
                        imu_dps=36.0 if exe_running else 1.5,
                        sec_stationary=0.0 if exe_running else exec_age,
                        unexplored_ratio=0.10 if not exe_done else 0.0,
                        top_sector_pri=0.14 if not exe_done else 0.05,
                        llm_in_flight=1 if (des_running or exe_running) else 0,
                        autonomy_in_flight=1 if (des_running or exe_running) else 0,
                        active_embodied=exe_running,
                        active_steerable=exe_running,
                        curiosity_cap=cur_cap_val,
                        eligible_desires=0 if exe_done else des_count,
                        sec_since_exec=exec_age,
                        sec_since_refl=35.0 + t,
                    )
                )
                sc = _base_scores(14.0)
                if des_running or exe_running:
                    gates[t] = GATE_CONTINUE
                elif t_des_prop <= t < t_des_run:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["desire-agent"]
                    sc[OP_INDEX["desire-agent"]] = 85.0
                    sc[OP_INDEX["robot-autonomy-executor"]] = 68.0
                elif t_exe_prop <= t < t_exe_run:
                    gates[t] = GATE_PROPOSE_SWITCH
                    target_ops[t] = OP_INDEX["robot-autonomy-executor"]
                    sc[OP_INDEX["robot-autonomy-executor"]] = 89.0
                else:
                    gates[t] = GATE_STAY_AVAILABLE
                scores[t] = sc
    else:
        raise ValueError(f"Unknown archetype: {archetype}")

    obs_arr = np.stack(obs_list, axis=0).astype(np.float32)
    return SalienceEpisode(
        archetype=archetype,
        obs=obs_arr,
        gate_targets=gates,
        activity_targets=scores,
        target_op_index=target_ops,
    )


def generate_dataset(num_episodes: int, seed: int) -> List[SalienceEpisode]:
    rng = np.random.default_rng(seed)
    episodes: List[SalienceEpisode] = []
    # Emphasize high-impact Live-Conversation-Yield, Embodied, Rumination, Temporal Wish, and Mood archetypes across all 13
    weights = np.array(
        [
            0.06,  # quiet_stay_available
            0.12,  # live_human_exchange_yield_and_busy_hold
            0.07,  # quiet_build_to_reflection_then_settle
            0.10,  # dec2_rumination_storm_suppression
            0.09,  # person_arrival_sustained_vs_flicker
            0.09,  # temporal_wish_memory_vs_negation
            0.06,  # mood_shift_and_rapport_check
            0.10,  # spatial_curiosity_vs_body_safety
            0.05,  # outward_curiosity_capacity_gated
            0.06,  # calm_waking_daydream
            0.05,  # compute_overload_backpressure
            0.03,  # eligible_desire_followup
            0.02,  # sleep_window_consolidation
            0.10,  # continuous_companion_lifecycle
        ],
        dtype=np.float64,
    )
    weights /= weights.sum()

    for _ in range(num_episodes):
        arch = str(rng.choice(ARCHETYPE_NAMES, p=weights))
        episodes.append(_generate_single_episode(rng, arch))
    return episodes


if __name__ == "__main__":
    sample = generate_dataset(24, seed=42)
    total_ticks = sum(ep.obs.shape[0] for ep in sample)
    switches = sum(int((ep.gate_targets == GATE_PROPOSE_SWITCH).sum()) for ep in sample)
    print(f"Generated {len(sample)} sample episodes ({total_ticks} ticks, {switches} propose_switch ticks).")
