"""
Exact Python Mirror of `packages/core/src/subconscious-governor/types.ts`.

Defines canonical constants, enum orderings, scalar feature indices across all 5
StateTokenSet groups, bit-for-bit `hash_semantic_text_1024` parity with TypeScript,
and cached `qwen3-embedding-0.6b` (`http://127.0.0.1:8080/v1/embeddings`) lookup.
"""

from __future__ import annotations

import json
import math
import os
import re
import urllib.error
import urllib.request
from pathlib import Path
from typing import Dict, Iterable, List, Sequence, Tuple

import numpy as np

SUBCONSCIOUS_CONTRACT_VERSION: str = "subconscious_core_v1"

SEMANTIC_EMBED_DIM: int = 1024
MODEL_D_DIM: int = 256
NUM_RECURRENT_LAYERS: int = 4

MAX_SCENE_ENTITIES: int = 16
MAX_GOAL_DESIRE_OBJECTIVES: int = 16
MAX_STREAM_MEMORY_TOKENS: int = 16

SCENE_ENTITY_SCALAR_DIM: int = 16
BODY_COMPUTE_SCALAR_DIM: int = 32
PERSONA_AFFECT_SCALAR_DIM: int = 16
GOAL_OBJECTIVE_SCALAR_DIM: int = 16
STREAM_MEMORY_SCALAR_DIM: int = 16

DRIVE_CHANNELS: Tuple[str, ...] = (
    "social_engagement",
    "spatial_exploration",
    "object_inspection",
    "desire_pursuit",
    "desire_synthesis",
    "reflection",
    "train_of_thought",
    "daydream",
    "curiosity_question",
    "mood_check",
    "rest_recovery",
    "sleep_consolidation",
)
DRIVE_INDEX: Dict[str, int] = {name: i for i, name in enumerate(DRIVE_CHANNELS)}

CANONICAL_AUTONOMY_OPERATIONS: Tuple[str, ...] = (
    "robot-autonomy-executor",
    "reflector",
    "curiosity",
    "train-of-thought",
    "desire-agent",
    "dreamer",
    "mood",
    "sleep-workflow",
)
OPERATION_INDEX: Dict[str, int] = {name: i for i, name in enumerate(CANONICAL_AUTONOMY_OPERATIONS)}

REFLEX_FACE_EXPRESSIONS: Tuple[str, ...] = (
    "maintain",
    "happy",
    "curious",
    "surprised",
    "thinking",
    "sleepy",
    "overwhelmed",
)
FACE_INDEX: Dict[str, int] = {name: i for i, name in enumerate(REFLEX_FACE_EXPRESSIONS)}

FAST_SOCIAL_SPEECH_ACTS: Tuple[str, ...] = (
    "silent",
    "greet_person",
    "status_aside_while_working",
    "brief_acknowledge",
    "overwhelm_hold_moment",
)
SPEECH_INDEX: Dict[str, int] = {name: i for i, name in enumerate(FAST_SOCIAL_SPEECH_ACTS)}

OBJECTIVE_MODULATION_ACTIONS: Tuple[str, ...] = (
    "maintain",
    "steer_with_delta",
    "park_objective",
    "resume_parked_objective",
    "stop_or_replan",
)
OBJ_ACTION_INDEX: Dict[str, int] = {name: i for i, name in enumerate(OBJECTIVE_MODULATION_ACTIONS)}

CORTEX_ESCALATION_ACTIONS: Tuple[str, ...] = (
    "hold_subconscious",
    "escalate_embodied_loop",
    "dispatch_desire_agent",
    "dispatch_reflector",
    "dispatch_train_of_thought",
    "dispatch_dreamer",
    "dispatch_curiosity",
    "dispatch_mood",
    "dispatch_sleep",
)
ESCALATION_INDEX: Dict[str, int] = {name: i for i, name in enumerate(CORTEX_ESCALATION_ACTIONS)}

ESCALATION_TO_OPERATION: Dict[str, str | None] = {
    "hold_subconscious": None,
    "escalate_embodied_loop": "robot-autonomy-executor",
    "dispatch_desire_agent": "desire-agent",
    "dispatch_reflector": "reflector",
    "dispatch_train_of_thought": "train-of-thought",
    "dispatch_dreamer": "dreamer",
    "dispatch_curiosity": "curiosity",
    "dispatch_mood": "mood",
    "dispatch_sleep": "sleep-workflow",
}

