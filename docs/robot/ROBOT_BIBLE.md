# Ainekio Robot Bible

This is the shared starting point for understanding Ainekio as a companion.
It defines product intent and links to the capability contracts and the
[software architecture](SYSTEM_ARCHITECTURE.md). Software wiring, implementation
owners and state lifetimes are maintained in that architecture document.
This reference is not a runtime prompt or an instruction to operate the robot.

Navigate: [Purpose](#purpose) · [Mandatory agent brief](#mandatory-agent-brief) ·
[Functions](#robot-functions) · [Design priorities](#design-priorities) ·
[System map](#system-map) · [Maintenance](#working-on-the-robot) ·
[Diagnostics](#diagnostic-data) · [Evidence](#qualification-and-history).

## Purpose

**Ainekio is a quadruped companion, friend, familiar and assistant who can see,
hear, process experience, respond and learn.** Its identity and relationships
persist across interactions. It should converse, perceive, move and express
itself, explore, play, pursue goals, remember experiences and improve through
reviewed learning.

The owner's acceptance criterion is: “When I say the robot isn't functioning it
means I turn it on and it doesn't act like a companion.” Successful individual
nodes, model calls, services or firmware commands support that outcome; they do
not establish it.

Companionship means participation in a shared life: noticing and responding to
one another, carrying shared experience forward, and contributing initiative
that develops the relationship over time. The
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
TTS/inner dialogue, or body capabilities. These six architectural contracts are
owner-confirmed and non-negotiable:

1. **Companion first — learned autonomous self-direction, never scripted behavior:**
   Ainekio is a companion, friend, familiar, and assistant, not a walking appliance
   or a state machine simulating companionship. Neural networks, LoRAs, and models
   make all behavioral decisions dynamically from learned weights and accurate live
   state; we **do not** code the behaviors or action sequences the robot chooses,
   and we **do not** add hardcoded gates, timers, or artificial limits onto runtime
   code. Talking and checking in with its owner, muttering aloud, wandering when
   bored or curious, stretching or gesturing via Freestyle, inspecting objects
   (`448×336` `Qwen3.5-9B` multimodal vision + 2D `[x, y]` pointing into `MoGe-2`
   metric depth + `RT-DETRv2 + SFace` ambient tracking), reflecting, daydreaming,
   resting watchfully, or running Sleep are all valid model-selected companion
   activities — always initiated **with intent** and evaluated step-by-step in the
   continuous reasoning loop
   ([`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)).
2. **Persona as a dynamic `Qwen3.5-9B` LoRA (not prompt stuffing):** Persona
   identity and voice are served by a GGUF LoRA adapter loaded dynamically
   per-request on `Qwen3.5-9B` (`lora-scaled = <models-dir>/...:0` in the host
   `llama.cpp` `models.ini`, mapped to the `persona` and `autonomy` roles in
   profile `etc/models.json`, with `includePersonaSummary: false`). Dynamic
   request-local LoRA scaling avoids prompt token bloat while keeping base
   `Qwen3.5-9B` shared across roles.
3. **Inner Dialogue (`inner`) window into the mind:** `Inner Dialogue Buffer`
   (`inner_dialogue_buffer`) and `Inner Dialogue Memory Saver`
   (`inner_dialogue_saver`) record and persist internal reasoning (`thinking`),
   autonomous intentions, reflections, dreams, daydreams, and thoughts so the
   owner can inspect the companion's mind and recent inner thoughts flow back
   into `etc/cognitive-graphs/environment-mode.json`
   (`includeInnerDialogue: true`) for continuity of thought.
4. **Visible node-graph `TTS Output` and two-stage switch routing:**
   - All workflow speech is admitted **solely** through visible `TTS Output`
     (`nodeType: "tts"`) nodes on cognitive graph canvases — never hidden
     TypeScript TTS calls outside [`packages/core/src/nodes/output/tts.node.ts`](../../packages/core/src/nodes/output/tts.node.ts).
   - [`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)
     separates **outward companion speech** (`tts-out`, `defaultMode: "conversation"`
     — natural talking, greeting, and muttering aloud, kept connected in production)
     from **spoken internal thoughts** (`tts-thinking-out`, `defaultMode: "inner"`,
     wired from `Inner Dialogue Buffer` — kept connected during development so the
     owner hears what the robot is thinking, and turned off in production solely
     by disconnecting or removing that node in the workflow editor).
   - **Switch Stage 1 — MetaHuman Chat Interface speaker control (profile `etc/voice.json`):**
     Selects **`Off`** (`speechDisabled: true`), **`Browser`** (`outputTarget: "local"`),
     or **`Body Control`** (`outputTarget: "robot"`).
   - **Switch Stage 2 — Body Control Speech Output switch (Ainekio `speech-output.json`):**
     When routed to `Body Control`, directs playback to either **`robot`**
     (physical robot I2S speaker via `gateway.tts_speak`) or **`computer`**
     (host computer audio device via `_process_computer_speech`, while driving
     simulated robot speech state via `set_external_speech`).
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
   - **`Full Auto`:** Continuous subconscious neural governance across live body
     perception, environment/body identity, conversation, persona/mood, standing
     persona goals, multi-day Agency desires, environment-scoped short-term goals,
     inner life (`reflector`, `curiosity`, `dreamer`, `train-of-thought`,
     `desire-agent`, `mood`, `sleep`), and embodied action
     ([`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json)),
     coordinating parallel reflexive/social responses alongside deliberative
     objectives on a **learned watchful companion duty-cycle** (`5 Hz` CPU
     awareness with `0%` GPU idle rest between bounded System-2 episodes — never
     pegging the GPU with nonstop back-to-back 9B loops).
6. **Golden rule of autonomy — continuous subconscious neural governance and distinct goal horizons (never scalar timers, hardcoded gates, or scripted behaviors):**
   - **What qualifies as robot autonomy:** Just as the 50 Hz `NeuralPose` policy
     maintains closed-loop sensorimotor plasticity (recovering from trips, floor
     friction, and disturbances in real time without stopping to re-prompt an LLM),
     Ainekio's behavioral autonomy must be driven by a **continuous, stateful
     subconscious neural governor** that ingests *all* available live streams —
     Body Control person/object tracks and identities (`RT-DETRv2 + SFace`),
     depth and proprioception (`MoGe-2`, IMU, joint feedback, battery), active
     body/environment identity (`robotId`, virtual vs. physical), user voice
     and text, persona and mood facets, standing persona goals, long-horizon
     Agency desires, environment-scoped short-term goals, recent conversation,
     inner dialogue/dreams/reflections, agent outputs, and compute/queue load —
     continuously upgrading, downgrading, resting, and modulating priorities and
     actions from learned weights rather than hardcoded rules.
   - **Three distinct intent horizons (never conflate short-term room curiosity with long-horizon Agency desires):**
     1. *Standing Persona Goals (`core.json`):* Identity-level developmental and
        relational values edited only by `psychoanalyzer`.
     2. *Long-Horizon Agency Desires (`state/agency/`, days to weeks):* Deeper
        recurring themes noticed across conversations, memories, reflections, and
        dreams — primarily fulfilling the owner's longer-term wellbeing or projects
        (for example, easing loneliness, researching a replacement computer, or
        making a pet happier) alongside genuine companion growth. A desire enters
        `nascent`, strengthens or weakens gradually over days/weeks of attributed
        human and experiential evidence (never from transient room props or the
        robot's own autonomous retries), and progresses through `planning`,
        `reviewing`, `awaiting_approval` / `approved`, `executing`, and outcome
        review. Unapproved desires are never executed as room-search loops.
     3. *Short-Term Embodied Goals & Situational Curiosities (seconds to minutes):*
        Immediate model-chosen pursuits in the current space — spotting boxes and
        checking them out, exploring an unvisited sector, playing or stretching, or
        initiating a natural conversation with the owner. Short-term goals belong to
        the environment where they formed: when the robot enters a new environment
        (such as switching between the physical world and a simulator), its models
        recognize from live visual and body-identity state that prior room goals no
        longer apply, let them age out or replace them, or ask the owner about the
        new space.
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
     exchanges, environment transitions, daydreams, overnight dreams, waking
     reflections, associative trains of thought, mood shifts, long-horizon desire
     nurturing, approved-desire cue recall, and physical/social actions form one
     connected causal loop through shared working and persistent memory — never
     isolated fire-and-forget batch scripts.
   - **Explicit non-qualification guard for all agents:** A scalar-only gate
     blind to semantic identities/goals, a single-track `continue` hold that ignores
     new cues while moving, hardcoded behavioral gates or cooldown timers, fixed task
     rotations, or prompt-stripped tool wrappers that hide Ainekio's persona and
     hallucinate unverified objects **do not qualify as companion autonomy**. When
     autonomous behavior misbehaves, fix the state attribution or retrain the neural
     governor and LoRA datasets rather than piling hardcoded rules onto TypeScript.
     See the [autonomy architecture overhaul plan](../investigations/salience-governor-overhaul-scratchpad.md).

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
  accurate attribution and results.
- Model-backed functions use visible, editable node workflows. Model roles describe
  inference responsibilities; concrete deployments and adapters are configuration.
- Speech, sensing, movement and independent work can overlap where the body and
  providers support it. Requested ordering and actual data dependencies remain
  meaningful; a reply about an action needs that action's evidence.
- **Full Auto continuously governs, modulates, rests watchfully, and carries out
  meaningful self-directed activity from learned weights while enabled.** Driven by
  the `5 Hz` CPU `SubconsciousCore` neural governor alongside deliberative
  Persona/Planner workflows, it perceives live Body Control streams, notices
  environment transitions and talks naturally with its owner, acknowledges people
  and cues in parallel with ongoing motion, pursues environment-scoped short-term
  curiosities, muses, reflects on dreams and experiences, nurtures multi-day Agency
  desires over time, shifts mood when warranted, or runs the Sleep workflow.
  Watchful `5 Hz` CPU presence (`hold_subconscious`, `0%` GPU idle) between bounded
  System-2 episodes is healthy learned companion pacing: pegging the GPU with
  nonstop back-to-back 9B loops, obsessing over an unachievable goal from a prior
  environment, going permanently dormant and blind after a single task, or
  substituting hardcoded gates, timers, or task rotations are all invalid Full Auto
  behavior. See the
  [Full Auto contract](COMPANION_BEHAVIOR.md#full-auto-continuity--owner-contract).
- Conversation can be valuable without creating a physical task or a durable goal.
- Persona, recent buffers, persistent memories and learned parameters have distinct
  roles. Relevant selected context retains speaker, source, time and uncertainty;
  imagined material does not become an observed event.
- Each responsibility has one implementation owner. Repairs correct that owner and
  affected consumers, including removal of superseded paths. Repository instructions
  govern changes to prompts, contracts, runtime restrictions and physical behavior.
- Physical motion separates three distinct responsibilities: Freestyle generates a
  motion program once from the request, the 50 Hz `NeuralPose` policy executes that
  program with closed-loop sensorimotor plasticity across starting angles, floor
  friction and disturbances, and the body's hardware thermal fuse independently cuts
  power and notifies Ainekio OS only on genuine mechanical binds. Movement defects
  are repaired in the neural policy or kinematics—never by adding recursive LLM
  movement-recalculation loops or host-side target clamps.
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
  17-node [`etc/cognitive-graphs/environment-mode.json`](../../etc/cognitive-graphs/environment-mode.json),
  projecting authenticated body link, observation summary, and active robot executions).
- **Autonomy & Environment execution entrypoints:** Human turns, non-fast body
  events (`origin: "body_event"`), and embodied autonomous intentions selected by
  the 11-node Salience Governor [`etc/cognitive-graphs/robot-autonomy-controller-mode.json`](../../etc/cognitive-graphs/robot-autonomy-controller-mode.json)
  (`origin: "autonomy"`, `usesLLM: false`) all enter `environment-mode.json` through `Turn Input`.
- **Environment Training rollouts:** profile `memory/training/environment/`
  (slim triage, 1-shot task, and tool-loop decision banks projected from durable executions by `packages/core/src/environment-training-bank.ts`).
- **Agency desires and rolling buffers:** profile `state/agency/` (desires, plans,
  reviews, metrics and analyzed generator input tokens) and
  `state/conversation-buffer-{conversation,inner,robot}.json` (dialogue, inner
  reflections/autonomous intentions and robot action ledger).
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
