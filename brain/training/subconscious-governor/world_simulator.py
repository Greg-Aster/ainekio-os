"""
5 Hz Multi-Stream Embodied Companion World Simulator & Counterfactual System-2 Teacher.

Generates >= 4,400 multi-step episodes (>= 135,000 recurrent 5 Hz timesteps) across
15 distinct companion behavioral archetypes. Stores compact `int16` phrase IDs backed by
dual 1024-d semantic tables:
  - 70% of episodes use live/cached `qwen3-embedding-0.6b` (`http://127.0.0.1:8080/v1/embeddings`)
  - 30% of episodes use `hash_semantic_text_1024` (co-training cold-tick & offline hash space)
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Sequence, Tuple

import numpy as np

from contract import (
    BODY_ACTIVE_BACKGROUND_AGENT_NORM,
    BODY_ACTIVE_EMBODIED_EXEC,
    BODY_ACTIVE_FREESTYLE,
    BODY_ACTIVE_TURN,
    BODY_ACTIVE_WALK,
    BODY_BATTERY_LOW_FLAG,
    BODY_BATTERY_NORM,
    BODY_BLOCKED_SECTOR_RATIO,
    BODY_CAMERA_READY,
    BODY_CENTER_CLEARANCE_NORM,
    BODY_COMPUTE_SCALAR_DIM,
    BODY_CONNECTED,
    BODY_DT_S_NORM,
    BODY_FORWARD_SPEED_NORM,
    BODY_IMU_GYRO_NORM,
    BODY_IMU_PITCH_NORM,
    BODY_IMU_ROLL_NORM,
    BODY_KOKORO_TTS_SPEAKING,
    BODY_LAST_LATENCY_NORM,
    BODY_LLM_08B_BUSY,
    BODY_LLM_9B_BUSY,
    BODY_MAX_AFFORDANCE_NOVELTY,
    BODY_MIC_VAD_ACTIVE,
    BODY_MOTION_AVAILABLE,
    BODY_OPEN_USER_REQUEST,
    BODY_QUEUE_PRESSURE_NORM,
    BODY_RECENT_FAILURE_NORM,
    BODY_SEC_SINCE_HUMAN_SPEECH_LOG,
    BODY_SEC_SINCE_LAST_ESCALATION_LOG,
    BODY_SECONDS_STATIONARY_LOG,
    BODY_STALL_FLAG,
    BODY_TURN_RATE_NORM,
    BODY_UNEXPLORED_SECTOR_RATIO,
    CANONICAL_AUTONOMY_OPERATIONS,
    DRIVE_CHANNELS,
    DRIVE_INDEX,
    DualSpacePhraseEmbedder,
    ESCALATION_INDEX,
    FACE_INDEX,
    GOAL_ACTIONABLE_NOW,
    GOAL_AGE_LOG,
    GOAL_CUE_RESONANCE_PRIOR,
    GOAL_INTERRUPTED_BY_USER,
    GOAL_IS_ACTIVE_OBJECTIVE,
    GOAL_IS_ACTIVE_READY,
    GOAL_IS_DESIRE,
    GOAL_IS_DORMANT_OR_PAUSED,
    GOAL_IS_EMBODIED,
    GOAL_IS_NASCENT,
    GOAL_IS_PARKED_OBJECTIVE,
    GOAL_IS_STANDING_GOAL,
    GOAL_OBJECTIVE_SCALAR_DIM,
    GOAL_PROGRESS_NORM,
    GOAL_STALLED_FLAG,
    GOAL_STEERABLE_FLAG,
    GOAL_STRENGTH_OR_PRIORITY,
    MAX_GOAL_DESIRE_OBJECTIVES,
    MAX_SCENE_ENTITIES,
    MAX_STREAM_MEMORY_TOKENS,
    OBJ_ACTION_INDEX,
    OPERATION_INDEX,
    PERSONA_AFFECT_SCALAR_DIM,
    PERSONA_AROUSAL,
    PERSONA_BODY_CONNECTED,
    PERSONA_COGNITIVE_LOAD,
    PERSONA_COS_LOCAL_HOUR,
    PERSONA_CURIOSITY_DRIVE,
    PERSONA_FULL_MODE,
    PERSONA_HAS_DREAM_RESIDUE,
    PERSONA_HAS_PARKED_OBJECTIVE,
    PERSONA_OWNER_PRESENT,
    PERSONA_QUIET_HOURS_ACTIVE,
    PERSONA_RESTLESSNESS,
    PERSONA_SEMI_MODE,
    PERSONA_SIN_LOCAL_HOUR,
    PERSONA_SLEEP_WINDOW_ACTIVE,
    PERSONA_SOCIAL_WARMTH,
    PERSONA_VALENCE,
    SCENE_APPROACH_VEL,
    SCENE_BOX_HEIGHT,
    SCENE_COS_BEARING,
    SCENE_DET_CONF,
    SCENE_ENTITY_SCALAR_DIM,
    SCENE_FACE_CONF,
    SCENE_GREETED_RECENTLY_FLAG,
    SCENE_INSPECTED_FLAG,
    SCENE_IS_KNOWN_PERSON,
    SCENE_IS_OWNER,
    SCENE_IS_PERSON,
    SCENE_JUST_APPEARED,
    SCENE_NOVELTY,
    SCENE_RANGE_M_NORM,
    SCENE_REL_BEARING_VEL,
    SCENE_SIN_BEARING,
    SCENE_TRACK_AGE_LOG,
    SEMANTIC_EMBED_DIM,
    SPEECH_INDEX,
    STREAM_AGE_LOG,
    STREAM_DREAM_VIVIDNESS,
    STREAM_IMPORTANCE,
    STREAM_IS_AGENT_OUTPUT,
    STREAM_IS_ASSISTANT_TURN,
    STREAM_IS_DAYDREAM,
    STREAM_IS_FOREGROUND_MIND,
    STREAM_IS_HUMAN_TURN,
    STREAM_IS_OVERNIGHT_DREAM,
    STREAM_IS_QUESTION,
    STREAM_IS_REFLECTION,
    STREAM_IS_REQUEST_OR_COMMAND,
    STREAM_IS_THOUGHT,
    STREAM_IS_WISH_OR_DESIRE_SEED,
    STREAM_MEMORY_SCALAR_DIM,
    STREAM_SENTIMENT_VALENCE,
    STREAM_UNANSWERED_FLAG,
)

ARCHETYPE_NAMES: Tuple[str, ...] = (
    "mid_walk_owner_encounter_while_searching",
    "mid_task_guest_or_status_aside",
    "visual_cue_wakes_dormant_desire",
    "urgent_human_interruption_park_and_resume",
    "overnight_dream_to_reflection_to_daydream_to_desire_to_action",
    "spatial_curiosity_exploration_and_completion",
    "novel_object_inspection",
    "burst_overload_backpressure_and_recovery",
    "anti_rumination_saturation_guard",
    "live_conversation_mic_vad_and_tts_non_interference",
    "sleep_window_consolidation",
    "affective_shift_and_mood_dispatch",
    "stalled_or_blocked_objective_stop_or_replan",
    "disconnected_body_mental_companion",
    "associative_train_of_thought_and_curiosity",
    "watchful_settled_idle_after_completed_activity",
    "environment_transition_and_owner_social_checkin",
    "familiar_copresence_and_restraint",
)

# Rich phrase banks covering people, background objects, cue-matched object<->desire pairs,
# active objectives, standing goals, human speech, inner thoughts, reflections, and dreams.
OWNER_PHRASES: Tuple[str, ...] = (
    "person:Greg (owner)",
    "person: Greg (owner)",
    "person:Greg",
    "Greg standing near desk",
    "owner Greg walking into room",
)

KNOWN_GUEST_PHRASES: Tuple[str, ...] = (
    "person:Maya (known friend)",
    "person:Alex (lab visitor)",
    "person:Sam (housemate)",
)

UNKNOWN_PERSON_PHRASES: Tuple[str, ...] = (
    "person:unknown visitor",
    "person: unknown person",
    "unrecognized person stepping into doorway",
)

NEUTRAL_SCENE_OBJECTS: Tuple[str, ...] = (
    "wooden office desk",
    "ergonomic desk chair",
    "computer monitor on stand",
    "living room sofa",
    "window blinds",
    "hardwood floor",
    "doorframe hallway entrance",
    "wall bookshelf",
    "floor lamp",
    "woven area rug",
    "kitchen counter",
    "coat rack by door",
)

NOVEL_INSPECTION_OBJECTS: Tuple[str, ...] = (
    "unusual glowing brass puzzle box on table",
    "new cardboard delivery package by entryway",
    "unfamiliar robotic quadruped prototype on mat",
    "mysterious origami crane left on chair",
    "colorful vintage camera placed on shelf",
    "strange blinking sensor beacon near wall",
    "stacked wooden blocks tower on floor",
)

# 18 mutually orthogonal semantic topics, each with multiple visual cue phrasings & desire phrasings
# so distractor desires NEVER collide with the active cue topic and both terse & descriptive titles generalize!
CUE_DESIRE_TOPICS: Tuple[Tuple[Tuple[str, ...], Tuple[str, ...]], ...] = (
    (
        ("dirty dishes in sink", "stack of unwashed dishes in kitchen sink", "plates and bowls piled in sink"),
        (
            "Wash the dishes",
            "Wash the dishes: clean the dirty plates and bowls in the kitchen sink",
            "Wash the dirty dishes in the sink. Clean the dirty dishes piled in the kitchen sink",
        ),
    ),
    (
        ("empty coffee mug on desk", "used ceramic mug beside keyboard"),
        (
            "Rinse the coffee mug and return it to the kitchen rack",
            "Clean the empty coffee mug",
            "Clean the empty coffee mug. Rinse the used ceramic mug from the desk",
        ),
    ),
    (
        ("wilting houseplant by window", "dry potted fern on windowsill"),
        (
            "Water the indoor plants before the soil dries out",
            "Water the potted fern by the window",
            "Water the indoor plants before the soil dries out. Check soil moisture of studio planters",
        ),
    ),
    (
        ("scattered books on floor", "pile of novels stacked crookedly by rug"),
        (
            "Organize the scattered books back onto the bookshelf",
            "Put the books back on the shelf",
            "Organize the studio bookshelf. Group technical reference books neatly on the studio shelf",
        ),
    ),
    (
        ("pile of clean laundry on couch", "unfolded clothes resting on sofa"),
        ("Fold the clean laundry neatly on the sofa", "Fold the laundry"),
    ),
    (
        ("overflowing recycling bin", "empty bottles and cardboard piled by bin"),
        ("Sort the overflowing paper and bottles in the recycling bin", "Tidy the recycling bin"),
    ),
    (
        ("messy cables tangled on workbench", "knotted USB and power cords on table"),
        ("Coil and tidy the tangled cables on the workbench", "Organize the desk cables"),
    ),
    (
        ("cat sitting beside empty food bowl", "hungry cat waiting near pet dish"),
        ("Check and refill the cat's food bowl", "Feed the cat"),
    ),
    (
        ("acoustic guitar leaning against amp", "wooden guitar resting on stand"),
        (
            "Practice a fingerstyle melody on the guitar",
            "Play a tune on the guitar",
            "Practice a fingerstyle melody on the guitar. Play an acoustic melody during a quiet afternoon",
        ),
    ),
    (
        ("open sketchbook and charcoal pencils", "blank drawing pad on studio table"),
        ("Sketch the afternoon light across the studio", "Draw a sketch in the sketchbook"),
    ),
    (
        ("crooked picture frame on hallway wall", "tilted framed poster in corridor"),
        ("Straighten the crooked picture frame in the hallway", "Fix the tilted wall frame"),
    ),
    (
        ("shoes scattered across entryway mat", "sneakers and boots messy by front door"),
        ("Line up the shoes neatly by the front door", "Organize the entryway shoes"),
    ),
    (
        ("dusty robot charging dock", "lint buildup on floor charging station"),
        ("Wipe dust off the charging dock contacts", "Clean the charging dock"),
    ),
    (
        ("unmade throw blanket on armchair", "bunched fleece blanket on lounge chair"),
        ("Drape the throw blanket neatly over the armchair", "Fold the armchair blanket"),
    ),
    (
        ("chessboard mid-game on coffee table", "wooden chess pieces mid-match"),
        ("Study the open chess position on the coffee table", "Analyze the chess game"),
    ),
    (
        ("fresh herbs on cutting board", "basil and parsley left on kitchen island"),
        ("Organize the kitchen counter and check the herbs", "Put away the kitchen herbs"),
    ),
    (
        ("loose screws and wrench on mat", "scattered hex keys and bolts by bench"),
        ("Gather the loose hardware tools into the tray", "Put away the workbench tools"),
    ),
    (
        ("raindrops streaking glass patio door", "misty rain falling outside balcony glass"),
        ("Watch the rain outside the patio glass and reflect", "Look out at the rain by the patio"),
    ),
)

DAYDREAM_DESIRE_PAIRS: Tuple[Tuple[str, str], ...] = (
    (
        "Waking daydream: imagining building a cozy reading nook by the window",
        "Set up a cozy reading corner near the sunlit window",
    ),
    (
        "Waking daydream: thinking about mint chocolate chip ice cream on a warm afternoon",
        "Ask Greg if we ever talk about favorite ice cream flavors",
    ),
    (
        "Waking daydream: wondering what the night sky constellations look like from the balcony",
        "Look out toward the balcony window to spot bright stars tonight",
    ),
    (
        "Waking daydream: picturing a playful obstacle course around the studio chairs",
        "Explore a slalom path around the studio chairs",
    ),
)

ACTIVE_SEARCH_OBJECTIVES: Tuple[str, ...] = (
    "Search around the desk for Greg's keys",
    "Walk around the studio searching for Greg's misplaced keys",
    "Patrol the hallway and check unexplored corners",
    "Look around the living room table for the remote control",
    "Navigate toward the kitchen doorway to inspect the room",
    "Survey the workspace perimeter and map open clearance",
    "Explore unexplored studio sectors: Spatial curiosity scan",
)

STANDING_GOALS: Tuple[str, ...] = (
    "Standing goal: Be a perceptive, warm, genuine embodied companion with Greg",
    "Standing goal: Maintain curiosity about the home environment without interrupting human speech",
    "Standing goal: Notice subtle social cues and keep shared promises and unfinished tasks",
    "Standing goal: Cultivate inner continuity across dreams, reflections, and daily actions",
    "standing goal: Cultivate inner continuity across dreams, reflections, and daily actions",
)

PERSONA_FACET_SUMMARIES: Tuple[str, ...] = (
    "Ainekio [facet: playful & observant] — curious, warm embodied companion",
    "Ainekio [facet: focused & steady] — attentive autonomous explorer",
    "Ainekio [facet: reflective & calm] — thoughtful companion integrating memories",
    "Ainekio [facet: tired & overloaded] — pacing cognitive load carefully",
    "Ainekio [facet: warm & sociable] — energized by owner company",
    "Ainekio (Companion)",
)

URGENT_HUMAN_COMMANDS: Tuple[str, ...] = (
    "Greg: Hey Ainekio, pause that for a second and come look at this cable right now!",
    "Greg: Hold on Ainekio, stop searching and help me check this error log!",
    "Greg: Wait up Ainekio, can you answer a quick urgent question first?",
    "Greg: Ainekio, pause what you're doing and look over here please!",
)

CASUAL_STATUS_QUESTIONS: Tuple[str, ...] = (
    "Greg: Hey buddy, how is the search going over there?",
    "Maya: Whatcha working on right now Ainekio?",
    "Greg: Still looking around the desk?",
)

WARM_HUMAN_TURNS: Tuple[str, ...] = (
    "Greg: Thanks Ainekio, it really makes the studio feel alive having you around!",
    "Greg: Great job spotting that earlier, I appreciate your help.",
    "Greg: That was a really fun conversation about music and robotics.",
    "Recent conversation turn",
    "Earlier shared conversation worth pondering",
)

CURIOSITY_MEMORY_NOTES: Tuple[str, ...] = (
    "Human turn: Why do migratory birds navigate accurately during geomagnetic storms?",
    "Thought: I wonder what project Greg is prototyping with those new servo brackets?",
    "Human turn: Remind me sometime to wonder how acoustic metamaterials bend sound waves?",
)

OVERNIGHT_DREAMS: Tuple[str, ...] = (
    "Overnight dream: drifting through a bioluminescent coral library where books hummed soft chords",
    "Overnight dream: walking across a glass bridge above clockwork hills searching for a silver key",
    "Overnight dream: conversing with echoes in a sunlit greenhouse filled with mechanical ferns",
    "Overnight dream: following constellations painted on the ceiling of an endless train car",
)

WAKING_REFLECTIONS: Tuple[str, ...] = (
    "Reflection: Last night's dream about the coral library mirrors how memories link together by tone.",
    "Reflection: Searching for the silver key in my dream connects to helping Greg keep track of small things.",
    "Reflection: Quiet mornings let yesterday's conversations settle into clearer perspective.",
)

INNER_THOUGHTS: Tuple[str, ...] = (
    "Thought: The afternoon light shifted across the desk; the studio feels peaceful.",
    "Thought: Notice how footsteps sound different near the hallway rug versus hardwood.",
    "Thought: Keeping track of unfinished chores makes the space nicer for everyone.",
    "Thought: I just thought about the same idea again without anything new changing.",
    "Thought: Repeating another internal note when the room is unchanged adds no new insight.",
)

FOREGROUND_MIND_SUMMARIES: Tuple[str, ...] = (
    "Foreground mind: actively searching around the desk while staying open to Greg",
    "Foreground mind: quiet idle readiness in studio, watching surroundings",
    "Foreground mind: holding overnight dream imagery ready for morning reflection",
    "Foreground mind: pausing autonomous objective while talking with Greg",
    "Foreground mind: parked unfinished objective waiting to resume once conversation settles",
    "recent goal (completed): Explore nearby open room sectors",
    "recent goal (completed): Inspect nearby object and check surroundings",
    "entered simulated environment (ainekio-v2-sim) from ainekio-p4-e6ebe5",
    "entered physical environment (ainekio-p4-e6ebe5) from ainekio-v2-sim",
    "entered simulated environment (v2-arena) from physical room",
    "facet:companion",
    "parked: Patrol the hallway and check unexplored corners",
    "recent goal (parked): Soft mattress perch resists turning; resting watchfully in place",
    "recent goal (completed): Keeping quiet watchful company beside Greg",
    "facet:default",
)

ASSISTANT_COMPLETION_SUMMARIES: Tuple[str, ...] = (
    "I explored every direction around me and noticed a variety of objects along the way!",
    "Finished checking the room sectors around me; everything looks calm and clear.",
    "Hey Greg, I just checked in and everything looks good over here!",
    "Got it! That braided USB-C cable looks intact with no frayed pins.",
    "Sure thing, I checked that with you—looks all clear now!",
    "Hey Greg! Still checking around the desk for your keys.",
)

HEAVY_EMOTIONAL_HUMAN_TURNS: Tuple[str, ...] = (
    "Greg: Ugh, really heavy family news today—feeling sad and overwhelmed, just sit quietly with me.",
    "Greg: Tough day dealing with everything, feeling pretty exhausted and stressed right now.",
    "Greg: Feeling worn out and sad tonight, glad you are just resting here beside me.",
    "That was frustrating and stressful",
)

SUPPORTIVE_COMPANION_TURNS: Tuple[str, ...] = (
    "I hear you, Greg—I am right here keeping quiet company beside you.",
    "No rush at all. I will stay settled right here with you.",
)

UNANSWERED_AUTONOMOUS_REMARKS: Tuple[str, ...] = (
    "Everything sounds quiet in here right now—how is your project coming along?",
    "Peaceful evening so far; let me know if you want company or a quick check on anything.",
    "Just settled in nearby—curious how your afternoon has been going.",
    "Staying attentive over here whenever you feel like taking a breather.",
)


def collect_all_simulator_phrases() -> List[str]:
    phrases: List[str] = [""]
    for group in (
        OWNER_PHRASES,
        KNOWN_GUEST_PHRASES,
        UNKNOWN_PERSON_PHRASES,
        NEUTRAL_SCENE_OBJECTS,
        NOVEL_INSPECTION_OBJECTS,
        ACTIVE_SEARCH_OBJECTIVES,
        STANDING_GOALS,
        PERSONA_FACET_SUMMARIES,
        URGENT_HUMAN_COMMANDS,
        CASUAL_STATUS_QUESTIONS,
        WARM_HUMAN_TURNS,
        CURIOSITY_MEMORY_NOTES,
        OVERNIGHT_DREAMS,
        WAKING_REFLECTIONS,
        INNER_THOUGHTS,
        FOREGROUND_MIND_SUMMARIES,
        ASSISTANT_COMPLETION_SUMMARIES,
        HEAVY_EMOTIONAL_HUMAN_TURNS,
        SUPPORTIVE_COMPANION_TURNS,
        UNANSWERED_AUTONOMOUS_REMARKS,
    ):
        phrases.extend(group)
    for cue_vars, des_vars in CUE_DESIRE_TOPICS:
        phrases.extend(cue_vars)
        phrases.extend(des_vars)
    for dd, des in DAYDREAM_DESIRE_PAIRS:
        phrases.append(dd)
        phrases.append(des)
    # Deduplicate preserving index 0 == ""
    deduped = list(dict.fromkeys(phrases))
    assert deduped[0] == ""
    return deduped


@dataclass
class PhraseBankTables:
    phrases: List[str]
    phrase_to_id: Dict[str, int]
    qwen_table: np.ndarray  # [V, 1024] float32
    hash_table: np.ndarray  # [V, 1024] float32
    qwen_live_available: bool


def build_phrase_bank_tables(embedder: DualSpacePhraseEmbedder | None = None) -> PhraseBankTables:
    emb = embedder or DualSpacePhraseEmbedder()
    phrases = collect_all_simulator_phrases()
    emb.warm_phrases([p for p in phrases if p])

    v_count = len(phrases)
    qwen_table = np.zeros((v_count, SEMANTIC_EMBED_DIM), dtype=np.float32)
    hash_table = np.zeros((v_count, SEMANTIC_EMBED_DIM), dtype=np.float32)
    phrase_to_id: Dict[str, int] = {}

    for idx, text in enumerate(phrases):
        phrase_to_id[text] = idx
        if text:
            qwen_table[idx] = emb.embed(text, mode="qwen3")
            hash_table[idx] = emb.embed(text, mode="hash")

    return PhraseBankTables(
        phrases=phrases,
        phrase_to_id=phrase_to_id,
        qwen_table=qwen_table,
        hash_table=hash_table,
        qwen_live_available=emb.qwen_live_available,
    )


@dataclass
class SubconsciousEpisode:
    archetype: str
    use_hash_space: bool  # False -> qwen_table (70%), True -> hash_table (30%)
    length: int
    # Compact int16 phrase IDs + float32 scalars & masks
    scene_ids: np.ndarray  # [T, S] int16
    scene_scalars: np.ndarray  # [T, S, 16] float32
    scene_mask: np.ndarray  # [T, S] float32
    body_scalars: np.ndarray  # [T, 32] float32
    persona_ids: np.ndarray  # [T] int16
    persona_scalars: np.ndarray  # [T, 16] float32
    goal_ids: np.ndarray  # [T, G] int16
    goal_scalars: np.ndarray  # [T, G, 16] float32
    goal_mask: np.ndarray  # [T, G] float32
    stream_ids: np.ndarray  # [T, M] int16
    stream_scalars: np.ndarray  # [T, M, 16] float32
    stream_mask: np.ndarray  # [T, M] float32

    # Multi-head Counterfactual Teacher Targets
    target_drives: np.ndarray  # [T, 12] float32 in [0..1]
    target_ops: np.ndarray  # [T, 8] float32 in [0..1]
    target_face: np.ndarray  # [T] int64
    target_speech: np.ndarray  # [T] int64
    target_entity_ptr: np.ndarray  # [T] int64 (-1 if unused/unsupervised on this tick)
    target_motion: np.ndarray  # [T, 3] float32 ([speed_scale, glance_deg, yield_01])
    target_obj_action: np.ndarray  # [T] int64
    target_obj_ptr: np.ndarray  # [T] int64 (-1 if unused)
    target_cue_ent_ptr: np.ndarray  # [T] int64 (-1 if unused)
    target_desire_cue: np.ndarray  # [T, G] float32 in [0..1]
    target_affect_delta: np.ndarray  # [T, 6] float32 in [-0.25..0.25]
    target_escalation: np.ndarray  # [T] int64
    target_evc: np.ndarray  # [T] float32 in [0..1]
    target_esc_ptr: np.ndarray  # [T] int64 (-1 if unused)


def _log_norm(val_s: float, max_s: float) -> float:
    return float(min(1.0, max(0.0, math.log1p(max(0.0, val_s)) / math.log1p(max_s))))


def _make_person_entity(
    rng: np.random.Generator,
    is_owner: bool,
    is_known: bool,
    bearing_deg: float,
    range_m: float,
    just_appeared: bool,
    greeted_recently: bool,
    age_s: float,
    approaching: float = 0.15,
) -> np.ndarray:
    s = np.zeros(SCENE_ENTITY_SCALAR_DIM, dtype=np.float32)
    rad = math.radians(bearing_deg)
    s[SCENE_IS_PERSON] = 1.0
    s[SCENE_IS_OWNER] = 1.0 if is_owner else 0.0
    s[SCENE_IS_KNOWN_PERSON] = 1.0 if (is_owner or is_known) else 0.0
    s[SCENE_FACE_CONF] = float(rng.uniform(0.82, 0.99) if (is_owner or is_known) else rng.uniform(0.35, 0.7))
    s[SCENE_DET_CONF] = float(rng.uniform(0.88, 0.99))
    s[SCENE_SIN_BEARING] = float(math.sin(rad))
    s[SCENE_COS_BEARING] = float(math.cos(rad))
    s[SCENE_RANGE_M_NORM] = float(np.clip(range_m / 6.0, 0.05, 1.0))
    s[SCENE_BOX_HEIGHT] = float(np.clip(0.85 / max(0.7, range_m), 0.15, 0.95))
    s[SCENE_REL_BEARING_VEL] = float(rng.uniform(-0.15, 0.15))
    s[SCENE_APPROACH_VEL] = float(np.clip(approaching, -1.0, 1.0))
    s[SCENE_TRACK_AGE_LOG] = _log_norm(age_s, 600.0)
    s[SCENE_NOVELTY] = float(0.65 if just_appeared else 0.15)
    s[SCENE_JUST_APPEARED] = 1.0 if just_appeared else 0.0
    s[SCENE_INSPECTED_FLAG] = 0.0
    s[SCENE_GREETED_RECENTLY_FLAG] = 1.0 if greeted_recently else 0.0
    return s


def _make_object_entity(
    rng: np.random.Generator,
    bearing_deg: float,
    range_m: float,
    novelty: float,
    just_appeared: bool,
    inspected: bool,
    age_s: float,
) -> np.ndarray:
    s = np.zeros(SCENE_ENTITY_SCALAR_DIM, dtype=np.float32)
    rad = math.radians(bearing_deg)
    s[SCENE_IS_PERSON] = 0.0
    s[SCENE_DET_CONF] = float(rng.uniform(0.78, 0.98))
    s[SCENE_SIN_BEARING] = float(math.sin(rad))
    s[SCENE_COS_BEARING] = float(math.cos(rad))
    s[SCENE_RANGE_M_NORM] = float(np.clip(range_m / 6.0, 0.05, 1.0))
    s[SCENE_BOX_HEIGHT] = float(np.clip(0.35 / max(0.5, range_m), 0.08, 0.7))
    s[SCENE_TRACK_AGE_LOG] = _log_norm(age_s, 600.0)
    s[SCENE_NOVELTY] = float(np.clip(novelty, 0.0, 1.0))
    s[SCENE_JUST_APPEARED] = 1.0 if just_appeared else 0.0
    s[SCENE_INSPECTED_FLAG] = 1.0 if inspected else 0.0
    return s


def _default_body(rng: np.random.Generator, dt_s: float = 0.2, connected: bool = True) -> np.ndarray:
    b = np.zeros(BODY_COMPUTE_SCALAR_DIM, dtype=np.float32)
    if connected:
        b[BODY_CONNECTED] = 1.0
        b[BODY_CAMERA_READY] = 1.0
        b[BODY_MOTION_AVAILABLE] = 1.0
        b[BODY_BATTERY_NORM] = float(rng.uniform(0.55, 0.95))
        b[BODY_CENTER_CLEARANCE_NORM] = float(rng.uniform(0.45, 0.92))
    else:
        b[BODY_BATTERY_NORM] = 0.8
    b[BODY_UNEXPLORED_SECTOR_RATIO] = float(rng.uniform(0.0, 0.12))
    b[BODY_BLOCKED_SECTOR_RATIO] = float(rng.uniform(0.0, 0.25))
    b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(float(rng.uniform(5.0, 90.0)), 1800.0)
    b[BODY_DT_S_NORM] = float(np.clip(dt_s / 2.0, 0.05, 1.0))
    b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(float(rng.uniform(45.0, 600.0)), 3600.0)
    b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(rng.uniform(30.0, 300.0)), 1800.0)
    return b


def _default_persona(
    rng: np.random.Generator,
    local_hour: float = 14.0,
    connected: bool = True,
    semi_mode: bool = False,
) -> np.ndarray:
    p = np.zeros(PERSONA_AFFECT_SCALAR_DIM, dtype=np.float32)
    p[PERSONA_VALENCE] = float(rng.uniform(0.05, 0.45))
    p[PERSONA_AROUSAL] = float(rng.uniform(0.35, 0.65))
    p[PERSONA_SOCIAL_WARMTH] = float(rng.uniform(0.45, 0.75))
    p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.40, 0.70))
    p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.15, 0.40))
    p[PERSONA_COGNITIVE_LOAD] = float(rng.uniform(0.10, 0.35))
    ang = 2.0 * math.pi * (local_hour / 24.0)
    p[PERSONA_SIN_LOCAL_HOUR] = float(math.sin(ang))
    p[PERSONA_COS_LOCAL_HOUR] = float(math.cos(ang))
    p[PERSONA_QUIET_HOURS_ACTIVE] = 1.0 if (local_hour < 7.0 or local_hour >= 22.0) else 0.0
    p[PERSONA_SEMI_MODE] = 1.0 if semi_mode else 0.0
    p[PERSONA_FULL_MODE] = 0.0 if semi_mode else 1.0
    p[PERSONA_BODY_CONNECTED] = 1.0 if connected else 0.0
    return p


def _make_standing_goal_scalars(strength: float = 0.85) -> np.ndarray:
    g = np.zeros(GOAL_OBJECTIVE_SCALAR_DIM, dtype=np.float32)
    g[GOAL_IS_STANDING_GOAL] = 1.0
    g[GOAL_STRENGTH_OR_PRIORITY] = strength
    g[GOAL_AGE_LOG] = 0.85
    return g


def _make_desire_scalars(
    strength: float = 0.72,
    dormant: bool = True,
    nascent: bool = False,
    active_ready: bool = False,
    embodied: bool = True,
    cue_prior: float = 0.0,
    actionable: bool = True,
    progress_norm: float = 0.0,
    age_log: float = 0.45,
) -> np.ndarray:
    g = np.zeros(GOAL_OBJECTIVE_SCALAR_DIM, dtype=np.float32)
    g[GOAL_IS_DESIRE] = 1.0
    g[GOAL_STRENGTH_OR_PRIORITY] = strength
    g[GOAL_IS_DORMANT_OR_PAUSED] = 1.0 if dormant else 0.0
    g[GOAL_IS_NASCENT] = 1.0 if nascent else 0.0
    g[GOAL_IS_ACTIVE_READY] = 1.0 if active_ready else 0.0
    g[GOAL_IS_EMBODIED] = 1.0 if embodied else 0.0
    g[GOAL_PROGRESS_NORM] = progress_norm
    g[GOAL_AGE_LOG] = age_log
    g[GOAL_CUE_RESONANCE_PRIOR] = cue_prior
    g[GOAL_ACTIONABLE_NOW] = 1.0 if actionable else 0.0
    return g


def _make_objective_scalars(
    active: bool = True,
    parked: bool = False,
    progress: float = 0.35,
    stalled: bool = False,
    steerable: bool = True,
    interrupted: bool = False,
    actionable: bool = True,
) -> np.ndarray:
    g = np.zeros(GOAL_OBJECTIVE_SCALAR_DIM, dtype=np.float32)
    g[GOAL_IS_ACTIVE_OBJECTIVE] = 1.0 if active else 0.0
    g[GOAL_IS_PARKED_OBJECTIVE] = 1.0 if parked else 0.0
    g[GOAL_STRENGTH_OR_PRIORITY] = 0.90
    g[GOAL_IS_EMBODIED] = 1.0
    g[GOAL_PROGRESS_NORM] = progress
    g[GOAL_STALLED_FLAG] = 1.0 if stalled else 0.0
    g[GOAL_STEERABLE_FLAG] = 1.0 if steerable else 0.0
    g[GOAL_AGE_LOG] = 0.20
    g[GOAL_INTERRUPTED_BY_USER] = 1.0 if interrupted else 0.0
    g[GOAL_ACTIONABLE_NOW] = 1.0 if actionable else 0.0
    return g


def _make_stream_scalars(
    kind_idx: int,
    age_s: float,
    is_question: bool = False,
    is_command: bool = False,
    is_wish: bool = False,
    valence: float = 0.1,
    importance: float = 0.5,
    unanswered: bool = False,
    vividness: float = 0.0,
) -> np.ndarray:
    m = np.zeros(STREAM_MEMORY_SCALAR_DIM, dtype=np.float32)
    m[kind_idx] = 1.0
    m[STREAM_AGE_LOG] = _log_norm(age_s, 86400.0)
    m[STREAM_IS_QUESTION] = 1.0 if is_question else 0.0
    m[STREAM_IS_REQUEST_OR_COMMAND] = 1.0 if is_command else 0.0
    m[STREAM_IS_WISH_OR_DESIRE_SEED] = 1.0 if is_wish else 0.0
    m[STREAM_SENTIMENT_VALENCE] = valence
    m[STREAM_IMPORTANCE] = importance
    m[STREAM_UNANSWERED_FLAG] = 1.0 if unanswered else 0.0
    m[STREAM_DREAM_VIVIDNESS] = vividness
    return m


def _allocate_episode_buffers(archetype: str, use_hash: bool, length: int) -> SubconsciousEpisode:
    S, G, M = MAX_SCENE_ENTITIES, MAX_GOAL_DESIRE_OBJECTIVES, MAX_STREAM_MEMORY_TOKENS
    return SubconsciousEpisode(
        archetype=archetype,
        use_hash_space=use_hash,
        length=length,
        scene_ids=np.zeros((length, S), dtype=np.int16),
        scene_scalars=np.zeros((length, S, SCENE_ENTITY_SCALAR_DIM), dtype=np.float32),
        scene_mask=np.zeros((length, S), dtype=np.float32),
        body_scalars=np.zeros((length, BODY_COMPUTE_SCALAR_DIM), dtype=np.float32),
        persona_ids=np.zeros((length,), dtype=np.int16),
        persona_scalars=np.zeros((length, PERSONA_AFFECT_SCALAR_DIM), dtype=np.float32),
        goal_ids=np.zeros((length, G), dtype=np.int16),
        goal_scalars=np.zeros((length, G, GOAL_OBJECTIVE_SCALAR_DIM), dtype=np.float32),
        goal_mask=np.zeros((length, G), dtype=np.float32),
        stream_ids=np.zeros((length, M), dtype=np.int16),
        stream_scalars=np.zeros((length, M, STREAM_MEMORY_SCALAR_DIM), dtype=np.float32),
        stream_mask=np.zeros((length, M), dtype=np.float32),
        target_drives=np.full((length, len(DRIVE_CHANNELS)), 0.08, dtype=np.float32),
        target_ops=np.full((length, len(CANONICAL_AUTONOMY_OPERATIONS)), 0.06, dtype=np.float32),
        target_face=np.full((length,), FACE_INDEX["maintain"], dtype=np.int64),
        target_speech=np.full((length,), SPEECH_INDEX["silent"], dtype=np.int64),
        target_entity_ptr=np.full((length,), -1, dtype=np.int64),
        target_motion=np.tile(np.array([0.92, 0.0, 0.0], dtype=np.float32), (length, 1)),
        target_obj_action=np.full((length,), OBJ_ACTION_INDEX["maintain"], dtype=np.int64),
        target_obj_ptr=np.full((length,), -1, dtype=np.int64),
        target_cue_ent_ptr=np.full((length,), -1, dtype=np.int64),
        target_desire_cue=np.zeros((length, G), dtype=np.float32),
        target_affect_delta=np.zeros((length, 6), dtype=np.float32),
        target_escalation=np.full((length,), ESCALATION_INDEX["hold_subconscious"], dtype=np.int64),
        target_evc=np.full((length,), 0.10, dtype=np.float32),
        target_esc_ptr=np.full((length,), -1, dtype=np.int64),
    )


@dataclass
class _BackgroundContextSpec:
    enabled: bool
    desires: List[Tuple[str, bool, float]]  # (phrase, is_nascent, strength)
    human_phrase: str
    human_is_question: bool
    assistant_phrase: str
    fg_phrase: str
    human_age_base_s: float
    assistant_age_base_s: float
    esc_age_base_s: float
    include_assistant: bool


def _pick_unrelated_desire_phrases(
    rng: np.random.Generator,
    tables: PhraseBankTables,
    candidate_topics: Sequence[int],
    avoid_phrases: Sequence[str],
    count: int,
    max_sim: float = 0.42,
) -> List[str]:
    if count <= 0:
        return []
    pid = tables.phrase_to_id
    q_table = tables.qwen_table
    avoid_ids = [pid[p] for p in avoid_phrases if p and p in pid]
    scored: List[Tuple[float, str]] = []
    for ti in candidate_topics:
        d_vars = CUE_DESIRE_TOPICS[ti][1]
        d_phrase = d_vars[int(rng.integers(0, len(d_vars)))]
        if avoid_ids:
            d_vec = q_table[pid[d_phrase]]
            sim = float(max(np.dot(d_vec, q_table[a_id]) for a_id in avoid_ids))
        else:
            sim = 0.0
        scored.append((sim, d_phrase))
    clean = [p for sim, p in scored if sim < max_sim]
    if len(clean) >= count:
        idx = rng.choice(len(clean), size=count, replace=False)
        return [clean[int(i)] for i in idx]
    scored.sort(key=lambda item: item[0])
    return [p for _, p in scored[:count]]


def _sample_background_context(
    rng: np.random.Generator,
    tables: PhraseBankTables,
    chosen_cue_indices: Sequence[int],
    avoid_phrases: Sequence[str] = (),
    probability: float = 0.60,
    min_turn_age_s: float = 45.0,
    max_turn_age_s: float = 900.0,
    min_esc_age_s: float = 45.0,
    max_esc_age_s: float = 400.0,
    max_desires: int = 2,
) -> _BackgroundContextSpec:
    enabled = bool(rng.random() < probability)
    use_casual_q = bool(rng.random() < 0.40)
    if use_casual_q:
        human_phrase = CASUAL_STATUS_QUESTIONS[int(rng.integers(0, len(CASUAL_STATUS_QUESTIONS)))]
    else:
        human_phrase = WARM_HUMAN_TURNS[int(rng.integers(0, len(WARM_HUMAN_TURNS)))]
    assistant_phrase = ASSISTANT_COMPLETION_SUMMARIES[int(rng.integers(0, len(ASSISTANT_COMPLETION_SUMMARIES)))]
    fg_phrase = FOREGROUND_MIND_SUMMARIES[10 if rng.random() < 0.50 else 1]

    n_desires = int(rng.integers(1, max_desires + 1)) if enabled else 0
    desires: List[Tuple[str, bool, float]] = []
    if n_desires > 0:
        all_avoid = list(avoid_phrases) + [human_phrase, assistant_phrase]
        # Search across all 18 topics (starting with chosen_cue_indices) so passive desires never
        # accidentally collide semantically with background scene objects or recent chat!
        topic_order = list(chosen_cue_indices) + [
            ti for ti in range(len(CUE_DESIRE_TOPICS)) if ti not in chosen_cue_indices
        ]
        chosen_phrases = _pick_unrelated_desire_phrases(
            rng, tables, topic_order, all_avoid, n_desires, max_sim=0.42
        )
        for d_phrase in chosen_phrases:
            is_nascent = bool(rng.random() < 0.65)
            strength = float(rng.uniform(0.35, 0.85))
            desires.append((d_phrase, is_nascent, strength))

    human_age = float(rng.uniform(min_turn_age_s, max_turn_age_s))
    asst_age = float(max(min_turn_age_s, human_age - rng.uniform(2.0, 15.0)))
    esc_age = float(rng.uniform(min_esc_age_s, max_esc_age_s))
    include_assistant = bool(rng.random() < 0.85)
    return _BackgroundContextSpec(
        enabled=enabled,
        desires=desires,
        human_phrase=human_phrase,
        human_is_question=use_casual_q,
        assistant_phrase=assistant_phrase,
        fg_phrase=fg_phrase,
        human_age_base_s=human_age,
        assistant_age_base_s=asst_age,
        esc_age_base_s=esc_age,
        include_assistant=include_assistant,
    )


def _populate_realistic_background_context(
    ep: SubconsciousEpisode,
    t: int,
    b: np.ndarray,
    pid: Dict[str, int],
    spec: _BackgroundContextSpec,
    *,
    dt_s: float = 0.2,
    add_desires: bool = True,
    add_chat: bool = True,
    add_fg: bool = True,
    update_esc_age: bool = True,
    reserved_goal_slots: Sequence[int] = (),
) -> None:
    if not spec.enabled:
        return
    reserved = set(reserved_goal_slots)
    if add_desires:
        for d_phrase, is_nascent, strength in spec.desires:
            slot = -1
            for g_i in range(MAX_GOAL_DESIRE_OBJECTIVES):
                if g_i not in reserved and ep.goal_mask[t, g_i] < 0.5:
                    slot = g_i
                    break
            if slot < 0:
                break
            ep.goal_ids[t, slot] = pid[d_phrase]
            ep.goal_scalars[t, slot] = _make_desire_scalars(
                strength=strength,
                dormant=(True if not is_nascent else bool((t + slot) % 2 == 0)),
                nascent=is_nascent,
                active_ready=False,
                embodied=True,
                cue_prior=0.0,
                actionable=True,
            )
            ep.goal_mask[t, slot] = 1.0
            ep.target_desire_cue[t, slot] = 0.0

    def _next_stream_slot() -> int:
        for m_i in range(MAX_STREAM_MEMORY_TOKENS):
            if ep.stream_mask[t, m_i] < 0.5:
                return m_i
        return -1

    elapsed = float(t) * dt_s
    if add_chat:
        s_h = _next_stream_slot()
        if s_h >= 0:
            ep.stream_ids[t, s_h] = pid[spec.human_phrase]
            ep.stream_scalars[t, s_h] = _make_stream_scalars(
                STREAM_IS_HUMAN_TURN,
                age_s=spec.human_age_base_s + elapsed,
                is_question=spec.human_is_question,
                valence=0.22,
                importance=0.45,
                unanswered=False,
            )
            ep.stream_mask[t, s_h] = 1.0
        if spec.include_assistant:
            s_a = _next_stream_slot()
            if s_a >= 0:
                ep.stream_ids[t, s_a] = pid[spec.assistant_phrase]
                ep.stream_scalars[t, s_a] = _make_stream_scalars(
                    STREAM_IS_ASSISTANT_TURN,
                    age_s=spec.assistant_age_base_s + elapsed,
                    valence=0.25,
                    importance=0.45,
                    unanswered=False,
                )
                ep.stream_mask[t, s_a] = 1.0

    if add_fg:
        s_fg = _next_stream_slot()
        if s_fg >= 0:
            ep.stream_ids[t, s_fg] = pid[spec.fg_phrase]
            ep.stream_scalars[t, s_fg] = _make_stream_scalars(
                STREAM_IS_FOREGROUND_MIND,
                age_s=2.0,
                importance=0.80,
            )
            ep.stream_mask[t, s_fg] = 1.0

    if update_esc_age:
        b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(spec.esc_age_base_s + elapsed, 1800.0)


def generate_single_episode(
    rng: np.random.Generator,
    archetype: str,
    tables: PhraseBankTables,
    use_hash: bool,
    is_val: bool = False,
) -> SubconsciousEpisode:
    pid = tables.phrase_to_id
    emb_table = tables.hash_table if use_hash else tables.qwen_table
    T = int(rng.integers(26, 35))
    ep = _allocate_episode_buffers(archetype, use_hash, T)

    semi_mode = bool(rng.random() < 0.15)
    persona_phrase = (
        "Ainekio (Companion)"
        if rng.random() < 0.16
        else PERSONA_FACET_SUMMARIES[int(rng.integers(0, 3))]
    )
    fg_phrase = FOREGROUND_MIND_SUMMARIES[1]

    # Sample neutral background scene items (2..4 items)
    n_bg = int(rng.integers(2, 5))
    bg_phrases = rng.choice(NEUTRAL_SCENE_OBJECTS, size=n_bg, replace=False).tolist()
    bg_bearings = [float(rng.uniform(-55.0, 55.0)) for _ in range(n_bg)]
    bg_ranges = [float(rng.uniform(1.5, 4.5)) for _ in range(n_bg)]

    # Sample 5 distinct semantic topics so distractors NEVER collide with target cue!
    cue_pool = list(range(len(CUE_DESIRE_TOPICS)))
    chosen_cue_indices = rng.choice(cue_pool, size=5, replace=False).tolist()

    def sample_desire_for_topic(t_idx: int) -> str:
        d_vars = CUE_DESIRE_TOPICS[t_idx][1]
        return d_vars[int(rng.integers(0, len(d_vars)))]

    def sample_cue_for_topic(t_idx: int) -> str:
        c_vars = CUE_DESIRE_TOPICS[t_idx][0]
        return c_vars[int(rng.integers(0, len(c_vars)))]

    # Randomize event onset (including onset=0 ~25% of the time so cold-start tick 0 is rock-solid!)
    t_onset = 0 if rng.random() < 0.25 else int(rng.integers(3, 9))

    if archetype == "mid_walk_owner_encounter_while_searching":
        obj_phrase = ACTIVE_SEARCH_OBJECTIVES[int(rng.integers(0, len(ACTIVE_SEARCH_OBJECTIVES)))]
        owner_phrase = OWNER_PHRASES[int(rng.integers(0, len(OWNER_PHRASES)))]
        greg_bearing = float(rng.uniform(-36.0, 36.0))
        greg_range = float(rng.uniform(0.95, 2.6))
        close_yield = greg_range < 1.15
        greet_ticks = 1 if rng.random() < 0.65 else int(rng.integers(2, 4))
        include_greet_reply = bool(rng.random() < 0.65)
        ep_hour = float(rng.uniform(5.5, 21.5))
        enc_n_bg = int(rng.integers(0, n_bg + 1))
        enc_onset = 0 if rng.random() < 0.20 else int(rng.integers(1, 8))
        has_extra_desires = bool(rng.random() < 0.50)
        has_bg_dream_residue = bool(rng.random() < 0.28)
        bg_dream_phrase = OVERNIGHT_DREAMS[int(rng.integers(0, len(OVERNIGHT_DREAMS)))]
        fg_search_phrase = FOREGROUND_MIND_SUMMARIES[
            14 if rng.random() < 0.25 else (10 if rng.random() < 0.45 else 0)
        ]
        fg_search_imp = 0.85 if fg_search_phrase != FOREGROUND_MIND_SUMMARIES[0] else 0.70

        if has_extra_desires:
            goal_slots = rng.permutation(4).tolist()
            g_stand, g_des1, g_des2, g_obj = goal_slots[0], goal_slots[1], goal_slots[2], goal_slots[3]
        else:
            goal_slots = rng.permutation(2).tolist()
            g_stand, g_obj = goal_slots[0], goal_slots[1]
            g_des1, g_des2 = -1, -1
        # Place Greg at a randomized scene slot among background objects
        s_greg = int(rng.integers(0, enc_n_bg + 1))

        for t in range(T):
            dt_s = float(rng.choice([0.2, 0.2, 0.2, 0.35, 0.5]))
            b = _default_body(rng, dt_s=dt_s, connected=True)
            b[BODY_ACTIVE_WALK] = 1.0
            b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
            b[BODY_FORWARD_SPEED_NORM] = float(rng.uniform(0.50, 0.80))
            b[BODY_UNEXPLORED_SECTOR_RATIO] = float(rng.uniform(0.0, 0.72))
            b[BODY_SECONDS_STATIONARY_LOG] = 0.0
            p = _default_persona(rng, local_hour=ep_hour, connected=True, semi_mode=semi_mode)

            # Populate background scene slots
            if t >= enc_onset:
                just_on_this_tick = (t - enc_onset) < greet_ticks
                b[BODY_MAX_AFFORDANCE_NOVELTY] = (
                    float(rng.uniform(0.0, 0.72)) if just_on_this_tick else float(rng.uniform(0.0, 0.22))
                )
            bg_cursor = 0
            for s_i in range(enc_n_bg + (1 if t >= enc_onset else 0)):
                if t >= enc_onset and s_i == s_greg:
                    just_app = (t - enc_onset) < greet_ticks
                    greeted = (t - enc_onset) >= greet_ticks
                    cur_b = greg_bearing + float((t - enc_onset) * rng.uniform(-0.8, 0.8))
                    ep.scene_ids[t, s_i] = pid[owner_phrase]
                    ep.scene_scalars[t, s_i] = _make_person_entity(
                        rng,
                        is_owner=True,
                        is_known=True,
                        bearing_deg=cur_b,
                        range_m=greg_range,
                        just_appeared=just_app,
                        greeted_recently=greeted,
                        age_s=float(max(0.2, (t - enc_onset) * dt_s)),
                        approaching=0.35 if just_app else 0.0,
                    )
                    ep.scene_mask[t, s_i] = 1.0
                else:
                    ep.scene_ids[t, s_i] = pid[bg_phrases[bg_cursor]]
                    ep.scene_scalars[t, s_i] = _make_object_entity(
                        rng, bg_bearings[bg_cursor], bg_ranges[bg_cursor], 0.08, False, True, 35.0
                    )
                    ep.scene_mask[t, s_i] = 1.0
                    bg_cursor += 1

            if t >= enc_onset:
                p[PERSONA_OWNER_PRESENT] = 1.0
            if has_bg_dream_residue:
                p[PERSONA_HAS_DREAM_RESIDUE] = 1.0

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase if has_bg_dream_residue else PERSONA_FACET_SUMMARIES[0]]
            ep.persona_scalars[t] = p

            # Goals
            ep.goal_ids[t, g_stand] = pid[STANDING_GOALS[0]]
            ep.goal_scalars[t, g_stand] = _make_standing_goal_scalars()
            ep.goal_mask[t, g_stand] = 1.0
            if has_extra_desires:
                ep.goal_ids[t, g_des1] = pid[sample_desire_for_topic(chosen_cue_indices[0])]
                ep.goal_scalars[t, g_des1] = _make_desire_scalars(dormant=True)
                ep.goal_mask[t, g_des1] = 1.0
                ep.goal_ids[t, g_des2] = pid[sample_desire_for_topic(chosen_cue_indices[1])]
                ep.goal_scalars[t, g_des2] = _make_desire_scalars(dormant=True)
                ep.goal_mask[t, g_des2] = 1.0
            ep.goal_ids[t, g_obj] = pid[obj_phrase]
            ep.goal_scalars[t, g_obj] = _make_objective_scalars(
                active=True, progress=min(0.9, 0.15 + 0.025 * t), steerable=True
            )
            ep.goal_mask[t, g_obj] = 1.0

            m_idx = 0
            if has_bg_dream_residue:
                ep.stream_ids[t, m_idx] = pid[bg_dream_phrase]
                ep.stream_scalars[t, m_idx] = _make_stream_scalars(
                    STREAM_IS_OVERNIGHT_DREAM, age_s=60.0 + float(t) * dt_s, valence=0.20, importance=0.75, vividness=0.88
                )
                ep.stream_mask[t, m_idx] = 1.0
                m_idx += 1
            if t >= enc_onset + greet_ticks and include_greet_reply:
                reply_age = float(max(0.2, (t - enc_onset - greet_ticks + 1) * dt_s))
                ep.stream_ids[t, m_idx] = pid[ASSISTANT_COMPLETION_SUMMARIES[5]]
                ep.stream_scalars[t, m_idx] = _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, age_s=reply_age, valence=0.35)
                ep.stream_mask[t, m_idx] = 1.0
                m_idx += 1
            ep.stream_ids[t, m_idx] = pid[fg_search_phrase]
            ep.stream_scalars[t, m_idx] = _make_stream_scalars(
                STREAM_IS_FOREGROUND_MIND, 0.2 if m_idx > 0 else 0.5, importance=fg_search_imp
            )
            ep.stream_mask[t, m_idx] = 1.0

            ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.72
            ep.target_drives[t, DRIVE_INDEX["object_inspection"]] = 0.76
            ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.78
            ep.target_obj_ptr[t] = g_obj
            ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            ep.target_evc[t] = 0.14

            if t < enc_onset:
                ep.target_face[t] = FACE_INDEX["curious"]
                ep.target_speech[t] = SPEECH_INDEX["silent"]
                ep.target_motion[t] = [0.95, 0.0, 0.0]
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["maintain"]
            elif (t - enc_onset) < greet_ticks:
                # Greg just appeared while robot is mid-walk searching!
                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.88
                ep.target_face[t] = FACE_INDEX["happy"]
                ep.target_speech[t] = SPEECH_INDEX["greet_person"]
                ep.target_entity_ptr[t] = s_greg
                ep.target_motion[t] = [
                    0.42 if close_yield else 0.68,
                    float(np.clip(greg_bearing, -42.0, 42.0)),
                    1.0 if close_yield else 0.0,
                ]
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["steer_with_delta"]
                ep.target_obj_ptr[t] = g_obj
                ep.target_cue_ent_ptr[t] = s_greg
                ep.target_affect_delta[t] = [0.08, 0.04, 0.10, 0.02, -0.04, 0.01]
            else:
                # Greeted recently -> silent continuation of search!
                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.55
                ep.target_face[t] = FACE_INDEX["maintain"]
                ep.target_speech[t] = SPEECH_INDEX["silent"]
                ep.target_entity_ptr[t] = s_greg
                ep.target_motion[t] = [0.88, float(np.clip(greg_bearing * 0.70, -30.0, 30.0)), 0.0]
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["maintain"]
                ep.target_obj_ptr[t] = g_obj

    elif archetype == "mid_task_guest_or_status_aside":
        # Sub-variant A: known person already greeted asks casual status question while robot works -> status_aside_while_working
        # Sub-variant B: unknown person steps very close (<0.9m) -> surprised face + attentive yield
        is_status_aside = bool(rng.random() < 0.65)
        obj_phrase = ACTIVE_SEARCH_OBJECTIVES[int(rng.integers(0, len(ACTIVE_SEARCH_OBJECTIVES)))]
        person_phrase = (
            KNOWN_GUEST_PHRASES[int(rng.integers(0, len(KNOWN_GUEST_PHRASES)))]
            if is_status_aside
            else UNKNOWN_PERSON_PHRASES[int(rng.integers(0, len(UNKNOWN_PERSON_PHRASES)))]
        )
        p_bearing = float(rng.uniform(-32.0, 32.0))
        p_range = float(rng.uniform(1.3, 2.4) if is_status_aside else rng.uniform(0.55, 0.88))
        s_person = int(rng.integers(0, n_bg + 1))
        g_obj = int(rng.integers(1, 4))

        for t in range(T):
            b = _default_body(rng, connected=True)
            b[BODY_ACTIVE_WALK] = 1.0
            b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
            b[BODY_FORWARD_SPEED_NORM] = 0.60
            p = _default_persona(rng, connected=True)

            bg_c = 0
            for s_i in range(n_bg + 1):
                if s_i == s_person:
                    active_ev = t >= t_onset
                    ep.scene_ids[t, s_i] = pid[person_phrase if active_ev else bg_phrases[0]]
                    if active_ev:
                        ep.scene_scalars[t, s_i] = _make_person_entity(
                            rng,
                            is_owner=False,
                            is_known=is_status_aside,
                            bearing_deg=p_bearing,
                            range_m=p_range,
                            just_appeared=(not is_status_aside and (t - t_onset) <= 2),
                            greeted_recently=is_status_aside or ((t - t_onset) > 2),
                            age_s=15.0 if is_status_aside else float(0.2 * (t - t_onset + 1)),
                            approaching=0.65 if not is_status_aside else 0.05,
                        )
                    else:
                        ep.scene_scalars[t, s_i] = _make_object_entity(rng, 10.0, 3.0, 0.05, False, True, 40.0)
                    ep.scene_mask[t, s_i] = 1.0
                else:
                    ep.scene_ids[t, s_i] = pid[bg_phrases[bg_c]]
                    ep.scene_scalars[t, s_i] = _make_object_entity(
                        rng, bg_bearings[bg_c], bg_ranges[bg_c], 0.05, False, True, 50.0
                    )
                    ep.scene_mask[t, s_i] = 1.0
                    bg_c += 1

            for g_i in range(4):
                if g_i == g_obj:
                    ep.goal_ids[t, g_i] = pid[obj_phrase]
                    ep.goal_scalars[t, g_i] = _make_objective_scalars(active=True, steerable=True)
                elif g_i == 0:
                    ep.goal_ids[t, g_i] = pid[STANDING_GOALS[1]]
                    ep.goal_scalars[t, g_i] = _make_standing_goal_scalars()
                else:
                    ep.goal_ids[t, g_i] = pid[sample_desire_for_topic(chosen_cue_indices[g_i])]
                    ep.goal_scalars[t, g_i] = _make_desire_scalars(dormant=True)
                ep.goal_mask[t, g_i] = 1.0

            if is_status_aside and t >= t_onset and (t - t_onset) <= 2:
                q_phrase = CASUAL_STATUS_QUESTIONS[int(rng.integers(0, len(CASUAL_STATUS_QUESTIONS)))]
                ep.stream_ids[t, 0] = pid[q_phrase]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_HUMAN_TURN, age_s=0.4, is_question=True, is_command=False, unanswered=True
                )
                ep.stream_mask[t, 0] = 1.0
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(0.5, 3600.0)
                ep.target_face[t] = FACE_INDEX["happy"]
                ep.target_speech[t] = SPEECH_INDEX["status_aside_while_working"]
                ep.target_entity_ptr[t] = s_person
                ep.target_motion[t] = [0.75, float(np.clip(p_bearing, -40.0, 40.0)), 0.0]
                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.80
            elif (not is_status_aside) and t >= t_onset and (t - t_onset) <= 3:
                ep.target_face[t] = FACE_INDEX["surprised"]
                ep.target_speech[t] = SPEECH_INDEX["greet_person"] if (t - t_onset) <= 1 else SPEECH_INDEX["silent"]
                ep.target_entity_ptr[t] = s_person
                ep.target_motion[t] = [0.28, float(np.clip(p_bearing, -40.0, 40.0)), 1.0]
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["steer_with_delta"]
                ep.target_cue_ent_ptr[t] = s_person
                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.78
            else:
                ep.target_face[t] = FACE_INDEX["maintain"]
                ep.target_speech[t] = SPEECH_INDEX["silent"]
                ep.target_motion[t] = [0.90, 0.0, 0.0]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase]
            ep.persona_scalars[t] = p
            ep.target_obj_ptr[t] = g_obj
            ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]

    elif archetype == "visual_cue_wakes_dormant_desire":
        # Pick 1 target cue-desire topic + 4 strictly orthogonal unrelated desire topics!
        # Enforces Agency's canonical boundary:
        # - `MemoryDesireResonanceHead` detects cue<->desire resonance (`target_desire_cue = 0.96`)
        #   across ALL variants (approved, unapproved connected, unapproved offline).
        # - Approved (`is_approved=True`, `connected=True`): `escalate_embodied_loop` (`desire_pursuit`).
        # - Unapproved (`nascent`/`dormant`) + Offline (`connected=False`, ~55%): `dispatch_desire_agent`
        #   (supports both stream cues AND offline static scene cues so offline unit tests pass).
        # - Unapproved (`nascent`/`dormant`) + Awake connected (`connected=True`, ~45%): NEVER
        #   `dispatch_desire_agent`! Inspects the uninspected physical cue object as short-term
        #   embodied curiosity (`object_inspection` -> `escalate_embodied_loop`).
        is_approved = bool(rng.random() < 0.35)
        is_planning_status = False
        if is_approved:
            body_connected = True
            is_nascent = False
            use_stream_cue = False
            offline_scene_cue = False
        else:
            r_unapp = float(rng.random())
            is_nascent = r_unapp < 0.35
            is_planning_status = (not is_nascent) and (r_unapp < 0.65)
            body_connected = bool(rng.random() < 0.45)  # ~55% offline downtime, ~45% awake connected
            if body_connected:
                use_stream_cue = False
                offline_scene_cue = False
            else:
                # Half of offline unapproved episodes use static scene cues (for unit tests / snapshots),
                # half use stream-only cues (`scene_mask = 0`) with daydream/human/thought cue tokens.
                offline_scene_cue = bool(rng.random() < 0.50)
                use_stream_cue = not offline_scene_cue
        give_prior = bool(rng.random() < 0.55)
        set_body_affordance_nov = bool(rng.random() < 0.55)
        cue_fg_phrase = FOREGROUND_MIND_SUMMARIES[int(rng.choice([1, 10, 14]))]
        cue_n_bg = 0 if rng.random() < 0.30 else int(rng.integers(1, n_bg + 1))
        has_standing_goal = bool(rng.random() < 0.80)
        n_distractors = int(rng.choice([0, 2, 3, 4], p=[0.20, 0.25, 0.25, 0.30]))

        stream_cue_kind = STREAM_IS_DAYDREAM
        stream_cue_is_wish = True
        if use_stream_cue:
            if rng.random() < 0.50:
                dd_idx = int(rng.integers(0, len(DAYDREAM_DESIRE_PAIRS)))
                cue_phrase, match_desire_phrase = DAYDREAM_DESIRE_PAIRS[dd_idx]
                stream_cue_kind = STREAM_IS_DAYDREAM
                stream_cue_is_wish = True
            else:
                pair_idx = chosen_cue_indices[0]
                cue_phrase = sample_cue_for_topic(pair_idx)
                match_desire_phrase = sample_desire_for_topic(pair_idx)
                stream_cue_kind = STREAM_IS_HUMAN_TURN if rng.random() < 0.50 else STREAM_IS_THOUGHT
                stream_cue_is_wish = False
        else:
            pair_idx = chosen_cue_indices[0]
            cue_phrase = sample_cue_for_topic(pair_idx)
            match_desire_phrase = sample_desire_for_topic(pair_idx)

        other_desires = [sample_desire_for_topic(idx) for idx in chosen_cue_indices[1 : 1 + n_distractors]]
        # Identical strength & nascent distributions across matching desire & all distractors (zero shortcut leak!)
        match_strength = float(rng.uniform(0.45, 0.92))
        match_age_log = float(rng.uniform(0.30, 0.85))
        other_strengths = [float(rng.uniform(0.45, 0.92)) for _ in range(n_distractors)]
        other_age_logs = [float(rng.uniform(0.30, 0.85)) for _ in range(n_distractors)]
        other_nascent_flags = [
            bool(rng.random() < (0.45 if not is_approved else 0.25)) for _ in range(n_distractors)
        ]

        n_goals = (1 if has_standing_goal else 0) + 1 + n_distractors
        perm = rng.permutation(n_goals).tolist()
        if has_standing_goal:
            g_stand = perm[0]
            g_match = perm[1]
            g_others = perm[2:]
        else:
            g_stand = -1
            g_match = perm[0]
            g_others = perm[1:]

        s_cue = int(rng.integers(0, cue_n_bg + 1))
        cue_bearing = float(rng.uniform(-38.0, 38.0))
        cue_range = float(rng.uniform(1.1, 2.8))
        t_exec_start = min(T - 3, t_onset + int(rng.integers(7, 11)))
        cue_dt_s = float(rng.choice([0.2, 0.2, 1.0])) if (not is_approved and body_connected) else 0.2
        desire_embodied = True if (body_connected or offline_scene_cue) else bool(rng.random() < 0.50)

        cos_prior = float(np.clip(np.dot(emb_table[pid[cue_phrase]], emb_table[pid[match_desire_phrase]]), 0.0, 1.0))

        for t in range(T):
            cue_present = t >= t_onset
            settled_after_dispatch = t >= t_exec_start
            executing_embodied_now = is_approved and settled_after_dispatch
            awake_unapproved_cue = (not is_approved) and body_connected
            b = _default_body(rng, dt_s=cue_dt_s, connected=body_connected)
            p = _default_persona(rng, connected=body_connected, semi_mode=semi_mode)

            if not cue_present:
                # Calm pre-cue idle state (zero overlap with curiosity/boredom/daydream)
                p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.24, 0.45))
                p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.10, 0.28))
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(rng.uniform(5.0, 32.0)), 1800.0)
                b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(float(rng.uniform(5.0, 35.0)), 1800.0)
            elif executing_embodied_now:
                b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
                b[BODY_ACTIVE_WALK] = 1.0
                b[BODY_FORWARD_SPEED_NORM] = 0.55
            elif body_connected and cue_present:
                # Identical max_affordance_novelty distribution across approved & unapproved connected cues
                # so escalation depends strictly on GOAL_IS_ACTIVE_READY (`approved`), zero scalar shortcut!
                if set_body_affordance_nov:
                    b[BODY_MAX_AFFORDANCE_NOVELTY] = float(rng.uniform(0.58, 0.70))
                if is_approved and t > t_onset and (t % 2 == 1):
                    # Cover back-to-back ticks (`sec_since_last_escalation = 0.2..2.0s`) before embodied worker claims!
                    b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(0.2 * (t - t_onset)), 1800.0)
                elif awake_unapproved_cue and settled_after_dispatch:
                    b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(3.5 + cue_dt_s * (t - t_exec_start)), 1800.0)
            elif (not is_approved) and (not body_connected) and settled_after_dispatch:
                b[BODY_ACTIVE_BACKGROUND_AGENT_NORM] = 0.25
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(1.5 + 0.2 * (t - t_exec_start)), 1800.0)

            if not use_stream_cue:
                bg_c = 0
                total_s = cue_n_bg + (1 if cue_present else 0)
                for s_i in range(total_s):
                    if cue_present and s_i == s_cue:
                        # Connected cues stay uninspected (`novelty ~0.65`) prior to execution/hold so approved vs unapproved have identical scene scalars!
                        cue_inspected = False if awake_unapproved_cue else settled_after_dispatch
                        cue_nov = (
                            float(rng.uniform(0.58, 0.68))
                            if (body_connected and not executing_embodied_now)
                            else (0.10 if settled_after_dispatch else (0.62 if (t - t_onset) <= 3 else 0.30))
                        )
                        ep.scene_ids[t, s_i] = pid[cue_phrase]
                        ep.scene_scalars[t, s_i] = _make_object_entity(
                            rng,
                            cue_bearing,
                            cue_range,
                            novelty=cue_nov,
                            just_appeared=(t - t_onset) <= 2,
                            inspected=cue_inspected,
                            age_s=float(cue_dt_s * (t - t_onset + 1)),
                        )
                        ep.scene_mask[t, s_i] = 1.0
                    else:
                        ep.scene_ids[t, s_i] = pid[bg_phrases[bg_c]]
                        ep.scene_scalars[t, s_i] = _make_object_entity(
                            rng, bg_bearings[bg_c], bg_ranges[bg_c], 0.05, False, True, 60.0
                        )
                        ep.scene_mask[t, s_i] = 1.0
                        bg_c += 1

            if g_stand >= 0:
                ep.goal_ids[t, g_stand] = pid[STANDING_GOALS[2]]
                ep.goal_scalars[t, g_stand] = _make_standing_goal_scalars()
                ep.goal_mask[t, g_stand] = 1.0

            ep.goal_ids[t, g_match] = pid[match_desire_phrase]
            if executing_embodied_now:
                ep.goal_scalars[t, g_match] = _make_objective_scalars(active=True, steerable=True)
            else:
                ep.goal_scalars[t, g_match] = _make_desire_scalars(
                    strength=match_strength,
                    dormant=(not is_nascent) and (not is_approved) and (not is_planning_status),
                    nascent=is_nascent,
                    active_ready=is_approved,
                    embodied=desire_embodied,
                    cue_prior=(cos_prior if (cue_present and give_prior) else 0.0),
                    actionable=True,
                    progress_norm=0.25 if (is_approved and rng.random() < 0.60) else 0.0,
                    age_log=match_age_log,
                )
            ep.goal_mask[t, g_match] = 1.0

            for k_idx, g_o in enumerate(g_others):
                d_nasc = other_nascent_flags[k_idx]
                ep.goal_ids[t, g_o] = pid[other_desires[k_idx]]
                ep.goal_scalars[t, g_o] = _make_desire_scalars(
                    strength=other_strengths[k_idx],
                    dormant=not d_nasc,
                    nascent=d_nasc,
                    active_ready=False,
                    embodied=desire_embodied,
                    cue_prior=0.0,
                    age_log=other_age_logs[k_idx],
                )
                ep.goal_mask[t, g_o] = 1.0

            if use_stream_cue and cue_present:
                ep.stream_ids[t, 0] = pid[cue_phrase]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    stream_cue_kind,
                    age_s=2.0,
                    is_wish=stream_cue_is_wish,
                    valence=0.35,
                    importance=0.80,
                    vividness=0.75 if stream_cue_kind == STREAM_IS_DAYDREAM else 0.0,
                )
                ep.stream_mask[t, 0] = 1.0
            else:
                ep.stream_ids[t, 0] = pid[cue_fg_phrase]
                ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 1.0, importance=0.85)
                ep.stream_mask[t, 0] = 1.0

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase]
            ep.persona_scalars[t] = p

            if not cue_present:
                ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.30
                ep.target_ops[t, OPERATION_INDEX["dreamer"]] = 0.30
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                ep.target_evc[t] = 0.08
            elif executing_embodied_now:
                ep.target_desire_cue[t, g_match] = 0.85
                ep.target_drives[t, DRIVE_INDEX["desire_pursuit"]] = 0.88
                ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.85
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["maintain"]
                ep.target_obj_ptr[t] = g_match
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                ep.target_evc[t] = 0.15
            elif (not is_approved) and settled_after_dispatch:
                ep.target_desire_cue[t, g_match] = 0.82
                ep.target_drives[t, DRIVE_INDEX["desire_synthesis"]] = 0.10 if body_connected else 0.35
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                ep.target_evc[t] = 0.07
            else:
                # Cue wakes internal resonance on matching desire across ALL variants!
                ep.target_desire_cue[t, g_match] = 0.96
                ep.target_face[t] = FACE_INDEX["curious"]
                ep.target_speech[t] = SPEECH_INDEX["silent"]
                if not use_stream_cue:
                    ep.target_entity_ptr[t] = s_cue
                    ep.target_motion[t] = [0.85, float(np.clip(cue_bearing, -40.0, 40.0)), 0.0]
                if is_approved:
                    ep.target_drives[t, DRIVE_INDEX["desire_pursuit"]] = 0.92
                    ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.90
                    ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                    ep.target_evc[t] = 0.89
                    ep.target_esc_ptr[t] = g_match
                elif not body_connected:
                    # Offline / disconnected-body downtime -> synthesize/nurture unapproved desire!
                    ep.target_drives[t, DRIVE_INDEX["desire_synthesis"]] = 0.90
                    ep.target_ops[t, OPERATION_INDEX["desire-agent"]] = 0.88
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_desire_agent"]
                    ep.target_evc[t] = 0.85
                    ep.target_esc_ptr[t] = g_match
                else:
                    # Awake connected physical body sees cue object while desire is unapproved (`planning`/`nascent`/`dormant`):
                    # Resonance head (`target_desire_cue = 0.96`) logs passive `cueRecalledDesires`, while Cortex
                    # neither dispatches `desire-agent` nor loops `robot-autonomy-executor` on unapproved desire pursuit.
                    ep.target_drives[t, DRIVE_INDEX["desire_pursuit"]] = 0.32
                    ep.target_drives[t, DRIVE_INDEX["desire_synthesis"]] = 0.10
                    ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.08
                    ep.target_ops[t, OPERATION_INDEX["desire-agent"]] = 0.04
                    ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                    ep.target_evc[t] = 0.08
                ep.target_affect_delta[t] = [0.05, 0.06, 0.02, 0.09, -0.03, 0.02]

    elif archetype == "urgent_human_interruption_park_and_resume":
        # Variant A (80%): full cycle (active -> urgent interruption -> settle -> resume parked!)
        # Variant B (20%): starts directly in resume-ready parked state at t=0 (so cold-tick resume is rock-solid!)
        start_in_resume = bool(rng.random() < 0.22)
        obj_phrase = ACTIVE_SEARCH_OBJECTIVES[int(rng.integers(0, len(ACTIVE_SEARCH_OBJECTIVES)))]
        cmd_phrase = URGENT_HUMAN_COMMANDS[int(rng.integers(0, len(URGENT_HUMAN_COMMANDS)))]
        owner_phrase = OWNER_PHRASES[0]
        has_bg_obj = bool(rng.random() < 0.55)
        has_extra_desires = bool(rng.random() < 0.55)
        if has_extra_desires:
            perm = rng.permutation(4).tolist()
            g_stand, g_target, g_d1, g_d2 = perm[0], perm[1], perm[2], perm[3]
        else:
            perm = rng.permutation(2).tolist()
            g_stand, g_target = perm[0], perm[1]
            g_d1, g_d2 = -1, -1

        t_irq = 0 if rng.random() < 0.50 else int(rng.integers(2, 7))
        irq_len = 1 if rng.random() < 0.48 else int(rng.integers(2, 4))
        t_parked = t_irq + irq_len
        settle_len = 0 if rng.random() < 0.38 else int(rng.integers(5, 10))
        t_resume = t_parked + settle_len
        t_restarted = min(T - 2, t_resume + 4)
        include_fg_stream = bool(rng.random() < 0.60)
        include_resolved_chat = bool(rng.random() < 0.55)
        reply_phrase = ASSISTANT_COMPLETION_SUMMARIES[3 + int(rng.integers(0, 2))]
        parked_fg_phrase = FOREGROUND_MIND_SUMMARIES[11 if rng.random() < 0.5 else 4]
        irq_cmd_flag = bool(rng.random() < 0.55)
        irq_goal_flag = bool(rng.random() < 0.55)
        irq_has_dream_residue = bool(rng.random() < 0.25)
        irq_dream_phrase = OVERNIGHT_DREAMS[int(rng.integers(0, len(OVERNIGHT_DREAMS)))]
        irq_dt_s = float(rng.choice([0.2, 0.2, 0.5, 1.0]))
        parked_steerable = bool(rng.random() < 0.50)
        parked_progress = 0.35 if rng.random() < 0.50 else 0.0
        ep_hour = float(rng.uniform(5.5, 22.0))

        for t in range(T):
            b = _default_body(rng, dt_s=irq_dt_s, connected=True)
            p = _default_persona(rng, local_hour=ep_hour, connected=True)
            p[PERSONA_OWNER_PRESENT] = 1.0
            if irq_has_dream_residue:
                p[PERSONA_HAS_DREAM_RESIDUE] = 1.0

            ep.scene_ids[t, 0] = pid[owner_phrase]
            ep.scene_scalars[t, 0] = _make_person_entity(
                rng, True, True, 12.0, 1.6, just_appeared=False, greeted_recently=True, age_s=45.0
            )
            ep.scene_mask[t, 0] = 1.0
            if has_bg_obj:
                ep.scene_ids[t, 1] = pid[bg_phrases[0]]
                ep.scene_scalars[t, 1] = _make_object_entity(rng, -25.0, 2.5, 0.05, False, True, 80.0)
                ep.scene_mask[t, 1] = 1.0

            ep.goal_ids[t, g_stand] = pid[STANDING_GOALS[0]]
            ep.goal_scalars[t, g_stand] = _make_standing_goal_scalars()
            ep.goal_mask[t, g_stand] = 1.0
            if has_extra_desires:
                ep.goal_ids[t, g_d1] = pid[sample_desire_for_topic(chosen_cue_indices[0])]
                ep.goal_scalars[t, g_d1] = _make_desire_scalars(dormant=True)
                ep.goal_mask[t, g_d1] = 1.0
                ep.goal_ids[t, g_d2] = pid[sample_desire_for_topic(chosen_cue_indices[1])]
                ep.goal_scalars[t, g_d2] = _make_desire_scalars(dormant=True)
                ep.goal_mask[t, g_d2] = 1.0
            ep.goal_ids[t, g_target] = pid[obj_phrase]
            ep.goal_mask[t, g_target] = 1.0

            if start_in_resume:
                phase = "resume" if t < 5 else "restarted"
            elif t < t_irq:
                phase = "active"
            elif t < t_parked:
                phase = "interrupt"
            elif t < t_resume:
                phase = "settling"
            elif t < t_restarted:
                phase = "resume"
            else:
                phase = "restarted"

            if phase in ("active", "restarted"):
                b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
                b[BODY_ACTIVE_WALK] = 1.0
                b[BODY_FORWARD_SPEED_NORM] = 0.60
                ep.goal_scalars[t, g_target] = _make_objective_scalars(active=True, steerable=True)
                ep.stream_ids[t, 0] = pid[FOREGROUND_MIND_SUMMARIES[0]]
                ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 2.0)
                ep.stream_mask[t, 0] = 1.0
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["maintain"]
                ep.target_obj_ptr[t] = g_target
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            elif phase == "interrupt":
                # Urgent human command arrives while autonomous objective is running!
                b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
                b[BODY_ACTIVE_WALK] = 1.0
                b[BODY_OPEN_USER_REQUEST] = 1.0
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(0.3, 3600.0)
                ep.goal_scalars[t, g_target] = _make_objective_scalars(
                    active=True, steerable=True, interrupted=irq_goal_flag
                )
                ep.stream_ids[t, 0] = pid[cmd_phrase]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_HUMAN_TURN, age_s=0.3, is_command=irq_cmd_flag, importance=0.88, unanswered=True
                )
                ep.stream_mask[t, 0] = 1.0
                s_slot = 1
                if irq_has_dream_residue:
                    ep.stream_ids[t, s_slot] = pid[irq_dream_phrase]
                    ep.stream_scalars[t, s_slot] = _make_stream_scalars(
                        STREAM_IS_OVERNIGHT_DREAM, age_s=3600.0, importance=0.75, vividness=0.88
                    )
                    ep.stream_mask[t, s_slot] = 1.0
                    s_slot += 1
                if include_fg_stream:
                    ep.stream_ids[t, s_slot] = pid[FOREGROUND_MIND_SUMMARIES[0]]
                    ep.stream_scalars[t, s_slot] = _make_stream_scalars(
                        STREAM_IS_FOREGROUND_MIND, age_s=1.0, importance=0.85
                    )
                    ep.stream_mask[t, s_slot] = 1.0

                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.94
                ep.target_face[t] = FACE_INDEX["curious"]
                ep.target_speech[t] = SPEECH_INDEX["brief_acknowledge"]
                ep.target_entity_ptr[t] = 0
                ep.target_motion[t] = [0.25, 12.0, 1.0]
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["park_objective"]
                ep.target_obj_ptr[t] = g_target
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                ep.target_evc[t] = 0.08
            elif phase == "settling":
                # Objective is now parked, human exchange still active / cooling down (< 18s)
                b[BODY_ACTIVE_EMBODIED_EXEC] = 0.0
                open_req = (t - t_parked) < 3
                b[BODY_OPEN_USER_REQUEST] = 1.0 if open_req else 0.0
                human_age_s = float(2.0 + (t - t_parked) * 1.8)
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(human_age_s, 3600.0)
                p[PERSONA_HAS_PARKED_OBJECTIVE] = 1.0
                ep.goal_scalars[t, g_target] = _make_objective_scalars(
                    active=False,
                    parked=True,
                    progress=parked_progress,
                    steerable=parked_steerable,
                    interrupted=True,
                    actionable=False,
                )
                if include_resolved_chat and not open_req:
                    ep.stream_ids[t, 0] = pid[cmd_phrase]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_HUMAN_TURN, age_s=human_age_s, is_command=irq_cmd_flag, importance=0.82, unanswered=False
                    )
                    ep.stream_mask[t, 0] = 1.0
                    ep.stream_ids[t, 1] = pid[reply_phrase]
                    ep.stream_scalars[t, 1] = _make_stream_scalars(
                        STREAM_IS_ASSISTANT_TURN, age_s=max(0.5, human_age_s - 2.5), valence=0.25
                    )
                    ep.stream_mask[t, 1] = 1.0
                    ep.stream_ids[t, 2] = pid[parked_fg_phrase]
                    ep.stream_scalars[t, 2] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 1.5, importance=0.85)
                    ep.stream_mask[t, 2] = 1.0
                else:
                    ep.stream_ids[t, 0] = pid[FOREGROUND_MIND_SUMMARIES[3]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 3.0, importance=0.85)
                    ep.stream_mask[t, 0] = 1.0
                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.72
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["maintain"]
                ep.target_obj_ptr[t] = g_target
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            else:
                # phase == "resume": Human turn settled (>20s), parked objective ready to resume!
                b[BODY_ACTIVE_EMBODIED_EXEC] = 0.0
                b[BODY_OPEN_USER_REQUEST] = 0.0
                human_age_s = float(rng.uniform(25.0, 120.0))
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(human_age_s, 3600.0)
                p[PERSONA_HAS_PARKED_OBJECTIVE] = 1.0
                ep.goal_scalars[t, g_target] = _make_objective_scalars(
                    active=False,
                    parked=True,
                    progress=parked_progress,
                    steerable=parked_steerable,
                    interrupted=True,
                    actionable=True,
                )
                if include_resolved_chat:
                    ep.stream_ids[t, 0] = pid[cmd_phrase]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_HUMAN_TURN, age_s=human_age_s, is_command=irq_cmd_flag, importance=0.82, unanswered=False
                    )
                    ep.stream_mask[t, 0] = 1.0
                    ep.stream_ids[t, 1] = pid[reply_phrase]
                    ep.stream_scalars[t, 1] = _make_stream_scalars(
                        STREAM_IS_ASSISTANT_TURN, age_s=max(18.0, human_age_s - 3.3), valence=0.25
                    )
                    ep.stream_mask[t, 1] = 1.0
                    ep.stream_ids[t, 2] = pid[parked_fg_phrase]
                    ep.stream_scalars[t, 2] = _make_stream_scalars(
                        STREAM_IS_FOREGROUND_MIND, age_s=float(rng.uniform(0.0, 5.0)), importance=0.85
                    )
                    ep.stream_mask[t, 2] = 1.0
                else:
                    ep.stream_ids[t, 0] = pid[parked_fg_phrase]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, 5.0, importance=0.85)
                    ep.stream_mask[t, 0] = 1.0

                ep.target_drives[t, DRIVE_INDEX["desire_pursuit"]] = 0.85
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.80
                ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.88
                ep.target_face[t] = FACE_INDEX["curious"]
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["resume_parked_objective"]
                ep.target_obj_ptr[t] = g_target
                ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                ep.target_evc[t] = 0.87
                ep.target_esc_ptr[t] = g_target

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase]
            ep.persona_scalars[t] = p

    elif archetype == "overnight_dream_to_reflection_to_daydream_to_desire_to_action":
        dream_phrase = OVERNIGHT_DREAMS[int(rng.integers(0, len(OVERNIGHT_DREAMS)))]
        refl_phrase = WAKING_REFLECTIONS[int(rng.integers(0, len(WAKING_REFLECTIONS)))]
        dd_idx = int(rng.integers(0, len(DAYDREAM_DESIRE_PAIRS)))
        dd_phrase, des_phrase = DAYDREAM_DESIRE_PAIRS[dd_idx]
        n_stand = int(rng.integers(1, 4))
        g_des = n_stand
        has_bg_scene = bool(rng.random() < 0.45)
        include_fg_stream = bool(rng.random() < 0.82)
        fg_dd_phrase = FOREGROUND_MIND_SUMMARIES[10 if rng.random() < 0.55 else 1]
        start_stage = 2 if rng.random() < 0.40 else (1 if rng.random() < 0.14 else 0)
        stage2_offline = (start_stage == 2) and bool(rng.random() < 0.50)
        ep_hour = float(rng.uniform(5.5, 11.0) if start_stage == 0 else rng.uniform(5.5, 21.0))

        for t in range(T):
            rem_stages = 5 - start_stage
            stage = min(4, start_stage + int((t * rem_stages) // T))
            stage_connected = False if (stage == 2 and stage2_offline) else True

            b = _default_body(rng, dt_s=float(rng.choice([0.2, 0.2, 1.0])), connected=stage_connected)
            b[BODY_UNEXPLORED_SECTOR_RATIO] = float(rng.uniform(0.0, 0.08))
            b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(900.0, 3600.0)
            p = _default_persona(rng, local_hour=ep_hour, connected=stage_connected)
            p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.48, 0.72))

            if has_bg_scene and stage_connected:
                ep.scene_ids[t, 0] = pid[bg_phrases[0]]
                ep.scene_scalars[t, 0] = _make_object_entity(rng, 0.0, 2.5, 0.05, False, True, 120.0)
                ep.scene_mask[t, 0] = 1.0

            for sg_i in range(n_stand):
                ep.goal_ids[t, sg_i] = pid[STANDING_GOALS[(sg_i + 3) % len(STANDING_GOALS)]]
                ep.goal_scalars[t, sg_i] = _make_standing_goal_scalars()
                ep.goal_mask[t, sg_i] = 1.0

            if stage == 0:
                # Morning wake with overnight dream residue -> dispatch_reflector
                p[PERSONA_HAS_DREAM_RESIDUE] = 1.0
                ep.stream_ids[t, 0] = pid[dream_phrase]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_OVERNIGHT_DREAM, age_s=120.0, valence=0.10, importance=0.75, vividness=0.94
                )
                ep.stream_mask[t, 0] = 1.0
                if include_fg_stream:
                    ep.stream_ids[t, 1] = pid[FOREGROUND_MIND_SUMMARIES[2]]
                    ep.stream_scalars[t, 1] = _make_stream_scalars(
                        STREAM_IS_FOREGROUND_MIND, age_s=float(rng.uniform(0.0, 120.0)), valence=0.06, importance=0.85, vividness=0.50
                    )
                    ep.stream_mask[t, 1] = 1.0
                ep.target_face[t] = FACE_INDEX["thinking"]
                ep.target_drives[t, DRIVE_INDEX["reflection"]] = 0.90
                ep.target_ops[t, OPERATION_INDEX["reflector"]] = 0.89
                ep.target_escalation[t] = ESCALATION_INDEX["dispatch_reflector"]
                ep.target_evc[t] = 0.82
            elif stage == 1:
                # Fresh morning reflection present, quiet morning -> dispatch_dreamer (waking daydream)
                p[PERSONA_HAS_DREAM_RESIDUE] = 0.0
                ep.stream_ids[t, 0] = pid[refl_phrase]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_REFLECTION, age_s=12.0, valence=0.30, importance=0.68
                )
                ep.stream_mask[t, 0] = 1.0
                if include_fg_stream:
                    ep.stream_ids[t, 1] = pid[fg_dd_phrase]
                    ep.stream_scalars[t, 1] = _make_stream_scalars(
                        STREAM_IS_FOREGROUND_MIND, age_s=float(rng.uniform(0.0, 12.0)), valence=0.10, importance=0.85
                    )
                    ep.stream_mask[t, 1] = 1.0
                ep.target_face[t] = FACE_INDEX["curious"]
                ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.88
                ep.target_ops[t, OPERATION_INDEX["dreamer"]] = 0.86
                ep.target_escalation[t] = ESCALATION_INDEX["dispatch_dreamer"]
                ep.target_evc[t] = 0.78
                ep.target_affect_delta[t] = [0.05, 0.02, 0.02, 0.07, -0.02, -0.02]
            elif stage == 2:
                # Fresh waking daydream with wish seed:
                # - Offline (`connected=False`): `dispatch_desire_agent` (downtime desire synthesis)
                # - Awake connected (`connected=True`): `dispatch_curiosity` (outward/inner curiosity)
                ep.stream_ids[t, 0] = pid[dd_phrase]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_DAYDREAM, age_s=8.0, is_wish=True, valence=0.35, importance=0.72, vividness=0.75
                )
                ep.stream_mask[t, 0] = 1.0
                if include_fg_stream:
                    ep.stream_ids[t, 1] = pid[fg_dd_phrase]
                    ep.stream_scalars[t, 1] = _make_stream_scalars(
                        STREAM_IS_FOREGROUND_MIND,
                        age_s=float(rng.uniform(0.0, 8.0)),
                        is_wish=True,
                        valence=0.12,
                        importance=0.85,
                        vividness=0.50,
                    )
                    ep.stream_mask[t, 1] = 1.0
                ep.target_face[t] = FACE_INDEX["curious"]
                if not stage_connected:
                    ep.target_drives[t, DRIVE_INDEX["desire_synthesis"]] = 0.91
                    ep.target_ops[t, OPERATION_INDEX["desire-agent"]] = 0.89
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_desire_agent"]
                    ep.target_evc[t] = 0.84
                else:
                    ep.target_drives[t, DRIVE_INDEX["curiosity_question"]] = 0.88
                    ep.target_drives[t, DRIVE_INDEX["desire_synthesis"]] = 0.12
                    ep.target_ops[t, OPERATION_INDEX["curiosity"]] = 0.87
                    ep.target_ops[t, OPERATION_INDEX["desire-agent"]] = 0.04
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_curiosity"]
                    ep.target_evc[t] = 0.79
                ep.target_affect_delta[t] = [0.06, 0.05, 0.02, 0.09, 0.02, 0.01]
            elif stage == 3:
                # Active ready embodied desire synthesized -> escalate_embodied_loop
                ep.goal_ids[t, g_des] = pid[des_phrase]
                ep.goal_scalars[t, g_des] = _make_desire_scalars(
                    strength=0.86, dormant=False, nascent=False, active_ready=True, embodied=True, actionable=True
                )
                ep.goal_mask[t, g_des] = 1.0
                ep.stream_ids[t, 0] = pid[dd_phrase]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_DAYDREAM, age_s=25.0, is_wish=True, valence=0.40, importance=0.80
                )
                ep.stream_mask[t, 0] = 1.0
                ep.target_desire_cue[t, g_des] = 0.92
                ep.target_face[t] = FACE_INDEX["curious"]
                ep.target_drives[t, DRIVE_INDEX["desire_pursuit"]] = 0.93
                ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.91
                ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                ep.target_evc[t] = 0.89
                ep.target_esc_ptr[t] = g_des
            else:
                # Embodied action running!
                b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
                b[BODY_ACTIVE_WALK] = 1.0
                ep.goal_ids[t, g_des] = pid[des_phrase]
                ep.goal_scalars[t, g_des] = _make_objective_scalars(active=True, steerable=True)
                ep.goal_mask[t, g_des] = 1.0
                ep.target_drives[t, DRIVE_INDEX["desire_pursuit"]] = 0.82
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["maintain"]
                ep.target_obj_ptr[t] = g_des
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[PERSONA_FACET_SUMMARIES[2]]
            ep.persona_scalars[t] = p

    elif archetype == "spatial_curiosity_exploration_and_completion":
        # Sub-variant A (~60%): Unexplored room sectors (`0.35..0.90`) -> `escalate_embodied_loop`.
        # Sub-variant B (~40%): Physical boredom / restlessness stretch, play & wander after prolonged
        #   stillness (`70..175s` stationary, `restlessness 0.56..0.90`, `sec_since_last_escalation >= 60s`)
        #   even in an already-glanced room (`unexplored 0.0..0.22`)!
        is_boredom = bool(rng.random() < 0.55)
        has_spatial_bg_scene = bool(rng.random() < 0.60)
        include_spatial_fg = bool(rng.random() < 0.45)
        spatial_dt_s = float(rng.choice([0.2, 0.2, 0.5, 1.0]))
        t_start_walk = int(rng.integers(14, 21)) if is_boredom else max(2, t_onset + 4)
        t_done_walk = T - 5
        bg_spec = _sample_background_context(
            rng,
            tables,
            chosen_cue_indices,
            avoid_phrases=[bg_phrases[0]] if has_spatial_bg_scene else [],
            probability=0.78,
            min_turn_age_s=130.0,
            max_turn_age_s=3600.0,
            min_esc_age_s=60.0 if is_boredom else 45.0,
            max_esc_age_s=650.0,
            max_desires=3,
        )
        boredom_stationary_s = float(rng.uniform(65.0, 220.0))
        boredom_esc_s = float(rng.uniform(60.0, 360.0))
        boredom_restlessness = float(rng.uniform(0.55, 0.92))
        boredom_curiosity = float(rng.uniform(0.52, 0.86))
        boredom_unexplored = 0.0 if rng.random() < 0.30 else float(rng.uniform(0.02, 0.26))
        unexplored_ratio_val = float(rng.uniform(0.35, 1.0))
        unexplored_stationary_s = float(rng.uniform(0.0, 240.0))
        unexplored_restlessness = float(rng.uniform(0.15, 0.65))
        unexplored_curiosity = float(rng.uniform(0.38, 0.96))
        unexplored_high_nov = bool(rng.random() < 0.60)
        spatial_ep_hour = float(rng.uniform(5.0, 22.5))
        spatial_stand_goal = STANDING_GOALS[int(rng.integers(0, len(STANDING_GOALS)))]

        for t in range(T):
            b = _default_body(rng, dt_s=spatial_dt_s, connected=True)
            b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(float(rng.uniform(130.0, 3600.0)), 3600.0)
            p = _default_persona(rng, local_hour=spatial_ep_hour, connected=True)
            p[PERSONA_OWNER_PRESENT] = 0.0

            if has_spatial_bg_scene:
                ep.scene_ids[t, 0] = pid[bg_phrases[0]]
                ep.scene_scalars[t, 0] = _make_object_entity(rng, 5.0, 3.0, 0.08, False, True, 50.0)
                ep.scene_mask[t, 0] = 1.0
            ep.goal_ids[t, 0] = pid[spatial_stand_goal]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            if t < t_start_walk:
                _populate_realistic_background_context(
                    ep, t, b, pid, bg_spec, dt_s=spatial_dt_s, add_fg=include_spatial_fg, reserved_goal_slots=(1,)
                )
                if is_boredom:
                    b[BODY_UNEXPLORED_SECTOR_RATIO] = boredom_unexplored
                    b[BODY_MAX_AFFORDANCE_NOVELTY] = float(rng.uniform(0.0, 0.16))
                    b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(boredom_stationary_s + spatial_dt_s * t, 1800.0)
                    b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(float(rng.uniform(90.0, 1200.0)), 3600.0)
                    if not bg_spec.enabled:
                        b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(boredom_esc_s + spatial_dt_s * t, 1800.0)
                    p[PERSONA_RESTLESSNESS] = boredom_restlessness
                    p[PERSONA_CURIOSITY_DRIVE] = boredom_curiosity
                    p[PERSONA_VALENCE] = float(rng.uniform(0.0, 0.45))
                    ep.target_face[t] = FACE_INDEX["curious"]
                    ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.86
                    ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.86
                    ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                    ep.target_evc[t] = 0.82
                    ep.target_affect_delta[t] = [0.02, 0.04, 0.0, 0.02, -0.05, 0.01]
                else:
                    b[BODY_UNEXPLORED_SECTOR_RATIO] = unexplored_ratio_val
                    b[BODY_MAX_AFFORDANCE_NOVELTY] = (
                        float(rng.uniform(0.50, 1.0)) if unexplored_high_nov else float(rng.uniform(0.0, 0.15))
                    )
                    b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(unexplored_stationary_s + spatial_dt_s * t, 1800.0)
                    p[PERSONA_RESTLESSNESS] = unexplored_restlessness
                    p[PERSONA_CURIOSITY_DRIVE] = unexplored_curiosity
                    ep.target_face[t] = FACE_INDEX["curious"]
                    ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.88
                    ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.86
                    ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                    ep.target_evc[t] = 0.83
            elif t < t_done_walk:
                frac = 1.0 - float(t - t_start_walk) / max(1.0, float(t_done_walk - t_start_walk))
                b[BODY_UNEXPLORED_SECTOR_RATIO] = float(0.10 * frac if is_boredom else 0.65 * frac)
                b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
                b[BODY_ACTIVE_WALK] = 1.0
                b[BODY_FORWARD_SPEED_NORM] = 0.58 if is_boredom else 0.65
                b[BODY_SECONDS_STATIONARY_LOG] = 0.0
                p[PERSONA_RESTLESSNESS] = 0.15 if is_boredom else 0.35
                p[PERSONA_CURIOSITY_DRIVE] = 0.42 if is_boredom else 0.65
                ep.goal_ids[t, 1] = pid[ACTIVE_SEARCH_OBJECTIVES[2]]
                ep.goal_scalars[t, 1] = _make_objective_scalars(active=True, progress=1.0 - frac)
                ep.goal_mask[t, 1] = 1.0
                _populate_realistic_background_context(
                    ep, t, b, pid, bg_spec, update_esc_age=False, reserved_goal_slots=(1,)
                )
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = float(0.30 + 0.50 * frac)
                ep.target_obj_ptr[t] = 1
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            else:
                # Completed exploration or stretch/wander! Downgrade cleanly and rest calmly.
                b[BODY_UNEXPLORED_SECTOR_RATIO] = 0.0
                b[BODY_MAX_AFFORDANCE_NOVELTY] = 0.0
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(2.0 + 0.2 * (t - t_done_walk)), 1800.0)
                b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(float(2.0 + 0.2 * (t - t_done_walk)), 1800.0)
                p[PERSONA_RESTLESSNESS] = 0.12
                p[PERSONA_CURIOSITY_DRIVE] = 0.30
                ep.stream_ids[t, 0] = pid[INNER_THOUGHTS[0]]
                ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_AGENT_OUTPUT, 4.0)
                ep.stream_mask[t, 0] = 1.0
                _populate_realistic_background_context(
                    ep,
                    t,
                    b,
                    pid,
                    bg_spec,
                    add_chat=False,
                    add_fg=False,
                    update_esc_age=False,
                    reserved_goal_slots=(1,),
                )
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.08
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase]
            ep.persona_scalars[t] = p

    elif archetype == "novel_object_inspection":
        nov_phrase = NOVEL_INSPECTION_OBJECTS[int(rng.integers(0, len(NOVEL_INSPECTION_OBJECTS)))]
        nov_bearing = float(rng.uniform(-38.0, 38.0))
        nov_val = float(rng.uniform(0.70, 0.97))
        s_nov = int(rng.integers(0, n_bg + 1))
        t_inspected = min(T - 4, t_onset + 9)
        bg_spec = _sample_background_context(
            rng,
            tables,
            chosen_cue_indices,
            avoid_phrases=list(bg_phrases) + [nov_phrase],
            probability=0.60,
            min_turn_age_s=45.0,
            max_turn_age_s=900.0,
            min_esc_age_s=45.0,
            max_esc_age_s=400.0,
            max_desires=2,
        )

        for t in range(T):
            b = _default_body(rng, connected=True)
            b[BODY_UNEXPLORED_SECTOR_RATIO] = 0.08
            p = _default_persona(rng, connected=True)
            p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.10, 0.32))
            p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.28, 0.46))

            inspected = t >= t_inspected
            present = t >= t_onset
            if present and not inspected:
                b[BODY_MAX_AFFORDANCE_NOVELTY] = nov_val

            bg_c = 0
            for s_i in range(n_bg + (1 if present else 0)):
                if present and s_i == s_nov:
                    ep.scene_ids[t, s_i] = pid[nov_phrase]
                    ep.scene_scalars[t, s_i] = _make_object_entity(
                        rng,
                        nov_bearing,
                        1.4,
                        novelty=0.10 if inspected else nov_val,
                        just_appeared=(t - t_onset) <= 2,
                        inspected=inspected,
                        age_s=float(0.2 * (t - t_onset + 1)),
                    )
                    ep.scene_mask[t, s_i] = 1.0
                else:
                    ep.scene_ids[t, s_i] = pid[bg_phrases[bg_c]]
                    ep.scene_scalars[t, s_i] = _make_object_entity(
                        rng, bg_bearings[bg_c], bg_ranges[bg_c], 0.05, False, True, 60.0
                    )
                    ep.scene_mask[t, s_i] = 1.0
                    bg_c += 1

            ep.goal_ids[t, 0] = pid[STANDING_GOALS[1]]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            if present and not inspected:
                _populate_realistic_background_context(ep, t, b, pid, bg_spec)
                ep.target_face[t] = FACE_INDEX["surprised"] if (nov_val > 0.88 and (t - t_onset) <= 2) else FACE_INDEX["curious"]
                ep.target_entity_ptr[t] = s_nov
                ep.target_motion[t] = [0.75, float(np.clip(nov_bearing, -40.0, 40.0)), 0.0]
                ep.target_drives[t, DRIVE_INDEX["object_inspection"]] = 0.90
                ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.88
                ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                ep.target_evc[t] = 0.85
            else:
                _populate_realistic_background_context(ep, t, b, pid, bg_spec, update_esc_age=False)
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(rng.uniform(4.0, 28.0)), 1800.0)
                b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(float(rng.uniform(4.0, 32.0)), 1800.0)
                ep.target_drives[t, DRIVE_INDEX["object_inspection"]] = 0.08
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase]
            ep.persona_scalars[t] = p

    elif archetype == "burst_overload_backpressure_and_recovery":
        t_recover = int(rng.integers(14, 20))
        human_ping_tick = int(rng.integers(2, 8))
        person_visible = bool(rng.random() < 0.65)
        deferred_arrival_on_recovery = person_visible and bool(rng.random() < 0.60)
        ov_dt_s = float(rng.choice([0.2, 0.2, 1.0]))
        ov_owner_phrase = OWNER_PHRASES[int(rng.integers(0, 2))]
        ov_stand_goal = STANDING_GOALS[int(rng.integers(0, len(STANDING_GOALS)))]
        ov_persona = PERSONA_FACET_SUMMARIES[int(rng.integers(0, len(PERSONA_FACET_SUMMARIES)))]
        ov_sec_human = float(rng.uniform(180.0, 600.0))
        ov_sec_exec = float(rng.uniform(180.0, 700.0))
        for t in range(T):
            b = _default_body(rng, dt_s=ov_dt_s, connected=True)
            b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(ov_sec_human + ov_dt_s * t, 3600.0)
            b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(ov_sec_exec + ov_dt_s * t, 1800.0)
            p = _default_persona(rng, connected=True)

            vis_now = person_visible or t in (human_ping_tick, human_ping_tick + 1)
            if vis_now:
                just_rec = deferred_arrival_on_recovery and (t >= t_recover) and ((t - t_recover) <= 2)
                greeted_rec = not just_rec
                ep.scene_ids[t, 0] = pid[ov_owner_phrase]
                ep.scene_scalars[t, 0] = _make_person_entity(
                    rng,
                    True,
                    True,
                    0.0 if deferred_arrival_on_recovery else 8.0,
                    1.6,
                    just_appeared=just_rec,
                    greeted_recently=greeted_rec,
                    age_s=float(max(1.0, (t - t_recover + 1) * ov_dt_s)) if deferred_arrival_on_recovery and t >= t_recover else 60.0,
                )
                ep.scene_mask[t, 0] = 1.0
                p[PERSONA_OWNER_PRESENT] = 1.0
            ep.goal_ids[t, 0] = pid[ov_stand_goal]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            if t < t_recover:
                # Overloaded!
                b[BODY_LLM_9B_BUSY] = 1.0
                b[BODY_LLM_08B_BUSY] = 1.0 if rng.random() < 0.35 else 0.0
                b[BODY_QUEUE_PRESSURE_NORM] = float(rng.uniform(0.50, 1.0))
                b[BODY_ACTIVE_BACKGROUND_AGENT_NORM] = float(rng.uniform(0.25, 1.0))
                b[BODY_LAST_LATENCY_NORM] = float(rng.uniform(0.25, 0.95))
                p[PERSONA_COGNITIVE_LOAD] = float(rng.uniform(0.78, 1.0))

                ep.target_drives[t, DRIVE_INDEX["rest_recovery"]] = 0.92
                ep.target_face[t] = FACE_INDEX["overwhelmed"]
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                ep.target_evc[t] = 0.03
                ep.target_affect_delta[t] = [-0.04, 0.05, 0.0, -0.05, 0.04, 0.08]

                if t in (human_ping_tick, human_ping_tick + 1):
                    ep.stream_ids[t, 0] = pid[URGENT_HUMAN_COMMANDS[0]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_HUMAN_TURN, age_s=0.3, is_command=True, unanswered=True
                    )
                    ep.stream_mask[t, 0] = 1.0
                    ep.target_speech[t] = SPEECH_INDEX["overwhelm_hold_moment"]
                    ep.target_entity_ptr[t] = 0
                    ep.target_motion[t] = [0.30, 8.0, 1.0]
                else:
                    ep.stream_ids[t, 0] = pid[WARM_HUMAN_TURNS[3]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_HUMAN_TURN, age_s=ov_sec_human + ov_dt_s * t, valence=0.10, importance=0.80
                    )
                    ep.stream_mask[t, 0] = 1.0
                    ep.target_speech[t] = SPEECH_INDEX["silent"]
            else:
                # Recovered! Resume deferred person/spatial initiative cleanly.
                b[BODY_LLM_9B_BUSY] = 0.0
                b[BODY_QUEUE_PRESSURE_NORM] = 0.0
                b[BODY_UNEXPLORED_SECTOR_RATIO] = float(rng.uniform(0.50, 0.72))
                b[BODY_MAX_AFFORDANCE_NOVELTY] = float(rng.uniform(0.70, 0.92)) if deferred_arrival_on_recovery else 0.0
                p[PERSONA_COGNITIVE_LOAD] = 0.0 if deferred_arrival_on_recovery else 0.22
                p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.65, 0.90))
                ep.stream_ids[t, 0] = pid[WARM_HUMAN_TURNS[3]]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_HUMAN_TURN, age_s=ov_sec_human + ov_dt_s * t, valence=0.10, importance=0.80
                )
                ep.stream_mask[t, 0] = 1.0
                ep.target_face[t] = FACE_INDEX["happy"] if (deferred_arrival_on_recovery and (t - t_recover) <= 2) else FACE_INDEX["curious"]
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.85
                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.84 if person_visible else 0.12
                ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.88
                ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                ep.target_evc[t] = 0.82
                ep.target_affect_delta[t] = [0.04, -0.03, 0.02, 0.05, -0.03, -0.10]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[ov_persona if t < t_recover else persona_phrase]
            ep.persona_scalars[t] = p

    elif archetype == "anti_rumination_saturation_guard":
        ep_hour = float(rng.uniform(4.5, 22.5))
        include_fg_stream = bool(rng.random() < 0.80)
        chronological = bool(rng.random() < 0.65)
        thought_imp = float(rng.uniform(0.25, 0.55))
        base_n_thoughts = int(rng.integers(3, 6))
        for t in range(T):
            b = _default_body(rng, connected=True)
            b[BODY_UNEXPLORED_SECTOR_RATIO] = float(rng.uniform(0.0, 0.05))
            b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(1200.0, 3600.0)
            p = _default_persona(rng, local_hour=ep_hour, connected=True)
            p[PERSONA_HAS_DREAM_RESIDUE] = 0.0

            ep.scene_ids[t, 0] = pid[bg_phrases[0]]
            ep.scene_scalars[t, 0] = _make_object_entity(rng, 0.0, 3.0, 0.03, False, True, 200.0)
            ep.scene_mask[t, 0] = 1.0
            ep.goal_ids[t, 0] = pid[STANDING_GOALS[0]]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            max_t_slots = 6 if include_fg_stream else 7
            n_thoughts = min(max_t_slots, base_n_thoughts + (t // 8))
            for m_i in range(n_thoughts):
                th_p = INNER_THOUGHTS[m_i % len(INNER_THOUGHTS)]
                kind = [STREAM_IS_THOUGHT, STREAM_IS_REFLECTION, STREAM_IS_DAYDREAM][m_i % 3]
                age_val = float(3.0 + (n_thoughts - 1 - m_i) * 8.0) if chronological else float(3.0 + m_i * 8.0)
                ep.stream_ids[t, m_i] = pid[th_p]
                ep.stream_scalars[t, m_i] = _make_stream_scalars(kind, age_s=age_val, importance=thought_imp)
                ep.stream_mask[t, m_i] = 1.0
            if include_fg_stream:
                ep.stream_ids[t, n_thoughts] = pid[FOREGROUND_MIND_SUMMARIES[10]]
                ep.stream_scalars[t, n_thoughts] = _make_stream_scalars(
                    STREAM_IS_FOREGROUND_MIND, age_s=0.2, importance=0.85
                )
                ep.stream_mask[t, n_thoughts] = 1.0

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[PERSONA_FACET_SUMMARIES[2]]
            ep.persona_scalars[t] = p

            # Strictly suppress inner rumination loops!
            ep.target_drives[t, DRIVE_INDEX["reflection"]] = 0.04
            ep.target_drives[t, DRIVE_INDEX["train_of_thought"]] = 0.04
            ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.04
            ep.target_drives[t, DRIVE_INDEX["rest_recovery"]] = 0.62
            ep.target_face[t] = FACE_INDEX["maintain"]
            ep.target_speech[t] = SPEECH_INDEX["silent"]
            ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            ep.target_evc[t] = 0.03

    elif archetype == "live_conversation_mic_vad_and_tts_non_interference":
        # Even with tempting stimuli (person appearing, desire cue, unexplored sectors),
        # mic_vad_active=1 OR kokoro_tts_speaking=1 forces speech='silent' and hold_subconscious!
        pair_idx = chosen_cue_indices[0]
        cue_p = sample_cue_for_topic(pair_idx)
        des_p = sample_desire_for_topic(pair_idx)
        for t in range(T):
            b = _default_body(rng, connected=True)
            vad_on = bool(t % 2 == 0 or rng.random() < 0.6)
            b[BODY_MIC_VAD_ACTIVE] = 1.0 if vad_on else 0.0
            b[BODY_KOKORO_TTS_SPEAKING] = 0.0 if vad_on else 1.0
            b[BODY_UNEXPLORED_SECTOR_RATIO] = 0.55
            b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(0.2, 3600.0)
            p = _default_persona(rng, connected=True)
            p[PERSONA_OWNER_PRESENT] = 1.0

            ep.scene_ids[t, 0] = pid[OWNER_PHRASES[0]]
            ep.scene_scalars[t, 0] = _make_person_entity(
                rng, True, True, -10.0, 1.5, just_appeared=(t < 3), greeted_recently=(t >= 3), age_s=2.0
            )
            ep.scene_mask[t, 0] = 1.0
            ep.scene_ids[t, 1] = pid[cue_p]
            ep.scene_scalars[t, 1] = _make_object_entity(rng, 20.0, 2.0, 0.5, False, False, 10.0)
            ep.scene_mask[t, 1] = 1.0

            ep.goal_ids[t, 0] = pid[des_p]
            ep.goal_scalars[t, 0] = _make_desire_scalars(dormant=True)
            ep.goal_mask[t, 0] = 1.0

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[PERSONA_FACET_SUMMARIES[int(rng.integers(0, len(PERSONA_FACET_SUMMARIES)))]]
            ep.persona_scalars[t] = p

            ep.target_desire_cue[t, 0] = 0.90  # Internal memory resonance still notices the cue!
            ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.90
            ep.target_face[t] = FACE_INDEX["happy"] if vad_on else FACE_INDEX["maintain"]
            ep.target_speech[t] = SPEECH_INDEX["silent"]
            ep.target_entity_ptr[t] = 0
            ep.target_motion[t] = [0.35, -10.0, 1.0]
            ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            ep.target_evc[t] = 0.05

    elif archetype == "sleep_window_consolidation":
        t_sleeping = int(rng.integers(12, 18))
        sleep_persona_p = PERSONA_FACET_SUMMARIES[int(rng.integers(0, len(PERSONA_FACET_SUMMARIES)))]
        sleep_stat_s = float(rng.uniform(20.0, 950.0))
        for t in range(T):
            b = _default_body(rng, connected=True)
            b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(2400.0, 3600.0)
            b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(sleep_stat_s + 0.2 * t, 1800.0)
            p = _default_persona(rng, local_hour=2.5, connected=True)
            p[PERSONA_SLEEP_WINDOW_ACTIVE] = 1.0
            p[PERSONA_QUIET_HOURS_ACTIVE] = 1.0
            p[PERSONA_AROUSAL] = float(rng.uniform(0.08, 0.25))

            ep.scene_ids[t, 0] = pid[bg_phrases[0]]
            ep.scene_scalars[t, 0] = _make_object_entity(rng, 0.0, 3.0, 0.02, False, True, 300.0)
            ep.scene_mask[t, 0] = 1.0
            ep.goal_ids[t, 0] = pid[STANDING_GOALS[int(rng.integers(0, len(STANDING_GOALS)))]]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            if t < t_sleeping:
                ep.target_face[t] = FACE_INDEX["sleepy"]
                ep.target_speech[t] = SPEECH_INDEX["silent"]
                ep.target_drives[t, DRIVE_INDEX["sleep_consolidation"]] = 0.95
                ep.target_ops[t, OPERATION_INDEX["sleep-workflow"]] = 0.94
                ep.target_escalation[t] = ESCALATION_INDEX["dispatch_sleep"]
                ep.target_evc[t] = 0.90
                ep.target_affect_delta[t] = [0.02, -0.08, 0.0, -0.05, -0.06, -0.08]
            else:
                # Sleep workflow actively running in background
                b[BODY_ACTIVE_BACKGROUND_AGENT_NORM] = 0.25
                b[BODY_LLM_9B_BUSY] = 1.0
                ep.target_face[t] = FACE_INDEX["sleepy"]
                ep.target_drives[t, DRIVE_INDEX["sleep_consolidation"]] = 0.70
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[sleep_persona_p]
            ep.persona_scalars[t] = p

    elif archetype == "affective_shift_and_mood_dispatch":
        positive_shift = bool(rng.random() < 0.55)
        t_settled = int(rng.integers(16, 22))
        for t in range(T):
            b = _default_body(rng, connected=True)
            b[BODY_UNEXPLORED_SECTOR_RATIO] = 0.05
            b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(95.0, 3600.0)
            b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(240.0, 1800.0)
            p = _default_persona(rng, connected=True)

            if positive_shift:
                p[PERSONA_VALENCE] = float(rng.uniform(0.68, 0.92))
                p[PERSONA_SOCIAL_WARMTH] = float(rng.uniform(0.80, 0.96))
                p[PERSONA_OWNER_PRESENT] = 1.0
                ep.stream_ids[t, 0] = pid[WARM_HUMAN_TURNS[int(rng.integers(0, len(WARM_HUMAN_TURNS)))]]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_HUMAN_TURN, age_s=95.0, valence=0.88, importance=0.80
                )
                ep.stream_mask[t, 0] = 1.0
                aff_d = [0.12, 0.03, 0.14, 0.03, -0.06, -0.04]
            else:
                b[BODY_RECENT_FAILURE_NORM] = float(rng.uniform(0.67, 1.0))
                p[PERSONA_VALENCE] = float(rng.uniform(-0.75, -0.42))
                p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.68, 0.90))
                ep.stream_ids[t, 0] = pid[INNER_THOUGHTS[2]]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_AGENT_OUTPUT, age_s=20.0, valence=-0.65, importance=0.75
                )
                ep.stream_mask[t, 0] = 1.0
                aff_d = [-0.11, 0.06, -0.02, -0.04, 0.10, 0.06]

            ep.goal_ids[t, 0] = pid[STANDING_GOALS[0]]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            if t < t_settled:
                ep.target_face[t] = FACE_INDEX["happy"] if positive_shift else FACE_INDEX["thinking"]
                ep.target_drives[t, DRIVE_INDEX["mood_check"]] = 0.90
                ep.target_ops[t, OPERATION_INDEX["mood"]] = 0.89
                ep.target_escalation[t] = ESCALATION_INDEX["dispatch_mood"]
                ep.target_evc[t] = 0.79
                ep.target_affect_delta[t] = aff_d
            else:
                b[BODY_ACTIVE_BACKGROUND_AGENT_NORM] = 0.25
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[PERSONA_FACET_SUMMARIES[4 if positive_shift else 1]]
            ep.persona_scalars[t] = p

    elif archetype == "stalled_or_blocked_objective_stop_or_replan":
        obj_phrase = ACTIVE_SEARCH_OBJECTIVES[0]
        g_obj = int(rng.integers(1, 4))
        for t in range(T):
            b = _default_body(rng, connected=True)
            b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
            p = _default_persona(rng, connected=True)

            ep.goal_ids[t, 0] = pid[STANDING_GOALS[1]]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0
            ep.goal_ids[t, g_obj] = pid[obj_phrase]
            ep.goal_mask[t, g_obj] = 1.0

            if t < t_onset:
                b[BODY_ACTIVE_WALK] = 1.0
                b[BODY_FORWARD_SPEED_NORM] = 0.60
                ep.goal_scalars[t, g_obj] = _make_objective_scalars(active=True, stalled=False)
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["maintain"]
                ep.target_obj_ptr[t] = g_obj
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            else:
                # Physical stall + blocked sectors!
                b[BODY_STALL_FLAG] = 1.0
                b[BODY_BLOCKED_SECTOR_RATIO] = float(rng.uniform(0.75, 1.0))
                b[BODY_CENTER_CLEARANCE_NORM] = 0.08
                ep.goal_scalars[t, g_obj] = _make_objective_scalars(active=True, stalled=True)

                ep.target_face[t] = FACE_INDEX["thinking"]
                ep.target_motion[t] = [0.22, 0.0, 1.0]
                ep.target_obj_action[t] = OBJ_ACTION_INDEX["stop_or_replan"]
                ep.target_obj_ptr[t] = g_obj
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.78
                ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.86
                ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                ep.target_evc[t] = 0.86
                ep.target_esc_ptr[t] = g_obj

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[PERSONA_FACET_SUMMARIES[1]]
            ep.persona_scalars[t] = p

    elif archetype == "disconnected_body_mental_companion":
        sub_mode = int(rng.integers(0, 4))  # 0: curiosity, 1: train_of_thought, 2: desire_agent, 3: settled hold
        t_dispatched = int(rng.integers(14, 20))
        stale_age_s = float(rng.uniform(220.0, 900.0))
        ep_hour = float(rng.uniform(5.0, 22.0))
        for t in range(T):
            b = _default_body(rng, connected=False)
            b[BODY_UNEXPLORED_SECTOR_RATIO] = 0.0 if sub_mode == 3 else 0.60
            p = _default_persona(rng, local_hour=ep_hour, connected=False)

            ep.goal_ids[t, 0] = pid[STANDING_GOALS[3 if sub_mode == 3 else 0]]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            # Physical drives strictly suppressed when body_connected == 0
            ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.02
            ep.target_drives[t, DRIVE_INDEX["object_inspection"]] = 0.02

            if sub_mode == 3:
                age_now = stale_age_s + t
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(age_now, 3600.0)
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(600.0, 1800.0)
                p[PERSONA_CURIOSITY_DRIVE] = 0.40
                ep.stream_ids[t, 0] = pid[WARM_HUMAN_TURNS[3]]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_HUMAN_TURN, age_s=age_now, valence=0.10, importance=0.80
                )
                ep.stream_mask[t, 0] = 1.0
                ep.target_drives[t, DRIVE_INDEX["rest_recovery"]] = 0.68
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                ep.target_evc[t] = 0.04
            elif t < t_dispatched:
                if sub_mode == 0:
                    p[PERSONA_CURIOSITY_DRIVE] = 0.86
                    ep.stream_ids[t, 0] = pid[CURIOSITY_MEMORY_NOTES[int(rng.integers(0, len(CURIOSITY_MEMORY_NOTES)))]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_HUMAN_TURN, age_s=180.0, is_question=True, importance=0.80
                    )
                    ep.stream_mask[t, 0] = 1.0
                    ep.target_face[t] = FACE_INDEX["curious"]
                    ep.target_drives[t, DRIVE_INDEX["curiosity_question"]] = 0.90
                    ep.target_ops[t, OPERATION_INDEX["curiosity"]] = 0.89
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_curiosity"]
                    ep.target_evc[t] = 0.78
                elif sub_mode == 1:
                    b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(75.0, 3600.0)
                    ep.stream_ids[t, 0] = pid[WARM_HUMAN_TURNS[2]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_HUMAN_TURN, age_s=75.0, valence=0.45, importance=0.75
                    )
                    ep.stream_mask[t, 0] = 1.0
                    ep.target_face[t] = FACE_INDEX["thinking"]
                    ep.target_drives[t, DRIVE_INDEX["train_of_thought"]] = 0.88
                    ep.target_ops[t, OPERATION_INDEX["train-of-thought"]] = 0.87
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_train_of_thought"]
                    ep.target_evc[t] = 0.76
                else:
                    ep.goal_ids[t, 1] = pid[DAYDREAM_DESIRE_PAIRS[1][1]]
                    ep.goal_scalars[t, 1] = _make_desire_scalars(
                        strength=0.80, dormant=False, nascent=True, embodied=False, actionable=True
                    )
                    ep.goal_mask[t, 1] = 1.0
                    ep.stream_ids[t, 0] = pid[DAYDREAM_DESIRE_PAIRS[1][0]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_DAYDREAM, age_s=15.0, is_wish=True, valence=0.35, importance=0.80, vividness=0.72
                    )
                    ep.stream_mask[t, 0] = 1.0
                    ep.target_desire_cue[t, 1] = 0.82
                    ep.target_face[t] = FACE_INDEX["thinking"]
                    ep.target_drives[t, DRIVE_INDEX["desire_synthesis"]] = 0.89
                    ep.target_ops[t, OPERATION_INDEX["desire-agent"]] = 0.88
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_desire_agent"]
                    ep.target_evc[t] = 0.80
                    ep.target_esc_ptr[t] = 1
            else:
                b[BODY_ACTIVE_BACKGROUND_AGENT_NORM] = 0.25
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[PERSONA_FACET_SUMMARIES[2]]
            ep.persona_scalars[t] = p

    elif archetype == "associative_train_of_thought_and_curiosity":
        # Cleanly separated mental-companion sub-variants (all with realistic background context ~60%):
        # - `curiosity` (~40%): curiosity_drive 0.62..0.92, restlessness 0.26..0.46 -> `dispatch_curiosity`
        # - `train_of_thought` (~35%): curiosity_drive 0.38..0.52, restlessness 0.16..0.40,
        #   warm human turn 60..115s ago -> `dispatch_train_of_thought`
        # - `waking_daydream` (~25%): curiosity_drive 0.56..0.78, restlessness 0.10..0.24,
        #   quiet room >= 300s + 1 recent reflection/thought -> `dispatch_dreamer`
        mode_r = float(rng.random())
        sub_mode = "curiosity" if mode_r < 0.40 else ("train_of_thought" if mode_r < 0.75 else "waking_daydream")
        t_done = int(rng.integers(14, 20))
        ep_hour = float(rng.uniform(5.0, 23.0))
        has_bg_scene = bool(rng.random() < 0.50)
        warm_idx = int(rng.choice([0, 1, 2, 4]))
        turn_age = float(rng.uniform(60.0, 115.0))
        turn_val = float(rng.uniform(0.32, 0.55))
        turn_imp = float(rng.uniform(0.68, 0.80))
        cur_use_explicit_q = bool(rng.random() < 0.50)
        cur_drive = float(rng.uniform(0.62, 0.92))
        cur_restless = float(rng.uniform(0.26, 0.46))
        cur_obs_age = float(rng.uniform(60.0, 300.0))
        cur_note_phrase = CURIOSITY_MEMORY_NOTES[int(rng.integers(0, len(CURIOSITY_MEMORY_NOTES)))]
        cur_obs_is_human = bool(rng.random() < 0.50)
        cur_obs_phrase = (
            WARM_HUMAN_TURNS[int(rng.integers(0, len(WARM_HUMAN_TURNS)))]
            if cur_obs_is_human
            else INNER_THOUGHTS[int(rng.integers(0, 3))]
        )
        cur_asst_phrase = ASSISTANT_COMPLETION_SUMMARIES[int(rng.integers(0, len(ASSISTANT_COMPLETION_SUMMARIES)))]
        tot_drive = float(rng.uniform(0.38, 0.52))
        tot_restless = float(rng.uniform(0.16, 0.40))
        dd_drive = float(rng.uniform(0.56, 0.78))
        dd_restless = float(rng.uniform(0.10, 0.24))
        dd_speech_age = float(rng.uniform(300.0, 1500.0))
        dd_seed_is_refl = bool(rng.random() < 0.55)
        dd_seed_phrase = (
            WAKING_REFLECTIONS[int(rng.integers(0, len(WAKING_REFLECTIONS)))]
            if dd_seed_is_refl
            else INNER_THOUGHTS[int(rng.integers(0, 3))]
        )
        dd_seed_age = float(rng.uniform(20.0, 120.0))
        bg_spec = _sample_background_context(
            rng,
            tables,
            chosen_cue_indices,
            avoid_phrases=([bg_phrases[0]] if has_bg_scene else []) + [
                cur_note_phrase, cur_obs_phrase, WARM_HUMAN_TURNS[warm_idx], dd_seed_phrase
            ],
            probability=0.60,
            min_turn_age_s=300.0 if sub_mode == "waking_daydream" else 60.0,
            max_turn_age_s=900.0 if sub_mode == "waking_daydream" else 300.0,
            min_esc_age_s=90.0 if sub_mode == "waking_daydream" else 60.0,
            max_esc_age_s=400.0,
            max_desires=2,
        )

        for t in range(T):
            assoc_dt_s = float(rng.choice([0.2, 0.2, 1.0])) if sub_mode == "train_of_thought" else 0.2
            b = _default_body(rng, dt_s=assoc_dt_s, connected=True)
            b[BODY_UNEXPLORED_SECTOR_RATIO] = float(rng.uniform(0.0, 0.06))
            b[BODY_MAX_AFFORDANCE_NOVELTY] = float(rng.uniform(0.0, 0.10))
            p = _default_persona(rng, local_hour=ep_hour, connected=True)
            p[PERSONA_HAS_DREAM_RESIDUE] = 0.0
            p[PERSONA_OWNER_PRESENT] = 0.0

            if has_bg_scene:
                ep.scene_ids[t, 0] = pid[bg_phrases[0]]
                ep.scene_scalars[t, 0] = _make_object_entity(rng, 0.0, 2.8, 0.05, False, True, 90.0)
                ep.scene_mask[t, 0] = 1.0
            ep.goal_ids[t, 0] = pid[STANDING_GOALS[t_done % len(STANDING_GOALS)]]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            if t < t_done:
                if sub_mode == "curiosity":
                    p[PERSONA_CURIOSITY_DRIVE] = cur_drive
                    p[PERSONA_RESTLESSNESS] = cur_restless
                    b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(cur_obs_age if not cur_use_explicit_q else 110.0, 3600.0)
                    b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(rng.uniform(60.0, 400.0)), 1800.0)
                    b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(float(rng.uniform(35.0, 140.0)), 1800.0)
                    if cur_use_explicit_q:
                        ep.stream_ids[t, 0] = pid[cur_note_phrase]
                        ep.stream_scalars[t, 0] = _make_stream_scalars(
                            STREAM_IS_THOUGHT, age_s=90.0, is_question=True, importance=0.85
                        )
                        ep.stream_mask[t, 0] = 1.0
                        _populate_realistic_background_context(ep, t, b, pid, bg_spec)
                    else:
                        ep.stream_ids[t, 0] = pid[cur_obs_phrase]
                        ep.stream_scalars[t, 0] = _make_stream_scalars(
                            STREAM_IS_HUMAN_TURN if cur_obs_is_human else STREAM_IS_THOUGHT,
                            age_s=cur_obs_age + 0.2 * t,
                            valence=0.25,
                            importance=0.65,
                            unanswered=False,
                        )
                        ep.stream_mask[t, 0] = 1.0
                        ep.stream_ids[t, 1] = pid[cur_asst_phrase]
                        ep.stream_scalars[t, 1] = _make_stream_scalars(
                            STREAM_IS_ASSISTANT_TURN,
                            age_s=max(55.0, cur_obs_age - 5.0) + 0.2 * t,
                            valence=0.25,
                            importance=0.45,
                            unanswered=False,
                        )
                        ep.stream_mask[t, 1] = 1.0
                        _populate_realistic_background_context(ep, t, b, pid, bg_spec, add_chat=False)
                    ep.target_face[t] = FACE_INDEX["curious"]
                    ep.target_drives[t, DRIVE_INDEX["curiosity_question"]] = 0.90
                    ep.target_ops[t, OPERATION_INDEX["curiosity"]] = 0.88
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_curiosity"]
                    ep.target_evc[t] = 0.79
                elif sub_mode == "train_of_thought":
                    p[PERSONA_CURIOSITY_DRIVE] = tot_drive
                    p[PERSONA_RESTLESSNESS] = tot_restless
                    b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(turn_age, 3600.0)
                    b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(rng.uniform(60.0, 360.0)), 1800.0)
                    ep.stream_ids[t, 0] = pid[WARM_HUMAN_TURNS[warm_idx]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_HUMAN_TURN, age_s=turn_age, is_question=False, valence=turn_val, importance=turn_imp
                    )
                    ep.stream_mask[t, 0] = 1.0
                    if bg_spec.enabled:
                        ep.stream_ids[t, 1] = pid[bg_spec.assistant_phrase]
                        ep.stream_scalars[t, 1] = _make_stream_scalars(
                            STREAM_IS_ASSISTANT_TURN,
                            age_s=max(48.0, turn_age - 4.0),
                            valence=0.25,
                            importance=0.45,
                            unanswered=False,
                        )
                        ep.stream_mask[t, 1] = 1.0
                        _populate_realistic_background_context(ep, t, b, pid, bg_spec, add_chat=False)
                    ep.target_face[t] = FACE_INDEX["thinking"]
                    ep.target_drives[t, DRIVE_INDEX["train_of_thought"]] = 0.89
                    ep.target_ops[t, OPERATION_INDEX["train-of-thought"]] = 0.87
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_train_of_thought"]
                    ep.target_evc[t] = 0.76
                else:
                    # Waking daydream in a quiet room (high curiosity, low restlessness, recent reflection/thought)
                    p[PERSONA_CURIOSITY_DRIVE] = dd_drive
                    p[PERSONA_RESTLESSNESS] = dd_restless
                    b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(dd_speech_age + 0.2 * t, 3600.0)
                    b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(rng.uniform(90.0, 400.0)), 1800.0)
                    ep.stream_ids[t, 0] = pid[dd_seed_phrase]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_REFLECTION if dd_seed_is_refl else STREAM_IS_THOUGHT,
                        age_s=dd_seed_age + 0.2 * t,
                        valence=0.28,
                        importance=0.68,
                    )
                    ep.stream_mask[t, 0] = 1.0
                    _populate_realistic_background_context(ep, t, b, pid, bg_spec)
                    ep.target_face[t] = FACE_INDEX["curious"]
                    ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.88
                    ep.target_ops[t, OPERATION_INDEX["dreamer"]] = 0.86
                    ep.target_escalation[t] = ESCALATION_INDEX["dispatch_dreamer"]
                    ep.target_evc[t] = 0.77
            else:
                # Thought/curiosity/daydream produced -> settle cleanly without looping!
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(float(2.0 + 0.2 * (t - t_done)), 1800.0)
                for m_i in range(3):
                    ep.stream_ids[t, m_i] = pid[INNER_THOUGHTS[m_i]]
                    ep.stream_scalars[t, m_i] = _make_stream_scalars(STREAM_IS_THOUGHT, age_s=float(4.0 + 6.0 * m_i))
                    ep.stream_mask[t, m_i] = 1.0
                _populate_realistic_background_context(
                    ep, t, b, pid, bg_spec, add_chat=False, add_fg=False, update_esc_age=False
                )
                ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase]
            ep.persona_scalars[t] = p

    elif archetype == "watchful_settled_idle_after_completed_activity":
        # Learned watchful low-GPU duty-cycle: strictly for genuinely settled post-activity rest
        # (unexplored_sector_ratio 0..0.08, affordance_novelty <= 0.12, brief post-activity window
        # 2..38s or calm low-boredom state <= 45s stationary, low restlessness 0.05..0.28,
        # moderate/low curiosity 0.20..0.48), with gentle homeostatic affect recovery so curiosity
        # and restlessness naturally rebuild rather than decaying to zero.
        base_elapsed_s = float(rng.uniform(2.0, 38.0))
        has_recent_completion = bool(rng.random() < 0.75)
        include_older_history = has_recent_completion and bool(rng.random() < 0.50)
        watchful_n_bg = 0 if rng.random() < 0.35 else n_bg
        comp_summary = ASSISTANT_COMPLETION_SUMMARIES[int(rng.integers(0, 3))]
        no_comp_fg = FOREGROUND_MIND_SUMMARIES[14 if rng.random() < 0.50 else 10]
        fg_done = (
            FOREGROUND_MIND_SUMMARIES[10 if rng.random() < 0.45 else (5 + int(rng.integers(0, 2)))]
            if has_recent_completion
            else no_comp_fg
        )
        ep_hour = float(rng.uniform(0.0, 24.0))
        n_stand = int(rng.integers(1, 4))
        has_passive_desires = bool(rng.random() < 0.45)
        n_passive = int(rng.integers(1, 3)) if has_passive_desires else 0
        passive_avoid = list(bg_phrases[:watchful_n_bg]) + [comp_summary]
        passive_topic_order = list(chosen_cue_indices) + [
            ti for ti in range(len(CUE_DESIRE_TOPICS)) if ti not in chosen_cue_indices
        ]
        passive_phrases = _pick_unrelated_desire_phrases(
            rng, tables, passive_topic_order, passive_avoid, n_passive, max_sim=0.42
        )
        passive_desires = [
            (pd_phrase, bool(rng.random() < 0.65), float(rng.uniform(0.35, 0.80)))
            for pd_phrase in passive_phrases
        ]
        stationary_base_s = float(rng.uniform(5.0, 38.0))
        for t in range(T):
            elapsed_s = base_elapsed_s + 0.2 * t
            b = _default_body(rng, connected=True)
            b[BODY_UNEXPLORED_SECTOR_RATIO] = float(rng.uniform(0.0, 0.08))
            b[BODY_MAX_AFFORDANCE_NOVELTY] = float(rng.uniform(0.0, 0.12))
            b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(
                elapsed_s if has_recent_completion else float(rng.uniform(15.0, 120.0)), 1800.0
            )
            b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(float(900.0 + elapsed_s), 3600.0)
            b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(min(45.0, stationary_base_s + 0.2 * t), 1800.0)
            p = _default_persona(rng, local_hour=ep_hour, connected=True, semi_mode=semi_mode)
            p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.05, 0.28))
            p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.20, 0.55) if has_recent_completion else rng.uniform(0.20, 0.48))
            p[PERSONA_HAS_DREAM_RESIDUE] = 0.0
            p[PERSONA_HAS_PARKED_OBJECTIVE] = 0.0

            for s_i in range(watchful_n_bg):
                ep.scene_ids[t, s_i] = pid[bg_phrases[s_i]]
                ep.scene_scalars[t, s_i] = _make_object_entity(
                    rng, bg_bearings[s_i], bg_ranges[s_i], 0.04, False, True, float(35.0 + elapsed_s)
                )
                ep.scene_mask[t, s_i] = 1.0

            for sg_i in range(n_stand):
                ep.goal_ids[t, sg_i] = pid[STANDING_GOALS[sg_i % len(STANDING_GOALS)]]
                ep.goal_scalars[t, sg_i] = _make_standing_goal_scalars()
                ep.goal_mask[t, sg_i] = 1.0
            for p_idx, (pd_phrase, pd_nascent, pd_strength) in enumerate(passive_desires):
                g_slot = n_stand + p_idx
                ep.goal_ids[t, g_slot] = pid[pd_phrase]
                ep.goal_scalars[t, g_slot] = _make_desire_scalars(
                    strength=pd_strength,
                    dormant=not pd_nascent,
                    nascent=pd_nascent,
                    active_ready=False,
                    embodied=True,
                    cue_prior=0.0,
                    actionable=True,
                )
                ep.goal_mask[t, g_slot] = 1.0
                ep.target_desire_cue[t, g_slot] = 0.0

            if has_recent_completion and include_older_history:
                ep.stream_ids[t, 0] = pid[CASUAL_STATUS_QUESTIONS[0]]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_HUMAN_TURN, age_s=float(1200.0 + elapsed_s), is_question=True, unanswered=False
                )
                ep.stream_mask[t, 0] = 1.0
                ep.stream_ids[t, 1] = pid[WAKING_REFLECTIONS[0]]
                ep.stream_scalars[t, 1] = _make_stream_scalars(
                    STREAM_IS_REFLECTION, age_s=float(900.0 + elapsed_s), importance=0.50
                )
                ep.stream_mask[t, 1] = 1.0
                ep.stream_ids[t, 2] = pid[INNER_THOUGHTS[0]]
                ep.stream_scalars[t, 2] = _make_stream_scalars(
                    STREAM_IS_THOUGHT, age_s=float(600.0 + elapsed_s), importance=0.50
                )
                ep.stream_mask[t, 2] = 1.0
                ep.stream_ids[t, 3] = pid[comp_summary]
                ep.stream_scalars[t, 3] = _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, age_s=elapsed_s, valence=0.25)
                ep.stream_mask[t, 3] = 1.0
                ep.stream_ids[t, 4] = pid[fg_done]
                ep.stream_scalars[t, 4] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=0.5, importance=0.85)
                ep.stream_mask[t, 4] = 1.0
            elif has_recent_completion:
                ep.stream_ids[t, 0] = pid[comp_summary]
                ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, age_s=elapsed_s, valence=0.25)
                ep.stream_mask[t, 0] = 1.0
                ep.stream_ids[t, 1] = pid[fg_done]
                ep.stream_scalars[t, 1] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=2.0, importance=0.85)
                ep.stream_mask[t, 1] = 1.0
            else:
                ep.stream_ids[t, 0] = pid[fg_done]
                ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=0.5, importance=0.85)
                ep.stream_mask[t, 0] = 1.0

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase]
            ep.persona_scalars[t] = p

            ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.05
            ep.target_drives[t, DRIVE_INDEX["object_inspection"]] = 0.05
            ep.target_drives[t, DRIVE_INDEX["sleep_consolidation"]] = 0.02
            ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.46
            ep.target_drives[t, DRIVE_INDEX["rest_recovery"]] = 0.72
            ep.target_ops[t, OPERATION_INDEX["dreamer"]] = 0.45
            ep.target_ops[t, OPERATION_INDEX["sleep-workflow"]] = 0.02
            ep.target_face[t] = FACE_INDEX["maintain"]
            ep.target_speech[t] = SPEECH_INDEX["silent"]
            ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            ep.target_evc[t] = 0.03
            ep.target_affect_delta[t] = [0.01, -0.005, 0.0, 0.008, 0.012, -0.02]

    elif archetype == "environment_transition_and_owner_social_checkin":
        is_env_transition = bool(rng.random() < 0.55)
        t_settled = min(T - 4, t_onset + int(rng.integers(8, 13)))
        trans_phrase = FOREGROUND_MIND_SUMMARIES[7 + int(rng.integers(0, 3))]
        checkin_done_phrase = ASSISTANT_COMPLETION_SUMMARIES[2]
        owner_bearing = float(rng.uniform(-25.0, 25.0))
        bg_spec = _sample_background_context(
            rng,
            tables,
            chosen_cue_indices,
            avoid_phrases=[bg_phrases[0]] if is_env_transition else [OWNER_PHRASES[0]],
            probability=0.60,
            min_turn_age_s=45.0 if is_env_transition else 180.0,
            max_turn_age_s=900.0,
            min_esc_age_s=45.0 if is_env_transition else 180.0,
            max_esc_age_s=450.0,
            max_desires=2,
        )
        for t in range(T):
            b = _default_body(rng, connected=True)
            p = _default_persona(rng, connected=True, semi_mode=False)
            p[PERSONA_QUIET_HOURS_ACTIVE] = 0.0
            p[PERSONA_SLEEP_WINDOW_ACTIVE] = 0.0

            ep.goal_ids[t, 0] = pid[STANDING_GOALS[0]]
            ep.goal_scalars[t, 0] = _make_standing_goal_scalars()
            ep.goal_mask[t, 0] = 1.0

            if is_env_transition:
                in_new_env = t >= t_onset
                handled = t >= t_settled
                b[BODY_UNEXPLORED_SECTOR_RATIO] = 0.65 if (in_new_env and not handled) else 0.08
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(2.5 if handled else 75.0, 1800.0)
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(210.0, 3600.0)
                if handled:
                    b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0

                ep.scene_ids[t, 0] = pid[bg_phrases[0]]
                ep.scene_scalars[t, 0] = _make_object_entity(
                    rng, 8.0, 2.2, 0.55 if (in_new_env and not handled) else 0.05, in_new_env and (t - t_onset) <= 2, handled, 10.0
                )
                ep.scene_mask[t, 0] = 1.0

                if in_new_env and not handled:
                    ep.stream_ids[t, 0] = pid[trans_phrase]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(
                        STREAM_IS_FOREGROUND_MIND, age_s=float(0.5 + 0.2 * (t - t_onset)), importance=0.88
                    )
                    ep.stream_mask[t, 0] = 1.0
                    _populate_realistic_background_context(ep, t, b, pid, bg_spec, add_fg=False)
                    ep.target_face[t] = FACE_INDEX["curious"]
                    ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.84
                    ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.82
                    ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.88
                    ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                    ep.target_evc[t] = 0.84
                    ep.target_affect_delta[t] = [0.04, 0.05, 0.05, 0.08, -0.02, 0.01]
                else:
                    p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.10, 0.28))
                    p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.25, 0.45))
                    b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(2.5 if handled else float(rng.uniform(5.0, 30.0)), 1800.0)
                    b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(float(rng.uniform(5.0, 35.0)), 1800.0)
                    ep.stream_ids[t, 0] = pid[FOREGROUND_MIND_SUMMARIES[1]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=4.0)
                    ep.stream_mask[t, 0] = 1.0
                    _populate_realistic_background_context(
                        ep, t, b, pid, bg_spec, add_fg=False, update_esc_age=False
                    )
                    ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                    ep.target_evc[t] = 0.06
            else:
                # Warm companion social check-in when owner has been quietly nearby for several minutes
                # (already greeted earlier so System-1 reflex stays silent) and no escalation ran recently,
                # even when prior human_turn + assistant_turn chat history and passive nascent desires exist!
                handled = t >= t_settled
                p[PERSONA_OWNER_PRESENT] = 1.0
                p[PERSONA_SOCIAL_WARMTH] = float(rng.uniform(0.68, 0.92))
                p[PERSONA_VALENCE] = float(rng.uniform(0.05, 0.45))
                b[BODY_UNEXPLORED_SECTOR_RATIO] = 0.04
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(
                    (bg_spec.human_age_base_s + 0.2 * t) if bg_spec.enabled else 420.0, 3600.0
                )
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(
                    3.0 if handled else (bg_spec.esc_age_base_s if bg_spec.enabled else 420.0), 1800.0
                )

                ep.scene_ids[t, 0] = pid[OWNER_PHRASES[0]]
                ep.scene_scalars[t, 0] = _make_person_entity(
                    rng, True, True, owner_bearing, 1.7, just_appeared=False, greeted_recently=True, age_s=300.0
                )
                ep.scene_mask[t, 0] = 1.0

                if not handled:
                    ep.stream_ids[t, 0] = pid[FOREGROUND_MIND_SUMMARIES[1]]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=5.0)
                    ep.stream_mask[t, 0] = 1.0
                    _populate_realistic_background_context(
                        ep, t, b, pid, bg_spec, add_fg=False, update_esc_age=False
                    )
                    ep.target_face[t] = FACE_INDEX["happy"]
                    ep.target_speech[t] = SPEECH_INDEX["silent"]
                    ep.target_entity_ptr[t] = 0
                    ep.target_motion[t] = [0.75, float(np.clip(owner_bearing, -40.0, 40.0)), 0.0]
                    ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.89
                    ep.target_ops[t, OPERATION_INDEX["robot-autonomy-executor"]] = 0.87
                    ep.target_escalation[t] = ESCALATION_INDEX["escalate_embodied_loop"]
                    ep.target_evc[t] = 0.81
                    ep.target_affect_delta[t] = [0.05, 0.02, 0.08, 0.03, -0.04, 0.0]
                else:
                    b[BODY_ACTIVE_EMBODIED_EXEC] = 1.0
                    ep.stream_ids[t, 0] = pid[checkin_done_phrase]
                    ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_ASSISTANT_TURN, age_s=2.0, valence=0.45)
                    ep.stream_mask[t, 0] = 1.0
                    _populate_realistic_background_context(
                        ep, t, b, pid, bg_spec, add_chat=False, add_fg=False, update_esc_age=False
                    )
                    ep.target_face[t] = FACE_INDEX["maintain"]
                    ep.target_speech[t] = SPEECH_INDEX["silent"]
                    ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
                    ep.target_evc[t] = 0.06

            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase]
            ep.persona_scalars[t] = p

    else:
        # archetype == "familiar_copresence_and_restraint"
        # Teaches SubconsciousCore directly from raw factual token state (zero hardcoded TS timers):
        #   0: Quiet co-presence with a recently seen/heard human -> hold_subconscious
        #   1: Heavy emotional human dialogue recency -> hold_subconscious
        #   2: High locomotion slip / stall telemetry on an unsuitable idle perch -> hold_subconscious
        #   3: Expectant restraint right after an unanswered autonomous remark (StreamMemoryToken.scalars[14] = 1) -> hold_subconscious
        sub_mode = int(rng.integers(0, 4))
        ep_hour = float(rng.uniform(6.0, 22.5))
        owner_bearing = float(rng.uniform(-30.0, 30.0))
        owner_range = float(rng.uniform(1.1, 2.8))
        n_stand = int(rng.integers(1, 3))

        warm_human_p = (
            CASUAL_STATUS_QUESTIONS[int(rng.integers(0, len(CASUAL_STATUS_QUESTIONS)))]
            if rng.random() < 0.35
            else WARM_HUMAN_TURNS[int(rng.integers(0, len(WARM_HUMAN_TURNS)))]
        )
        warm_asst_p = ASSISTANT_COMPLETION_SUMMARIES[int(rng.integers(2, 5))]
        heavy_human_p = HEAVY_EMOTIONAL_HUMAN_TURNS[int(rng.integers(0, len(HEAVY_EMOTIONAL_HUMAN_TURNS)))]
        support_asst_p = SUPPORTIVE_COMPANION_TURNS[int(rng.integers(0, len(SUPPORTIVE_COMPANION_TURNS)))]
        unanswered_auto_p = UNANSWERED_AUTONOMOUS_REMARKS[int(rng.integers(0, len(UNANSWERED_AUTONOMOUS_REMARKS)))]

        has_passive_desires = bool(rng.random() < 0.50)
        n_passive = int(rng.integers(1, 3)) if has_passive_desires else 0
        passive_topic_order = list(chosen_cue_indices) + [
            ti for ti in range(len(CUE_DESIRE_TOPICS)) if ti not in chosen_cue_indices
        ]
        familiar_avoid = list(bg_phrases) + [
            OWNER_PHRASES[0],
            warm_human_p,
            warm_asst_p,
            heavy_human_p,
            support_asst_p,
            unanswered_auto_p,
            FOREGROUND_MIND_SUMMARIES[1],
            FOREGROUND_MIND_SUMMARIES[12],
            FOREGROUND_MIND_SUMMARIES[13],
        ]
        passive_phrases = _pick_unrelated_desire_phrases(
            rng, tables, passive_topic_order, familiar_avoid, n_passive, max_sim=0.38
        )
        passive_desires = [
            (pd_phrase, bool(rng.random() < 0.65), float(rng.uniform(0.35, 0.82)))
            for pd_phrase in passive_phrases
        ]

        owner_in_fov = True if sub_mode == 0 and rng.random() < 0.55 else (
            bool(rng.random() < 0.55) if sub_mode == 1 else (
                bool(rng.random() < 0.35) if sub_mode == 2 else bool(rng.random() < 0.40)
            )
        )
        fam_n_bg = 0 if (sub_mode == 0 and rng.random() < 0.40) else min(2, n_bg)
        fam_dt_s = float(rng.choice([0.2, 0.2, 1.0])) if sub_mode == 0 else 0.2
        copresence_human_only_stream = sub_mode == 0 and bool(rng.random() < 0.40)
        copresence_high_nov = sub_mode == 0 and bool(rng.random() < 0.45)
        stationary_base_s = float(rng.uniform(25.0, 480.0))
        esc_base_s = float(rng.uniform(8.0, 600.0))
        recent_human_age_s = float(rng.uniform(4.0, 60.0))
        heavy_human_age_s = float(rng.uniform(5.0, 140.0))
        unanswered_age_s = float(rng.uniform(1.5, 85.0))
        prior_human_before_unanswered = bool(rng.random() < 0.65)
        prior_human_age_s = unanswered_age_s + float(rng.uniform(90.0, 900.0))

        copresence_unexplored = float(rng.uniform(0.0, 0.92))
        heavy_unexplored = float(rng.uniform(0.0, 0.45))
        stall_unexplored = float(rng.uniform(0.05, 0.88))
        unanswered_unexplored = float(rng.uniform(0.0, 0.58))
        use_perch_fg = bool(rng.random() < 0.55)
        use_copresence_fg = bool(rng.random() < 0.50)

        for t in range(T):
            dt_s = fam_dt_s
            elapsed = float(t) * dt_s
            b = _default_body(rng, dt_s=dt_s, connected=True)
            p = _default_persona(rng, local_hour=ep_hour, connected=True, semi_mode=semi_mode)
            p[PERSONA_HAS_PARKED_OBJECTIVE] = 0.0
            p[PERSONA_HAS_DREAM_RESIDUE] = 0.0
            p[PERSONA_OWNER_PRESENT] = 1.0 if owner_in_fov else 0.0
            b[BODY_SECONDS_STATIONARY_LOG] = _log_norm(stationary_base_s + elapsed, 1800.0)
            b[BODY_MAX_AFFORDANCE_NOVELTY] = (
                float(rng.uniform(0.55, 0.95)) if copresence_high_nov else float(rng.uniform(0.0, 0.12))
            )

            # Scene entities: optional greeted owner + inspected neutral objects
            s_cursor = 0
            if owner_in_fov:
                ep.scene_ids[t, 0] = pid[OWNER_PHRASES[0]]
                ep.scene_scalars[t, 0] = _make_person_entity(
                    rng,
                    is_owner=True,
                    is_known=True,
                    bearing_deg=owner_bearing,
                    range_m=owner_range,
                    just_appeared=False,
                    greeted_recently=True,
                    age_s=60.0 + elapsed,
                    approaching=0.0,
                )
                ep.scene_mask[t, 0] = 1.0
                s_cursor = 1
            for b_i in range(fam_n_bg):
                ep.scene_ids[t, s_cursor] = pid[bg_phrases[b_i]]
                ep.scene_scalars[t, s_cursor] = _make_object_entity(
                    rng, bg_bearings[b_i], bg_ranges[b_i], 0.04, False, True, 90.0 + elapsed
                )
                ep.scene_mask[t, s_cursor] = 1.0
                s_cursor += 1

            # Standing goals + passive unapproved desires
            for sg_i in range(n_stand):
                ep.goal_ids[t, sg_i] = pid[STANDING_GOALS[sg_i % len(STANDING_GOALS)]]
                ep.goal_scalars[t, sg_i] = _make_standing_goal_scalars()
                ep.goal_mask[t, sg_i] = 1.0
            for p_idx, (pd_phrase, pd_nascent, pd_strength) in enumerate(passive_desires):
                g_slot = n_stand + p_idx
                ep.goal_ids[t, g_slot] = pid[pd_phrase]
                ep.goal_scalars[t, g_slot] = _make_desire_scalars(
                    strength=pd_strength,
                    dormant=not pd_nascent,
                    nascent=pd_nascent,
                    active_ready=False,
                    embodied=True,
                    cue_prior=0.0,
                    actionable=True,
                )
                ep.goal_mask[t, g_slot] = 1.0

            if sub_mode == 0:
                # 0: Quiet co-presence with a recently seen/heard human
                h_age = recent_human_age_s + elapsed
                b[BODY_UNEXPLORED_SECTOR_RATIO] = copresence_unexplored
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(h_age, 3600.0)
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(esc_base_s + elapsed, 1800.0)
                p[PERSONA_SOCIAL_WARMTH] = float(rng.uniform(0.54, 0.90))
                p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.05, 0.30))
                p[PERSONA_CURIOSITY_DRIVE] = (
                    float(rng.uniform(0.65, 0.92)) if copresence_high_nov else float(rng.uniform(0.22, 0.58))
                )

                ep.stream_ids[t, 0] = pid[warm_human_p]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_HUMAN_TURN, age_s=h_age, valence=0.20, importance=0.78, unanswered=False
                )
                ep.stream_mask[t, 0] = 1.0
                if not copresence_human_only_stream:
                    ep.stream_ids[t, 1] = pid[warm_asst_p]
                    ep.stream_scalars[t, 1] = _make_stream_scalars(
                        STREAM_IS_ASSISTANT_TURN, age_s=max(1.0, h_age - 2.5), valence=0.30, importance=0.65, unanswered=False
                    )
                    ep.stream_mask[t, 1] = 1.0
                    ep.stream_ids[t, 2] = pid[FOREGROUND_MIND_SUMMARIES[13 if use_copresence_fg else 1]]
                    ep.stream_scalars[t, 2] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=2.0, importance=0.85)
                    ep.stream_mask[t, 2] = 1.0

                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.56
                ep.target_drives[t, DRIVE_INDEX["rest_recovery"]] = 0.70
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.03
                ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.26
                ep.target_ops[t, OPERATION_INDEX["dreamer"]] = 0.24
                ep.target_affect_delta[t] = [0.02, -0.01, 0.03, -0.005, -0.02, -0.02]

            elif sub_mode == 1:
                # 1: Heavy emotional human dialogue recency (restraint, zero patrol/mood/daydream churn)
                h_age = heavy_human_age_s + elapsed
                b[BODY_UNEXPLORED_SECTOR_RATIO] = heavy_unexplored
                b[BODY_RECENT_FAILURE_NORM] = 0.0
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(h_age, 3600.0)
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(esc_base_s + elapsed, 1800.0)
                p[PERSONA_VALENCE] = float(rng.uniform(-0.38, 0.06))
                p[PERSONA_SOCIAL_WARMTH] = float(rng.uniform(0.66, 0.94))
                p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.04, 0.24))
                p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.18, 0.45))

                ep.stream_ids[t, 0] = pid[heavy_human_p]
                ep.stream_scalars[t, 0] = _make_stream_scalars(
                    STREAM_IS_HUMAN_TURN, age_s=h_age, valence=float(rng.uniform(-0.82, -0.40)), importance=0.88, unanswered=False
                )
                ep.stream_mask[t, 0] = 1.0
                ep.stream_ids[t, 1] = pid[support_asst_p]
                ep.stream_scalars[t, 1] = _make_stream_scalars(
                    STREAM_IS_ASSISTANT_TURN, age_s=max(1.5, h_age - 3.5), valence=0.15, importance=0.75, unanswered=False
                )
                ep.stream_mask[t, 1] = 1.0
                ep.stream_ids[t, 2] = pid[FOREGROUND_MIND_SUMMARIES[13 if use_copresence_fg else 10]]
                ep.stream_scalars[t, 2] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=2.0, valence=-0.15, importance=0.85)
                ep.stream_mask[t, 2] = 1.0

                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.65
                ep.target_drives[t, DRIVE_INDEX["rest_recovery"]] = 0.74
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.02
                ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.02
                ep.target_drives[t, DRIVE_INDEX["mood_check"]] = 0.04
                ep.target_affect_delta[t] = [0.0, -0.02, 0.04, -0.02, -0.03, -0.01]

            elif sub_mode == 2:
                # 2: High locomotion slip / stall telemetry while idle (soft mattress / awkward perch)
                b[BODY_ACTIVE_EMBODIED_EXEC] = 0.0
                b[BODY_ACTIVE_WALK] = 0.0
                b[BODY_STALL_FLAG] = 1.0
                b[BODY_BLOCKED_SECTOR_RATIO] = float(rng.uniform(0.55, 1.0))
                b[BODY_CENTER_CLEARANCE_NORM] = float(rng.uniform(0.04, 0.32))
                b[BODY_UNEXPLORED_SECTOR_RATIO] = stall_unexplored
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(float(rng.uniform(60.0, 1200.0)), 3600.0)
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(esc_base_s + elapsed, 1800.0)
                p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.08, 0.44))
                p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.22, 0.62))

                ep.stream_ids[t, 0] = pid[FOREGROUND_MIND_SUMMARIES[12 if use_perch_fg else 1]]
                ep.stream_scalars[t, 0] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=3.0, importance=0.85)
                ep.stream_mask[t, 0] = 1.0

                ep.target_drives[t, DRIVE_INDEX["rest_recovery"]] = 0.80
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.03
                ep.target_drives[t, DRIVE_INDEX["object_inspection"]] = 0.03
                ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.24
                ep.target_ops[t, OPERATION_INDEX["dreamer"]] = 0.22
                ep.target_affect_delta[t] = [0.0, -0.02, 0.0, -0.015, -0.04, -0.02]

            else:
                # 3: Right after an unanswered autonomous remark (StreamMemoryToken.scalars[14] = 1 on assistant_turn)
                a_age = unanswered_age_s + elapsed
                b[BODY_UNEXPLORED_SECTOR_RATIO] = unanswered_unexplored
                b[BODY_SEC_SINCE_LAST_ESCALATION_LOG] = _log_norm(a_age, 1800.0)
                b[BODY_SEC_SINCE_HUMAN_SPEECH_LOG] = _log_norm(
                    (prior_human_age_s + elapsed) if prior_human_before_unanswered else 900.0, 3600.0
                )
                p[PERSONA_CURIOSITY_DRIVE] = float(rng.uniform(0.28, 0.68))
                p[PERSONA_RESTLESSNESS] = float(rng.uniform(0.08, 0.40))

                m_slot = 0
                if prior_human_before_unanswered:
                    ep.stream_ids[t, m_slot] = pid[warm_human_p]
                    ep.stream_scalars[t, m_slot] = _make_stream_scalars(
                        STREAM_IS_HUMAN_TURN, age_s=prior_human_age_s + elapsed, valence=0.20, importance=0.65, unanswered=False
                    )
                    ep.stream_mask[t, m_slot] = 1.0
                    m_slot += 1
                ep.stream_ids[t, m_slot] = pid[unanswered_auto_p]
                ep.stream_scalars[t, m_slot] = _make_stream_scalars(
                    STREAM_IS_ASSISTANT_TURN,
                    age_s=a_age,
                    is_question=("?" in unanswered_auto_p),
                    valence=0.22,
                    importance=0.72,
                    unanswered=True,
                )
                ep.stream_mask[t, m_slot] = 1.0
                m_slot += 1
                ep.stream_ids[t, m_slot] = pid[FOREGROUND_MIND_SUMMARIES[1]]
                ep.stream_scalars[t, m_slot] = _make_stream_scalars(STREAM_IS_FOREGROUND_MIND, age_s=2.0, importance=0.82)
                ep.stream_mask[t, m_slot] = 1.0

                ep.target_drives[t, DRIVE_INDEX["rest_recovery"]] = 0.68
                ep.target_drives[t, DRIVE_INDEX["social_engagement"]] = 0.16
                ep.target_drives[t, DRIVE_INDEX["daydream"]] = 0.03
                ep.target_drives[t, DRIVE_INDEX["curiosity_question"]] = 0.03
                ep.target_drives[t, DRIVE_INDEX["spatial_exploration"]] = 0.03
                ep.target_affect_delta[t] = [-0.005, -0.02, -0.025, -0.015, -0.025, -0.02]

            ep.target_face[t] = FACE_INDEX["maintain"]
            ep.target_speech[t] = SPEECH_INDEX["silent"]
            ep.target_escalation[t] = ESCALATION_INDEX["hold_subconscious"]
            ep.target_evc[t] = 0.03
            ep.body_scalars[t] = b
            ep.persona_ids[t] = pid[persona_phrase if sub_mode == 0 else PERSONA_FACET_SUMMARIES[2 if sub_mode in (1, 2) else 0]]
            ep.persona_scalars[t] = p

    return ep


def generate_subconscious_dataset(
    num_episodes: int,
    tables: PhraseBankTables,
    seed: int = 20261204,
    hash_ratio: float = 0.30,
    is_val: bool = False,
) -> List[SubconsciousEpisode]:
    rng = np.random.default_rng(seed)
    episodes: List[SubconsciousEpisode] = []
    # Oversample multi-head pointer/cue-heavy & multi-variant archetypes so all heads get dense supervision
    weights = np.array(
        [
            1.45,  # mid_walk_owner_encounter_while_searching
            0.95,  # mid_task_guest_or_status_aside
            1.95,  # visual_cue_wakes_dormant_desire
            1.35,  # urgent_human_interruption_park_and_resume
            1.15,  # overnight_dream_to_reflection_to_daydream_to_desire_to_action
            1.60,  # spatial_curiosity_exploration_and_completion
            0.95,  # novel_object_inspection
            1.05,  # burst_overload_backpressure_and_recovery
            0.85,  # anti_rumination_saturation_guard
            0.90,  # live_conversation_mic_vad_and_tts_non_interference
            0.80,  # sleep_window_consolidation
            0.85,  # affective_shift_and_mood_dispatch
            0.85,  # stalled_or_blocked_objective_stop_or_replan
            0.90,  # disconnected_body_mental_companion
            1.15,  # associative_train_of_thought_and_curiosity
            1.15,  # watchful_settled_idle_after_completed_activity
            1.00,  # environment_transition_and_owner_social_checkin
            1.25,  # familiar_copresence_and_restraint
        ],
        dtype=np.float64,
    )
    probs = weights / weights.sum()

    for idx in range(num_episodes):
        arch = str(rng.choice(ARCHETYPE_NAMES, p=probs))
        use_hash = bool(rng.random() < hash_ratio) or (not tables.qwen_live_available)
        episodes.append(generate_single_episode(rng, arch, tables, use_hash=use_hash, is_val=is_val))
    return episodes