GOAL_OBJECTIVE_TOKEN_KINDS: Tuple[str, ...] = (
    "standing_goal",
    "desire",
    "active_objective",
    "parked_objective",
)

STREAM_MEMORY_SOURCE_KINDS: Tuple[str, ...] = (
    "human_turn",
    "assistant_turn",
    "reflection",
    "thought",
    "daydream",
    "overnight_dream",
    "agent_output",
    "foreground_mind",
)

# 1. SceneEntityToken scalar indices [0..15]
SCENE_IS_PERSON = 0
SCENE_IS_OWNER = 1
SCENE_IS_KNOWN_PERSON = 2
SCENE_FACE_CONF = 3
SCENE_DET_CONF = 4
SCENE_SIN_BEARING = 5
SCENE_COS_BEARING = 6
SCENE_RANGE_M_NORM = 7
SCENE_BOX_HEIGHT = 8
SCENE_REL_BEARING_VEL = 9
SCENE_APPROACH_VEL = 10
SCENE_TRACK_AGE_LOG = 11
SCENE_NOVELTY = 12
SCENE_JUST_APPEARED = 13
SCENE_INSPECTED_FLAG = 14
SCENE_GREETED_RECENTLY_FLAG = 15

SCENE_ENTITY_SCALAR_NAMES: Tuple[str, ...] = (
    "is_person",
    "is_owner",
    "is_known_person",
    "face_conf",
    "det_conf",
    "sin_bearing",
    "cos_bearing",
    "range_m_norm",
    "box_height",
    "rel_bearing_vel",
    "approach_vel",
    "track_age_log",
    "novelty",
    "just_appeared",
    "inspected_flag",
    "greeted_recently_flag",
)

# 2. BodyAndComputeToken scalar indices [0..31]
BODY_CONNECTED = 0
BODY_CAMERA_READY = 1
BODY_MOTION_AVAILABLE = 2
BODY_ACTIVE_WALK = 3
BODY_ACTIVE_TURN = 4
BODY_ACTIVE_FREESTYLE = 5
BODY_FORWARD_SPEED_NORM = 6
BODY_TURN_RATE_NORM = 7
BODY_IMU_ROLL_NORM = 8
BODY_IMU_PITCH_NORM = 9
BODY_IMU_GYRO_NORM = 10
BODY_STALL_FLAG = 11
BODY_BATTERY_NORM = 12
BODY_BATTERY_LOW_FLAG = 13
BODY_CENTER_CLEARANCE_NORM = 14
BODY_UNEXPLORED_SECTOR_RATIO = 15
BODY_BLOCKED_SECTOR_RATIO = 16
BODY_MAX_AFFORDANCE_NOVELTY = 17
BODY_SECONDS_STATIONARY_LOG = 18
BODY_MIC_VAD_ACTIVE = 19
BODY_OPEN_USER_REQUEST = 20
BODY_KOKORO_TTS_SPEAKING = 21
BODY_LLM_08B_BUSY = 22
BODY_LLM_9B_BUSY = 23
BODY_ACTIVE_EMBODIED_EXEC = 24
BODY_ACTIVE_BACKGROUND_AGENT_NORM = 25
BODY_QUEUE_PRESSURE_NORM = 26
BODY_LAST_LATENCY_NORM = 27
BODY_RECENT_FAILURE_NORM = 28
BODY_DT_S_NORM = 29
BODY_SEC_SINCE_HUMAN_SPEECH_LOG = 30
BODY_SEC_SINCE_LAST_ESCALATION_LOG = 31

BODY_COMPUTE_SCALAR_NAMES: Tuple[str, ...] = (
    "body_connected",
    "camera_ready",
    "motion_available",
    "active_walk",
    "active_turn",
    "active_freestyle",
    "forward_speed_norm",
    "turn_rate_norm",
    "imu_roll_norm",
    "imu_pitch_norm",
    "imu_gyro_norm",
    "stall_flag",
    "battery_norm",
    "battery_low_flag",
    "center_clearance_norm",
    "unexplored_sector_ratio",
    "blocked_sector_ratio",
    "max_affordance_novelty",
    "seconds_stationary_log",
    "mic_vad_active",
    "open_user_request",
    "kokoro_tts_speaking",
    "llm_08b_busy",
    "llm_9b_busy",
    "active_embodied_exec",
    "active_background_agent_norm",
    "queue_pressure_norm",
    "last_latency_norm",
    "recent_failure_norm",
    "dt_s_norm",
    "sec_since_human_speech_log",
    "sec_since_last_Escalation_log",
)

