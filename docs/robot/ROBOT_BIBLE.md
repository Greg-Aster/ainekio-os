# Ainekio Robot Bible

This is the shared starting point for understanding Ainekio as a companion.
It defines product intent and links to the capability contracts and the
[software architecture](SYSTEM_ARCHITECTURE.md). Software wiring, implementation
owners and state lifetimes are maintained in that architecture document.
This reference is not a runtime prompt or an instruction to operate the robot.

Navigate: [Purpose](#purpose) · [Mandatory agent brief](#mandatory-agent-brief) ·
[Self-sufficiency](#self-sufficient-companion-architecture) · [Functions](#robot-functions) ·
[Design priorities](#design-priorities) · [System map](#system-map) ·
[Maintenance](#working-on-the-robot) · [Diagnostics](#diagnostic-data) ·
[Evidence](#qualification-and-history).

## Purpose

**Ainekio is a quadruped companion, friend, familiar and assistant who can see,
hear, process experience, respond and learn.** Its identity and relationships
persist across interactions. It should converse, perceive, move and express
itself, keep watchful company, explore meaningful changes in its home, play,
pursue both helpful and self-authored desires, remember shared experiences and
improve through reviewed learning.

The owner's acceptance criterion is: “When I say the robot isn't functioning it
means I turn it on and it doesn't act like a companion.” Successful individual
nodes, model calls, services or firmware commands support that outcome; they do
not establish it.

Ainekio's intended presence blends a watchful cat-familiar with a developing sci-fi robot friend: valuing shared room presence, situational memory, physical self-preservation, and quiet company alongside earned speech, helpfulness, and self-authored curiosities—emerging entirely from learned weights (`SubconsciousCore`, `Qwen4-35B-A3B`, and evolved LoRAs) over honest attributed state rather than scripted dispositions or timer loops.

Companionship means participation in a shared life: noticing and responding to
one another, carrying shared experience forward, and contributing initiative
that develops the relationship over time. Ainekio is designed as a **self-sufficient,
developing local entity**, not a static appliance, a cloud roleplay wrapper, or a
research prototype requiring daily human engineering and manual model training:
starting from honest sensorimotor and bootstrap foundations, it must operate safely
around a real home by day—conversing, perceiving, and navigating cluttered rooms
without colliding into walls or furniture—and consolidate its own growth by night
during Sleep across its **Persona**, **Task (`tool-loop`)**, and **Coding** LoRA
adapters (plus bounded, verifier-gated self-repair) without requiring outside
coding-agent rescues or manual curator hand-holding (see
[self-sufficient companion architecture](#self-sufficient-companion-architecture)
and [self-sufficiency benchmarks](QUALIFICATION.md#self-sufficiency-maturity-levels-and-closed-loop-benchmark-suite)). The
[companion design guidelines](COMPANION_BEHAVIOR.md#companion-design-guidelines)
make this purpose observable through responsiveness, shared context, continuity,
initiative, reciprocity, coherence and personal fit. They guide design and review;
[everyday companion evaluation](QUALIFICATION.md#everyday-companion-evaluation)
connects them to observed interactions across repeated encounters.

The active development scope is **V2: twelve servos, ESP32-P4 and PCA9685 servo
output**. V1 work is paused; its separate eight-servo ESP32-S3 implementation
is retained. The selected body's identity, advertised capabilities and installed
calibration determine what can actually be requested. A session name or an old hardware inventory is
insufficient evidence. See [Ainekio's model boundaries](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/ROBOT_MODELS.md).

## Mandatory agent brief

Read this section before editing cognitive graphs, autonomy, model roles/LoRAs,
TTS/inner dialogue, or body capabilities. These seven architectural contracts are
owner-confirmed and non-negotiable:

1. **Companion first — familiar presence, learned autonomous self-direction, intentional agency (`why` before action), and strict actuator-vs-mind separation:**
   Ainekio is a companion, friend, familiar, and assistant, not a walking appliance,
   a room-mapping patrol drone, or a state machine simulating companionship. Neural
   networks, LoRAs, and models make all behavioral decisions dynamically from
   learned weights and accurate live state; we **do not** code the behaviors or
   action sequences the robot chooses, and we **do not** add hardcoded gates,
   timers, reflex quip scripts, or automatic multi-step motion loops onto firmware
   or runtime code. Every action Ainekio takes — and every deliberate choice to
   remain settled — must carry an internal **`why`** and a perceived goal: it moves
   *because* it sees an intriguing doorway, territorial anomaly, object, or person
   in the camera frame, *because* unfulfilled solitude/curiosity prompts it to look
   around and stretch or re-establish same-room vantage toward open space it has
   visually inspected, or *because* its human asked—never marching blindly forward
   to burn meters or spinning silently through compass-sector checklists.
   - **Pull-driven relational & ecological meaning (never imperative governor work tickets):**
     Tier 3 (`SubconsciousCore` / `salience_governor` / [`salience-brief.ts`](../../packages/core/src/nodes/robot-operator/salience-brief.ts))
     surfaces raw attributed state (visual detections, elapsed time and
     IMU-compensated bearing since people were last seen or heard, unanswered
     autonomous speech count, surface slip/stall measurements, and
     inner/conversation context) to Tier 5
     ([`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json))
     without imperative task directives (`"drive: ...; focus: N unexplored sectors"`).
     Tier 5 freely chooses whether the situation calls for quiet co-presence, a
     deliberate posture/gaze shift via `control_posture_or_expression`, private
     reflection, a brief characterful remark, or physical movement toward a
     meaningful cue.
   - **Single-primitive actuator execution vs. unified conscious choice:**
     Firmware (`Microduck` / `NeuralPose`) and `Active Task` execute **one requested
     physical primitive at a time** (balance, turn `Δθ`, translate `Δd` along the
     requested heading vector, or approach a viewed point `[x, y]`) and **stop
     cleanly in powered standing `hold` to report honest telemetry** the moment that
     primitive finishes or is physically impeded—never running blind C-firmware
     reverse-and-ram-forward loops or reverse-homing onto an overshot 2D coordinate
     (and throttling on-demand `MoGe-2` `depthDemand` during stationary inference
     windows when no motion or fresh depth query is active). Tier 5
     ([`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json))
     owns deliberate posture/gaze selection via `control_posture_or_expression`
     (`< 2 ms` `PoseManifold` compilation in Body Control), unless and until a
     learned neural head predicts continuous gaze from weights. Likewise, **one unified, context-aware mind**
   ([`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json))
   experiences all physical body events (`wake`, `rapid_movement` when picked up or
   moved, `tipped`, `servo_stall`) alongside conversation, inner thoughts, active
   `ForegroundMind` goals, and live vision so Ainekio comprehends *what actually
   happened* in context (waking quietly when the room is empty instead of reciting
   *"Hello, I am Ainekio"*, or reacting to being picked up or bumped in terms of
   where it was going and where it is now rather than reciting gyroscope numbers).
   Talking and checking in with its owner, muttering aloud, wandering when
   bored or curious, stretching or gesturing via Freestyle, inspecting objects
   and navigating via Gemini ER2-inspired direct `896×672` `Qwen4-35B-A3B`
   multimodal vision + 2D `[x, y]` (`[0..1000]`) pointing into `MoGe-2` metric
   depth, `< 0.30 m` spatial-grid obstacle avoidance, and optical-correspondence
   tracking (`OWLv2` retired from the autonomous loop, freeing `~944 MiB` VRAM,
   while `YuNet/SFace` + `RT-DETRv2` provide `5 Hz` ambient tracking — see
   [vision navigation contract](BODY_CAPABILITIES.md#camera-perception-recognition-and-tracking)
   and [runtime wiring](SYSTEM_ARCHITECTURE.md#a-request-to-move)), reflecting, daydreaming,
   resting watchfully, or running Sleep are all valid model-selected companion
   activities — always initiated **with intent** and evaluated step-by-step in the
   continuous reasoning loop
   ([`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)).
   Exploration episodes stay bounded, physical, and expressive (visually choosing an
   open destination, reacting to notable presences, and reporting back warmly rather than
   spinning in place to exhaust an 8-sector checklist), while casual conversation
   receives a direct reply without unrequested detours from unverified passive
   `RT-DETRv2` labels that lack VLM `inspect_frame` grounding (see
   [companion exploration and discovery](COMPANION_BEHAVIOR.md#companion-exploration-and-discovery)).
   - **Anti-backslide diagnostic rule (*ask why before writing a rule*):** Whenever
     the robot behaves awkwardly on the physical floor, never react by writing an
     imperative patch telling code *"do not do X; do Y instead"* without first
     determining **why** the mind or body chose that action. Trace every behavioral
     defect to its true root—missing or misleading sensory attribution, a violated
     tier boundary below, or an SFT/RL training-data defect—and repair that owner.
   - **Six cognitive tiers and hard walls ([mind & consciousness theory](../investigations/ROBOT_MIND_AND_CONSCIOUSNESS_THEORY.md#3-the-6-tier-cognitive--consciousness-taxonomy-of-ainekio), [software architecture](SYSTEM_ARCHITECTURE.md)):**
     Every runtime computation belongs to exactly one tier, with explicit rules on
     what is **forbidden** there so low-level motor/geometry code never invents
     behavioral scripts and slow language models never babysit ankle angles:

     | Tier | Role in Ainekio's Mind | Runtime Owners | Hard Boundary (Strictly Forbidden Here) |
     | --- | --- | --- | --- |
     | **1. Instinct** | Spinal/vestibular survival & `50 Hz` closed-loop balance for one primitive | ESP32-P4 `Microduck` (`int8`), `NeuralPose` 4-bar policy, `9–11 s` `I²t` thermal PWM cutoff, `3 min` idle Lay-Down, factual body-event sensing | Zero multi-step retry/unsnag loops, zero speech or quips, zero invented detours |
     | **2. Calculation** | Deterministic spatial geometry & optical tracking without opinion | `3–5 Hz` 3D floor-plane `MoGe-2` projection, LK/RANSAC ground tracking, 1D along-track distance completion, `< 0.30 m` protrusion & `3.5 s` stall stop in standing `hold` | Zero hardcoded obstacle-avoidance turns, zero overshoot sign-reversals, zero mandatory 8-sector checklists |
     | **3. Unconscious Mind** | Continuous interoceptive feeling, persistent human-presence attribution, parallel social reflexes & attention ignition | `5 Hz` (`200 ms`) `15.05M`-param CPU `SubconsciousCore` (`0%` idle GPU) + `dt`-scaled 6-field `HomeostaticAffectState` (`valence`, `arousal`, `socialWarmth`, `curiosityDrive`, `restlessness`, `cognitiveLoad`) | Zero cron timers, fixed task rotations, scalar cooldown/listening-lockout hacks, hardcoded servo-scripting thresholds, imperative sector-scan wakeup directives, or awake startup `Desire Generator` scans |
     | **4. Habit & Character** | Expressive motion translation & consolidated weight-space identity | CPU-isolated `Freestyle` motion generator (offline-merged `Q4_K_M` `0.8B` GGUF now; targeting a smaller merged causal model + compact motion DSL for zero-VRAM SBCs) and 4-stage evolving `Qwen4-35B-A3B` Persona LoRA on native `Qwen4-35B-A3B` | Zero memorized stock self-intros (*"Hello, I am Ainekio"*), ungrounded `"GPS"` text, unverified sightings, or `release_servos: true` collapses |
     | **5. Conscious Choice (`The Why`)** | Unified Global Workspace, multimodal comprehension & purposeful agency | Single 14-node `environment-mode.json` (`Qwen4-35B-A3B` `896×672` VLM + Stage-3 Persona LoRA, direct block-anchored KV-cached entry without `0.8B` pre-triage or `promptDistilled` SFT header stripping, `Conversation History` `limit: 24, blockStride: 8` native prefix turns, **Purposeful Reasoning** (`enableThinking: false` for Step 1 interactive `origin: "human"` conversation, idle `body_event` turns without an interrupted goal, and Step 2+ speech/expression-only continuations; `enableThinking: true` with untruncated `reasoning-budget = -1` only for `origin: "autonomy"` deliberation, contemplative background workflows, interrupted active-goal/emergency `body_event` recovery, and Step 2+ `sense_environment` / `move_body` / `delegate_operator` / multi-step objective evaluation, keeping `<|im_start|>system` token-0 invariant across `false <-> true` KV-cache transitions), `Inner Dialogue` `<= 25%` `<think>` cap, `ForegroundMind` `18h`/`4h` dream/daydream residue & active/parked goals) | Zero split-brain amnesiac side graphs; zero global `enableThinking: true` on conversation/reactive turns or `--reasoning-budget` truncation caps; zero hidden TTS calls outside visible `TTS Output` nodes (`tts-thinking-out` `muted: true` by default) |
     | **6. Premeditation** | Self-authorship, dreams, weight consolidation & multi-week desires | 10-stage `Sleep Workflow` (`organizer` → `psychoanalyzer` → `curator` → `environment-training-curator` → `train-personalization` → `train-tool-loop` → `train-coding-lora` → `desire-generator` → `dreamer` → `rebuild-index`) | Never store dreams or self-retries as external physical fact; never hijack awake embodied presence with batch desire synthesis |
2. **Staged Dynamic Persona LoRA & Continual Sleep Evolution:** A robot turned
   on for the first time has zero lived experience or training data to generate
   or train a Persona LoRA. Persona identity is therefore neither a static prompt
   forever nor a weight-space LoRA available on day one; it develops across four
   explicit stages (see
   [Staged Persona LoRA and Sleep evolution](MODELS_AND_LEARNING.md#staged-persona-lora-and-sleep-evolution)):
   - **Stage 1 — First Boot / Bootstrap Prompt Injection (`bootstrap_prompt`):**
     No Persona LoRA exists yet (`includePersonaSummary: true`). The bootstrap
     persona (`persona/core.json`, formatted via `PersonaFormatterNode` —
     starting as a manually authored bootstrap seed in
     `profiles/Ainekio/persona/core.json` until Sleep, Psychotherapist, and
     Curator graduate the first trained adapter) is injected into cognitive
     workflows **both** for conversational responses (`Dual Mode`,
     `Environment Mode` replies) **and** for embodied action
     decisions (`Environment Mode` `tool_loop` active `user` envelope `persona_prompt`
     across human, body-event, and autonomous turns).
   - **Stage 2 — Lived Experience Accumulation (`accumulating_experience`):**
     Attributed conversations, movements, perceptions, reflections, and dreams
     accumulate in rolling buffers (`conversation`, `inner`, `robot`) and
     persistent episodic memory (`memory/episodic/`). Prompt injection stays
     active (`includePersonaSummary: true`) while Sleep organizes and curates
     memories until `minimumTrainableSamples` (`>= 1500` curated samples, with an
     independent held-out evaluation split and behavioral tool-loop evaluation
     cases) is reached.
   - **Stage 3 — First Persona LoRA Graduation & Prompt-Injection Handoff (`lora_graduated`):**
     Once `trainableSamples >= minimumTrainableSamples` (`>= 1500`), Sleep's
     `train-personalization` stage trains a `Qwen4-35B-A3B` GGUF Persona LoRA
     (`adapter.gguf`, 4-bit QLoRA fit via `train_unsloth.py`, exported to `F16`
     GGUF; `Qwen3.5-9B` supported on single-GPU fallback hosts) and verifies both
     its independent held-out loss gate (`candidateLoss <= baselineLoss`) and a
     mandatory non-empty behavioral tool-loop evaluation suite (`behavioralCases`
     in [`training-automation.ts`](../../packages/core/src/training/training-automation.ts);
     see [Staged Persona LoRA and Sleep evolution](MODELS_AND_LEARNING.md#staged-persona-lora-and-sleep-evolution)).
     Activating it on the `persona` role automatically turns persona prompt
     injection **OFF** (`globalSettings.includePersonaSummary: false`), suppressing
     `persona_prompt`, `activePersona`, and `PersonaLoaderNode` formatted text
     so identity and voice come from learned weights rather than prompt
     stuffing. On the shared `Qwen4-35B-A3B` worker (`llama.cpp` `models.ini`
     `lora-scaled`), `composeRequestLoraAdapters` attaches the active Persona LoRA
     (`[{ path: personaAdapter, scale: 1 }]`) per request across both `persona`
     and `autonomy` turns directly on native `Qwen4-35B-A3B` (and when an evaluated
     `tool-loop` specialist LoRA is also configured, co-loads both at `scale: 1`
     on native tool-calling turns while zeroing `toolLoopAdapter` `scale: 0` on
     non-tool turns).
   - **Stage 4 — Indefinite Sleep-Cycle Continual Evolution (`continual_sleep_evolution`):**
     From graduation onward, the Sleep Workflow
     ([`sleep-workflow.ts`](../../packages/core/src/queue/sleep-workflow.ts))
     evolves and retrains the curated Persona, Task (`tool-loop`), and Coding LoRAs
     indefinitely in strict 10-stage causal order: `organize-memory` → `review-persona`
     (Psychotherapist LLM with `userInputOnly: false`, updating
     `persona/core.json` + `persona/insights.json` and emitting an attributed
     episodic `therapy_session` synthesis) → `curate-memory` →
     `curate-environment-decisions` → `train-personalization` (retraining and
     promoting updated GGUF adapters when `minimumNewSamples`, `cooldownHours`,
     and `candidateLoss <= baselineLoss` pass) → `train-tool-loop` →
     `train-coding-lora` → `run-desire-agent` → `dream` →
     `rebuild-index`.
3. **Inner Dialogue (`inner`) two-tier mind, speaker attribution, and `origin: "autonomy"` carriers vs. System (`system`) operational telemetry:**
   - **Two-tier inner cognition in `conversation-buffer-inner.json`:**
     1. *Transient per-step `<think>` scratchpad (`role: "reasoning"`, `🤔 Reasoning` card):*
        Emitted **only on purposeful deliberation steps** (`enableThinking: true`
        with untruncated `llama-server` `reasoning-budget = -1` and
        `--no-reasoning-preserve` on `origin: "autonomy"` goal deliberation,
        contemplative background workflows, interrupted active-goal/emergency
        `body_event` recovery, and Step 2+ continuations evaluating
        `sense_environment`, `move_body`, `delegate_capability` /
        `delegate_operator`, or active multi-step objectives—while Step 1
        interactive `origin: "human"` turns, idle `body_event` turns without an
        interrupted goal, and Step 2+ speech/expression-only continuations run
        `enableThinking: false` for immediate conversational responsiveness),
        capped at `<= 25%` of `conversation-buffer-inner.json`, and excluded from
        cross-turn `recent_inner_dialogue` replay, `SubconsciousCore`
        `streamMemories`, `ForegroundMindState.activeInnerThread`, and Persona
        LoRA SFT curation.
     2. *Continuity-bearing deliberate inner life:* First-person companion inner
        monologue (`speak_aloud(mode: "inner")`, `composeTarget === "inner"`
        companion replies, tool-free `origin === "autonomy"` thoughts, and
        [`etc/cognitive-graphs/train-of-thought.json`](../../etc/cognitive-graphs/train-of-thought.json)
        narrative syntheses persisted as `role: "thought", meta.source: "agent"`),
        alongside `reflection` (`reflector-mode.json`, `curiosity-mode.json`
        `inner-curiosity`), `daydream`, and `dream` (`dreamer-mode.json`). These
        advance `ForegroundMindState`, replay into
        [`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)
        (`includeInnerDialogue: true`), and populate `SubconsciousCore`
        `streamMemories`.
   - **Speaker attribution on `role: "thought"` (`meta.source: "agent"` vs. `"user"`):**
     Companion-authored `role: "thought"` entries carry `meta.source: "agent"`
     (`type: "inner_thought"` / `"inner_response"`, `dialogueSource: "environment-mode"`
     / `"train-of-thought"`), render left-aligned on `ReflectionCard` as
     `💭 <Persona> · inner thought`, attribute `speaker` to `<Persona>` in
     `SubconsciousCore`, and update `ForegroundMindState.activeInnerThread`.
     Human-typed `composeTarget === "inner"` entries carry `meta.source: "user"`
     (`type: "user_thought"`, `dialogueSource: "user-thought"`), render
     right-aligned on `UserMessageCard` as `💭 You · unvoiced thought`, attribute
     `speaker` to `'user'` in `SubconsciousCore`, and never overwrite
     `ForegroundMindState.activeInnerThread`.
   - **`origin: "autonomy"` outward vs. private carriers:** On `origin: "autonomy"`
     turns, outward companion speech addressed to people uses explicit
     `speak_aloud(mode: "conversation")` or
     `complete_or_park_objective(speak_final=...)` (delivering to `tts-out` and
     `Conversation Buffer`), whereas `<think>`, `speak_aloud(mode: "inner")`, and
     tool-free plain text remain private companion inner thoughts (`Inner Dialogue Buffer`
     + `tts-thinking-out`).
   - **Operational telemetry separation:** Operational governor dispatches and
     Agency review/execution status (`robot-autonomy-controller-mode.json`,
     `desire-planner.json`, and `desire-executor.json`) route exclusively to
     `System Buffer` (`system_buffer` → **System (`💻`)** tab,
     `state/conversation-buffer-system.json`) and never enter
     `conversation-buffer-inner.json`, episodic memory, or TTS.
4. **Visible node-graph `TTS Output`, Kiolec (`KLC2`) inner-voice FIFO sequencing, and two-stage switch routing:**
   - All workflow speech is admitted **solely** through visible `TTS Output`
     (`nodeType: "tts"`) nodes on cognitive graph canvases — never hidden
     TypeScript TTS calls outside [`packages/core/src/nodes/output/tts.node.ts`](../../packages/core/src/nodes/output/tts.node.ts).
   - [`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)
     separates **outward companion speech** (`tts-out`, `defaultMode: "conversation"`
     — natural talking, greeting, and muttering aloud, kept active in production;
     pure `*asterisk*` stage-direction lines in `assistant.content` are stripped so
     stage directions are never read aloud) from **spoken internal thoughts**
     (`tts-thinking-out`, `defaultMode: "inner"`, wired from `Inner Dialogue Buffer`).
     When `tts.speakInnerDialogue: true` (or per-node `muted: false`),
     `embodied_tool_dispatch` emits `innerSpeechText` preferring explicit
     `speak_aloud(mode: "inner")` over `formatSpeakableThought(<think>)` fallback
     even on steps that also emit outward conversation speech, and the visible
     `data: { "kind": "control" }` topological edge `tts-thinking-out -> tts-out`
     dispatches `tts-thinking-out` (`kiolec_v2` / `KLC2`, `innerMode: true`)
     **ahead of** `tts-out` (Kokoro outward speech) within the shared
     `durable.executionId` FIFO speech lease (keeping coarticulation
     `utteranceId` / `armTimeoutMs` bound strictly to outward `conversation`
     beats while fresh outward turns still preempt independent background inner
     workflows). `TTS Output` (`nodeType: "tts"`,
     [`packages/core/src/nodes/output/tts.node.ts`](../../packages/core/src/nodes/output/tts.node.ts))
     exposes a non-destructive `muted: boolean` property set to `muted: true` by
     default on `tts-thinking-out` and on every genuine first-person `defaultMode: "inner"`
     thought/reflection workflow (`environment-mode.json`, `curiosity-mode.json`,
     `train-of-thought.json`, `reflector-mode.json`, and `dreamer-mode.json`), keeping
     each `TTS Output` node and its `Inner Dialogue Buffer` passthrough edge intact on
     the workflow canvas so private inner thoughts and background reflections stay
     silent by default (preventing unsolicited analytical monologues and acoustic
     self-hearing loops on open microphones) and can be toggled on
     (`tts.speakInnerDialogue: true` — **Speak Inner Dialogue Aloud** in Voice
     Settings, per-workflow `tts.featureProviders` selection via `resolveFeatureTTSRoute`,
     or per-node `muted: false` in the Flow Editor) or off non-destructively
     at any time (disconnecting or removing the node remains optional). Operational
     dispatch and Agency status graphs (`robot-autonomy-controller-mode.json`,
     `desire-planner.json`, `desire-executor.json`) write solely to `system_buffer`
     and expose zero `TTS Output` nodes.
   - **Switch Stage 1 — MetaHuman Chat Interface speaker control (profile `etc/voice.json`):**
     Selects **`Off`** (`speechDisabled: true`), **`Browser`** (`outputTarget: "local"`,
     applying `tts.volume` Web Audio `GainNode` mix scaling and reporting Web Audio
     `playback_state` transitions via `/api/tts-queue-delivery`
     to Core [`local-playback-state.ts`](../../packages/core/src/tts/local-playback-state.ts)
     for `+650 ms` reverb-tail robot-mic echo suppression and Bridge
     `environment.external_speech` → Body Control per-socket `set_external_speech`
     duplex leases), or **`Body Control`** (`outputTarget: "robot"`), with
     per-mode and per-feature voice selection (`tts.provider` for `conversation`,
     `tts.innerProvider` for `inner`, and `tts.featureProviders` across the 8
     companion/UI voice features: `'default' | 'kokoro' | 'kiolec' | 'piper' | 'muted'`)
     and provider/lane loudness balance (`tts.volume`).
     Per-card in-tab **Speak** replay and Voice Settings previews play locally in
     the browser tab regardless of the Stage-1 setting without interrupting active
     `Body Control` speech.
   - **Switch Stage 2 — Body Control Speech Output switch (Ainekio `speech-output.json`):**
     When routed to `Body Control`, directs playback to either **`robot`**
     (physical robot I2S speaker via `gateway.tts_speak` for streamed PCM or
     `gateway.kiolec_speak` for single-packet `"kiolec_v2"` `KLC2` melodic-formant
     synthesis) or **`computer`** (host computer audio device via
     `_process_computer_speech`, while driving simulated robot speech state via
     `set_external_speech`).
5. **Three distinct autonomy modes (`Reactive`, `Semi-Auto`, `Full Auto`):**
   - **`Reactive`:** Human input and immediate physical events (`wake`, `tipped`,
     `rapid_movement`, `servo_stall`) only. Never initiates self-directed loops.
     Switching into `Reactive` cancels active autonomous executions and stops
     their in-flight autonomous movement.
   - **`Semi-Auto`:** Reactive interaction plus continuous neural salience
     integration (scaled by `semiAssessmentMinutes`, default `5` minutes) routed
     through [`etc/cognitive-graphs/robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json).
     Operations start at `0%` on boot — connecting the body never launches
     immediate movement — accumulate and decay continuously in `[0, 100]` from
     live sensor, conversational, and internal state, trigger **only** when
     reaching `100%` (`selectActivatedOperations`), and reset the triggered bar
     to `0%`.
   - **`Full Auto`:** Continuous `5 Hz` CPU subconscious neural governance across
     live body perception, persistent egocentric human-presence & reciprocity
     attribution, environment/body identity, conversation gravity, persona/mood,
     three distinct intent horizons (standing persona goals, dual-stream bonded &
     self-becoming Agency desires, and short-term embodied goals & situational
     presence), inner life, and embodied action
     ([`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)),
     coordinating parallel reflexive/social responses alongside deliberative
     objectives on a learned watchful duty-cycle (`5 Hz` CPU awareness with `0%`
     GPU idle rest between bounded System-2 episodes — never pegging the GPU with
     nonstop back-to-back 35B loops or unthrottled stationary `MoGe-2` depth
     passes). Full Auto separates two operational regimes:
     - **Awake Embodied Autonomy (`bodyConnected: true`, outside sleep):**
       Homeostatic affect and escalation evolve from learned `SubconsciousCore`
       weights over raw attributed state rather than open-loop
       `secondsStationary` boredom ramps or scripted decay curves.
       `StateTokenSet` attributes raw `secondsStationary`, raw elapsed seconds
       and IMU-compensated last-seen bearing for out-of-FOV human presence,
       raw unanswered autonomous utterance count (`StreamMemoryToken.scalars[14]`),
       and locomotion telemetry so `SubconsciousCore` and `Environment Mode`
       decide from weights when quiet co-presence vs. initiative fits the
       moment—selecting **short-term embodied goals & situational presence**
       (`robot-autonomy-executor` → `environment-mode.json`: keeping company,
       inspecting territorial changes or novel affordances, playful Freestyle
       gestures/stretching, earned check-ins with the owner, and pursuing
       **already-approved** `status: "approved"` embodied desires) alongside
       **awake curiosity and lightweight inner life** (`curiosity`,
       `inner-curiosity`, `daydreamer`, `train-of-thought`, `reflector`, and `mood`).
     - **Sleep & Offline Downtime Consolidation (`sleep-workflow.ts` Stage 8
       `run-desire-agent` & Stage 9 `dream`, or `bodyConnected: false` /
       `sleepWindowActive: true` downtime):** Sole automatic home for
       **Long-Horizon Desire Generation, Nurturing, and Planning** (`desire-agent`
       over `nascent`, `evaluating`, `pending`, `planning`, `reviewing` desires
       or `0`-desire synthesis) and overnight **`dreamer`**. Turning on an
       embodied robot in `Full Auto` **never** triggers `Desire Generator` batch
       synthesis or nurturing; during awake embodied presence, unapproved desire
       cue resonance is noted passively in
       `ForegroundMindState.cueRecalledDesires` as attributed evidence for later
       Sleep/downtime nurturing while only `approved` desires may execute.
6. **Golden rule of autonomy — continuous subconscious neural governance and three distinct intent horizons (never scalar timers, hardcoded gates, or scripted behaviors):**
   - **What qualifies as robot autonomy:** Just as the 50 Hz `NeuralPose` policy
     maintains closed-loop sensorimotor plasticity (recovering from trips, floor
     friction, and disturbances in real time without stopping to re-prompt an LLM),
     Ainekio's behavioral autonomy must be driven by a **continuous, stateful
     subconscious neural governor** that ingests *all* available live streams —
     Body Control person/object tracks and identities (`RT-DETRv2 + SFace`),
     persistent egocentric human-presence & reciprocity attribution beyond the
     `62°` camera cone, depth and proprioception (`MoGe-2`, IMU, joint feedback,
     surface slip/stall telemetry, battery), active body/environment identity
     (`robotId`, virtual vs. physical), user voice and text, persona and mood
     facets, standing persona goals, long-horizon Agency desires, environment-scoped
     short-term objectives, recent conversation, inner dialogue/dreams/reflections,
     agent outputs, and compute/queue load — continuously upgrading, downgrading,
     resting, and modulating priorities and actions from learned weights rather
     than hardcoded rules.
   - **Three distinct intent horizons (bridging identity, developing selfhood, and immediate embodied presence):**
     1. *Standing Persona Goals (`core.json`, weeks to months):* Identity-level
        developmental and relational values edited only by `psychoanalyzer`.
     2. *Long-Horizon Agency Desires (`state/agency/`, days to weeks — relational/helpful
        and intrinsic self-becoming desires synthesized and nurtured during
        Sleep/downtime; `approved` only for external execution):* Deeper recurring
        themes grown or faded gradually from attributed conversations, memories,
        reflections, and dreams (never from transient room props or the robot's
        own autonomous retries) across **two co-equal streams**: **(a) Relational
        & Helpful Desires** supporting the humans' wellbeing, projects, and
        household life, and **(b) Intrinsic Self-Becoming Desires** expressing
        Ainekio's own evolving curiosities, preferences, world-understanding, and
        physical/cognitive mastery. Automatic synthesis, nurturing, and planning
        (`desire-agent`) run exclusively during **Sleep & Offline Downtime
        Consolidation** (`sleep-workflow.ts` Stage 8 `run-desire-agent`, or
        `bodyConnected: false` / `sleepWindowActive: true` downtime) or manual
        invocation — never on awake embodied startup. During awake connected-body
        presence, unapproved desire cue resonance is noted passively in
        `ForegroundMindState.cueRecalledDesires` while only `status: "approved"`
        desires may execute.
     3. *Short-Term Embodied Goals & Situational Presence (`ExecutionObjective` /
        `parkedObjectiveSummary`, seconds to session):* Immediate model-chosen
        pursuits and presence in the current space (holding quiet company,
        re-establishing same-room vantage, inspecting a newly arrived object or
        territorial anomaly, playful Freestyle gestures/stretching, initiating an
        earned check-in, pursuing already-approved embodied desires, or engaging
        awake curiosity and lightweight inner life). Short-term goals belong to
        the environment and surface where they formed: when the robot transitions
        environments or encounters high-slip/elevated footing unsuitable for
        locomotion, its models adapt or settle cleanly rather than forcing servos
        or hallucinating prior-room objects.
   - **Parallel responsiveness and live goal modulation during active work:**
     Pursuing an objective (for example, walking through a room searching for keys)
     must **never** blind the companion to new sensory or social evidence or force
     an all-or-nothing choice between ignoring the world and aborting the task.
     When live Body Control telemetry reports a recognized person (`Greg`), a
     relevant object, or a situational change mid-action, the subconscious governor
     emits **concurrent non-blocking adjustments** — acknowledging and greeting the
     person, shifting face expression or gaze, steering, or parking-and-resuming the
     active objective — without requiring an unprompted heavy VLM image-capture cycle.
   - **Closed causal through-line across mind and body:** Perceptions, human
     exchanges, environment transitions, waking daydreams, curiosity questions,
     reflections, associative trains of thought, mood shifts, passive unapproved
     desire cue notes (`ForegroundMindState.cueRecalledDesires`), approved-desire
     execution, physical/social actions, and Sleep/downtime overnight dreams and
     long-horizon desire nurturing form one connected causal loop through shared
     working and persistent memory — never isolated fire-and-forget batch scripts.
   - **Explicit non-qualification guard for all agents:** A scalar-only gate
     blind to semantic identities/goals, a single-track `continue` hold that ignores
     new cues while moving, hardcoded behavioral gates or cooldown timers, fixed task
     rotations, or prompt-stripped tool wrappers that hide Ainekio's persona and
     hallucinate unverified objects **do not qualify as companion autonomy**. When
     autonomous behavior misbehaves, fix the state attribution or retrain the neural
     governor and LoRA datasets rather than piling hardcoded rules onto TypeScript.
     See the [autonomy architecture overhaul plan](../investigations/salience-governor-overhaul-scratchpad.md).
7. **Closed-loop self-sufficiency — verifier-gated Wake–Sleep evolution and collision-free physical safety (zero daily human babysitting):**
   A traditional coding agent can run uninterrupted for days because every action is
   checked by an immediate, objective environment oracle (compiler, test suite, git
   worktree rollback). Ainekio reaches self-sufficiency only when **both** its daytime
   physical life and its nighttime Sleep learning/self-repair operate inside closed
   verifier loops rather than open-loop LLM optimism:
   - **Continuous Tier-1/Tier-2 physical safety envelope beneath `Tier 5` VLM intent:**
     A `1–2 s` VLM tool call (`Tier 5`) must never act as the real-time collision
     sensor. While `Tier 5` chooses *where* and *why* to move, `Tier 2` (`MoGe-2` +
     optical tracking + short-term egocentric obstacle ring) and `Tier 1` (`Microduck`
     turn-in-place decoupling + tracking-error/stall detection) must enforce
     continuous corridor clearance across the robot's full body width (detecting thin
     chair/tripod legs, cords, low-texture drywall, and recent off-FOV obstacles swept
     during turns) and halt cleanly in standing `hold` before contact.
   - **Unattended nightly consolidation across all three `Qwen4-35B-A3B` LoRAs
     (`Persona`, `Task / tool-loop`, `Coding`) with strict anti-collapse gates:**
     During Sleep, Ainekio curates lived experience and evolves its orthogonal
     request-local GGUF adapters without manual intervention—provided every candidate
     passes **receipt-grounded rejection sampling (`ReST^EM`)**, **golden anchor
     replay mixing** (preventing catastrophic forgetting), **frozen held-out and
     simulator/worktree regression benchmarks** (`NavBench`, `TaskBench`, `CodeBench`),
     and **versioned lineage archive + automatic canary rollback** (see
     [Closed-loop three-LoRA Wake–Sleep self-sufficiency](MODELS_AND_LEARNING.md#closed-loop-three-lora-wakesleep-self-sufficiency)).
   - **Immutable judge / mutable student boundary (Darwin Gödel Machine invariant):**
     Autonomous self-repair (`System Code Review` running the local `coder` LoRA in an
     isolated `git worktree`) may diagnose runtime incidents and propose or land
     scoped fixes **only** when the candidate passes `./bin/audit check`,
     `pnpm typecheck`, `pnpm test:qualification`, and the frozen benchmark suite—and
     autonomous agents are **strictly forbidden** from editing or weakening
     qualification gates, architecture guardrails, benchmark fixtures, or hardware
     thermal/safety limits.

## Self-sufficient companion architecture

Self-sufficiency is the overarching system goal: **turn Ainekio on in a real home
and it lives safely as a companion by day, then consolidates its memories, skills,
and self-repairs by night during Sleep without requiring a human engineer or external
coding agent to rescue it.**

| Phase / Pillar | Responsibility | Authoritative Owners | Objective Verifier / Oracle (Why It Won't Drift or Crash) |
| --- | --- | --- | --- |
| **1. Awake Physical Safety & Navigation (`Tier 1 + Tier 2`)** | Pure turn-in-place (`< 8 cm` translation drift), dense full-width corridor clearance (catching thin legs/cords & low-texture walls), short-term egocentric obstacle ring across FOV blind spots, standing-hold stops | `Ainekio` ESP32-P4 `Microduck` / `NeuralPose`, `depth_motion_worker.py` (`MoGe-2`), `active_movement` | **`NavBench`** ([qualification](QUALIFICATION.md#self-sufficiency-maturity-levels-and-closed-loop-benchmark-suite)): headless MuJoCo `v2_lab` cluttered-room obstacle suite + physical floor **MDBC / MTBI** (`0` wall hits, `0` servo collapses) |
| **2. Awake Companion Mind (`Tier 3 + Tier 4 + Tier 5`)** | `5 Hz` CPU `SubconsciousCore` watchful presence, 1-hop `14`-node `Environment Mode` (native `Qwen4-35B-A3B` + `Persona` LoRA, with optional `tool-loop` co-loading), CPU-isolated `Freestyle`, attributed episodic & action-receipt logging | `SubconsciousCore`, `environment-mode.json`, `Freestyle` (`device = none`), Body Control `episodes` | **`TaskBench`**: `746`-turn frozen `specialist-evaluation.jsonl` + closed-loop simulated `v2_lab` search/conversation/`body_event`/preemption episodes |
| **3. Nightly Multi-LoRA Sleep Consolidation (`Tier 6`)** | Automatic curation, anchor-mixed QLoRA fitting, GGUF export, benchmark verification, and hot-promotion (or rollback) for **Persona LoRA**, **Task (`tool-loop`) LoRA**, and **Coding LoRA** | `sleep-workflow.ts`, `training-automation.ts`, `environment-training-curator`, `environment-training-trainer`, local/RunPod Unsloth pipeline | **Receipt-Grounded `ReST^EM` Filter + Anchor Replay (`75–85%`) + Held-Out & Sim Gate (`candidate >= incumbent`, `0` red-flag leaks) + Canary Rollback** ([contract](MODELS_AND_LEARNING.md#closed-loop-three-lora-wakesleep-self-sufficiency)) |
| **4. Bounded Autonomous Self-Repair (`Tier 6` Engineering)** | Triage unresolved runtime/episode errors (`collectSystemReviewIssues`), reproduce and patch in a disposable `git worktree` using local `Qwen4-35B-A3B` `coder` LoRA, harvest verified error-recovery traces | `system-code-review-mode.json`, `TerminalRuntime` / Qwen Code worktree sandbox, `ainekio-coding-lora` pipeline | **`CodeBench`**: frozen `eval_tasks.json` worktree benchmark + `./bin/audit check` (`0` violations) + `pnpm typecheck` + `pnpm test:qualification` (`4/4` immutable Golden Gates) |

## Robot functions

These are intended functions from the existing design, not a claim that each
function has been demonstrated on the current installation.

| Function | What it means for the companion | Existing detail |
| --- | --- | --- |
| Perceive | Hear people, see its surroundings, and receive body and motion measurements with their source and uncertainty | [Body capabilities](BODY_CAPABILITIES.md) |
| Converse and express | Understand attributed input, respond through speech and other supported expression, and retain conversational context | [Companion behavior](COMPANION_BEHAVIOR.md), [body capabilities](BODY_CAPABILITIES.md) |
| Move and interact | Carry out selected physical actions through the selected body's supported capabilities and report observed progress and outcomes | [Body capabilities](BODY_CAPABILITIES.md), [system architecture](SYSTEM_ARCHITECTURE.md) |
| Pursue goals and take initiative | Interpret requests, select meaningful self-directed activity when enabled, and assess outcomes without confusing command acceptance with success | [Companion behavior](COMPANION_BEHAVIOR.md) |
| Remember and maintain continuity | Preserve identity, relationships and attributed experience, then retrieve relevant context in later interactions | [Companion behavior](COMPANION_BEHAVIOR.md) |
| Learn | Turn reviewed experience into evaluated learning artifacts, with activation distinct from recording memories or training | [Models and learning](MODELS_AND_LEARNING.md) |
| Support owner supervision | Expose configuration, manual control, status and evidence through existing interfaces so the owner can understand and direct the system | [System architecture](SYSTEM_ARCHITECTURE.md), [qualification](QUALIFICATION.md) |

## Design priorities

- Models interpret requests and evidence, select relevant context, choose behavior
  and assess outcomes. Code exposes capabilities, executes selections and preserves
  accurate attribution and results. Both conversational replies and embodied
  action decisions carry the companion's active persona stage: bootstrap
  `persona/core.json` prompt injection in Stages 1–2 (`includePersonaSummary: true`)
  and the request-local `Qwen4-35B-A3B` Persona LoRA attached on native `Qwen4-35B-A3B`
  in Stages 3–4 (`includePersonaSummary: false`).
- Model-backed functions use visible, editable node workflows. Model roles describe
  inference responsibilities; concrete deployments and adapters are configuration.
- Speech, sensing, movement and independent work can overlap where the body and
  providers support it. Requested ordering and actual data dependencies remain
  meaningful; a reply about an action needs that action's evidence.
- **Full Auto continuously governs, modulates, rests watchfully, and carries out
  meaningful self-directed activity from learned weights while enabled, respecting
  the awake-embodied vs. Sleep/downtime boundary.** Driven by the `5 Hz` CPU
  `SubconsciousCore` neural governor alongside deliberative Persona/Planner
  workflows (using bootstrap persona prompt injection in Stages 1–2 and the
  co-loaded `Qwen4-35B-A3B` Persona LoRA evolved by Sleep + Psychotherapist in Stages
  3–4), awake connected-body autonomy (`bodyConnected: true`, outside sleep)
  perceives live Body Control streams, notices environment transitions, evolves
  homeostatic affect and escalation from learned `SubconsciousCore` weights over
  raw attributed state rather than open-loop `secondsStationary` boredom ramps,
  talks naturally and checks in with its owner,
  acknowledges people and cues in parallel with ongoing motion, pursues
  environment-scoped short-term curiosities and already-`approved` embodied
  desires, engages awake curiosity and lightweight inner life (`curiosity`,
  `inner-curiosity`, `daydreamer`, `train-of-thought`, `reflector`, `mood`), and
  notes unapproved desire cues passively in `ForegroundMindState.cueRecalledDesires`.
  Long-horizon desire synthesis, nurturing, and planning (`desire-agent`) and
  overnight `dreamer` belong strictly to **Sleep & Offline Downtime Consolidation**
  (`sleep-workflow.ts` Stages 8–9 or `bodyConnected: false` /
  `sleepWindowActive: true` downtime) — turning on an embodied robot in `Full Auto`
  never triggers `Desire Generator` batch scans. Watchful `5 Hz` CPU presence
  (`hold_subconscious`, `0%` GPU idle) between bounded System-2 episodes is healthy
  learned companion pacing: pegging the GPU with nonstop back-to-back 35B loops,
  launching long-horizon desire synthesis on awake startup, obsessing over an
  unachievable goal from a prior environment, going permanently dormant and blind
  after a single task, or substituting hardcoded gates, timers, or task rotations
  are all invalid Full Auto behavior. See the
  [Full Auto contract](COMPANION_BEHAVIOR.md#full-auto-continuity--owner-contract).
- Conversation can be valuable without creating a physical task or a durable
  goal; casual remarks are answered directly rather than hijacked by unverified
  passive detections ([companion exploration and discovery](COMPANION_BEHAVIOR.md#companion-exploration-and-discovery)).
- **Purposeful Reasoning and immediate conversational responsiveness:**
  1. *Immediate conversation and direct action (`enableThinking: false`):* All
     interactive `origin: "human"` turns enter Step 1 with `enableThinking: false`,
     idle `body_event` turns without an interrupted goal run `enableThinking: false`,
     and Step 2+ continuations after speech/expression-only steps stay
     `enableThinking: false` so talking and gesturing are immediate.
  2. *Purposeful deliberation only (`enableThinking: true`, untruncated `reasoning-budget = -1`):*
     Native `<think>` is enabled only when reasoning has a concrete embodied or
     reflective purpose — `origin: "autonomy"` (`Full Auto` / `Semi-Auto` goal
     deliberation), contemplative background workflows (`curiosity-mode`,
     `reflector-mode`, `train-of-thought`, `dreamer-mode`), interrupted
     active-goal or emergency `body_event` recovery, and Step 2+ continuations
     evaluating `sense_environment` visual/depth/sector data, `move_body`
     path/obstacle/stall telemetry, `delegate_capability` / `delegate_operator`
     results, or active multi-step objectives — while keeping `<|im_start|>system`
     token-0 invariant so `enable_thinking: false <-> true` transitions preserve
     the prompt KV cache.
  3. *Anti-regression lock for coding agents:* Turning `enableThinking: true` on
     globally for conversation or reactive turns (freezing the companion for
     multiple seconds per conversational turn) or adding `--reasoning-budget`
     token-truncation caps is strictly prohibited; multi-second pauses during
     conversation constitute a broken companion and are locked by
     `pnpm test:qualification` (see [Qualification](QUALIFICATION.md)).
- Persona, recent buffers, persistent memories and learned parameters have distinct
  roles. Relevant selected context retains speaker, source, time and uncertainty;
  imagined material does not become an observed event.
- Each responsibility has one implementation owner. Repairs correct that owner and
  affected consumers, including removal of superseded paths. Repository instructions
  govern changes to prompts, contracts, runtime restrictions and physical behavior.
- Physical motion separates three distinct responsibilities: Freestyle compiles
  structured parameterized `NeuralPose` posture/gaze `intent` offsets locally on the
  4-bar `PoseManifold` in `< 2 ms` from cached RAM sensor state (sit-aware across
  `sit`, `crouch`, and `stand` stances, projected into model context via factual
  `robot.stance`, and admitting 1-pass concurrent speech + terminal emote exits—with
  procedural `NeuralPosePresence` speech-RMS motion retired) or generates a free-form
  motion program once from `requestMotion.description`; the 50 Hz `NeuralPose` policy
  executes that program with closed-loop sensorimotor plasticity across starting
  angles, floor friction and disturbances; and the body's hardware thermal fuse
  independently cuts power and notifies Ainekio OS only on genuine mechanical binds.
  Movement defects are repaired in the neural policy or kinematics—never by adding
  procedural speech-shiver scripts, recursive LLM movement-recalculation loops, or
  host-side target clamps.
- **Standing-hold `stop` vs. emergency PWM servo release (`V2`):** On ESP32-P4
  ([`controller_motion.c`](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/Slave/firmware/esp32p4-wifi6/main/controller_motion.c)),
  `stop` with `detach: true` (`move_body(mode: "stop", release_servos: true)` →
  `command: "release"`) invokes
  `ainekio_pca_emergency_disable(output, AINEKIO_PCA_FAULT_EMERGENCY)`, immediately
  disarming all 12 servo PWM outputs so the quadruped collapses limp under gravity.
  Mid-task locomotion halts, stall recovery, and orientation recovery **must always**
  use ordinary standing-hold `stop` (`release_servos: false` / `detach: false`,
  holding powered pose). `embodied_tool_dispatch` admits `detach: true` only when a
  human instruction explicitly requests relaxing, releasing, or powering down
  servos/motors (separate from body-local inactivity Lay-Down-then-release; see
  [Motion and posture](BODY_CAPABILITIES.md#motion-and-posture)).
- Responsiveness and useful learning require measured outcomes. Local Body Control,
  Q6A and remote compute placement depend on actual capacity and latency. The owner
  can inspect and steer the system through its existing interfaces and diagnostics.

## System map

[Robot software architecture](SYSTEM_ARCHITECTURE.md) is the current software map
across Ainekio OS, Body Control and the V2 body. It owns the diagrams, process and
interface descriptions, execution paths, implementation owners and state lifetimes.
Its [distribution section](SYSTEM_ARCHITECTURE.md#intended-boundaries-and-remaining-distribution-work)
links to the separate proposals for work across multiple computers.

## Working on the robot

Use the affected capability contract linked in [Robot functions](#robot-functions),
then follow its implementation in the [architecture](SYSTEM_ARCHITECTURE.md).
[Ainekio's authority map](https://github.com/Greg-Aster/Ainekio-bot/blob/dev/docs/README.md) links the selected body's
hardware and protocol specifications. The [repair design](../technical/REFACTOR_BLUEPRINT.md#repair-design)
owns the change method; [qualification walkthroughs](QUALIFICATION.md#maintenance-walkthroughs)
connect each repair to its existing checks.

### Diagnostic data

To review what the robot actually requested, generated, measured and completed
without scanning raw SQLite tables, read the compact recent-episodes projection first:

- **Local CLI (agents and shell):** in `Ainekio`, run
  `PYTHONPATH=Master:Slave/software python3 -m gateway.episodes --data-dir build/gateway/physical --limit 20`
  (use `--types motion` for movement/stop episodes, `--include-faces` to include
  expression changes, or `--id <episode-or-job-id>` for step-by-step detail).
- **Body Control HTTP API:** authenticated `GET /api/episodes?limit=20` on the
  Body Control dashboard server (`:8791`, supporting `limit`, `robot_id`,
  `types`, `include_faces`, `since` and `id`).

Each episode joins the correlated Environment Bridge action receipt, Freestyle
program and LoRA adapter metadata, start/end IMU roll-pitch-yaw and unwrapped
turn angle, worst fourth-wire joint tracking error, stall bitmask, and terminal
outcome.

To inspect live Ainekio OS autonomy, desire lifecycle and execution state
alongside Body Control episodes:

- **Live bridge and robot status state:** `logs/run/environment-bridge-state.json`,
  `logs/run/robot-operator-state.json`, and profile `state/robot-status.json`
  (written exclusively by the single `robot-status-out` writer in the unified
  14-node [`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json),
  projecting authenticated body link, observation summary, and active robot executions).
- **Autonomy & Environment execution entrypoints:** Human turns, non-fast body
  events (`origin: "body_event"`), and embodied autonomous intentions selected by
  the 9-node Salience Governor [`etc/cognitive-graphs/robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json)
  (`origin: "autonomy"`, `usesLLM: false`) all enter `environment-mode.json` through `Turn Input`.
- **Environment Training rollouts:** profile `memory/training/environment/`
  (slim triage, 1-shot task, and tool-loop decision banks projected from durable executions by `packages/core/src/training/environment-training-bank.ts`).
- **Agency desires and rolling buffers:** profile `state/agency/` (desires, plans,
  reviews, metrics and analyzed generator input tokens) and
  `state/conversation-buffer-{conversation,inner,system,robot}.json` (dialogue,
  first-person inner reflections/thoughts, operational governor/Agency dispatches,
  and robot action ledger).
- **Underlying durable stores:** Body Control `environment-actions.sqlite`,
  `freestyle-recordings.sqlite`, `freestyle-inference.sqlite` and `operations.jsonl`,
  plus Ainekio OS profile `state/sessions/executions.sqlite` and `logs/audit/`; follow
  [State, memory and learning](SYSTEM_ARCHITECTURE.md#state-memory-and-learning).

## Keeping the reference coherent

Update companion purpose here, software wiring in the architecture, and a
capability's behavior at its linked contract. Reference those owners rather than
copying their diagrams, source inventories or maintenance procedures into this page.
Keep review checkpoints, measurements and repair history in dated evidence.

## Qualification and history

[Qualification](QUALIFICATION.md) distinguishes source implementation, software
tests, live model decisions and physical outcomes, and defines observable
companion acceptance. Documentation changes do not establish robot functionality.

The [supervised walkthrough and repair record](history/2026-11-03-supervised-walkthrough.md)
retains the existing file explanations, decisions, unresolved questions and review
coverage. The [October reference](history/2026-10-26-robot-reference.md) retains the
earlier design and troubleshooting record. These are dated evidence; the
architecture and linked capability contracts describe the maintained system.
