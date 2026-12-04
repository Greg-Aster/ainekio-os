# Subconscious Neural Governor & Autonomy Architecture Overhaul Scratchpad

**Created:** 2026-12-03  
**Updated:** 2026-12-03 (Generation 5 `SubconsciousCore` Phases H–M Implemented, Trained on CUDA, & Qualified End-to-End)  
**Status:** Complete in Source & Verified Across Full Qualification Matrix (`subconscious_core_v1` Active)  
**Companion Docs:**
- [ROBOT_BIBLE.md](../robot/ROBOT_BIBLE.md#mandatory-agent-brief) *(Golden Rule #6: Continuous Subconscious Neural Governance)*
- [COMPANION_BEHAVIOR.md](../robot/COMPANION_BEHAVIOR.md#active-operator-and-subconscious-governor-contract) · [SYSTEM_ARCHITECTURE.md](../robot/SYSTEM_ARCHITECTURE.md) · [MODELS_AND_LEARNING.md](../robot/MODELS_AND_LEARNING.md)
- [KNOWN_ISSUES.md](../KNOWN_ISSUES.md) · [TRIGGER_MANAGER_RESEARCH.md](./TRIGGER_MANAGER_RESEARCH.md)
- Reference owner voice design session: `/home/greggles/Downloads/ainekio-voice-transcript-2026-12-02.md`

---

## 1. Purpose & Anti-Drift Working Rules

This file keeps multi-phase engineering grounded so nothing is half-finished, forgotten, or replaced with shortcuts:
1. **Single source of progress:** Update the checklist, decision log, and verification results in this file at the end of every phase and whenever requirements are clarified.
2. **Fix producing owners only (`AGENTS.md`):** Never add hardcoded stop hacks, arbitrary caps, canned "overwhelmed" filler strings, or side-processes outside MetaHuman OS architecture. If tasks collide, fix the queue/resource-lane owner; if sensors read `null`, fix the feature projection owner; if the wrong controller selects work, retire the superseded selector cleanly.
3. **Stay inside native MetaHuman OS architecture:** Every piece must live in its canonical architectural home (Persistent Service + Cognitive Node Workflow + Core Model Runtime + Unified Work Coordinator).

---

## 2. Historical Context & Intended Design

### Evolution of Autonomy in MetaHuman OS
1. **Generation 1 — Timer Orchestrator Agents:** Individual agents ran on fixed timers and triggered sub-agents. Too rigid; could not weigh context across sensors, conversation, and memory.
2. **Generation 2 — LLM Active Operator Workflow (`robot-autonomy-controller-mode.json`):** A cognitive node graph fed conversation, inner dialogue, desires, and body state into a 9B LLM (`Assess Operation Activation`) to score operations (`0–100`) and send intentions to `Environment Mode` or background agents. **Failure mode:** Running an LLM as fast as assessments finished pegged the GPU at 100% and repeatedly selected the same reflections/actions (`Reflector` / `Train of Thought` x6, or stacked `move_toward_inspect` x8).
3. **Generation 3 — Threshold Trigger Manager:** Attempted hardcoded environmental/event thresholds. Failed because static coded thresholds lack plasticity, context awareness, and companion feel.
4. **Generation 4 (Transitional Scaffold — Completed 2026-12-03, Insufficient for True Autonomy) — 1 Hz Scalar `salience_gru_v2` Gate + Priority Queue:**
   - Repaired `UnifiedQueueManager` `local-llm` serialization, autonomous Persona Memory persistence (`allowMemoryWrites`), and retired pre-dispatch 9B LLM polling using a `121K`-parameter 2-layer GRU over `44` scalar summary features (`continue | stay_available | propose_switch` across 8 coarse tasks).
   - **Why Generation 4 fails the owner's autonomy requirement (Post-Mortem):**
     1. *Semantic erasure (`44` scalar floats):* Collapsing live camera tracks, recognized people (`Greg`), visible objects (`keys`, `dishes`, `cat`), active objectives, desires, dreams, and dialogue into `44` scalar counts/ages strips 99% of meaning before the network sees anything.
     2. *Single-track blindness while moving (`GATE_CONTINUE` mutex):* Whenever an embodied task is active (e.g., walking to search for keys), `salience_gru_v2` outputs `continue` (no-op). Even though Body Control is already streaming `person: Greg (conf 0.91, bearing -15°, 1.4m)` in real time without needing an image prompt, the governor cannot layer a parallel acknowledgment/greeting or glance while continuing the search.
     3. *Coarse batch launcher instead of continuous closed-loop modulation:* Unlike `NeuralPose` (`50 Hz` closed-loop sensorimotor adaptation over `1,290` inputs), `salience_gru_v2` can only launch 1 of 8 isolated batch jobs and wait. It has no fast subconscious channel for parallel facial expressions, brief `< 150 ms` `0.8B`/Persona remarks, speed/gaze modulation, or live objective parking/steering/resuming.
     4. *Siloed one-shot inner agents & broken causal through-line:* `Reflector`, `Daydreamer`, `Dreamer`, `Train of Thought`, `Curiosity`, `Mood`, and `Desire Agent` run as disconnected CLI scripts with no shared `ForegroundMindState`. Seeing `"dishes"` in `perception.objects[]` never cue-recalls a dormant desire to clean them; `desire-generator.node.ts` explicitly rejects perceptual/camera-sparked desires; `Desire Executor` has no embodied bridge into `Environment Mode`; and waking workflows ignore last night's `dream`.
     5. *Persona-stripped 14-word `tool-loop` wrapper:* `Environment Mode` currently runs `tool-loop-distilled-9b-v4` with `includePersonaSummary: false` and a 14-word specialist prompt trained 92% on rigid human commands, hiding Ainekio's Persona identity, mood facet, standing goals, and inner threads.

5. **Generation 5 (Required Target — Golden Rule #6 in `ROBOT_BIBLE.md`) — Continuous Subconscious Neural Governor (`SubconsciousCore`):**
   - **Core principle:** Apply the proven `NeuralPose` closed-loop neural control paradigm to Ainekio's **entire autonomous mind and behavior**. Instead of hardcoded rules or a blind scalar timer, one continuous, stateful, multimodal neural governor ingests *all* live streams (Body Control object/person tracks & identity, depth/IMU/joint telemetry, user speech/text, Persona & mood, standing goals, active & dormant desires, working inner thoughts/dreams, agent outputs, and compute load) at `5 Hz` (`200 ms`, plus immediate perception/utterance event ticks) and continuously evolves **parallel output channels** — modulating facial expression, gaze, brief social speech, active objective steering/parking/resuming, cue-triggered desire/memory recall, and System-2 `Qwen3.5-9B` escalation in real time without pegging the GPU.

---

## 3. Generation 5 Research & Architecture Blueprint (`SubconsciousCore`)

### 3.1 Research Basis (2025–2026 Embodied AI & Cognitive Robotics)
1. **Ainekio's `NeuralPose` (`Ainekio/experiments/freestyle/neural_pose/`):** Proves the pattern on this exact robot: `Freestyle` sets a semantic program once while `NeuralPoseActor` (`(512, 256, 128)` ONNX policy over a `15 x 86 = 1,290`-float proprioceptive + goal manifold ring buffer, `< 1 ms` CPU) adapts continuously at `50 Hz` across trips, floor friction, and live speech RMS (`presence.py`) without stopping or re-prompting an LLM.
2. **Dual-Process (System 1 / System 2) Embodied Architectures (*Helix*, *Hi Robot / $\pi_0$*, *FiS-VLA*, *LaST0*):** Separate slow, deliberative VLM reasoning (**System 2**, `Qwen3.5-9B` + Persona LoRA, invoked on demand for open-ended dialogue, VQA image inspection, and multi-step synthesis) from a fast, continuous latent-state controller (**System 1**, `SubconsciousCore` at `5–10 Hz`) that shares continuous semantic embeddings with System 2.
3. **Selective State-Space Recurrent World Models (*Mamba-2 / Gated DeltaNet + Set Cross-Attention*):** Process variable-length multimodal tokens (scene entities, goals, desires, utterances, thoughts) via Set Cross-Attention into a fixed-size Selective State-Space recurrent belief state $H_t$ ($O(1)$ per-tick memory and compute, zero growing KV cache, native continuous-time $\Delta t$ dynamics).
4. **Option-Critic & Hierarchical Active Inference (Precision-Weighted Parallel Action Streams):** Factorize control into orthogonal concurrent channels (ongoing locomotion/search objective vs. social acknowledgment/expression vs. internal memory/desire resonance) and modulate intra-objective precision (`maintain`, `steer_with_delta`, `park_for_interruption`, `resume_parked`) rather than cancelling work on every new stimulus.

### 3.2 Hardware Fit on Installed Host (`i9-9900K` + `RTX 4080 16 GiB`)
- Measured host headroom while MetaHuman OS + `llama.cpp` + `Kokoro` are running: **`5,409 MiB` VRAM used / `10,504 MiB` VRAM free** on RTX 4080, plus 16 CPU threads and resident CPU `qwen3-embedding-0.6b` (`1024`-dim embeddings).
- **Model Scale:** **`~25M–35M` parameters** (`d_model = 384`, `6` layers: 2 Set Cross-Attention encoders over variable-length entity/goal/stream tokens + 4 Selective State-Space / Gated Recurrent temporal blocks maintaining latent belief state $H_t \in \mathbb{R}^{4 \times 384}$).
- **Runtime Footprint:** `~55–70 MB` FP16/INT8 ONNX Runtime session (`2–5 ms` per tick at `5 Hz` = `< 2.5%` duty cycle; `0%` contention with `Qwen3.5-9B` when System 2 is idle).
- **Event-Cached Semantic Embeddings (`O(1)` per tick):** Text labels (`"person:Greg"`, `"keys"`, `"dishes"`), utterances, inner thoughts, dreams, standing goals, and desires are embedded **once** when created/changed via `qwen3-embedding-0.6b` (`1024`-d) and cached in an LRU table in RAM; the `5 Hz` loop only runs the learned `1024 -> 384` projection + live geometric/temporal fusion.

### 3.3 Unified Multimodal Input Token Bus (`StateTokenSet` — Zero Information Loss)
Every `200 ms` tick (and immediate perception/speech event) feeds five typed token groups in $\mathbb{R}^{384}$ into `SubconsciousCore`:

| Token Group | Max Slots | Exact Fused Signals (`Semantic Embedding + Continuous Geometry/State`) | What This Unlocks |
| :--- | :---: | :--- | :--- |
| **1. `SceneEntityTokens`** | `0..16` | Live Body Control `perception.objects[]` (`RT-DETRv2 + OWLv2 + YuNet/SFace + MoGe-2`): `proj(embed(label_or_name))` + relationship (`owner:Greg`, `known`, `unknown`), `face_conf`, `sin/cos(bearing_deg)`, `range_m`, `rel_velocity`, `track_age_log`, `novelty`, `just_appeared`. | Sees **Greg** or **dishes** or **keys** in `< 200 ms` directly from Body Control telemetry while walking — **no camera prompt or 9B call needed**. |
| **2. `BodyAndComputeToken`** | `1` | `body_connected`, posture, active walk/turn velocity, active Freestyle gesture, IMU roll/pitch/yaw-rate, 4th-wire tracking error, stall mask, valid `vbat`, 8-sector `SpatialCuriosity` clearance & staleness, `mic_vad`, `kokoro_speaking`, `llm_08b_busy`, `llm_9b_busy`, queue pressure, `dt_s`. | Full proprioceptive, spatial, speech-turn, and compute backpressure awareness on every tick. |
| **3. `PersonaAffectToken`** | `1` | `proj(embed(active_persona_facet))`, continuous learned homeostatic/affective state (`valence`, `arousal`, `social_warmth`, `curiosity_drive`, `restlessness`, `cognitive_fatigue/overwhelm`), permission `trust_level`, circadian phase (`sin/cos local_hour`, `sleep_window`). | Same stimulus produces persona-authentic responses (e.g., playful vs. tired/overwhelmed vs. focused); tracks emotional continuity across the day. |
| **4. `GoalDesireObjectiveTokens`** | `0..16` | Standing Persona Goals + Active **and Dormant** Agency Desires (`proj(embed(title + motivation))`, `strength`, `stage`, `age`) + Active & Parked Durable Execution Objectives (`proj(embed(instruction))`, `progress_s`, `stalled_flag`, `steerable_flag`). | Cross-attends live `SceneEntityTokens` & `StreamMemoryTokens` directly against dormant desires and active objectives (seeing dishes wakes the `"do dishes"` desire; seeing Greg relates to `"find Greg's keys"`). |
| **5. `StreamMemoryTokens`** | `0..16` | Rolling attributed human turns, spoken replies, inner reflections, associative thoughts, waking daydreams, overnight dreams, agent outcomes (`proj(embed(text))`, `speaker`, `source_kind`, `age_log`, wish/request/negation/frustration cues) + persistent **`ForegroundMindState`** token. | Carries a continuous subconscious train of thought from overnight dream -> morning reflection -> daydream -> desire -> embodied action. |

### 3.4 Five Factorized Parallel Output Heads (No Single-Track Mutex)
From the updated recurrent world-mind state $H_t$, `SubconsciousCore` emits five simultaneous heads:

1. **`DriveSalienceHead` (`[0..100]^K` continuous drive bars):**
   - Continuously upgrades *and* downgrades activation across social engagement, spatial exploration, object inspection, desire pursuit, desire synthesis, reflection, associative train-of-thought, waking daydream, curiosity, mood review, rest/overwhelm recovery, and sleep.
   - Powers `Semi-Auto` (`100%` integration scaled by `semiAssessmentMinutes`) and `Full Auto` live dashboard visualization.
2. **`ParallelReflexSocialHead` (Fast Non-Blocking System-1 Action Channel):**
   - Executes **concurrently alongside** active locomotion/search without cancelling `Active Task`:
     - `face_expression`: `maintain | happy | curious | surprised | thinking | sleepy | overwhelmed`
     - `fast_social_speech`: `silent | greet_person | status_aside_while_working | brief_acknowledge | overwhelm_hold_moment` -> routed to a dedicated low-latency **`reflex-social`** lane (`Qwen3.5-0.8B` Persona-tuned micro-utterance `< 150 ms` -> visible `TTS Output`), allowing Ainekio to say *"Oh hey Greg! Still checking by the desk for your keys"* while continuing to walk!
     - `motion_modulation`: continuous `speed_scale` (`[0.2..1.0]`), `glance_bearing_offset_deg`, or brief `attentive_yield` when a person steps close.
3. **`ObjectiveModulationHead` (`Option-Critic` Live Execution Steering & Park/Resume):**
   - Per active/parked objective:
     - `maintain` (keep current objective running while parallel Heads 1/2/4 remain active!),
     - `steer_with_delta` (inject structured live perception/person/cue update straight into `ExecutionStore` / `Active Task` without restarting the graph),
     - `park_objective` (cleanly suspend current autonomous pursuit into `parkedGoals` when an urgent human request or higher-priority event arrives),
     - `resume_parked_objective` (resume unfinished `parkedGoals` once the interruption settles!),
     - `stop_or_replan` (escalate to System 2 when an objective is genuinely blocked or completed).
4. **`MemoryDesireResonanceHead` (Closed-Loop Through-Line & Cue Recall):**
   - Emits a `384`-d associative recall query vector + per-desire cue-activation scores + updated **`ForegroundMindState`** summary vector:
     - Automatically promotes cue-matched dormant/nascent desires when their visual or conversational trigger appears.
     - Updates the shared `ForegroundMindState` so inner thoughts, daydreams, and overnight dreams directly seed subsequent `Desire Agent`, `Reflector`, `Train of Thought`, and `Environment Mode` turns instead of isolated random sampling.
5. **`CortexEscalationHead` (`System 2` Deliberative Workflow Dispatch):**
   - Wakes `Qwen3.5-9B` (`Environment Mode` VQA/planning, `Desire Agent`, `Reflector`, `Train of Thought`, `Dreamer`, `Mood`, `Sleep`) only when Expected Value of Control warrants heavy symbolic/visual reasoning — handing System 2 a rich **`SubconsciousSituationPacket`** (active foreground thread, recognized people/objects, cue-matched desires/goals, affective state, and exact reason for escalation).

### 3.5 Three-Stage Neural Training Pipeline (`brain/training/subconscious-governor/`)
1. **Stage 1 — Multi-Stream Embodied World Simulator & Counterfactual System-2 Teacher Distillation:**
   - Procedural + recorded multi-hour `5 Hz` world simulator modeling multi-room movement, people (`Greg`, guests) entering/speaking/leaving mid-task, objects (`keys`, `dishes`, `mug`, `cat`) appearing in camera tracks, day/night sleep-dream-wake cycles, daydream-to-desire chains, and burst request overload — distilled from rich System-2 teacher counterfactual evaluations (`100K+` multi-minute sequences, millions of `5 Hz` steps).
2. **Stage 2 — Closed-Loop Option-Critic & Active-Inference Replay Fine-Tuning:**
   - Train recurrent $H_t$ transitions and all 5 heads end-to-end on closed-loop rollouts + replayed real `Ainekio` SQLite episodes (`executions.sqlite` + Body Control `episodes.py` + buffers), optimizing task continuity, mid-walk social responsiveness, cue-recall accuracy, zero repetitive rumination, and Expected Value of Control (GPU budget efficiency).
3. **Stage 3 — Continual Experience Bank & Sleep-Cycle Refinement:**
   - Record live `SubconsciousCore` trajectories (`state_tokens`, `heads_out`, `human_feedback`, `objective_outcomes`) into profile training banks for reviewed continual refinement alongside `Environment Training Curator`.

---

## 4. Generation 5 Master Overhaul Roadmap (Phases H–M)

- [x] **Phase H — Multimodal `StateTokenSet` Bus, Cached Embedding Projector, & Shared `ForegroundMindState` (`packages/core/src/subconscious-governor/`):**
  - Built `types.ts`, `semantic-cache.ts` (`0.036 ms` cold hash fallback + non-blocking async `callEmbeddings` upgrade, `0.0012 ms` warm LRU hit), `foreground-mind.ts` (`<profile>/state/foreground-mind.json` + cold-boot dream/daydream/reflection recovery + homeostatic affect evolution), and `token-bus.ts` (`0.70 ms` median warm-tick assembly across all 5 token groups with `agency.changed` + `statSignature` invalidation). Verified `5/5` in `subconscious-token-bus.spec.ts`.
- [x] **Phase I — Parallel Non-Blocking Reflex/Social Channel & Live Objective Park/Steer/Resume:**
  - Repaired `ExecutionStore.projectedTasks` (`store.ts`) so objectives parked via `complete_or_park_objective(status: "parked" | "await_user")` remain in `parkedGoals` across execution completion and deduplicate by `objectiveId` upon resumption/completion.
  - Added `subconscious_steer` (with `motionModulation` and parallel greeting provenance) and `subconscious_park` + `resumedObjective` continuity in `embodied-tool-wait.node.ts`, and built `parallel-reflex.ts` routing `< 150 ms` `lightweight` social micro-utterances through `environment-conversation-mode.json` (visible `tts-out` node) + `ForegroundMindState` encounter/park sync without interrupting active locomotion. Verified `4/4` in `parallel-reflex-and-park-resume.spec.ts` and `92/92` across store/status/buffer/TTS suites.
- [x] **Phase J — `SubconsciousCore` (`15.05M` Hybrid Set-Attention + Selective SSM + Sparse MoE) Training & Runtime Engine (`brain/training/subconscious-governor/` & `packages/core/src/subconscious-governor/`):**
  - Built PyTorch `SubconsciousCore` (`15,046,213` learned parameters: dual-space `1024 -> 256` + `1024 -> 1536 -> 256` modality encoders + 2 Grouped-Query Set Cross-Attention layers + 4 continuous-time $\Delta t$-aware Selective State-Space / Gated Delta + Shared & Top-2-of-28 Sparse MoE blocks + 5 simultaneous parallel heads) and `5 Hz` multi-stream `world_simulator.py` (`5,000` episodes / `150,122` recurrent steps co-trained across 70% live `qwen3-embedding-0.6b` + 30% `hashSemanticText1024`).
  - Trained Stage 1 + Stage 2 closed-loop rollouts on RTX 4080 (`1,649.6 MiB` peak VRAM; `100.0%` held-out escalation/speech/modulation/pointer accuracy & `1.000` desire cue-recall AUROC/F1), exported `out/subconscious-governor/active/subconscious_core_v1.{onnx,weights.bin,manifest.json}`, built zero-dep Float32 `neural-kernel.ts` (`1.144e-5` ORT parity, `5.75 ms/tick` CPU, `6/6` in `neural-kernel.spec.ts`), and wired `live-runtime.ts` (`5 Hz` / `200 ms` + debounced `80 ms` perception wakeups) into `salience-live.ts`, `salience-governor.node.ts`, `activation-dispatch.node.ts`, and `brain/agents/active-operator/core.ts` (`Semi` & `Full` active; `Reactive` dormant).
- [x] **Phase K — Close the Causal Desire, Dream, Mood, & Curiosity Data Pathways:**
  - Wired `DreamerDreamSaverNode` (`dreamer-dream-saver.node.ts`) and `InnerDialogueSaverNode` (`inner-dialogue-saver.node.ts`) to update `ForegroundMindState` automatically on every `dream`, `daydream` (with factual wish `desireSeed` extraction), `reflection`, and `thought`.
  - Implemented `findCueMatchedDesires` (`lifecycle-policy.ts`) and upgraded `active_desires` (`active-desires.node.ts`) so live camera `perception.objects[]` and `ForegroundMindState` recall matching dormant/paused/pending/nascent desires; attached factual `desireStep` attribution in `DesireStepPrepareNode` (`desire-executor.node.ts`); and added `expireStalePendingQuestions` (`curiosity-questions.ts`, bounding pending queue to `<= 8` / `<= 7d`). *(Note per `AGENTS.md:109-118`: `GENERATION_SYSTEM_PROMPT` in `desire-generation.node.ts:67` kept unmodified pending explicit owner review of proposed wording.)*
- [x] **Phase L — Restore Full Persona, Standing Goals, & Rich Companion Trajectories to `Environment Mode`:**
  - Restored compact factual `companion` context (`persona_name`, `role`, `active_facet`, `standing_goals`, `foreground_mind`, and `desire_step`, `<= 600` chars) into `messages[1]` (`tool-loop.ts` & `context-builder.node.ts`) while keeping `messages[0]` (`TOOL_LOOP_SYSTEM_HEADER` / `DEFAULT_TOOL_LOOP_SYSTEM_PROMPT`) 100% KV-cacheable and unmodified (`AGENTS.md:109-118`).
  - Expanded `generate-tool-loop-trajectories.ts` (`1,710` dev / `242` held-out eval trajectories, verified in `tool-loop.spec.ts` and `causal-companion-pathways.spec.ts` `5/5` + `90/90` suite matrix) with `subconscious_social_steering`, `cue_triggered_desire_pursuit`, and `dream_waking_continuity` trajectories.
- [x] **Phase M — End-to-End Simulator & Live-Graph Qualification (`QUALIFICATION.md` & `subconscious-live-qualification.spec.ts`):**
  - Qualified all 6 end-to-end closed-loop scenarios (`6/6` in `subconscious-live-qualification.spec.ts` + `20/20` Gen-5 unit/pathway specs + `80/80` backward-compatibility autonomy/gate specs): (1) Greg enters camera view mid-key-search -> parallel `happy` face + spoken greeting via `environment-conversation-mode.json` (`tts-out`) + `subconscious_steer` without stopping the search, holding `silent` on repeat ticks; (2) seeing `"dirty dishes in sink"` cues dormant `"Wash the dirty dishes"` desire (`> 0.8` resonance) into `ForegroundMindState` and controller dispatch; (3) waking daydream wish seed -> `desire-agent` (`plan`), and `approved` desire -> `execute`; (4) overnight dream residue -> waking `reflector` carrying dream context; (5) urgent human turn -> `park_objective` into `parkedGoals`, resuming `objectiveId` once human finishes; (6) `Reactive` dormancy + `Semi-Auto` `5 Hz` smooth accumulation + 100-tick soak (`7.56 ms` median CPU/tick, `0` quiet-tick LLM calls). *(Live physical/Merkin V2 visual observation ready for owner run; optional prompt-wording proposals for `desire-generation.node.ts:67` documented for owner review per `AGENTS.md:109-118`.)*

---

## 5. Archived Transitional Generation 4 Record (Phases A–G — Completed 2026-12-03)

*(Retained below as historical audit evidence of the queue, sensor-mapping, and memory-persistence repairs that Generation 5 builds upon.)*

### Architectural Niche Inside MetaHuman OS (Agent vs. Node Workflow vs. Model)

Why `llama.cpp` is an external HTTP server while Salience GRU is not—and where each piece belongs so nothing bypasses the architecture:

| Layer | Existing MetaHuman OS Pattern | Salience Governor's Canonical Niche |
| :--- | :--- | :--- |
| **Mode Switch & Continuous Lifecycle Service** | `etc/services.json` (`robot-operator` -> `brain/agents/active-operator/core.ts`, `"usesLLM": false`) + `ModeController` (`Reactive` / `Semi` / `Full` UI toggle). | **Retained & simplified as the 1 Hz heartbeat owner.** Disconnected (`dormant`) in `Reactive`. In `Semi` and `Full`, ticks `SalienceGovernor` at 1 Hz on CPU (`0` SQLite checkpoint bloat on quiet ticks), updates live `[0–100%]` activation bars for the UI, and triggers `workflow.robot-autonomy-controller` **only** when a bar fires (`100%` in `Semi`; `propose_switch` winning in `Full`). |
| **Neural Model Runtime** | `llama.cpp` uses `:8080` only because 9B weights require `6.5 GB` VRAM across processes. Tiny deterministic CPU weights run via `@metahuman/core` model loaders. | **In-process Core neural model (`packages/core/src/active-operator/salience-gru.ts` + `out/salience-governor/active/`).** `~120 KB` Float32/ONNX weights execute in `< 0.4 ms` on CPU while holding recurrent hidden state `h_t` in the `robot-operator` service. Zero GPU VRAM, zero sidecar daemon needed. |
| **Cognitive Node Workflow** | `etc/cognitive-graphs/robot-autonomy-controller-mode.json` (visible, inspectable Svelte Flow graph). | **Replaces the 9B selector LLM inside the graph.** Remove `model_router` (`Assess Operation Activation`) and `robot_autonomy_controller_parser` from `robot-autonomy-controller-mode.json`. Replace with a visible **`Salience Governor` (`salience_governor`) operator node** feeding `Request Activated Operations` (`active_operator_dispatch`) -> `Inner Dialogue: Autonomy Intention` -> `Memory` / `Thinking Aloud TTS (Dev)`. Every autonomous dispatch remains a first-class, inspectable durable graph execution with `usesLLM: false`. |
| **Priority Queue & Resource Serialization** | `UnifiedQueueManager` (`packages/core/src/queue/unified-queue-manager.ts`) with `PRIORITY_VALUES` (`critical > high > normal > low > background`) and `local-llm` (`maxConcurrent: 1`). | **Repaired to serialize ALL local-LLM users.** User chat (`critical`), body events (`high`), resumed multi-step turns (`graph.resume`), and low-priority autonomous tasks (`low`/`background`) all respect `local-llm` capacity and priority ordering so minor tasks wait quietly behind user input without colliding. |

---

## 4. Verified Root-Cause Ledger (From Code & Live `executions.sqlite` Audits)

### Group A — Controller Entanglement (Why the Old System Still Dominated)
- **A1. Redundant 9B LLM selector inside `robot-autonomy-controller-mode.json`:** Even after `salience_gru_v1` gated admission, `robot-autonomy-controller-mode.json` still ran a 20–72s `qwen3.5:9b` assessment over all 7 operations before dispatching a child agent that immediately ran *its own* 9B LLM graph (`taskBrief` is already optional on every child graph).
- **A2. Non-binding `active_operator_dispatch` (`activation-dispatch.node.ts:51`):** Treated `salience_gru_v1` as telemetry (`SalienceDecisionTrace`) while dispatching `selectActivatedOperations(assessment.updates, 'full')`. Confirmed in Dec 2 simulator (`KNOWN_ISSUES.md:5-9`, 4x overrides of `continue`) and Dec 2 `20:21`–`20:25` physical robot run (`4bce4a7a`, `8b6d0fe3`, `6352043d` overrode `continue` and spawned `move_toward_inspect`).
- **A3. Semi-Auto bypassed Salience completely (`brain/agents/active-operator/core.ts:70-81`):** Semi-Auto still ran on a blind `semiAssessmentMinutes` wall-clock timer calling the 9B LLM for signed deltas instead of accumulating on the 1 Hz Salience Governor.
- **A4. Dashboard read static 9B LLM history (`ActiveOperatorDashboard.svelte` & `task-catalog.node.ts:228-260`):** Activation bars only updated when a 9B LLM checkpoint finished instead of reflecting live 1 Hz Salience Governor bars.

### Group B — Work Coordinator / Queue Bypasses (Why Tasks Collided Instead of Queuing)
- **B1. User chat bypassed `local-llm` (`packages/core/src/api/handlers/persona-chat.ts:903`):** `persona-chat.ts` invoked `streamGraphExecution` directly inside the HTTP handler without acquiring a `critical`-priority lease on `UnifiedQueueManager`'s `local-llm` lane (`types.ts:66,90`). Consequently, `local-llm.currentRunning` stayed `0` during live user conversations, allowing `low`/`background` autonomy jobs to start simultaneously on `:8080` (`parallel = 1`) and contend with user input.
- **B2. `graph.resume` bypassed `local-llm` (`packages/core/src/durable-execution/coordinator-outbox.ts:25` & `unified-queue-manager.ts:453-460`):** Resumed steps of multi-step workflows (`Environment Mode` tool loops) used `resource: "execution:<executionId>"`. `capacityFor()` created a separate `maxConcurrent: 1` bucket per execution ID rather than sharing `local-llm` capacity! In the Dec 2 `20:25`–`20:28` physical run (`945c2f69`, `d2ccd10e`, `6671d7db`, `4b7ff512`), 4 resumed `Environment Mode` loops hammered `:8080` in parallel, accumulating 88–303 events and failing after 65–170s.
- **B3. Overlapping autonomous embodied executions on one physical body:** `governor.ts` deduplicated finite background agents (`reflector`, `train-of-thought`, etc.) but allowed `robot-autonomy-executor` (`target: null`) to spawn new independent `Environment Mode` workflows while another embodied execution already held/used the robot body—causing interleaved walk/turn commands (`walk action is not active` in the Dec 2 cat search).

### Group C — Salience Feature Blindness, State Gaps, & Training Inversion
- **C1. Broken real-sensor paths in `projectObservationToSalienceBodyFields` (`salience-features.ts:381-397`):**
  - Read non-existent `perception.personCount` / `namedPersonMatched` / `namedPersonConfidence` instead of real Body Control `perception.objects[]` (`label === 'person'` + `identity` from `rtdetrv2+sface`), leaving `person_visible`, `person_count_norm`, `named_person_matched`, `named_person_confidence`, and `person_appeared_pulse` permanently `null` (`validMask = 0`) in live runs.
  - Read non-existent `st.moving`, `imu.rotationDps`, and `st.depthClearanceMeters` instead of real `locomotionMeasurement.moving` / `gateway.robots[id].active_walk`, `robotStatus.imu`, `spatialCuriosity.sectors[currentSector].freeFloorMeters`, and ignored `spatialCuriosity.affordances` (`inspect_object` / `explore_sector` `noveltyScore`).
- **C2. Inverted `openUserRequest` training target (`generate_episodes.py:108`):** Trained `salience_gru_v1` to output `propose_switch -> robot-autonomy-executor (100)` when `open_user_request_flag == 1`. Because direct human speech/chat already routes through its own `Environment Mode` pipeline (`KNOWN_ISSUES.md:19-20`), room conversation at `20:25`–`20:28` caused `salience_gru_v1` to launch 5 competing autonomous `move_toward_inspect` runs on top of the conversation instead of holding (`stay_available` / `continue`).
- **C3. Unwired companion/system state in `salience-live.ts` (`lines 198-223`):** `eligibleDesireCount`, `lastModelLatencySec`, `sleepWindowEligible` (hardcoded `false`), active multi-step workflow count, recent failure count, and mood/persona state were unwired or absent.
- **C4. Operation catalog mismatch (`generate_episodes.py:91-100`):** Trained on `daydreamer` and `inner-curiosity` while the active catalog uses `dreamer` and `mood`, leaving `dreamer` and `mood` permanently at `0%`.
- **C5. Previous-session fixes already completed (2026-12-02 evening — preserve):**
  - `[x]` `store.deliverWorkResult` `handler` provenance + `executionReceiptPayloadContext` + `isDeadlineWatchdogWorkResult` tightening (`[0].payload` crash fixed).
  - `[x]` `isInnerMonologueSpeechAction` (`speechMode: 'inner'`) excluded from `Robot Buffer` (`robot-buffer.node.ts` & `environment-bridge.ts`).
  - `[x]` Embodied vs. non-embodied `activeExecutionIds` / `steerableExecutionIds` classification in `governor.ts` + auto-loaded newest-first `activity` in `salience-live.ts`.

---

## 5. Clarified Owner Decisions Log

| # | Question / Topic | Owner Decision (2026-12-03) | Architectural Consequence |
| :- | :--- | :--- | :--- |
| **D1** | Pre-dispatch 9B LLM in Active Operator | **Remove the old 9B LLM selector system.** Fit Salience Governor cleanly inside MetaHuman OS's agent + node-workflow architecture with an explicit connect/disconnect mode switch (`Reactive` / `Semi` / `Full`). | Keep `robot-operator` (`etc/services.json`, `usesLLM: false`) + `robot-autonomy-controller-mode.json`, replacing the `model_router` (`qwen3.5:9b`) + `autonomy-controller-parser` nodes inside that graph with a native `salience_governor` node (`usesLLM: false`) that delegates directly to the chosen agent/environment workflow through Work Coordinator. |
| **D2** | Semi-Auto mode | **Run Semi-Auto on the Salience system too.** | Both `Semi-Auto` and `Full Auto` run on the 1 Hz CPU Salience Governor (`Reactive` disconnects it). In `Semi-Auto`, salience drives smooth per-operation accumulation (`[0..100%]`), triggering through `robot-autonomy-controller-mode.json` only when a bar reaches `100%` and resetting that bar to `0%`. |
| **D3** | Overload / Queue behavior | **No hardcoded limits, stops, or canned overload speech hacks.** Fix the queue at its root source so high-priority tasks (`user_message`, urgent body events) take strict precedence and low-priority autonomous tasks wait cleanly in the queue without interfering, paired with better salience metering. | Fix `persona-chat.ts` and `graph.resume` (`coordinator-outbox.ts` / `unified-queue-manager.ts`) so all local-LLM executions share `local-llm` capacity ordered by `PRIORITY_VALUES`, and ensure single embodied-goal continuity on the body. |

---

## 6. Phased Execution Checklist

### Phase A — Work Coordinator & Priority Queue Root-Cause Repair (Group B)
- [x] **A.1 Serialize `graph.resume` on `local-llm` while keeping per-execution single-writer exclusion:** Updated `UnifiedQueueManager` (`sharesLocalLlmLane` in `unified-queue-manager.ts`) so durable `graph.resume` work items (`resource: "execution:<id>"`) share `local-llm` (`maxConcurrent: 1`) capacity and `PRIORITY_VALUES` ordering while preserving per-execution writer exclusion.
- [x] **A.2 Register active direct `persona-chat.ts` turns against `local-llm` capacity:** Added `acquireInteractiveLease` (`chat.persona.stream`, `priority: 'critical'`) in `unified-queue-manager.ts` + `hasActiveGraphWorkScope` in `durable-execution/runtime.ts`, wired into `persona-chat.ts` and `execute-graph-stream.ts` (`ExecutionEngine.canHandle` excludes `chat.persona.stream`, and `importState` cancels stale stream leases across restarts).
- [x] **A.3 Prevent duplicate concurrent autonomous `Environment Mode` spawns (`governor.ts` & `activation-dispatch.node.ts`):** Gated `target: null` autonomous `robot-autonomy-executor` spawns whenever an embodied execution or queued `environment.observation` is already in flight, while keeping explicit `target: { kind: 'execution', executionId }` steering and direct human requests open.
- [x] **A.4 Verification Gate A:** Added priority + concurrency + restart-recovery contract tests in `work-coordinator.spec.ts`; verified `28/28` across `work-coordinator.spec.ts`, `work-lifecycle.spec.ts`, `conversation.spec.ts`, and `governor-salience.spec.ts`, plus `13/13` across `cognitive-graph-api.spec.ts` and `coordinator-supervision-security.spec.ts`.

### Phase B — Real Sensor Mapping, Digital State, & Catalog Parity (`SALIENCE_FEATURE_SPEC_V2`) (Group C)
- [x] **B.1 Fix real Body Control observation projection (`salience-features.ts`, `governor.ts`, `task-catalog.node.ts`):**
  - Added `extractObservationSalienceEvidence` parsing real `perception.objects[]` (`label === 'person'`, `rtdetrv2+sface` `face_match` / `tracked` identity & confidence with `expiresAt` freshness), real movement (`locomotionMeasurement.moving`, `selectedRobot.active_walk` / `active_motion`), IMU gyro/tilt, `spatialCuriosity.sectors[currentSector].freeFloorMeters`, and `spatialCuriosity.affordances` (`noveltyScore`, `target`, `bearingDeg`).
  - Separated passive camera `secondsSinceHumanActivity` from conversational `secondsSinceHumanInteraction` and removed continuous `secondsSinceHumanActivity` from `measureLatestExternalEvidenceMs` so silent person presence no longer defeats inner-rumination saturation.
- [x] **B.2 Wire real digital & companion state (`salience-live.ts`):**
  - Wired `eligibleDesireCount` & `topDesire` (`listActiveDesires` + `listNascentDesires`), `sleepWindowEligible` (`loadSleepConfig` + `isWithinSleepWindow` + `isSleepRuntimeActive`), `activeFacet`, `lastModelLatencySec`, `recentFailureCount`, and multi-step embodied workflow load (`effectiveLlmInFlight`), exposing `evidenceSummary` on `LiveSalienceEvaluationResult`.
- [x] **B.3 Align canonical operation catalog (`OPERATION_IDS`):**
  - Standardized `salience-replay.ts` and `salience-gru.ts` on `robot-autonomy-executor`, `reflector`, `curiosity`, `train-of-thought`, `desire-agent`, `dreamer`, `mood`, `sleep-workflow` with seamless alias fallback (`dreamer` <-> `daydreamer`, `inner-curiosity`) and `salience_gru_v2` manifest auto-discovery.
- [x] **B.4 Verification Gate B:** Verified live checkpoint `4e515361` (`ainekio-p4-e6ebe5`) extracts `personCount = 1`, `depthClearanceMeters = 0.43`, `topSectorPriority = 1`, `topAffordance = bed (novelty 1.0)`, and `unexploredSectors = [5, 6, 7]`; `governor-salience.spec.ts` `9/9` passed.

### Phase C — `salience_gru_v2` Curriculum Repair, Training, & Historical Session Replay (Group C)
- [x] **C.1 Repair training archetypes (`brain/training/salience-governor/generate_episodes.py`):**
  - Inverted `openUserRequest` / `voiceActive` target to `stay_available` / `continue` (`live_human_exchange_yield_and_busy_hold`, including active room conversation with `personCount >= 1` and high room affordances), bounded stale `openUserRequest` age (`<= 90s` unless an active `user_message` queue item exists) in `salience-live.ts` and `salience-replay.ts`, and added canonical `dreamer` (`calm_waking_daydream`) and `mood` (`mood_shift_and_rapport_check`) episodes across all 8 operations.
- [x] **C.2 Train, export, & parity-check `salience_gru_v2` (`train_salience_gru.py` -> `out/salience-governor/active/`):**
  - Trained PyTorch 2-layer GRU on CUDA (`98.60%` gate accuracy, `97.97%` top-1 operation accuracy, `100.00%` rumination suppression, `100.00%` live user-exchange non-interference), exported `salience_gru_v2.{onnx,weights.bin,manifest.json}` (`2.67e-5` ORT vs. TypeScript Float32 parity, `< 0.25 ms` CPU tick time), and removed superseded `v1` active bundle files.
- [x] **C.3 Multi-session historical replay benchmark (`salience-replay.ts` & `governor-salience.spec.ts`):**
  - Verified `9/9` suites in `governor-salience.spec.ts` covering Dec 1 `6:19 p.m.` (`8/8` unexplored sectors -> `robot-autonomy-executor`), Dec 2 `12:54–13:03 p.m.` (`0` rumination duplicates + yields cleanly on direct user cat request), and Dec 2 `20:21–20:28 p.m.` (`0` competing autonomous spawns during live physical-robot room conversation).

### Phase D — Replace Legacy LLM Selector With Native `salience_governor` Node Workflow & Live Semi/Full Bars (Group A)
- [x] **D.1 Build `SalienceGovernorNode` (`salience_governor`) & deterministic contextual brief builder:**
  - Created `packages/core/src/nodes/robot-operator/salience-governor.node.ts` registered in Node Palette (`category: 'operator'`, `usesLLM: false`) with `buildGroundedSalienceBrief` synthesizing grounded `{ instruction, reason, target }` from live sensor affordances, unexplored sectors, recognized people, active desires,active persona facet, and recent narrative context.
- [x] **D.2 Upgrade `etc/cognitive-graphs/robot-autonomy-controller-mode.json`, `etc/agents.json`, & `agent-catalog-definitions.ts`:**
  - Replaced `model_router` (`Assess Operation Activation`) + `robot_autonomy_controller_parser` with `salience_governor` -> `active_operator_dispatch` -> `inner_dialogue_buffer` / `inner_dialogue_saver` / `tts-thinking-out`, set `"usesLLM": false` and `"resource": "system"` on `robot-autonomy-controller`, and enforced strict `continue` / `stay_available` hold in `active_operator_dispatch`.
- [x] **D.3 Unified 1 Hz `Semi-Auto` + `Full Auto` runtime & live UI bars (`brain/agents/active-operator/core.ts`, `salience-live.ts`, `robot-operator.ts`, `active-operator.ts`, `ActiveOperatorDashboard.svelte`):**
  - Unified `Semi-Auto` (`[0..100%]` smooth salience integration scaled by `semiAssessmentMinutes`, firing at `100%` and resetting to `0%`) and `Full Auto` (`continue` / `stay_available` / `propose_switch`) on the 1 Hz CPU Salience Governor (`Reactive` = disconnected/dormant), streaming live `LiveSalienceRuntimeSnapshot` bars over `/api/queue-stream` to `ActiveOperatorDashboard.svelte`.
- [x] **D.4 Retire dead legacy controller-LLM parser/prompt cruft cleanly (`AGENTS.md:221-225`):**
  - Removed `packages/core/src/nodes/robot-operator/autonomy-controller-parser.node.ts` (extracting `buildRobotAutonomyControllerJsonSchema` to `assessment-schema.ts` for `context-builder.node.ts` while preserving historical SQLite checkpoint read compatibility in `activation-history.ts`), and verified `110/110` tests across `activation.spec.ts`, `autonomy-workflow.spec.ts`, `result-contract.spec.ts`, `boredom-autonomy.spec.ts`, `autonomy-decision-continuity.spec.ts`, `autonomy-intention-output.spec.ts`, `governor-salience.spec.ts`, `workflows.spec.ts`, `robot-operator.spec.ts`, `agent-catalog.spec.ts`, `active-operator.spec.ts`, and `brain/agents/active-operator/index.spec.ts`.

### Phase E — End-to-End Qualification & Documentation Sync
- [x] **E.1 Run full owner test suites, `./bin/audit check`, `git diff --check`, and `pnpm build`:**
  - Passed `266/266` tests across `governor-salience.spec.ts`, `activation.spec.ts`, `autonomy-workflow.spec.ts`, `result-contract.spec.ts`, `boredom-autonomy.spec.ts`, `autonomy-decision-continuity.spec.ts`, `autonomy-intention-output.spec.ts`, `workflows.spec.ts`, `robot-operator.spec.ts`, `agent-catalog.spec.ts`, `active-operator.spec.ts`, `brain/agents/active-operator/index.spec.ts`, `work-coordinator.spec.ts`, `work-lifecycle.spec.ts`, `robot-autonomy-trigger-yield.spec.ts`, `recovery.spec.ts`, `store.spec.ts`, `code-review.spec.ts`, `selected-session-pending.spec.ts`, `context-source-routing.spec.ts`, `ActiveOperatorSettings.spec.ts`, `workflow-groups.spec.ts`, `canvas-model.spec.ts`, `check-architecture.spec.ts`, `autonomy-and-architecture-gate.spec.ts`, and `site-runtime-compatibility.spec.ts`.
  - Passed `typecheck:core`, `typecheck:brain`, `typecheck:cli`, `typecheck:agent-runtime`, `typecheck:scripts`, `typecheck:tests`, `typecheck:site`, `validate:graphs` (`23/23`), `validate:node-defaults`, `./bin/audit check` (`0` violations), `git diff --check`, and `pnpm build`.
- [x] **E.2 Update `docs/KNOWN_ISSUES.md` (`lines 3-24`), `docs/investigations/TRIGGER_MANAGER_RESEARCH.md`, and canonical robot docs (`COMPANION_BEHAVIOR.md`, `SYSTEM_ARCHITECTURE.md`, `ROBOT_BIBLE.md`, `QUALIFICATION.md`, `MAINTAINED_SURFACE.md`, `etc/cognitive-graphs/README.md`).**


---

## Phase F: V2 Simulator Soak Root-Cause Repairs (2026-12-03)

During the `11:40:28`–`11:47:08 a.m.` PST V2 simulator Full Auto soak (`4db5c593-d29d-4051-84cc-98014cad9a03`), `salience_gru_v2` triggered once and held `continue` cleanly with zero duplicate spawns, but exposed three downstream producer defects:
- [x] **Owner 1 — Dev Inner-Thought Speech Supersession (`unified-queue-manager.ts`, `delivery-queue.ts`, `speech-interruption.spec.ts`, `delivery-queue.spec.ts`):** Supersede unstarted (`queued`, `!startedAt`, `!bodyLease`) prior `inner` speech items on the same session when a newer `inner` thought arrives (preserving active/multi-chunk playback and outward `conversation` speech, and discarding unstarted `.pcm` spool files) instead of accumulating an unbounded FIFO backlog (`69` items).
- [x] **Owner 2 — Autonomy Context Handoff & In-Distribution Salience Wakeup (`activation-dispatch.node.ts`, `robot-autonomy-controller-mode.json`, `body-event.node.ts`, `salience-governor.node.ts`, `governor-salience.spec.ts`):** Forward `autonomyTasks`, `activationState`, and `activeDesires` through `robotOperatorContext` into `Turn Input` so `messages[1].autonomy` is populated rather than `{}`, and emit canonical non-prescriptive autonomous wakeup requests in `buildGroundedSalienceBrief` (preserving specific sensor evidence in `reason` and `messages[1].robot`) rather than `"Inspect sector_1_45deg..."`.
- [x] **Owner 3 — Accurate Spatial Curiosity Affordances, Wrapped Yaw, & Empty-Sector Tool-Loop Training (`tool-loop.ts`, `salience-features.ts`, `embodied-tool-wait.node.ts`, `generate-tool-loop-trajectories.ts`, `tool-use.spec.ts`, `tool-loop.spec.ts`):** Filter `explore_sector` affordances to genuinely `unvisited` / stale sectors so `top_affordance` never points back to already-visited sectors when `unvisited` is `[]`, project relative `unvisited_turns` (`{ sector, turn_deg }`), wrap cumulative IMU `yaw_deg` into `[-180, 180]` across motion and sense deltas, and regenerate `tool-loop-{development,evaluation}.jsonl` covering all 8 starting sectors, `active_desires: []`, and empty-sector (`visible_hits: []`, `detections: []`) `full_auto_exploration` trajectories.

---

## Phase G: Post-Exploration Continuity, Autonomous Memory Persistence, & Live Feature Hygiene (2026-12-03)

Follow-up simulator run (`1:05:59`–`1:52:21 p.m.` PST, execution `db80eb9e-cd81-4dbb-80f3-908ad89b3d74`) confirmed Phase F worked (all 8 sectors scanned, confirmation photos captured, `0` speech backlog, clean `complete_or_park_objective(completed)`), and exposed why Full Auto then stayed on `stay_available` for 41 minutes:
- [x] **Owner 1 — Autonomous Persona Memory Persistence (`execution-engine.ts`, `robot-autonomy-trigger-handler.ts`, `autonomy-intention-output.spec.ts`):** Enabled `allowMemoryWrites: canWriteMemory('environment')` on `workflow.robot-autonomy-controller` and on `environment.observation` whenever `conversationInput`, `robotObserver`, or `observation.state.bodyEvent` is present so autonomous intentions, inner thoughts, and spoken observation summaries actually persist to `memory/episodic/` and semantic vector search.
- [x] **Owner 2 — Live Salience Feature Hygiene & Evidence-Driven Saturation (`salience-live.ts`, `autonomy-activity-history.node.ts`, `task-catalog.node.ts`, `salience-governor.node.ts`, `governor.ts`):** Exposed durable `updatedAt` on projected executions; separated single-turn inference latency (`<= 120s` recency) from multi-minute physical expedition duration (`344s` was saturating `last_model_latency_norm = 1.0`); bounded `consecutiveSame` (`<= 15m`, non-cancelled, post-human-turn) and `recentFailureCount` (`<= 10m`, `failed` only); filtered `role !== 'reasoning'` before slicing `inner` buffer; filtered admissible controller tasks (`resolveControllerAdmissibleTaskIds`); added `dreamer` to `INNER_RUMINATION_OPERATIONS`; and gated `desire-agent` on unchanged external + inner evidence.
- [x] **Owner 3 — Continuous Companion Lifecycle in `salience_gru_v2` (`generate_episodes.py`, `train_salience_gru.py`, `governor-salience.spec.ts`):** Added `continuous_companion_lifecycle` + post-exploration reflection handoff (`reflector` -> `desire-agent` bootstrap even at `0` existing desires -> `train-of-thought` -> waking `dreamer` -> `robot-autonomy-executor` re-engagement) across `[0.0..0.90]` `human_turn_novelty` and cold `sec_since_reflection_log` masks, retrained `salience_gru_v2` on CPU (`2.67e-5` ORT parity), and verified all 14 tests in `governor-salience.spec.ts` + `autonomy-intention-output.spec.ts`.