# 3. PersonaAffectToken scalar indices [0..15]
PERSONA_VALENCE = 0
PERSONA_AROUSAL = 1
PERSONA_SOCIAL_WARMTH = 2
PERSONA_CURIOSITY_DRIVE = 3
PERSONA_RESTLESSNESS = 4
PERSONA_COGNITIVE_LOAD = 5
PERSONA_SIN_LOCAL_HOUR = 6
PERSONA_COS_LOCAL_HOUR = 7
PERSONA_SLEEP_WINDOW_ACTIVE = 8
PERSONA_QUIET_HOURS_ACTIVE = 9
PERSONA_SEMI_MODE = 10
PERSONA_FULL_MODE = 11
PERSONA_HAS_PARKED_OBJECTIVE = 12
PERSONA_HAS_DREAM_RESIDUE = 13
PERSONA_OWNER_PRESENT = 14
PERSONA_BODY_CONNECTED = 15

PERSONA_AFFECT_SCALAR_NAMES: Tuple[str, ...] = (
    "valence",
    "arousal",
    "social_warmth",
    "curiosity_drive",
    "restlessness",
    "cognitive_load",
    "sin_local_hour",
    "cos_local_hour",
    "sleep_window_active",
    "quiet_hours_active",
    "semi_mode",
    "full_mode",
    "has_parked_objective",
    "has_dream_residue",
    "owner_present",
    "body_connected",
)

# 4. GoalDesireObjectiveToken scalar indices [0..15]
GOAL_IS_STANDING_GOAL = 0
GOAL_IS_DESIRE = 1
GOAL_IS_ACTIVE_OBJECTIVE = 2
GOAL_IS_PARKED_OBJECTIVE = 3
GOAL_STRENGTH_OR_PRIORITY = 4
GOAL_IS_DORMANT_OR_PAUSED = 5
GOAL_IS_NASCENT = 6
GOAL_IS_ACTIVE_READY = 7
GOAL_IS_EMBODIED = 8
GOAL_PROGRESS_NORM = 9
GOAL_STALLED_FLAG = 10
GOAL_STEERABLE_FLAG = 11
GOAL_AGE_LOG = 12
GOAL_CUE_RESONANCE_PRIOR = 13
GOAL_INTERRUPTED_BY_USER = 14
GOAL_ACTIONABLE_NOW = 15

GOAL_OBJECTIVE_SCALAR_NAMES: Tuple[str, ...] = (
    "is_standing_goal",
    "is_desire",
    "is_active_objective",
    "is_parked_objective",
    "strength_or_priority",
    "is_dormant_or_paused",
    "is_nascent",
    "is_active_ready",
    "is_embodied",
    "progress_norm",
    "stalled_flag",
    "steerable_flag",
    "age_log",
    "cue_resonance_prior",
    "interrupted_by_user",
    "actionable_now",
)

# 5. StreamMemoryToken scalar indices [0..15]
STREAM_IS_HUMAN_TURN = 0
STREAM_IS_ASSISTANT_TURN = 1
STREAM_IS_REFLECTION = 2
STREAM_IS_THOUGHT = 3
STREAM_IS_DAYDREAM = 4
STREAM_IS_OVERNIGHT_DREAM = 5
STREAM_IS_AGENT_OUTPUT = 6
STREAM_IS_FOREGROUND_MIND = 7
STREAM_AGE_LOG = 8
STREAM_IS_QUESTION = 9
STREAM_IS_REQUEST_OR_COMMAND = 10
STREAM_IS_WISH_OR_DESIRE_SEED = 11
STREAM_SENTIMENT_VALENCE = 12
STREAM_IMPORTANCE = 13
STREAM_UNANSWERED_FLAG = 14
STREAM_DREAM_VIVIDNESS = 15

STREAM_MEMORY_SCALAR_NAMES: Tuple[str, ...] = (
    "is_human_turn",
    "is_assistant_turn",
    "is_reflection",
    "is_thought",
    "is_daydream",
    "is_overnight_dream",
    "is_agent_output",
    "is_foreground_mind",
    "age_log",
    "is_question",
    "is_request_or_command",
    "is_wish_or_desire_seed",
    "sentiment_valence",
    "importance",
    "unanswered_flag",
    "dream_or_imagination_vividness",
)

AFFECT_STATE_NAMES: Tuple[str, ...] = (
    "valence",
    "arousal",
    "socialWarmth",
    "curiosityDrive",
    "restlessness",
    "cognitiveLoad",
)

_NON_TOKEN_RE = re.compile(r"[^a-z0-9_:\s-]")
_MULTI_SPACE_RE = re.compile(r"\s+")


def _fnv1a_u32(text: str, seed: int) -> int:
    h = seed & 0xFFFFFFFF
    for ch in text:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def hash_semantic_text_1024(raw_text: str) -> np.ndarray:
    """Bit-for-bit identical mirror of `hashSemanticText1024` in `types.ts`."""
    vec = np.zeros(SEMANTIC_EMBED_DIM, dtype=np.float32)
    normalized = _MULTI_SPACE_RE.sub(" ", _NON_TOKEN_RE.sub(" ", raw_text.lower())).strip()
    if not normalized:
        return vec

    mask = SEMANTIC_EMBED_DIM - 1

    def add_feature(token: str, weight: float) -> None:
        h1 = _fnv1a_u32(token, 0x811C9DC5)
        h2 = _fnv1a_u32(token, 0x9E3779B9)

        idx1 = h1 & mask
        sign1 = -1.0 if ((h1 >> 16) & 1) else 1.0
        vec[idx1] = np.float32(float(vec[idx1]) + sign1 * weight)

        idx2 = h2 & mask
        sign2 = -1.0 if ((h2 >> 16) & 1) else 1.0
        vec[idx2] = np.float32(float(vec[idx2]) + sign2 * weight * 0.5)

    words = [w for w in normalized.split(" ") if w]
    for w_idx, word in enumerate(words):
        add_feature(f"w:{word}", 1.5)
        if w_idx + 1 < len(words):
            add_feature(f"bg:{word}_{words[w_idx + 1]}", 1.0)
        padded = f"<{word}>"
        for i in range(len(padded) - 2):
            add_feature(f"c3:{padded[i : i + 3]}", 0.45)

    # Match JS Float64 accumulation of Float32 elements, followed by Float32 write-back
    vec_f64 = vec.astype(np.float64)
    norm_sq = float(np.dot(vec_f64, vec_f64))
    if norm_sq > 1e-12:
        inv = 1.0 / math.sqrt(norm_sq)
        vec = (vec_f64 * inv).astype(np.float32)
    return vec


DEFAULT_QWEN_CACHE_PATH = Path("/tmp/subconscious_qwen3_phrase_embeddings.npz")
DEFAULT_EMBEDDING_ENDPOINT = "http://127.0.0.1:8080/v1/embeddings"
DEFAULT_EMBEDDING_MODEL = "qwen3-embedding-0.6b"


class DualSpacePhraseEmbedder:
    """Provides cached real `qwen3-embedding-0.6b` 1024-d vectors AND deterministic
    `hash_semantic_text_1024` 1024-d vectors so `SubconsciousCore` co-trains cleanly
    across both live CPU embedding space and cold-tick hash space.
    """

    def __init__(
        self,
        cache_path: Path = DEFAULT_QWEN_CACHE_PATH,
        endpoint: str = DEFAULT_EMBEDDING_ENDPOINT,
        model: str = DEFAULT_EMBEDDING_MODEL,
    ) -> None:
        self.cache_path = cache_path
        self.endpoint = endpoint
        self.model = model
        self._hash_cache: Dict[str, np.ndarray] = {}
        self._qwen_cache: Dict[str, np.ndarray] = {}
        self.qwen_live_available: bool = False
        self._load_disk_cache()

    def _load_disk_cache(self) -> None:
        if not self.cache_path.exists():
            return
        try:
            data = np.load(self.cache_path, allow_pickle=False)
            phrases = data["phrases"].tolist()
            vectors = data["vectors"].astype(np.float32)
            if vectors.ndim == 2 and vectors.shape[1] == SEMANTIC_EMBED_DIM:
                for p, v in zip(phrases, vectors):
                    self._qwen_cache[str(p)] = v
                if len(self._qwen_cache) > 0:
                    self.qwen_live_available = True
        except Exception:
            pass

    def _save_disk_cache(self) -> None:
        if not self._qwen_cache:
            return
        phrases = list(self._qwen_cache.keys())
        vectors = np.stack([self._qwen_cache[p] for p in phrases], axis=0).astype(np.float32)
        tmp_path = self.cache_path.with_suffix(f".tmp.{os.getpid()}.npz")
        np.savez_compressed(tmp_path, phrases=np.array(phrases), vectors=vectors)
        tmp_path.replace(self.cache_path)

    def warm_phrases(self, phrases: Iterable[str], batch_size: int = 64) -> int:
        unique_missing = [p for p in dict.fromkeys(phrases) if p and p not in self._qwen_cache]
        for p in phrases:
            if p not in self._hash_cache:
                self._hash_cache[p] = hash_semantic_text_1024(p)

        if not unique_missing:
            return 0

        fetched = 0
        try:
            for start in range(0, len(unique_missing), batch_size):
                chunk = unique_missing[start : start + batch_size]
                payload = json.dumps({"model": self.model, "input": chunk}).encode("utf-8")
                req = urllib.request.Request(
                    self.endpoint,
                    data=payload,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=15.0) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                rows = body.get("data", [])
                if len(rows) != len(chunk):
                    raise ValueError(f"Expected {len(chunk)} embeddings, received {len(rows)}")
                for text, row in zip(chunk, rows):
                    vec = np.asarray(row["embedding"], dtype=np.float32)
                    if vec.shape != (SEMANTIC_EMBED_DIM,):
                        raise ValueError(f"Unexpected embedding dim: {vec.shape}")
                    norm = float(np.linalg.norm(vec))
                    if norm > 1e-12:
                        vec = (vec / norm).astype(np.float32)
                    self._qwen_cache[text] = vec
                    fetched += 1
            self.qwen_live_available = True
            self._save_disk_cache()
        except (urllib.error.URLError, TimeoutError, ValueError, KeyError, OSError):
            # Graceful fallback to hash space if :8080 is unreachable
            pass
        return fetched

    def embed(self, text: str, mode: str = "qwen3") -> np.ndarray:
        if not text:
            return np.zeros(SEMANTIC_EMBED_DIM, dtype=np.float32)
        if mode == "qwen3":
            cached = self._qwen_cache.get(text)
            if cached is not None:
                return cached
            # Attempt single on-demand fetch if live endpoint is available
            if self.qwen_live_available:
                self.warm_phrases([text], batch_size=1)
                if text in self._qwen_cache:
                    return self._qwen_cache[text]
        h = self._hash_cache.get(text)
        if h is None:
            h = hash_semantic_text_1024(text)
            self._hash_cache[text] = h
        return h


assert len(DRIVE_CHANNELS) == 12
assert len(CANONICAL_AUTONOMY_OPERATIONS) == 8
assert len(REFLEX_FACE_EXPRESSIONS) == 7
assert len(FAST_SOCIAL_SPEECH_ACTS) == 5
assert len(OBJECTIVE_MODULATION_ACTIONS) == 5
assert len(CORTEX_ESCALATION_ACTIONS) == 9
assert len(SCENE_ENTITY_SCALAR_NAMES) == SCENE_ENTITY_SCALAR_DIM == 16
assert len(BODY_COMPUTE_SCALAR_NAMES) == BODY_COMPUTE_SCALAR_DIM == 32
assert len(PERSONA_AFFECT_SCALAR_NAMES) == PERSONA_AFFECT_SCALAR_DIM == 16
assert len(GOAL_OBJECTIVE_SCALAR_NAMES) == GOAL_OBJECTIVE_SCALAR_DIM == 16
assert len(STREAM_MEMORY_SCALAR_NAMES) == STREAM_MEMORY_SCALAR_DIM == 16
